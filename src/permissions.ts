import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CanUseTool, HookCallbackMatcher, HookEvent, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { AgentConfig } from './registry.js';
import { bus, describeTool } from './events.js';
import { grantedDirs, tooBroad } from './writeGrants.js';

export type Verdict = 'allow' | 'ask' | 'deny';
// strict: an "ask" that keeps asking even when the case is in auto mode (production, destructive, outside the folder...).
// fullOk: a strict "ask" that the case's "Auto total" level may approve (only for agents with allowFullAuto; never set
// for destructive, protected, production, outside-folder or script-running actions).
// grantDir: for a file write that asks, the folder the card may offer to allow for good (see writeGrants.ts).
// granted: allowed because the file is inside a folder the user allowed for this agent.
export type Decision = { verdict: Verdict; reason: string; strict?: boolean; fullOk?: boolean; grantDir?: string; granted?: boolean };

// Optional rules for your own environment in src/policy.local.ts (not in git; see policy.local.example.ts).
// It sees each shell command after the deny and secret checks and decides it, usually by calling base(cmd).
export type ShellPolicy = (agent: AgentConfig, cmd: string, base: (cmd: string) => Decision) => Decision;
const LOCAL_POLICY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'policy.local.ts');
const localPolicy: ShellPolicy | undefined = existsSync(LOCAL_POLICY) ? (await import(pathToFileURL(LOCAL_POLICY).href)).shellPolicy : undefined;

// sessionOption: the card also offers "allow all in this session" (query_kiro); always is that choice, for this case only.
// caseId: the case the turn belongs to (shown on the card; "Parar" denies only that case's approvals).
// autoOk: the case's auto mode may approve it without asking (never set for strict decisions).
// fullOk: only the case's "Auto total" level may approve it without asking.
export type ApprovalRequest = { agent: string; tool: string; summary: string; reason: string; sessionOption?: boolean; caseId?: string; autoOk?: boolean; fullOk?: boolean; grantDir?: string; direct?: boolean };
export type ApprovalAnswer = { allow: boolean; message?: string; always?: boolean };
export type Approver = (req: ApprovalRequest) => Promise<ApprovalAnswer>;

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'WebSearch', 'WebFetch', 'ToolSearch', 'Agent', 'Task', 'TaskOutput', 'AskUserQuestion', 'Skill']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const SECRET_FILES = /(^|[\\/])(secrets\.env|\.env(\.[\w-]+)?|\.credentials\.json|id_rsa[\w.]*|.*\.pem|.*\.key)$/i;

// Shell commands that always need approval, whatever the agent's mode.
const DESTRUCTIVE: [RegExp, string][] = [
  [/\b(rm|rmdir|del|erase|rd)\b|Remove-Item|Clear-Content|Format-Volume/i, 'deletes files'],
  [/-X\s*(POST|PUT|DELETE|PATCH)\b|--request\s+(POST|PUT|DELETE|PATCH)\b|-Method\s+(Put|Delete|Patch|Post)\b/i, 'HTTP write'],
  [/\b(systemctl|service)\s+(start|stop|restart|reload|enable|disable)|Restart-Service|Stop-Service|Start-Service|Restart-Computer|shutdown\b/i, 'starts/stops services'],
  [/\b(ssh|scp|sftp|rsync)\b/i, 'remote host access'],
  [/\baws\s+[\w-]+\s+(?!(describe|list|get|lookup|search|scan|query|batch-get)[\w-]*)[\w-]+/i, 'AWS CLI call that is not describe/list/get'],
  [/\bgit\s+(push|reset\s+--hard|clean|checkout\s+--)\b/i, 'destructive git'],
  [/Set-ItemProperty|New-ItemProperty|reg\s+(add|delete)|setx\b|\[Environment\]::SetEnvironmentVariable/i, 'changes registry/environment'],
];

// Shell commands that only read, safe to run in any mode.
// The office's own security settings: changing them always asks, even in auto mode.
const PROTECTED_FILES = /(^|[\\/])(permissions|policy\.local|redact|server)\.ts\b|(^|[\\/])agents(\.example)?\.json\b|[\\/]\.claude[\\/]settings(\.local)?\.json\b/i;
// Shell commands that write files; for a read-only agent they keep asking in auto mode.
// (Redirects to nul/$null//dev/null or 2>&1 do not count.)
const SHELL_WRITE = /(^|[^\d>])>{1,2}(?!\s*(&|\$null\b|\/dev\/null\b|nul\b))|\b(Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Rename-Item|tee|cp|mv|copy|move|ren|mkdir|md|touch|sed\s+-i)\b/i;

// Stricter variant for ask-local agents (denied, not asked): commands only count in command position, so reading
// "report.md" is not taken for the md (mkdir) alias.
const SHELL_WRITE_CMD = /(^|[^\d>])>{1,2}(?!\s*(&|\$null\b|\/dev\/null\b|nul\b))|(?:^|[\s;&|(){}`"'])(Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Rename-Item|Tee-Object|tee|cp|mv|copy|move|ren|rename|mkdir|md|ni|sc|ac|touch|xcopy|robocopy|mklink|fsutil|Expand-Archive|Compress-Archive)(?=$|[\s;&|)}"'])|\bsed\s+-i\b|-OutFile\b|\bcurl\b[^|;&]*\s-[oO]\b|\[(System\.)?IO\.File\]::(Write|Append|Create|Copy|Move)/i;

// "Auto total" guard: shell commands that run code (script files, encoded or nested shells, iex, Start-Process,
// Add-Type, the call operator, dot-sourcing, downloads piped on) or move the working directory never get fullOk.
// Heuristic, matched against the command plus any decoded -EncodedCommand payload; false positives only mean a card.
const CMD_POS = String.raw`(?:^|[\s;&|(){}` + '`' + String.raw`"'])`;
const EXEC_GUARD = new RegExp(
  [
    String.raw`\.(ps1|psm1|psd1|bat|cmd|vbs|vbe|wsf|hta|jse?|pyw?|exe|msi|dll|scr|lnk|jar|sh)\b`,
    String.raw`\s-file\b`,
    String.raw`\s-e(?:c|nc|ncodedcommand)?\s+["']?[A-Za-z0-9+/=]{8,}`,
    String.raw`\b(?:Invoke-Expression|Start-Process|Add-Type|Invoke-Command|Invoke-Item|Start-Job|Start-ThreadJob|Invoke-WmiMethod|Invoke-CimMethod|Register-ScheduledTask|Register-ScheduledJob|New-ScheduledTask|Set-Alias|New-Alias|Set-Location|Push-Location|Start-BitsTransfer)\b`,
    CMD_POS + String.raw`(?:iex|saps|start|ii|icm|sal|nal|cd|chdir|sl|pushd)(?=$|[\s;&|)}"'])`,
    String.raw`\b(?:powershell|pwsh|cmd|wscript|cscript|mshta|rundll32|regsvr32|certutil|bitsadmin|schtasks|wmic|msbuild|installutil|forfiles)(?:\.exe)?\b`,
    String.raw`\[(?:System\.)?(?:Reflection|Diagnostics\.Process|Runtime\.InteropServices|Management\.Automation|Activator|scriptblock)`,
    String.raw`New-Object\s+-ComObject`,
    String.raw`(?<!&)&(?!&)\s*\S`,
    String.raw`(?:^|[;&|(])\s*\.\s+\S`,
    String.raw`\b(?:DownloadString|DownloadFile|DownloadData|Net\.WebClient)\b`,
    String.raw`\b(?:Invoke-WebRequest|iwr|Invoke-RestMethod|irm|curl|wget)\b[^\n]*(?:\||;|&&|\$\()`,
  ].join('|'),
  'i',
);
// A shell write whose target cannot be proven inside the agent folder: absolute, UNC, drive, home, parent or
// variable-based paths. Such writes stay denied for ask-local agents and never get fullOk.
const PATH_ESCAPE = /(?:^|[\s"'=(,;|])(?:[A-Za-z]:|[\\/]|~|\.\.)|\$env:|\$home\b|\$pshome\b|\$profile\b|\$pwd\b|\$\(|%\w+%|\[Environment\]|\bGet-Location\b/i;

const READONLY_SHELL =/^\s*(ls|dir|pwd|cat|type|head|tail|wc|grep|rg|find|echo|which|where|Get-[\w]+|Select-String|Test-Path|Resolve-Path|git\s+(status|log|diff|show|branch)|aws\s+[\w-]+\s+(describe|list|get)-[\w-]+|python\s+--version|node\s+--version)\b/i;
const SECRET_PRINT = /(echo|Write-(Host|Output)|\$env:|printenv|env\b|Get-ChildItem\s+env:).*?(KEY|TOKEN|SECRET|PASSWORD)/i;

// The command plus any PowerShell -EncodedCommand payload, so deny rules also see what it would really run.
function withDecoded(cmd: string): string {
  const encoded = [...cmd.matchAll(/-e(?:c|nc|ncodedcommand)?\s+["']?([A-Za-z0-9+/=]{8,})/gi)];
  return [cmd, ...encoded.map((m) => Buffer.from(m[1], 'base64').toString('utf16le'))].join('\n');
}

function shellCommand(input: Record<string, unknown>): string {
  return String(input.command ?? '');
}

const lstatOrNull = (p: string) => { try { return lstatSync(p); } catch { return null; } };

// True only if writing `file` really lands inside `cwd`: `..`, case and 8.3 short names are resolved, symlinks and
// junctions are followed (realpath of the deepest part that exists), dangling links, hard-linked files and
// \\?\ or \\.\ device paths are refused.
// Real path of p: realpath of the deepest part that exists (follows links), plus the parts not created yet.
// Throws on a dangling link. `existed` says whether p itself exists.
function realResolve(p: string): { real: string; existed: boolean } {
  let existing = path.resolve(p);
  const rest: string[] = [];
  while (!lstatOrNull(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error('no existing ancestor');
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return { real: path.join(realpathSync.native(existing), ...rest), existed: rest.length === 0 };
}

export function insideFolder(cwd: string, file: unknown): boolean {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0') || /^[\\/]{2}[?.][\\/]/.test(file)) return false;
  try {
    const root = realResolve(cwd).real; // the folder may not exist yet (e.g. securityHub\coleta)
    const { real, existed } = realResolve(path.resolve(cwd, file));
    if (existed) {
      const st = statSync(real);
      if (st.isFile() && st.nlink > 1) return false; // a hard link may be the same file as one outside
    }
    const rel = path.relative(root, real);
    return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

// An autoWrite folder only counts if no link sits between the agent folder and it: otherwise "coleta" could be a
// junction to a folder that must keep asking (e.g. the final report in securityHub).
function plainSubfolder(cwd: string, dir: string): boolean {
  try {
    const expected = path.join(realResolve(cwd).real, path.relative(cwd, dir));
    return path.relative(expected, realResolve(dir).real) === '';
  } catch {
    return false;
  }
}

// True if target is exactly `allowed` (a file of the agent folder): same real path, with no link on the way and the
// file itself not a link. "tarefas.md.bak", "tarefas2.md" or a junction in between do not match.
function sameFile(cwd: string, allowed: string, target: string): boolean {
  try {
    const expected = path.join(realResolve(cwd).real, path.relative(cwd, allowed));
    return path.relative(expected, realResolve(target).real) === '';
  } catch {
    return false;
  }
}

// allow, if the file is inside a folder the user allowed this agent to write in (never an office security file).
function grantedWrite(agent: AgentConfig, file: unknown): Decision | undefined {
  if (typeof file !== 'string' || PROTECTED_FILES.test(file)) return undefined;
  const target = path.resolve(agent.cwd, file);
  const dir = grantedDirs(agent.id).find((d) => insideFolder(d, target));
  return dir ? { verdict: 'allow', reason: `write inside ${dir} (folder you allowed)`, granted: true } : undefined;
}

// The folder a write approval card offers to allow for good: the file's own folder, never a root or a security file.
function grantOffer(agent: AgentConfig, file: unknown): string | undefined {
  if (typeof file !== 'string' || PROTECTED_FILES.test(file)) return undefined;
  try {
    const dir = realResolve(path.dirname(path.resolve(agent.cwd, file))).real;
    return tooBroad(dir) ? undefined : dir;
  } catch {
    return undefined;
  }
}

export function classify(agent: AgentConfig, tool: string, input: Record<string, unknown>): Decision {
  const file = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof file === 'string' && SECRET_FILES.test(file)) return { verdict: 'deny', reason: 'secret file' };

  if (READ_TOOLS.has(tool)) return { verdict: 'allow', reason: 'read-only tool' };

  if (WRITE_TOOLS.has(tool)) {
    if (agent.mode === 'readonly') return { verdict: 'deny', reason: `${agent.id} is read-only (mode in agents.json)` };
    const inside = insideFolder(agent.cwd, file);
    // ask-local: only inside its own folder, and every write asks (also in the case's auto mode), except inside the
    // agent's autoWrite subfolders. Relative paths are taken from the agent folder, as the tool itself does.
    if (agent.mode === 'ask-local') {
      if (!inside) return { verdict: 'deny', reason: `${agent.id} may only write inside its own folder (${agent.folder}); this path is outside it or goes through a link` };
      const target = path.resolve(agent.cwd, String(file));
      // writeOnly: when set, these files are the only ones it may write (each write asks).
      if (agent.writeOnly.length) {
        if (agent.writeOnly.some((f) => sameFile(agent.cwd, f, target))) return { verdict: 'ask', reason: `write to ${path.relative(agent.cwd, target)} (writeOnly in agents.json, always asks)`, strict: true };
        return { verdict: 'deny', reason: `${agent.id} may only write ${agent.writeOnly.map((f) => path.relative(agent.cwd, f)).join(', ')} in its folder` };
      }
      const granted = grantedWrite(agent, file);
      if (granted) return granted;
      const auto = agent.autoWrite.find((dir) => plainSubfolder(agent.cwd, dir) && insideFolder(dir, target));
      if (auto) return { verdict: 'allow', reason: `write inside ${path.relative(agent.cwd, auto)} (autoWrite in agents.json)` };
      // Auto total may approve it for allowFullAuto agents, but never a protected office file.
      return { verdict: 'ask', reason: `file write inside ${agent.folder} (always asks)`, strict: true, fullOk: agent.allowFullAuto && !PROTECTED_FILES.test(String(file)), grantDir: grantOffer(agent, file) };
    }
    if (typeof file === 'string' && PROTECTED_FILES.test(file)) return { verdict: 'ask', reason: 'changes the office security settings', strict: true };
    if (agent.mode === 'auto-local' && inside) return { verdict: 'allow', reason: 'edit inside own folder' };
    const granted = grantedWrite(agent, file);
    if (granted) return granted;
    const grantDir = grantOffer(agent, file);
    return inside ? { verdict: 'ask', reason: 'file write', strict: false, grantDir } : { verdict: 'ask', reason: 'file write outside the agent folder', strict: true, grantDir };
  }

  if (SHELL_TOOLS.has(tool)) {
    const cmd = shellCommand(input);
    for (const d of agent.deny) if (new RegExp(d.pattern, 'i').test(withDecoded(cmd))) return { verdict: 'deny', reason: d.reason };
    if (SECRET_PRINT.test(cmd)) return { verdict: 'deny', reason: 'would print a secret' };
    // A shell command's target path cannot be checked, so an ask-local agent writes only through Write/Edit, unless it
    // has allowFullAuto: then a shell write whose paths all look relative (no drive, UNC, home, "..", variables) asks.
    const decoded = withDecoded(cmd);
    const shellWrite = SHELL_WRITE_CMD.test(decoded);
    if (agent.mode === 'ask-local' && shellWrite && (!agent.allowFullAuto || PATH_ESCAPE.test(decoded))) {
      return { verdict: 'deny', reason: `${agent.id} writes files only with the Write/Edit tools (checked against its folder ${agent.folder}), not from the shell` };
    }
    const d = localPolicy ? localPolicy(agent, cmd, (c) => classifyShell(agent, c)) : classifyShell(agent, cmd);
    if (d.verdict !== 'ask') return d;
    // fullOk (set only by the generic "shell command" ask, or a local rule that says so) also needs the agent's
    // opt-in, no code execution, and for writes no path that could leave the folder.
    const fullOk = d.fullOk === true && agent.allowFullAuto && !EXEC_GUARD.test(decoded) && !(shellWrite && PATH_ESCAPE.test(decoded));
    // ask-local: any other shell that asks (python, scripts...) keeps asking in auto mode too.
    // A local rule that asks without saying otherwise is treated as strict.
    return agent.mode === 'ask-local' || d.strict === undefined ? { ...d, strict: true, fullOk } : { ...d, fullOk };
  }

  // query_kiro asks for its own approval (one query or the whole AWS session) inside the tool.
  if (tool === 'mcp__kiro__query_kiro') return { verdict: 'allow', reason: 'query_kiro asks inside the tool' };

  if (tool.startsWith('mcp__')) {
    const name = tool.split('__').pop() ?? tool;
    if (/^(get|list|search|fetch|query|read|find|describe)|-(get|list|search|fetch|query|read)/i.test(name)) return { verdict: 'allow', reason: 'read-only MCP tool' };
    return { verdict: 'ask', reason: 'MCP tool that may write', strict: true };
  }

  return { verdict: 'ask', reason: 'unknown tool', strict: true };
}

// The built-in shell rules: alwaysAsk, destructive commands, then single read-only commands.
function classifyShell(agent: AgentConfig, cmd: string): Decision {
  for (const pat of agent.alwaysAsk) if (new RegExp(pat, 'i').test(cmd)) return { verdict: 'ask', reason: `matches ${agent.id} alwaysAsk /${pat}/`, strict: true };
  for (const [re, why] of DESTRUCTIVE) if (re.test(cmd)) return { verdict: 'ask', reason: why, strict: true };
  if (PROTECTED_FILES.test(cmd)) return { verdict: 'ask', reason: 'touches the office security settings', strict: true };
  // A single command (no chaining/redirects) that only reads.
  if (READONLY_SHELL.test(cmd) && !/[;&|>]|`|\$\(/.test(cmd.replace(/\|\s*(Select-Object|Select-String|Sort-Object|Format-\w+|head|tail|grep|wc|findstr)\b/gi, ''))) {
    return { verdict: 'allow', reason: 'read-only shell' };
  }
  if (agent.mode === 'readonly' && SHELL_WRITE.test(cmd)) return { verdict: 'ask', reason: 'shell command that may write files (read-only agent)', strict: true };
  return { verdict: 'ask', reason: 'shell command', strict: false, fullOk: true };
}

// The PreToolUse hook runs before permission rules from settings files, so allow-lists in an agent's
// .claude/settings.local.json cannot skip these checks. It waits for the approver when the verdict is "ask".
export function permissionOptions(agent: AgentConfig, approver: Approver, caseId?: string): {
  hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  canUseTool: CanUseTool;
} {
  const decide = async (tool: string, input: Record<string, unknown>): Promise<{ allow: boolean; message: string }> => {
    const d = classify(agent, tool, input);
    if (d.verdict === 'allow') return { allow: true, message: d.reason };
    if (d.verdict === 'deny') return { allow: false, message: `Blocked by office policy: ${d.reason}.` };
    bus.publish(agent.id, { type: 'status', status: 'waiting_approval', detail: `${tool}: ${d.reason}` }, caseId);
    const answer = await approver({ agent: agent.id, tool, summary: describeTool(tool, input), reason: d.reason, autoOk: d.strict === false, fullOk: d.strict !== false && d.fullOk === true, grantDir: d.grantDir });
    bus.publish(agent.id, { type: 'status', status: answer.allow ? 'using_tool' : 'thinking', detail: answer.allow ? `${tool} approved` : `${tool} denied` }, caseId);
    return answer.allow
      ? { allow: true, message: 'Approved by the user in the office.' }
      : { allow: false, message: `Denied by the user${answer.message ? `: ${answer.message}` : '.'} Do not retry; report back.` };
  };

  const hook: HookCallbackMatcher = {
    timeout: 3600,
    hooks: [
      async (input) => {
        if (input.hook_event_name !== 'PreToolUse') return {};
        const r = await decide(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: r.allow ? 'allow' : 'deny',
            permissionDecisionReason: r.message,
          },
        };
      },
    ],
  };

  // Fallback for prompts the hook did not settle (e.g. paths outside the working directory).
  const canUseTool: CanUseTool = async (tool, input): Promise<PermissionResult> => {
    const d = classify(agent, tool, input);
    if (d.verdict === 'deny') return { behavior: 'deny', message: `Blocked by office policy: ${d.reason}.` };
    if (d.granted) return { behavior: 'allow', updatedInput: input };
    const answer = await approver({ agent: agent.id, tool, summary: describeTool(tool, input), reason: d.reason === 'read-only tool' ? 'outside the agent folder' : d.reason });
    return answer.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: answer.message || 'Denied by the user.' };
  };

  return { hooks: { PreToolUse: [hook] }, canUseTool };
}
