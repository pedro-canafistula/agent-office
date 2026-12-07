import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { redact } from './redact.js';

// The task notebook (tasksFile in agents.json), read and written directly by the board and by the manager's task
// tools: no specialist agent. Same format and rules as the notebook's own Claude Code assistant:
// "## Em andamento" / "## A fazer" / "## Concluídas" with lines "- [ ] (P1) Title — prazo: AAAA-MM-DD — ref: X — notes".
// Completing moves the line to "Concluídas" with the date; only the board's "Excluir" button deletes a line (remove).
// Every operation is synchronous (read, change, write), so the board and the manager never interleave inside the
// server; a change made meanwhile by someone else (an editor, Claude Code) makes the write give up instead of
// overwriting it.
export type TaskSection = 'doing' | 'todo' | 'done';
export type Task = { id: string; section: TaskSection; prio: string; title: string; due?: string; postponed: number; notes: string[]; text: string };
export type NewTask = { title: string; prio?: string; due?: string; ref?: string; notes?: string; section?: 'todo' | 'doing' };
export type TaskEdit = { title: string; prio?: string; due?: string; notes?: string };
export type TaskResult = { task?: Task; error?: string };
// Like /hoje: ids of the open tasks, late first, then nearest due date, then priority.
export type TodaySummary = { today: string; open: number; doing: number; p1: number; late: string[]; soon: string[]; security: string[]; order: string[] };

const SECTIONS: [RegExp, TaskSection][] = [
  [/^##\s+em andamento/i, 'doing'],
  [/^##\s+a fazer/i, 'todo'],
  [/^##\s+conclu/i, 'done'],
];
export const SECTION_NAME: Record<TaskSection, string> = { doing: 'Em andamento', todo: 'A fazer', done: 'Concluídas' };
const ITEM = /^- \[( |x)\] (.*)$/i;
const STALE = 'A tarefa mudou no arquivo desde que a lista foi lida. Abra o mural (ou liste as tarefas) de novo.';
const SOON_DAYS = 7;
// A task's due date can be changed at most twice; each change is kept on the line as " — adiada: Nx".
export const MAX_POSTPONES = 2;
const MAX = { title: 200, ref: 80, notes: 1000, noteLines: 12 };

// Tasks with a security angle get highlighted (certificates, patches, alerts, access, compliance...).
const SECURITY = /certificad|patch|alerta|acesso|conformidade|\bcve|vulnerab|credencia|senha|\bmfa\b|firewall|\bwaf\b|\btls\b|\bssl\b|dmarc|\bspf\b|incidente|bloqueio|inspector|guardduty|security hub/i;
const PRIVATE_IP = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/;
const PASSWORD = /\b(?:senha|password|passwd|pwd)\s*[:=]\s*\S/i;

const idOf = (line: string) => createHash('sha1').update(line).digest('hex').slice(0, 12);
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
// One field of a line: no line breaks and no " — " (the field separator).
const clean = (s: string | undefined, max: number) => (s ?? '').replace(/\s+/g, ' ').replace(/\s*—\s*/g, ' - ').trim().slice(0, max);

export function localToday(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const validDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && addDays(s, 0) === s;

// Why a text must not go into the notebook (secrets, passwords, internal IPs), or undefined when it looks fine.
// Client names and personal data cannot be detected here: the manager's prompt asks for generic text.
export function sensitive(text: string): string | undefined {
  if (redact(text) !== text) return 'parece ter um segredo (chave, token ou credencial)';
  if (PASSWORD.test(text)) return 'parece ter uma senha';
  if (PRIVATE_IP.test(text)) return 'tem um IP interno';
  return undefined;
}

export const isSecurity = (t: Task) => SECURITY.test(t.text);

function parseItem(line: string, section: TaskSection): Task | null {
  const m = ITEM.exec(line.trim());
  if (!m) return null;
  const [head, ...rest] = m[2].split(/\s+—\s+/);
  const p = /^\((P\d)\)\s*(.*)$/.exec(head);
  const due = rest.find((r) => /^prazo:/i.test(r))?.replace(/^prazo:\s*/i, '');
  const postponed = Number(/^adiada:\s*(\d+)/i.exec(rest.find((r) => /^adiada:/i.test(r)) ?? '')?.[1] ?? 0);
  return {
    id: idOf(line.trim()),
    section,
    prio: p?.[1] ?? 'P2',
    title: p?.[2] ?? head,
    due,
    postponed,
    notes: rest.filter((r) => !/^(?:prazo|adiada):/i.test(r)),
    text: m[2],
  };
}

const sectionOf = (line: string) => (line.startsWith('## ') ? SECTIONS.find(([re]) => re.test(line))?.[1] ?? null : undefined);

function scan(lines: string[]): (Task & { index: number })[] {
  const tasks: (Task & { index: number })[] = [];
  let section: TaskSection | null = null;
  lines.forEach((line, index) => {
    const s = sectionOf(line);
    if (s !== undefined) {
      section = s;
      return;
    }
    if (!section) return;
    const t = parseItem(line, section);
    if (t) tasks.push({ ...t, index });
  });
  return tasks;
}

// Where a new line of a section goes: after its last item, or right after its header. undefined: no such section.
function insertAt(lines: string[], to: TaskSection): number | undefined {
  const head = lines.findIndex((l) => sectionOf(l) === to);
  if (head < 0) return undefined;
  let at = head + 1;
  for (let i = head + 1; i < lines.length && !lines[i].startsWith('## '); i++) if (ITEM.test(lines[i].trim())) at = i + 1;
  return at;
}

// One line per task, for the manager's tools.
export function taskLine(t: Task, today = localToday()): string {
  const late = t.section !== 'done' && t.due && t.due < today ? ' [ATRASADA]' : '';
  return `[${t.id}] ${SECTION_NAME[t.section]}: (${t.prio}) ${[t.title, ...(t.due ? [`prazo: ${t.due}`] : []), ...t.notes].join(' — ')}${late}${t.postponed ? ` [POSTERGADA ${t.postponed}x]` : ''}`;
}

// Pages and tools refresh when the notebook changes (board click or manager tool).
const listeners = new Set<() => void>();
export function onTasksChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class TaskBoard {
  constructor(readonly file: string | undefined) {}

  private all(): Task[] {
    if (!this.file || !existsSync(this.file)) return [];
    return scan(readFileSync(this.file, 'utf8').split(/\r?\n/)).map(({ index: _index, ...t }) => t);
  }

  // Open tasks: in progress first, then to do; each by priority and due date.
  list(): Task[] {
    const order = { doing: 0, todo: 1, done: 2 };
    return this.all()
      .filter((t) => t.section !== 'done')
      .sort((a, b) => order[a.section] - order[b.section] || a.prio.localeCompare(b.prio) || (a.due ?? '9999').localeCompare(b.due ?? '9999'));
  }

  // The last completed tasks, most recent first.
  done(max = 100): Task[] {
    return this.all().filter((t) => t.section === 'done').reverse().slice(0, max);
  }

  // The /hoje view, computed without any model.
  summary(today = localToday()): TodaySummary {
    const open = this.list();
    const late = (t: Task) => Boolean(t.due && t.due < today);
    const limit = addDays(today, SOON_DAYS);
    const order = [...open].sort((a, b) => Number(late(b)) - Number(late(a)) || (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.prio.localeCompare(b.prio));
    return {
      today,
      open: open.length,
      doing: open.filter((t) => t.section === 'doing').length,
      p1: open.filter((t) => t.prio === 'P1').length,
      late: order.filter(late).map((t) => t.id),
      soon: order.filter((t) => t.due && t.due >= today && t.due <= limit).map((t) => t.id),
      security: order.filter(isSecurity).map((t) => t.id),
      order: order.map((t) => t.id),
    };
  }

  // The same view as text, for the manager's today_tasks tool.
  todayText(today = localToday()): string {
    const s = this.summary(today);
    if (!s.open) return 'Nenhuma tarefa aberta no caderno.';
    const byId = new Map(this.list().map((t) => [t.id, t]));
    const sec = new Set(s.security);
    const lines = s.order.map((id) => taskLine(byId.get(id)!, today) + (sec.has(id) ? ' [SEGURANÇA]' : ''));
    return [
      `Hoje é ${today}. ${s.open} tarefa(s) aberta(s): ${s.doing} em andamento, ${s.late.length} atrasada(s), ${s.soon.length} vencendo em até ${SOON_DAYS} dias, ${s.p1} P1.`,
      'Ordem (atrasadas, depois prazo mais próximo, depois prioridade):',
      ...lines,
      `Por onde começar: ${byId.get(s.order[0])!.title}`,
    ].join('\n');
  }

  // A task by id or by part of its text, among the given sections. Several matches: an error listing them.
  resolve(query: string, sections: TaskSection[] = ['doing', 'todo']): TaskResult {
    const pool = this.all().filter((t) => sections.includes(t.section));
    const q = norm(query);
    const byId = pool.find((t) => t.id === query.trim());
    if (byId) return { task: byId };
    if (!q) return { error: 'Diga qual tarefa (id ou parte do título).' };
    const hits = pool.filter((t) => norm(t.text).includes(q));
    const exact = hits.filter((t) => norm(t.title) === q);
    if (hits.length === 1) return { task: hits[0] };
    if (exact.length === 1) return { task: exact[0] };
    if (!hits.length) return { error: `Nenhuma tarefa (${sections.map((s) => SECTION_NAME[s]).join(', ')}) combina com "${query}".` };
    return { error: `Mais de uma tarefa combina com "${query}". Pergunte ao usuário qual é e use o id:\n${hits.map((t) => taskLine(t)).join('\n')}` };
  }

  // The line a new task would get, or why it cannot be created. similar: open tasks with a close title.
  prepare(input: NewTask): { line?: string; section: 'todo' | 'doing'; error?: string; similar: Task[] } {
    const section = input.section === 'doing' ? 'doing' : 'todo';
    const title = clean(input.title, MAX.title);
    const prio = /^P[123]$/i.test(input.prio ?? '') ? input.prio!.toUpperCase() : 'P2';
    const due = clean(input.due, 10);
    const ref = clean(input.ref, MAX.ref);
    const notes = clean(input.notes, MAX.notes);
    if (title.length < 3) return { section, error: 'O título da tarefa está vazio ou curto demais.', similar: [] };
    if (due && !validDay(due)) return { section, error: `Prazo inválido "${due}": use AAAA-MM-DD.`, similar: [] };
    const line = ['- [ ] ' + `(${prio}) ${title}`, ...(due ? [`prazo: ${due}`] : []), ...(ref ? [`ref: ${ref}`] : []), ...(notes ? [notes] : [])].join(' — ');
    const why = sensitive(line);
    if (why) return { section, error: `Não gravei: o texto ${why}. Use uma versão genérica, sem o dado.`, similar: [] };
    const t = norm(title);
    const similar = this.list().filter((x) => {
      const o = norm(x.title);
      return o === t || (t.length >= 8 && o.includes(t)) || (o.length >= 8 && t.includes(o));
    });
    return { line, section, similar };
  }

  // Creates a task at the end of "A fazer" (or "Em andamento"). force: create even when a similar one exists.
  add(input: NewTask, force = false): TaskResult {
    const p = this.prepare(input);
    if (p.error || !p.line) return { error: p.error };
    if (p.similar.length && !force) return { error: `Já existe tarefa parecida: "${p.similar[0].title}". Confirme se é outra tarefa.` };
    const line = p.line;
    return this.update((lines) => {
      const at = insertAt(lines, p.section);
      if (at === undefined) return { error: `O arquivo não tem a seção "## ${SECTION_NAME[p.section]}".` };
      lines.splice(at, 0, line);
      return { task: parseItem(line, p.section)! };
    });
  }

  // Moves a task from "A fazer" to the end of "Em andamento" without changing its text (same rule as /iniciar).
  start(id: string): TaskResult {
    return this.move(id, 'doing', ['todo'], (line) => line);
  }

  // Moves an open task to the end of "Concluídas" as "- [x] (P#) Título — concluída em AAAA-MM-DD — ..."
  // (same rule as /feito: never deletes, keeps the rest of the line).
  complete(id: string, today = localToday()): TaskResult {
    return this.move(id, 'done', ['todo', 'doing'], (line) => {
      const m = ITEM.exec(line.trim())!;
      const [head, ...rest] = m[2].split(/\s+—\s+/);
      return ['- [x] ' + head, `concluída em ${today}`, ...rest].join(' — ');
    });
  }

  // Appends " — note" to an open task, in place (same rule as /nota: nothing else changes).
  note(id: string, text: string): TaskResult {
    const n = clean(text, MAX.notes);
    if (!n) return { error: 'A anotação está vazia.' };
    const why = sensitive(n);
    if (why) return { error: `Não gravei: a anotação ${why}. Use uma versão genérica, sem o dado.` };
    return this.update((lines, tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t || t.section === 'done') return { error: STALE };
      const line = lines[t.index].replace(/\s+$/, '') + ' — ' + n;
      lines[t.index] = line;
      return { task: parseItem(line, t.section)! };
    });
  }

  // Rewrites an open task in place (board edit form): title, priority, due date and notes, one note per line of `notes`.
  // The line keeps its section and position and no other line is touched; completed tasks are never edited.
  // The id is a hash of the line, so the edited task gets a new id (the answer carries it).
  edit(id: string, input: TaskEdit, today = localToday()): TaskResult {
    const title = clean(input.title, MAX.title);
    const due = clean(input.due, 10);
    const notes = (input.notes ?? '').split(/\r?\n/).map((n) => clean(n, MAX.notes)).filter(Boolean);
    if (title.length < 3) return { error: 'O título da tarefa está vazio ou curto demais.' };
    if (due && !validDay(due)) return { error: `Prazo inválido "${due}": use AAAA-MM-DD.` };
    if (notes.length > MAX.noteLines) return { error: `Muitas observações: no máximo ${MAX.noteLines} linhas.` };
    if (notes.some((n) => /^(?:prazo|adiada):/i.test(n))) return { error: 'Para mudar o prazo use o campo Prazo, não uma observação "prazo:" ou "adiada:".' };
    return this.update((lines, tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t || t.section === 'done') return { error: STALE };
      // Changing an existing due date (later, earlier or cleared) uses one of the MAX_POSTPONES changes; the new date cannot be in the past.
      const moved = Boolean(t.due) && due !== t.due;
      if (moved && t.postponed >= MAX_POSTPONES) return { error: `O prazo desta tarefa já foi alterado ${MAX_POSTPONES} vezes: não dá para mudar de novo.` };
      if (moved && due && due < today) return { error: `A nova data (${due}) já passou: escolha hoje ou uma data futura.` };
      const postponed = t.postponed + (moved ? 1 : 0);
      const prio = /^P[123]$/i.test(input.prio ?? '') ? input.prio!.toUpperCase() : t.prio;
      const indent = /^\s*/.exec(lines[t.index])![0];
      const line = indent + ['- [ ] ' + `(${prio}) ${title}`, ...(due ? [`prazo: ${due}`] : []), ...(postponed ? [`adiada: ${postponed}x`] : []), ...notes].join(' — ');
      const why = sensitive(line);
      if (why) return { error: `Não gravei: o texto ${why}. Use uma versão genérica, sem o dado.` };
      if (line === lines[t.index].replace(/\s+$/, '')) return { task: t, unchanged: true };
      lines[t.index] = line;
      return { task: parseItem(line, t.section)! };
    });
  }

  // Deletes the line of a task (board "Excluir" button only; the manager's tools have no delete). Returns the task removed.
  remove(id: string): TaskResult {
    return this.update((lines, tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) return { error: STALE };
      const { index, ...task } = t;
      lines.splice(index, 1);
      return { task };
    });
  }

  private move(id: string, to: TaskSection, from: TaskSection[], rewrite: (line: string) => string): TaskResult {
    return this.update((lines, tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) return { error: STALE };
      const { index, ...task } = t;
      if (!from.includes(t.section)) return { task, unchanged: true };
      const [line] = lines.splice(index, 1);
      const at = insertAt(lines, to);
      if (at === undefined) return { error: `O arquivo não tem a seção "## ${SECTION_NAME[to]}".` };
      const out = rewrite(line.trim());
      lines.splice(at, 0, out);
      return { task: parseItem(out, to)! };
    });
  }

  // Reads the file, applies one change and writes it back atomically, keeping the line endings.
  private update(apply: (lines: string[], tasks: (Task & { index: number })[]) => TaskResult & { unchanged?: boolean }): TaskResult {
    if (!this.file || !existsSync(this.file)) return { error: 'Não encontrei o arquivo de tarefas.' };
    const raw = readFileSync(this.file, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    const { unchanged, ...r } = apply(lines, scan(lines));
    if (!r.task || unchanged) return r;
    // Someone else (an editor, Claude Code) saved in the meantime: do not overwrite their change.
    if (readFileSync(this.file, 'utf8') !== raw) return { error: 'O arquivo de tarefas mudou agora há pouco. Tente de novo.' };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, lines.join(eol), 'utf8');
    renameSync(tmp, this.file);
    for (const fn of listeners) fn();
    return r;
  }
}
