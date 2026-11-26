import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redact } from './redact.js';

// Runs kiro-cli in WSL for one question and watches what it does. Company rule: AWS only through kiro, read-only.
// The real write lock is kiro's own: --no-interactive + a profile with use_aws and autoAllowReadonly, where anything
// that is not a read needs an approval that cannot happen. Never pass --trust-tools (an empty list trusts everything
// in kiro 2.24) or -a/--trust-all-tools. The watchdog below is a second net: it stops kiro on any forbidden call.

export type AwsCreds = { accessKeyId: string; secretAccessKey: string; sessionToken: string; region?: string };
export type KiroConfig = { profile: string; distro: string; region: string };
export type KiroCall = { id: string; tool: string; service: string; operation: string; params?: Record<string, unknown>; status: string; output?: string };
export type KiroResult = {
  text: string;
  calls: KiroCall[];
  violation?: string;
  authError?: 'expired' | 'invalid';
  wslError?: boolean; // wsl.exe itself failed (VM, distro): kiro never ran
  error?: string;
};

// wsl.exe prints its own errors in UTF-16LE (on stdout, usually with exit code -1 = 4294967295).
export function wslText(buf: Buffer): string {
  const text = buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
  return text.replace(/^﻿/, '').replace(/\0/g, '').replace(/\s+/g, ' ').trim();
}

export function wslProblem(code: number | null, msg: string): string {
  const signed = code !== null && code > 0x7fffffff ? code - 0x100000000 : code;
  if (/0x80070569|tipo de logon|logon type/i.test(msg)) {
    return 'O WSL está parado e o Windows não deixou o escritório iniciar a VM (HCS 0x80070569: tipo de logon não concedido). Abra o Ubuntu num terminal (wsl), deixe aberto e cole as credenciais de novo. Se nem no terminal abrir, é política do Windows: peça ao suporte o direito "Fazer logon como serviço" para NT VIRTUAL MACHINE\\Virtual Machines.';
  }
  if (/WSL_E_DISTRO_NOT_FOUND|no distribution|não há distribuição|distribuição.*não encontrada/i.test(msg)) {
    return `A distribuição do WSL configurada no agents.json (kiro.distro) não existe: ${msg}`;
  }
  return `O wsl.exe falhou (código ${signed})${msg ? `: ${msg}` : ''}`;
}

// While an AWS session is open, keep the WSL VM from stopping when idle (the office may not be able to start it).
export function holdWsl(distro: string): () => void {
  if (!/^[\w.-]+$/.test(distro)) return () => {};
  const child = spawn('wsl.exe', ['-d', distro, '-e', 'bash', '-c', 'echo $$; exec sleep 43200'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let pid = '';
  child.stdout.on('data', (d: Buffer) => { pid ||= /\d+/.exec(d.toString('utf8'))?.[0] ?? ''; });
  child.on('error', () => {});
  return () => {
    child.kill();
    if (pid) spawn('wsl.exe', ['-d', distro, '-e', 'kill', pid], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  };
}

const TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT = 4000;

// Read operations by name. kiro itself only auto-allows get/describe/list/ls/search/batch-get; the rest of this list
// is denied by kiro without ending the session here.
const READ_OPS = /^(get|describe|list|ls|search|batch-get|lookup|query|scan|head|filter)(-|$)/;
// Reads that hand out secrets or credentials. kiro's deniedServices covers whole services (secretsmanager, ssm, sso,
// sso-oidc, cognito-identity); these also catch single operations in services that stay allowed.
const SECRET_CALLS = /^(secretsmanager \S+|ssm get-parameters?(-by-path|-history)?|sts get-(session|federation)-token|ecr(-public)? get-authorization-token|codeartifact get-authorization-token|redshift get-cluster-credentials\S*|redshift-serverless get-credentials|sso(-oidc)? \S+|cognito-identity get-(credentials-for-identity|open-id-token\S*)|ec2 get-password-data|lightsail get-(instance-access-details|relational-database-master-user-password)|eks get-token)$/;

const EXPIRED = /ExpiredToken|RequestExpired|security token included in the request is expired/i;
const INVALID = /InvalidClientTokenId|UnrecognizedClientException|AuthFailure|InvalidToken\b|security token included in the request is invalid/i;

const kebab = (s: string) => s.replace(/_/g, '-').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/^-+/, '');

// A plain CLI name (service or operation): letters, digits and single dashes, nothing that could carry a flag.
const CLI_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SKELETON_VALUES = new Set(['', 'true', 'input', 'output', 'yaml-input']);
const paramKey = (k: string) => k.trim().replace(/^-+/, '').toLowerCase();

// Calls the AWS CLI answers by itself without calling AWS:
// - help pages: "aws help", "aws <service> help", "aws <service> <op> help", with help as the operation itself
//   (or as the only parameter, empty) and no other parameter;
// - --generate-cli-skeleton (input/output/yaml-input) as a real parameter name, never as the value of another one.
function localOnly(service: string, operation: string, params: Record<string, unknown>): boolean {
  const svc = kebab(service);
  const op = kebab(operation);
  const entries = Object.entries(params);
  const plain = (v: unknown) => v === '' || v === true || v === null || v === undefined || String(v).trim().toLowerCase() === 'true';
  if (svc === 'help' && (op === '' || op === 'help') && !entries.length) return true;
  if (!CLI_NAME.test(svc)) return false;
  if (op === 'help' && !entries.length) return true;
  const sub = /^([a-z0-9]+(?:-[a-z0-9]+)*) help$/.exec(op);
  if (sub && !entries.length) return true;
  if (!CLI_NAME.test(op)) return false;
  if (entries.length === 1 && paramKey(entries[0][0]) === 'help' && plain(entries[0][1])) return true;
  const skeleton = entries.filter(([k]) => paramKey(k) === 'generate-cli-skeleton');
  if (skeleton.length === 1) {
    const v = skeleton[0][1];
    return plain(v) || (typeof v === 'string' && SKELETON_VALUES.has(v.trim().toLowerCase()));
  }
  return false;
}

// Why a kiro tool call is forbidden, or undefined when it is a plain read (or never leaves the machine).
export function forbiddenCall(tool: string, service: string, operation: string, params: Record<string, unknown> = {}): string | undefined {
  if (tool !== 'use_aws') return `ferramenta ${tool || 'desconhecida'} fora do perfil`;
  const call = `${kebab(service)} ${kebab(operation)}`;
  if (SECRET_CALLS.test(call)) return `${call} lê segredo ou credencial`;
  if (localOnly(service, operation, params)) return undefined;
  if (!READ_OPS.test(kebab(operation))) return `${call} não é leitura`;
  return undefined;
}

function kiroScript(profile: string): string {
  const script = `cd "$HOME" && unset AWS_PROFILE AWS_DEFAULT_PROFILE && echo "OFFICE_PID=$$" >&2 && PATH="$HOME/.local/bin:$PATH" exec kiro-cli chat --no-interactive --agent ${profile} --output-format stream-json --wrap never "$OFFICE_KIRO_Q"`;
  if (/--trust|\s-a(\s|$)/.test(script)) throw new Error('kiro must never run with trusted tools');
  return script;
}

// stopOnViolation=false only for scripts/kiro-selftest.ts (fake credentials), to see kiro's own lock at work.
export function runKiro(question: string, creds: AwsCreds, cfg: KiroConfig, signal?: AbortSignal, stopOnViolation = true): Promise<KiroResult> {
  if (!/^[\w-]+$/.test(cfg.profile) || !/^[\w.-]+$/.test(cfg.distro)) return Promise.resolve({ text: '', calls: [], error: 'kiro config inválida' });
  // Credentials and the question go only into this child's environment; WSLENV forwards exactly these names.
  const extra: Record<string, string> = {
    AWS_ACCESS_KEY_ID: creds.accessKeyId,
    AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
    AWS_SESSION_TOKEN: creds.sessionToken,
    AWS_REGION: cfg.region,
    AWS_CONFIG_FILE: '/dev/null',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    AWS_PAGER: '',
    OFFICE_KIRO_Q: question,
  };
  const env = { ...process.env, ...extra, WSLENV: Object.keys(extra).map((k) => `${k}/u`).join(':') };

  return new Promise((resolve) => {
    const calls = new Map<string, KiroCall>();
    const result: KiroResult = { text: '', calls: [] };
    let chunks = '';
    let buf = '';
    let errTail = '';
    let outTail = ''; // stdout lines that are not JSON
    let runError = ''; // kiro reports its own failures as a runError event on stdout, with an empty stderr
    let rawHead = Buffer.alloc(0); // first bytes of stdout and stderr, to read wsl.exe's own error
    const keepHead = (d: Buffer) => { if (rawHead.length < 4096) rawHead = Buffer.concat([rawHead, d]).subarray(0, 4096); };
    const utf8 = new StringDecoder('utf8');
    let pid = '';
    let stopped = false;

    const child = spawn('wsl.exe', ['-d', cfg.distro, '-e', 'bash', '-c', kiroScript(cfg.profile)], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const stop = (why: string) => {
      if (stopped) return;
      stopped = true;
      result.error ??= why;
      child.kill();
      // Killing wsl.exe may leave the Linux process running; kill it by pid too.
      if (/^\d+$/.test(pid)) spawn('wsl.exe', ['-d', cfg.distro, '-e', 'kill', '-KILL', pid], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    };
    const timer = setTimeout(() => stop('kiro passou de 5 minutos'), TIMEOUT_MS);
    const onAbort = () => stop('sessão AWS encerrada');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const onUpdate = (u: Record<string, any>) => {
      const kind = u.sessionUpdate;
      if (kind === 'agent_message_chunk' && typeof u.content?.text === 'string') {
        chunks += u.content.text;
        return;
      }
      if (kind !== 'tool_call' && kind !== 'tool_call_update') return;
      const id = String(u.toolCallId ?? calls.size);
      const raw = u.rawInput ?? {};
      const known = calls.get(id);
      const tool = String(u._meta?.kiro?.toolName ?? (raw.service_name ? 'use_aws' : known?.tool ?? u.title ?? ''));
      const call = known ?? { id, tool, service: '', operation: '', status: 'pending' };
      call.tool = tool;
      if (raw.service_name) call.service = kebab(String(raw.service_name));
      if (raw.operation_name) call.operation = kebab(String(raw.operation_name));
      if (raw.parameters && typeof raw.parameters === 'object') call.params = raw.parameters as Record<string, unknown>;
      calls.set(id, call);
      const bad = call.service || call.operation || tool !== 'use_aws' ? forbiddenCall(tool, call.service, call.operation, call.params) : undefined;
      if (bad && !result.violation) {
        result.violation = bad;
        if (stopOnViolation) {
          stop(`kiro tentou uma operação proibida: ${bad}`);
          return;
        }
      }
      if (kind === 'tool_call_update') {
        call.status = String(u.status ?? call.status);
        const json = u.rawOutput?.items?.[0]?.Json;
        const text = json ? `${json.stdout ?? ''}\n${json.stderr ?? ''}` : JSON.stringify(u.content ?? '');
        if (EXPIRED.test(text)) result.authError = 'expired';
        else if (INVALID.test(text)) result.authError ??= 'invalid';
        const out = json ? String(json.stdout || json.stderr || '').trim() : text;
        if (out) call.output = redact(out).slice(0, MAX_OUTPUT);
      }
    };

    child.stdout.on('data', (data: Buffer) => {
      keepHead(data);
      buf += utf8.write(data);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || stopped) continue;
        let msg: Record<string, any>;
        try { msg = JSON.parse(line); } catch { outTail = (outTail + line + ' ').slice(-1000); continue; }
        if (msg.type === 'sessionUpdate' && msg.data?.update) onUpdate(msg.data.update);
        else if (msg.type === 'runFinished' && typeof msg.data?.finalText === 'string') result.text = msg.data.finalText;
        else if (msg.type === 'runError' && typeof msg.data?.message === 'string') runError = redact(msg.data.message).slice(0, 1000);
      }
    });
    child.stderr.on('data', (raw: Buffer) => {
      if (raw.includes(0)) keepHead(raw);
      const data = raw.toString('utf8');
      const m = /OFFICE_PID=(\d+)/.exec(data);
      if (m) pid = m[1];
      errTail = (errTail + data.replace(/OFFICE_PID=\d+\s*/, '')).slice(-1500);
    });
    child.on('error', (err) => {
      result.wslError = true;
      stop(`não consegui iniciar o wsl.exe: ${err.message}`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!stopped && code !== 0) {
        // Our script prints OFFICE_PID before kiro starts: without it, wsl.exe failed before running anything.
        if (!pid) {
          result.wslError = true;
          result.error = wslProblem(code, wslText(rawHead) || errTail.trim());
        } else {
          const detail = [runError, errTail.trim(), outTail.trim()].filter(Boolean).join(' | ');
          result.error = `kiro saiu com código ${code}${detail ? `: ${detail}` : ''}`;
        }
      }
      result.text = redact(result.text || chunks);
      if (result.error) result.error = redact(result.error);
      result.calls = [...calls.values()];
      resolve(result);
    });
  });
}
