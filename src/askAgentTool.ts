import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { caseDigest, SUMMARY_MAX, writeSummary } from './caseLog.js';
import { bus } from './events.js';
import { canonicalAgentId, MANAGER_ID, ModelSchema, type ModelAlias } from './registry.js';
import type { OfficeContext, TurnResult } from './runner.js';

const MAX_CONTEXT = 800;
// read_case only searches the most recent cases by title, so an old near-duplicate title does not get picked.
const RECENT_CASES = 20;

type CaseRef = { id: string; title: string; updatedAt: string };
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

type RunSpecialist = (caseId: string, agentId: string, prompt: string, ctx: OfficeContext, fromManager: boolean, model?: ModelAlias) => Promise<TurnResult>;

// The tools of the manager of one case. caseId is fixed here: the manager can only delegate in, and write the summary
// of, its own case; other cases are read-only through read_case.
export function createOfficeMcpServer(ctx: OfficeContext, runSpecialist: RunSpecialist, caseId: string) {
  const ids = ctx.registry.agents.map((a) => a.id);
  const pub = (payload: Parameters<typeof bus.publish>[1]) => bus.publish(MANAGER_ID, payload, caseId);
  const askAgent = tool(
    'ask_agent',
    `Delegate a task to one specialist agent and get back its full structured answer. Agents: ${ids.join(', ')}.`,
    {
      agent: z.string().describe(`Agent id, one of: ${ids.join(', ')}`),
      task: z.string().describe('The exact ask. If the agent has a protocol in the roster, follow it.'),
      context: z.string().describe(`Only the facts the agent needs (max ${MAX_CONTEXT} chars). No raw logs.`),
      model: ModelSchema.optional().describe('"sonnet" (default). Use "opus" only when the user explicitly asked for it; see "Choosing the model".'),
    },
    async ({ agent, task, context, model = 'sonnet' }) => {
      const id = canonicalAgentId(agent.trim().toUpperCase());
      if (!ids.includes(id)) {
        return { content: [{ type: 'text', text: `Unknown agent "${agent}". Valid: ${ids.join(', ')}` }], isError: true };
      }
      const ctxText = context.length > MAX_CONTEXT ? context.slice(0, MAX_CONTEXT) + ' [context truncated]' : context;
      pub({ type: 'handoff', to: id, task, context: ctxText, model });
      const prompt = `${task}\n\nContext from the office manager:\n${ctxText || '(none)'}`;
      const r = await runSpecialist(caseId, id, prompt, ctx, true, model);
      const reply = r.text;
      pub({ type: 'handoff_result', to: id, summary: reply, isError: r.isError });
      return { content: [{ type: 'text', text: `${id} replied:\n${reply}` }], isError: r.isError };
    },
  );
  const readCase = tool(
    'read_case',
    'Read-only digest of another office case: what the user asked, your answers and the specialists\' results. Use it when the user wants to look at or continue from another case. Pass the case id or part of its title.',
    {
      caso: z.string().describe('Case id (or its first 8+ characters) or part of the case title'),
    },
    async ({ caso }) => {
      // Direct conversations with a specialist are not searched by title (only by id).
      const recent: CaseRef[] = ctx.sessions.list().filter((c) => c.kind !== 'agent').slice(0, RECENT_CASES);
      const listing = (items: CaseRef[]) => items.map((c) => `- "${c.title}" (id ${c.id.slice(0, 8)}, ${c.updatedAt.slice(0, 10)})`).join('\n');
      const q = norm(caso);
      const current = caseId;
      const byId = ctx.sessions.find(caso.trim());
      const matches: CaseRef[] = byId ? [byId] : q ? recent.filter((c) => (q.length >= 8 && c.id.startsWith(q)) || norm(c.title).includes(q)) : [];
      const others = matches.filter((c) => c.id !== current);
      if (!others.length) {
        const why = matches.length ? 'That is the current case; its history is already in this conversation.' : `No case matches "${caso}".`;
        return { content: [{ type: 'text', text: `${why} Recent cases:\n${listing(recent.filter((c) => c.id !== current))}` }], isError: true };
      }
      const exact = others.filter((c) => norm(c.title) === q);
      const pick = others.length === 1 ? others[0] : exact.length === 1 ? exact[0] : undefined;
      if (!pick) {
        return { content: [{ type: 'text', text: `Several cases match "${caso}". Ask the user which one, then call read_case with its id:\n${listing(others)}` }] };
      }
      const info = ctx.sessions.find(pick.id)!;
      pub({ type: 'notice', text: `Gerente leu o histórico do caso "${info.title}".` });
      return { content: [{ type: 'text', text: caseDigest(info, ctx.registry) }] };
    },
  );
  const saveSummary = tool(
    'save_case_summary',
    `Save (or replace) the final summary of YOUR current case, so other cases can read it with read_case. Use it when the case reaches a conclusion or the user asks. Max ${SUMMARY_MAX} chars, in pt-BR: what was asked, findings (FACT/HYPOTHESIS), decisions, open items. No raw logs or secrets.`,
    {
      summary: z.string().min(20).describe(`The summary (max ${SUMMARY_MAX} chars)`),
    },
    async ({ summary }) => {
      if (!ctx.sessions.find(caseId)) return { content: [{ type: 'text', text: 'This case was deleted; nothing saved.' }], isError: true };
      writeSummary(caseId, summary);
      pub({ type: 'notice', text: `Gerente gravou o resumo final deste caso${summary.length > SUMMARY_MAX ? ' (cortado no limite)' : ''}.` });
      return { content: [{ type: 'text', text: 'Summary saved.' }] };
    },
  );
  return createSdkMcpServer({ name: 'office', version: '0.1.0', tools: [askAgent, readCase, saveSummary] });
}
