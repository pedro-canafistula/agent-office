import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { bus } from './events.js';
import { MANAGER_ID, type Registry } from './registry.js';
import type { OfficeContext } from './runner.js';
import { linkTask } from './taskCases.js';
import { localToday, sensitive, TaskBoard, taskLine, type Task, type TaskResult } from './tasks.js';

// The manager's own tools for the task notebook (tasksFile), so no specialist is needed to keep it.
// Reading is free; every write shows an approval card on the manager (it passes on its own in the case's auto mode).
export const TASK_TOOLS = ['list_tasks', 'today_tasks', 'add_task', 'start_task', 'complete_task', 'note_task'];
export const taskToolNames = (reg: Registry) => (reg.tasksFile ? TASK_TOOLS.map((t) => `mcp__tasks__${t}`) : []);

const REASON = 'gravação no caderno de tarefas (tarefas.md)';
const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError });

export function createTasksMcpServer(ctx: OfficeContext, caseId: string) {
  const board = new TaskBoard(ctx.registry.tasksFile);
  const pub = (payload: Parameters<typeof bus.publish>[1]) => bus.publish(MANAGER_ID, payload, caseId);

  // Asks the user (card on the manager) before a write. undefined: approved; else the denial for the model.
  async function approve(name: string, summary: string): Promise<string | undefined> {
    pub({ type: 'status', status: 'waiting_approval', detail: `${name}: ${REASON}` });
    const a = await ctx.approver({ agent: MANAGER_ID, tool: name, summary, reason: REASON, caseId, autoOk: true });
    pub({ type: 'status', status: a.allow ? 'using_tool' : 'thinking', detail: a.allow ? `${name} aprovado` : `${name} negado` });
    return a.allow ? undefined : `Denied by the user${a.message ? `: ${a.message}` : '.'} Do not retry; tell the user.`;
  }

  // Finds the task, asks for approval showing it, then runs the change on the same task id.
  async function change(name: string, query: string, verb: string, sections: Task['section'][], run: (t: Task) => TaskResult, extra = '') {
    const found = board.resolve(query, sections);
    if (!found.task) return text(found.error!, true);
    const denied = await approve(name, `${verb}: (${found.task.prio}) ${found.task.title}${extra}`);
    if (denied) return text(denied, true);
    const r = run(found.task);
    if (!r.task) return text(r.error ?? 'Não consegui gravar.', true);
    pub({ type: 'notice', text: `Caderno de tarefas: ${verb.toLowerCase()} "${r.task.title}".` });
    return text(`Done. ${taskLine(r.task)}`);
  }

  const taskArg = z.string().describe('Task id from list_tasks/today_tasks (preferred) or a unique part of its title');

  const listTasks = tool(
    'list_tasks',
    'List the tasks of the user\'s notebook (tarefas.md) with their ids: in progress and to do, and optionally the last completed ones. Read-only.',
    { include_done: z.boolean().optional().describe('Also list the last 20 completed tasks') },
    async ({ include_done }) => {
      const today = localToday();
      const open = board.list().map((t) => taskLine(t, today));
      const done = include_done ? board.done().map((t) => taskLine(t, today)) : [];
      return text([open.length ? open.join('\n') : 'Nenhuma tarefa aberta.', ...(done.length ? ['', 'Concluídas (mais recentes primeiro):', ...done] : [])].join('\n'));
    },
  );

  const todayTasks = tool(
    'today_tasks',
    'The /hoje view of the notebook, computed without a model: open tasks ordered by late first, nearest due date, then priority, with counts, security-related tasks marked and where to start. Read-only.',
    {},
    async () => text(board.todayText()),
  );

  const addTask = tool(
    'add_task',
    'Create a task in the notebook (end of "A fazer", or "Em andamento" if the user already started it). Asks the user for approval. Before calling: if priority or due date is missing, ask the user once in one sentence; if they do not know, use P2 and no due date. Keep the text generic: no passwords, keys, internal IPs, client names or personal data.',
    {
      title: z.string().describe('Short title, in pt-BR'),
      priority: z.enum(['P1', 'P2', 'P3']).optional().describe('P1 high, P2 medium (default), P3 low'),
      due: z.string().optional().describe('Due date AAAA-MM-DD (optional)'),
      ref: z.string().optional().describe('Reference such as a ticket key (optional)'),
      notes: z.string().optional().describe('Notes (optional)'),
      section: z.enum(['todo', 'doing']).optional().describe('"todo" (default) or "doing" if already started'),
      allow_similar: z.boolean().optional().describe('true only after the user confirmed it is not the same as a similar existing task'),
    },
    async ({ title, priority, due, ref, notes, section, allow_similar }) => {
      const input = { title, prio: priority, due, ref, notes, section };
      const p = board.prepare(input);
      if (p.error || !p.line) return text(p.error ?? 'Não consegui montar a tarefa.', true);
      if (p.similar.length && !allow_similar) {
        return text(`Similar open task(s) already exist. Ask the user whether it is the same one; call again with allow_similar=true only if it is a different task:\n${p.similar.map((t) => taskLine(t)).join('\n')}`, true);
      }
      const denied = await approve('add_task', `Nova tarefa em "${p.section === 'doing' ? 'Em andamento' : 'A fazer'}": ${p.line.slice(6)}`);
      if (denied) return text(denied, true);
      const r = board.add(input, true);
      if (!r.task) return text(r.error ?? 'Não consegui gravar.', true);
      pub({ type: 'notice', text: `Caderno de tarefas: nova tarefa "${r.task.title}".` });
      return text(`Done. ${taskLine(r.task)}`);
    },
  );

  const startTask = tool(
    'start_task',
    'Move a task from "A fazer" to "Em andamento" (text unchanged). Asks the user for approval. If several tasks match, it lists them: ask the user which one.',
    { task: taskArg },
    async ({ task }) => change('start_task', task, 'Iniciar', ['todo'], (t) => {
      const r = board.start(t.id);
      if (r.task) linkTask(r.task.title, caseId); // the board then offers "Continuar de onde parei" in this case
      return r;
    }),
  );

  const completeTask = tool(
    'complete_task',
    'Mark a task as done: moves it to "Concluídas" with today\'s date ("concluída em AAAA-MM-DD"), never deletes. Asks the user for approval. If several tasks match, it lists them: ask the user which one.',
    { task: taskArg },
    async ({ task }) => change('complete_task', task, 'Concluir', ['todo', 'doing'], (t) => board.complete(t.id)),
  );

  const noteTask = tool(
    'note_task',
    'Append a note to the end of an open task (" — note"); priority, due date, title and section stay the same. Asks the user for approval. Keep it generic: no passwords, keys, internal IPs, client names or personal data.',
    { task: taskArg, note: z.string().describe('The note, in pt-BR. Start with the date (AAAA-MM-DD:) when it records progress') },
    async ({ task, note }) => {
      const why = sensitive(note);
      if (why) return text(`Não gravei: a anotação ${why}. Suggest a generic version to the user.`, true);
      return change('note_task', task, 'Anotar', ['todo', 'doing'], (t) => board.note(t.id, note), ` — ${note}`);
    },
  );

  return createSdkMcpServer({ name: 'tasks', version: '0.1.0', tools: [listTasks, todayTasks, addTask, startTask, completeTask, noteTask] });
}
