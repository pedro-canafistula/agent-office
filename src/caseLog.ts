import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describeTool, preview, scrub, type OfficeEvent } from './events.js';
import { redact } from './redact.js';
import { canonicalAgentId, MANAGER_ID, OFFICE_DIR, type Registry } from './registry.js';
import type { CaseInfo } from './sessions.js';

// Each case keeps its office events in data/cases/<id>.jsonl so the chat comes back after a restart.
const CASES_DIR = path.join(OFFICE_DIR, 'data', 'cases');
// Per-step status changes are noisy and already implied by tool/text events.
const SKIP_STATUS = new Set(['thinking', 'using_tool', 'queued']);

const fileOf = (caseId: string) => path.join(CASES_DIR, `${caseId}.jsonl`);
// Final summary of a case, written only by that case's manager (save_case_summary) and read by others via read_case.
const summaryOf = (caseId: string) => path.join(CASES_DIR, `${caseId}.summary.md`);
export const SUMMARY_MAX = 4000;

export function appendEvent(caseId: string, ev: OfficeEvent): void {
  if (ev.type === 'status' && SKIP_STATUS.has(ev.status)) return;
  try {
    mkdirSync(CASES_DIR, { recursive: true });
    appendFileSync(fileOf(caseId), JSON.stringify(ev) + '\n', 'utf8');
  } catch (err) {
    console.warn(`Não consegui gravar o histórico do caso: ${err instanceof Error ? err.message : err}`);
  }
}

export function deleteLog(caseId: string): void {
  rmSync(fileOf(caseId), { force: true });
  rmSync(summaryOf(caseId), { force: true });
}

// The case id comes from the store (a UUID), never from the model, so the path stays inside data/cases.
export function writeSummary(caseId: string, text: string): void {
  mkdirSync(CASES_DIR, { recursive: true });
  const tmp = `${summaryOf(caseId)}.tmp`;
  writeFileSync(tmp, redact(text.slice(0, SUMMARY_MAX)), 'utf8');
  renameSync(tmp, summaryOf(caseId));
}

export function readSummary(caseId: string): string | undefined {
  try {
    return readFileSync(summaryOf(caseId), 'utf8');
  } catch {
    return undefined;
  }
}

// Old logs name a renamed agent by its old id: show it under the new one (the file itself is not rewritten).
function renameLegacyAgents(ev: OfficeEvent): OfficeEvent {
  const to = 'to' in ev ? canonicalAgentId(ev.to) : undefined;
  const agent = canonicalAgentId(ev.agent);
  if (agent === ev.agent && (to === undefined || to === (ev as { to: string }).to)) return ev;
  return { ...ev, agent, ...(to === undefined ? {} : { to }) } as OfficeEvent;
}

// The last `max` events of a case. Cases from before this log existed are rebuilt once from the SDK transcripts.
export function loadHistory(c: CaseInfo, reg: Registry, max: number): OfficeEvent[] {
  let events: OfficeEvent[] = [];
  const file = fileOf(c.id);
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as OfficeEvent);
      } catch {
        // skip a line cut by a crash
      }
    }
  } else if (Object.keys(c.sessions).length) {
    events = importTranscripts(c, reg);
    if (events.length) {
      mkdirSync(CASES_DIR, { recursive: true });
      writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    }
  }
  events = events.slice(-max).map(renameLegacyAgents);
  // A server that died mid-turn leaves agents "busy" forever; settle them.
  const last = new Map<string, OfficeEvent>();
  for (const ev of events) if (ev.type === 'status') last.set(ev.agent, ev);
  const ts = new Date().toISOString();
  for (const [agent, ev] of last) {
    if (ev.type === 'status' && ev.status !== 'idle') events.push({ type: 'status', status: 'idle', agent, ts });
  }
  return events;
}

const DIGEST_ENTRY_MAX = 1500;

// Read-only digest of a case for the manager's read_case tool: what the user asked, what the manager answered and
// what the specialists reported. Tool calls, approvals and status changes are left out; the most recent part is kept.
export function caseDigest(c: CaseInfo, reg: Registry, max = 6000): string {
  const delegated = new Set<string>(); // a specialist working for the manager: its own text is only intermediate steps
  const lines: string[] = [];
  for (const raw of loadHistory(c, reg, Number.MAX_SAFE_INTEGER)) {
    const ev = scrub(raw);
    let line = '';
    if (ev.type === 'handoff') delegated.add(ev.to);
    else if (ev.type === 'user') line = `Usuário → ${ev.agent === MANAGER_ID ? 'gerente' : ev.agent}: ${ev.text}${ev.images ? ` [${ev.images} imagem(ns) anexada(s)]` : ''}`;
    else if (ev.type === 'text' && (ev.agent === MANAGER_ID || !delegated.has(ev.agent))) line = `${ev.agent === MANAGER_ID ? 'Gerente' : ev.agent}: ${ev.text}`;
    else if (ev.type === 'handoff_result') {
      delegated.delete(ev.to);
      line = `${ev.to} (resultado${ev.isError ? ', com erro' : ''}): ${ev.summary}`;
    }
    line = line.trim();
    if (!line) continue;
    if (line.length > DIGEST_ENTRY_MAX) line = line.slice(0, DIGEST_ENTRY_MAX) + ' […]';
    lines.push(`[${ev.ts.slice(0, 16).replace('T', ' ')}] ${line}`);
  }
  const summary = readSummary(c.id);
  const head = `Caso "${c.title}" (id ${c.id.slice(0, 8)}), atualizado em ${c.updatedAt.slice(0, 16).replace('T', ' ')} UTC.`
    + (summary ? `\n\nResumo final gravado pelo gerente desse caso:\n${summary}\n\nMensagens:` : '');
  if (!lines.length) return `${head}\nSem mensagens salvas.`;
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0 && size + lines[i].length + 1 <= max; i--) {
    kept.unshift(lines[i]);
    size += lines[i].length + 1;
  }
  const cut = kept.length < lines.length ? `[${lines.length - kept.length} mensagens mais antigas omitidas]\n` : '';
  return `${head}\n${cut}${kept.join('\n')}`;
}

// ---------- rebuild from ~/.claude/projects ----------
type Line = { type?: string; timestamp?: string; isSidechain?: boolean; isMeta?: boolean; uuid?: string; message?: { content?: unknown } };
type Block = { type?: string; text?: string; name?: string; id?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean };

function transcriptLines(cwd: string, sessionId: string): Line[] {
  const base = process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude');
  const file = path.join(base, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  if (!existsSync(file)) return [];
  const out: Line[] = [];
  const seen = new Set<string>();
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    try {
      const l = JSON.parse(raw) as Line;
      if ((l.type !== 'user' && l.type !== 'assistant') || l.isSidechain || l.isMeta || !l.timestamp) continue;
      if (l.uuid && seen.has(l.uuid)) continue;
      if (l.uuid) seen.add(l.uuid);
      out.push(l);
    } catch {
      // ignore
    }
  }
  return out;
}

function blocks(l: Line): Block[] {
  const c = l.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? (c as Block[]) : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b && typeof b === 'object' && 'text' in b ? String(b.text) : '')).join('\n');
  return '';
}

const HANDOFF_MARK = '\n\nContext from the office manager:\n';

function importTranscripts(c: CaseInfo, reg: Registry): OfficeEvent[] {
  const events: OfficeEvent[] = [];
  const push = (agent: string, ts: string, payload: Record<string, unknown>) => events.push(scrub({ ...payload, agent, ts } as OfficeEvent));

  for (const [agent, sid] of Object.entries(c.sessions)) {
    const isManager = agent === MANAGER_ID;
    const cwd = isManager ? path.join(OFFICE_DIR, 'manager') : reg.agents.find((a) => a.id === agent)?.cwd;
    if (!cwd) continue;
    const calls = new Map<string, string>(); // tool_use id -> specialist id (manager) or tool name
    for (const l of transcriptLines(cwd, sid)) {
      const ts = l.timestamp!;
      for (const b of blocks(l)) {
        if (l.type === 'user' && b.type === 'text' && b.text?.trim()) {
          // A specialist's prompt from the manager is already shown as the manager's handoff.
          if (!isManager && b.text.includes(HANDOFF_MARK)) continue;
          if (b.text.startsWith('<')) continue; // system reminders, command wrappers
          push(agent, ts, { type: 'user', text: b.text });
        } else if (l.type === 'assistant' && b.type === 'text' && b.text?.trim()) {
          push(agent, ts, { type: 'text', text: b.text });
        } else if (b.type === 'tool_use' && b.id) {
          if (isManager && b.name?.endsWith('ask_agent')) {
            const to = canonicalAgentId(String(b.input?.agent ?? '').toUpperCase());
            calls.set(b.id, to);
            const model = b.input?.model ? String(b.input.model) : undefined;
            push(agent, ts, { type: 'handoff', to, task: String(b.input?.task ?? ''), context: String(b.input?.context ?? ''), model });
          } else {
            calls.set(b.id, b.name ?? 'tool');
            push(agent, ts, { type: 'tool', tool: b.name ?? 'tool', input: describeTool(b.name ?? '', b.input) });
          }
        } else if (b.type === 'tool_result' && b.tool_use_id && calls.has(b.tool_use_id)) {
          const text = resultText(b.content);
          if (isManager) {
            const to = calls.get(b.tool_use_id)!;
            push(agent, ts, { type: 'handoff_result', to, summary: text.replace(/^[A-Z0-9_]+ replied:\n/, ''), isError: Boolean(b.is_error) });
          } else {
            push(agent, ts, { type: 'tool_result', output: preview(text, 300), isError: Boolean(b.is_error) });
          }
        }
      }
    }
  }
  events.sort((a, b) => a.ts.localeCompare(b.ts));
  if (events.length) {
    events.unshift(scrub({ type: 'notice', text: 'Histórico recuperado das conversas salvas (aprovações e status antigos não aparecem).', agent: MANAGER_ID, ts: events[0].ts } as OfficeEvent));
  }
  return events;
}
