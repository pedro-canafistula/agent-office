import path from 'node:path';
import { query, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { bus, publishSdkMessage } from './events.js';
import { permissionOptions, type Approver } from './permissions.js';
import { MANAGER_ID, OFFICE_DIR, SPECIALIST_CONTRACT, managerSystemPrompt, type ModelAlias, type Registry } from './registry.js';
import { createOfficeMcpServer } from './askAgentTool.js';
import { createKiroMcpServer, hasKiro } from './kiroTool.js';
import { createTasksMcpServer, taskToolNames } from './tasksTool.js';
import { createJiraMcpServer, hasJira, jiraToolNames } from './jiraTool.js';
import type { SessionStore } from './sessions.js';
import { QueueError, type UsageGuard } from './usage.js';

export type TurnResult = { text: string; isError: boolean; sessionId?: string };

export type OfficeContext = {
  registry: Registry;
  approver: Approver;
  sessions: SessionStore;
  usage: UsageGuard;
};

// Longest wait for a specialist busy in another case (or for a free slot) before ask_agent gives up.
export const QUEUE_TIMEOUT_MIN = 30;
const QUEUE_TIMEOUT_MS = QUEUE_TIMEOUT_MIN * 60 * 1000;

// Running turns per case, so the user can stop one case ("Parar") without touching the others.
// The epoch also stops turns of that case that were still waiting in a queue.
const running = new Map<string, { caseId: string; abort: AbortController }>(); // "caseId agent"
const epochs = new Map<string, number>();
const epochOf = (caseId: string) => epochs.get(caseId) ?? 0;
const CANCELLED: TurnResult = { text: 'Agent stopped: cancelled by the user', isError: true };

export function cancelCase(ctx: OfficeContext, caseId: string): number {
  epochs.set(caseId, epochOf(caseId) + 1);
  ctx.usage.cancel(caseId);
  let n = 0;
  for (const r of running.values()) {
    if (r.caseId !== caseId) continue;
    r.abort.abort();
    n++;
  }
  return n;
}

// An image attached in the chat (base64, no data: prefix). Only the count is logged; the pixels go to the model only.
export type ImageInput = { mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string };

// Text only goes as a plain string; with images the turn is a single user message with image blocks before the text.
function promptInput(text: string, images?: ImageInput[]): string | AsyncIterable<SDKUserMessage> {
  if (!images?.length) return text;
  const content = [
    ...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mediaType, data: i.data } })),
    { type: 'text' as const, text },
  ];
  return (async function* () {
    yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as SDKUserMessage;
  })();
}

async function drive(caseId: string, agentId: string, prompt: string, options: Options, ctx: OfficeContext, images?: ImageInput[]): Promise<TurnResult> {
  const pub: typeof bus.publish = (a, p) => bus.publish(a, p, caseId);
  const resume = ctx.sessions.get(caseId, agentId);
  pub(agentId, { type: 'status', status: 'thinking', detail: resume ? 'resuming session' : 'new session' });
  let result: TurnResult = { text: '', isError: true };
  let started = false;
  const key = `${caseId} ${agentId}`;
  const abort = new AbortController();
  running.set(key, { caseId, abort });
  try {
    for await (const msg of query({ prompt: promptInput(prompt, images), options: { ...options, resume, abortController: abort } })) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        started = true;
        ctx.sessions.set(caseId, agentId, msg.session_id);
      }
      publishSdkMessage(agentId, msg, caseId);
      if (msg.type === 'result') {
        ctx.sessions.set(caseId, agentId, msg.session_id);
        result = {
          text: msg.subtype === 'success' ? msg.result : `Agent stopped: ${msg.subtype}`,
          isError: msg.is_error || msg.subtype !== 'success',
          sessionId: msg.session_id,
        };
      }
    }
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    if (abort.signal.aborted) {
      // handled below
    } else if (resume && !started) {
      // A saved session that no longer exists: start this agent fresh once instead of failing.
      running.delete(key);
      ctx.sessions.forget(caseId, agentId);
      pub(agentId, { type: 'notice', text: 'Não consegui retomar a sessão salva; começando uma nova.' });
      return drive(caseId, agentId, prompt, options, ctx, images);
    } else {
      pub(agentId, { type: 'status', status: 'error', detail: text });
      result = { text: `Agent failed: ${text}`, isError: true };
    }
  } finally {
    running.delete(key);
  }
  if (abort.signal.aborted) {
    pub(agentId, { type: 'notice', text: 'Parado por você.' });
    result = CANCELLED;
  }
  pub(agentId, { type: 'status', status: 'idle' });
  return result;
}

function queueFailure(err: unknown, what: string): TurnResult {
  if (err instanceof QueueError && err.why === 'timeout') {
    return { text: `${what} ficou ocupado por mais de ${QUEUE_TIMEOUT_MIN} min. Desisti de esperar; tente de novo mais tarde.`, isError: true };
  }
  if (err instanceof QueueError) return CANCELLED;
  throw err;
}

// One turn of a specialist in a case, running exactly like Claude Code opened in its folder.
// The specialist serves one case at a time: other cases wait in line (first come, first served).
// model: picked by the manager per handoff; direct chats use the agent's own model, then defaultModel.
export async function runSpecialist(
  caseId: string,
  agentId: string,
  prompt: string,
  ctx: OfficeContext,
  fromManager: boolean,
  model?: ModelAlias,
  images?: ImageInput[],
): Promise<TurnResult> {
  const agent = ctx.registry.agents.find((a) => a.id === agentId);
  if (!agent) return { text: `Unknown agent ${agentId}`, isError: true };
  const blocked = ctx.usage.blocked();
  if (blocked) return { text: blocked, isError: true };
  const pub: typeof bus.publish = (a, p) => bus.publish(a, p, caseId);
  const epoch = epochOf(caseId);
  ctx.usage.begin(caseId, agentId);
  try {
    const holder = ctx.usage.holderOf(agentId);
    if (holder) {
      const where = holder === caseId ? 'com outro pedido deste caso' : `ocupado no caso "${ctx.sessions.title(holder)}"`;
      pub(agentId, { type: 'notice', text: `Aguardando ${agentId} (${where}). Espera no máximo ${QUEUE_TIMEOUT_MIN} min.` });
    }
    let releaseAgent: () => void;
    try {
      releaseAgent = await ctx.usage.agentTurn(agentId, caseId, QUEUE_TIMEOUT_MS);
    } catch (err) {
      return queueFailure(err, agentId);
    }
    try {
      if (epoch !== epochOf(caseId)) return CANCELLED;
      if (ctx.usage.slotsFull()) {
        pub(agentId, { type: 'status', status: 'queued', detail: `aguardando vaga (máx. ${ctx.usage.maxConcurrent} ao mesmo tempo)` });
      }
      let releaseSlot: () => void;
      try {
        releaseSlot = await ctx.usage.slot(caseId, QUEUE_TIMEOUT_MS);
      } catch (err) {
        pub(agentId, { type: 'status', status: 'idle' });
        return queueFailure(err, 'O escritório');
      }
      try {
        if (epoch !== epochOf(caseId)) {
          pub(agentId, { type: 'status', status: 'idle' });
          return CANCELLED;
        }
        const again = ctx.usage.blocked();
        if (again) return { text: again, isError: true };
        // direct: the user talks to this specialist (not a handoff from the manager), so its cards stay out of the manager's chat.
        const approver: Approver = (req) => ctx.approver({ ...req, caseId, direct: !fromManager });
        const options: Options = {
          cwd: agent.cwd,
          // Set here so the "model" of the user's Claude Code settings does not apply to the office.
          model: model ?? agent.model ?? ctx.registry.defaultModel,
          settingSources: ['user', 'project', 'local'],
          systemPrompt: { type: 'preset', preset: 'claude_code', append: fromManager ? SPECIALIST_CONTRACT : undefined },
          permissionMode: 'default',
          ...permissionOptions(agent, approver, caseId),
          ...(hasKiro(agent) ? { mcpServers: { kiro: createKiroMcpServer(agent, approver, caseId) } } : {}),
        };
        return await drive(caseId, agentId, prompt, options, ctx, images);
      } finally {
        releaseSlot();
      }
    } finally {
      releaseAgent();
    }
  } finally {
    ctx.usage.end(caseId, agentId);
  }
}

// One turn of the manager of a case. Its tools are ask_agent, read_case and save_case_summary, plus the task
// notebook tools (tasksTool.ts) when agents.json has a tasksFile.
// Up to maxManagers cases run at once; it does not count against maxConcurrent.
export async function runManager(caseId: string, prompt: string, ctx: OfficeContext, images?: ImageInput[]): Promise<TurnResult> {
  const blocked = ctx.usage.blocked();
  if (blocked) return { text: blocked, isError: true };
  if (ctx.usage.isBusy(caseId, MANAGER_ID)) return { text: 'O gerente deste caso já está trabalhando. Espere terminar.', isError: true };
  const pub: typeof bus.publish = (a, p) => bus.publish(a, p, caseId);
  const epoch = epochOf(caseId);
  ctx.usage.begin(caseId, MANAGER_ID);
  try {
    if (ctx.usage.managersFull()) {
      const others = ctx.usage.managerCases().map((id) => `"${ctx.sessions.title(id)}"`).join(' e ');
      pub(MANAGER_ID, { type: 'status', status: 'queued', detail: 'aguardando um gerente livre' });
      pub(MANAGER_ID, { type: 'notice', text: `Os ${ctx.usage.maxManagers} gerentes estão ocupados (${others}). Este caso começa assim que um terminar.` });
    }
    let release: () => void;
    try {
      release = await ctx.usage.manager(caseId);
    } catch (err) {
      pub(MANAGER_ID, { type: 'status', status: 'idle' });
      return queueFailure(err, 'O gerente');
    }
    try {
      if (epoch !== epochOf(caseId)) {
        pub(MANAGER_ID, { type: 'status', status: 'idle' });
        return CANCELLED;
      }
      const options: Options = {
        cwd: path.join(OFFICE_DIR, 'manager'),
        model: ctx.registry.managerModel,
        settingSources: [],
        systemPrompt: managerSystemPrompt(ctx.registry),
        tools: [],
        mcpServers: {
          office: createOfficeMcpServer(ctx, runSpecialist, caseId),
          ...(ctx.registry.tasksFile ? { tasks: createTasksMcpServer(ctx, caseId) } : {}),
          ...(hasJira() ? { jira: createJiraMcpServer() } : {}),
        },
        strictMcpConfig: true,
        allowedTools: ['mcp__office__ask_agent', 'mcp__office__read_case', 'mcp__office__save_case_summary', ...taskToolNames(ctx.registry), ...jiraToolNames()],
        permissionMode: 'default',
        // Nothing else is available to the manager; anything that would prompt is denied.
        permissionPrompts: 'none',
      };
      return await drive(caseId, MANAGER_ID, prompt, options, ctx, images);
    } finally {
      release();
    }
  } finally {
    ctx.usage.end(caseId, MANAGER_ID);
  }
}
