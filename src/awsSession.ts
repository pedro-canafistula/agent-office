import { EventEmitter } from 'node:events';
import type { AwsCreds } from './kiro.js';

// The pasted AWS credentials live only here, in memory: never on the event bus, in the case log, in history or on
// disk. One role at a time. They are dropped when the session expires, on ExpiredToken, on "Encerrar" and on restart.

export type AwsIdentity = { account: string; arn: string; role: string; permissionSet?: string; readOnly: boolean | null };
export type AwsSessionView = {
  active: boolean;
  verifying: boolean;
  since?: string;
  expiresAt?: string;
  expiryKnown: boolean;
  identity?: AwsIdentity;
  allowAllCases: string[]; // cases where "Permitir todas nesta sessão" was chosen
  error?: string;
};
export type AwsHandle = { gen: number; creds: AwsCreds; signal: AbortSignal; identity?: AwsIdentity };

// The portal does not say when the credentials expire, so without a duration the session ends on ExpiredToken,
// or after the longest session IAM Identity Center allows.
const MAX_SESSION_MS = 12 * 60 * 60 * 1000;

const NAMES: Record<string, keyof AwsCreds> = {
  AWS_ACCESS_KEY_ID: 'accessKeyId',
  AWS_SECRET_ACCESS_KEY: 'secretAccessKey',
  AWS_SESSION_TOKEN: 'sessionToken',
  AWS_REGION: 'region',
  AWS_DEFAULT_REGION: 'region',
};

// Accepts the portal's bash block (export X="..."), and also cmd (set X=...) and PowerShell ($Env:X="...").
// Works with one assignment per line or all on one line, CRLF, extra or non-breaking spaces, typographic quotes and
// invisible characters that web pages add when copying.
const ASSIGN = /(?:^|[\s;&])(?:export\s+|set\s+|\$env:)?(AWS_[A-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;&"']+))/gi;

export function parseExports(text: string): { creds: AwsCreds } | { error: string } {
  const clean = text
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/[“”„«»]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[  -  　]/g, ' ');
  const found: Partial<AwsCreds> = {};
  for (const m of clean.matchAll(ASSIGN)) {
    const key = NAMES[m[1].toUpperCase()];
    if (key) found[key] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  const { accessKeyId, secretAccessKey, sessionToken, region } = found;
  if (accessKeyId && /^AKIA/.test(accessKeyId)) return { error: 'Recusado: chave AKIA é permanente. Use só a credencial temporária (ASIA) do access portal.' };
  if (!accessKeyId || !secretAccessKey || !sessionToken) return { error: 'Faltou AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY ou AWS_SESSION_TOKEN. Cole o bloco inteiro da aba Linux/macOS do access portal.' };
  if (!/^ASIA[0-9A-Z]{16}$/.test(accessKeyId)) return { error: 'Recusado: a access key precisa ser temporária (começa com ASIA).' };
  if (!/^[A-Za-z0-9/+=]{40}$/.test(secretAccessKey)) return { error: 'A secret access key não tem o formato esperado (40 caracteres).' };
  if (!/^[A-Za-z0-9/+=]{100,}$/.test(sessionToken)) return { error: 'O session token não tem o formato esperado.' };
  if (region !== undefined && !/^[a-z]{2}(-gov)?-[a-z]+-\d$/.test(region)) return { error: 'AWS_REGION inválida.' };
  return { creds: { accessKeyId, secretAccessKey, sessionToken, region } };
}

// arn:aws:sts::<account>:assumed-role/AWSReservedSSO_<PermissionSet>_<hex>/<user>
export function parseArn(arn: string): AwsIdentity {
  const m = /^arn:aws[\w-]*:sts::(\d{12}):assumed-role\/([^/]+)\//.exec(arn);
  const role = m?.[2] ?? arn;
  const permissionSet = /^AWSReservedSSO_(.+)_[0-9a-f]{16}$/.exec(role)?.[1];
  const name = permissionSet ?? role;
  const readOnly = /ReadOnly|ViewOnly|SecurityAudit|Audit/i.test(name) ? true : /Admin|PowerUser|FullAccess|Write/i.test(name) ? false : null;
  return { account: m?.[1] ?? '?', arn, role, permissionSet, readOnly };
}

class AwsSession extends EventEmitter {
  private creds?: AwsCreds;
  private gen = 0;
  private since?: Date;
  private expiresAt?: Date;
  private expiryKnown = false;
  private timer?: NodeJS.Timeout;
  private abort?: AbortController;
  private identity?: AwsIdentity;
  private verifying = false;
  // "Allow all queries" is per case: approving it in one case does not free the queries of another.
  private allowAll = new Set<string>();
  private error?: string;

  start(creds: AwsCreds, hours?: number): number {
    if (this.creds) this.end('substituída por novas credenciais');
    this.creds = creds;
    this.gen++;
    this.since = new Date();
    this.expiryKnown = typeof hours === 'number' && hours > 0;
    const ms = this.expiryKnown ? Math.min(hours! * 3600_000, MAX_SESSION_MS) : MAX_SESSION_MS;
    this.expiresAt = new Date(this.since.getTime() + ms);
    this.timer = setTimeout(() => this.end('a sessão expirou'), ms);
    this.abort = new AbortController();
    this.identity = undefined;
    this.verifying = true;
    this.allowAll.clear();
    this.error = undefined;
    this.emit('change');
    return this.gen;
  }

  // panelError: also keep the reason on the panel (e.g. WSL could not start), so the user sees why it ended.
  end(reason: string, panelError?: string): void {
    if (!this.creds) return;
    this.creds = undefined;
    this.error = panelError;
    clearTimeout(this.timer);
    this.abort?.abort();
    this.abort = undefined;
    this.identity = undefined;
    this.verifying = false;
    this.allowAll.clear();
    this.emit('change');
    this.emit('ended', reason);
  }

  // A rejected paste: nothing is kept, the panel just shows why.
  reject(error: string): void {
    if (this.creds) return;
    this.error = error;
    this.emit('change');
  }

  current(): AwsHandle | undefined {
    if (!this.creds || !this.abort) return undefined;
    return { gen: this.gen, creds: this.creds, signal: this.abort.signal, identity: this.identity };
  }

  allowsAll(gen: number, caseId: string): boolean {
    return this.isCurrent(gen) && this.allowAll.has(caseId);
  }

  isCurrent(gen: number): boolean {
    return Boolean(this.creds) && gen === this.gen;
  }

  setIdentity(gen: number, identity: AwsIdentity | undefined, error?: string): void {
    if (!this.isCurrent(gen)) return;
    this.identity = identity;
    this.verifying = false;
    this.error = error;
    this.emit('change');
  }

  allowAllFor(gen: number, caseId: string): void {
    if (!this.isCurrent(gen)) return;
    this.allowAll.add(caseId);
    this.emit('change');
  }

  view(): AwsSessionView {
    return {
      active: Boolean(this.creds),
      verifying: Boolean(this.creds) && this.verifying,
      since: this.creds ? this.since?.toISOString() : undefined,
      expiresAt: this.creds ? this.expiresAt?.toISOString() : undefined,
      expiryKnown: this.expiryKnown,
      identity: this.creds ? this.identity : undefined,
      allowAllCases: this.creds ? [...this.allowAll] : [],
      error: this.error,
    };
  }
}

export const awsSession = new AwsSession();
