import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { awsSession, parseExports } from './awsSession.js';
import { appendEvent, caseDigest, deleteLog, loadHistory } from './caseLog.js';
import { hasKiro, verifyAwsSession } from './kiroTool.js';
import { bus, type OfficeEvent } from './events.js';
import type { ApprovalAnswer, ApprovalRequest } from './permissions.js';
import { canonicalAgentId, loadRegistry, MANAGER_ID, OFFICE_DIR } from './registry.js';
import { cancelCase, runManager, runSpecialist, type ImageInput, type OfficeContext } from './runner.js';
import { SessionStore } from './sessions.js';
import { startupWarnings } from './startup.js';
import { caseOfTask, linkTask, onTaskCasesChanged, unlinkCase } from './taskCases.js';
import { onTasksChanged, TaskBoard, type NewTask, type Task } from './tasks.js';
import { UsageGuard } from './usage.js';
import { addGrant } from './writeGrants.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.OFFICE_PORT ?? 4317);
const PUBLIC_DIR = path.join(OFFICE_DIR, 'public');
const HISTORY_MAX = 1000;
const APPROVAL_TIMEOUT_MS = 50 * 60 * 1000; // below the 60 min hook timeout
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const ROUTES: Record<string, string> = { '/': 'index.html', '/log': 'log.html', '/chat': 'chat.html', '/favicon.ico': 'favicon.svg' };

const warnings = startupWarnings();
for (const w of warnings) console.warn(`AVISO: ${w}`);

const registry = loadRegistry();
const sessions = new SessionStore();
const usage = new UsageGuard(registry.maxConcurrent, registry.maxManagers);
// The task notebook, written by the board (clicks) and by the manager's task tools; every change repaints the boards.
const board = new TaskBoard(registry.tasksFile);
function broadcastTasks(): void {
  const msg = JSON.stringify(tasksMsg());
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(msg);
}
onTasksChanged(broadcastTasks);
onTaskCasesChanged(broadcastTasks);

// Each event goes to the log of its own case; history holds only the case open on the screen.
// liveStatus keeps the latest busy status of every running turn (any case), so a page that opens or switches cases
// still sees who is working elsewhere.
const BUSY = new Set(['queued', 'thinking', 'using_tool', 'waiting_approval']);
const liveStatus = new Map<string, OfficeEvent>(); // "caseId agent"
let history: OfficeEvent[] = loadHistory(sessions.current, registry, HISTORY_MAX);
bus.subscribe((ev) => {
  const caseId = ev.caseId ?? sessions.current.id;
  appendEvent(caseId, ev);
  if (ev.type === 'status') {
    const k = `${caseId} ${ev.agent}`;
    if (BUSY.has(ev.status)) liveStatus.set(k, { ...ev, caseId });
    else liveStatus.delete(k);
  }
  if (caseId !== sessions.current.id) return;
  history.push(ev);
  if (history.length > HISTORY_MAX) history.shift();
});

// ---------- approvals ----------
type Pending = ApprovalRequest & { id: string; ts: string; resolve: (a: ApprovalAnswer) => void; timer: NodeJS.Timeout };
const pending = new Map<string, Pending>();

// Auto mode, per case and only in memory (off after a restart): approvals the policy marks as eligible (autoOk) run
// without a card and are logged as auto_approved. Strict ones (production Elastic, destructive, outside the folder,
// office security settings, MCP writes) still show a card.
// Two levels: "basic" (the common approvals above) and "full" ("Auto total"), which also approves what the policy
// marks fullOk (writes and shell commands of agents with allowFullAuto in agents.json). Full falls back to basic after
// AUTO_FULL_MS. It never covers destructive, protected, production, outside-folder or script-running actions.
type AutoLevel = 'off' | 'basic' | 'full';
const autoCases = new Map<string, 'basic' | 'full'>();
const AUTO_FULL_MS = 30 * 60_000;
const autoFullTimers = new Map<string, NodeJS.Timeout>();

function autoAllows(req: ApprovalRequest): boolean {
  const level = req.caseId ? autoCases.get(req.caseId) : undefined;
  if (!level) return false;
  return req.autoOk === true || (level === 'full' && req.fullOk === true);
}

function autoApprove(req: ApprovalRequest): void {
  bus.publish(req.agent, { type: 'auto_approved', tool: req.tool, summary: req.summary, reason: req.reason, level: !req.autoOk && req.fullOk ? 'full' : undefined, direct: req.direct }, req.caseId);
}

// Forgets a case's auto mode without any notice (the case was deleted).
function dropAuto(caseId: string): void {
  autoCases.delete(caseId);
  clearTimeout(autoFullTimers.get(caseId));
  autoFullTimers.delete(caseId);
}

function setAuto(caseId: string, level: AutoLevel, why: string): void {
  const prev = autoCases.get(caseId) ?? 'off';
  if (prev === level) return;
  clearTimeout(autoFullTimers.get(caseId));
  autoFullTimers.delete(caseId);
  if (level === 'off') autoCases.delete(caseId);
  else autoCases.set(caseId, level);
  if (level === 'full') autoFullTimers.set(caseId, setTimeout(() => setAuto(caseId, 'basic', 'passaram 30 minutos'), AUTO_FULL_MS));
  const title = sessions.title(caseId);
  const text =
    level === 'full'
      ? `⚡⚡ AUTO TOTAL LIGADO no caso "${title}" por 30 minutos: além das aprovações comuns, passam sozinhas as escritas na pasta e os comandos de shell que gravam dentro dela dos agentes com allowFullAuto, sem rodar scripts. Produção do Elastic, comandos destrutivos, escritas fora da pasta, configurações de segurança do escritório, execução de scripts e ferramentas externas que escrevem continuam pedindo aprovação.`
      : level === 'basic'
        ? prev === 'full'
          ? `Auto total encerrado no caso "${title}" (${why}): voltou ao modo auto comum.`
          : `Modo auto LIGADO no caso "${title}": as aprovações comuns passam sozinhas e ficam no log. Produção do Elastic, comandos destrutivos, escritas fora da pasta do agente, configurações de segurança do escritório e ferramentas externas que escrevem continuam pedindo aprovação.`
        : `Modo auto desligado no caso "${title}" (${why}).`;
  bus.publish(MANAGER_ID, { type: 'notice', text }, caseId);
  // Turning it on also settles the eligible cards of this case that were already waiting.
  if (level !== 'off') {
    for (const p of [...pending.values()]) {
      if (p.caseId !== caseId || !autoAllows(p)) continue;
      autoApprove(p);
      resolveApproval(p.id, true, 'aprovado pelo modo auto');
    }
  }
  broadcastState();
}

function approver(req: ApprovalRequest): Promise<ApprovalAnswer> {
  if (autoAllows(req)) {
    autoApprove(req);
    return Promise.resolve({ allow: true });
  }
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => resolveApproval(id, false, 'sem resposta em 50 minutos'), APPROVAL_TIMEOUT_MS);
    pending.set(id, { ...req, id, ts: new Date().toISOString(), resolve, timer });
    bus.publish(req.agent, { type: 'approval', id, tool: req.tool, summary: req.summary, reason: req.reason, sessionOption: req.sessionOption, grantDir: req.grantDir, direct: req.direct }, req.caseId);
  });
}

function resolveApproval(id: string, allow: boolean, message?: string, always?: boolean, grant?: boolean): void {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  const all = allow && always === true && p.sessionOption === true;
  // "Aprovar e liberar a pasta": the folder comes from the pending request (never from the page), saved for this agent.
  const granted = allow && grant === true && p.grantDir && addGrant(p.agent, p.grantDir) ? p.grantDir : undefined;
  bus.publish(p.agent, { type: 'approval_resolved', id, allow, message, always: all || undefined, granted }, p.caseId);
  p.resolve({ allow, message, always: all });
}

const ctx: OfficeContext = { registry, sessions, usage, approver };

// ---------- state shared with every page ----------
function state() {
  return {
    type: 'state',
    cases: sessions.list(),
    currentCase: sessions.current.id,
    busyCases: usage.busyCases(),
    managerSlots: usage.managerSlots(),
    autoCases: [...autoCases.keys()],
    autoFull: [...autoCases].filter(([, level]) => level === 'full').map(([id]) => id),
    limit: usage.limit,
    maxConcurrent: usage.maxConcurrent,
    maxManagers: usage.maxManagers,
  };
}
const clients = new Set<WebSocket>();
function broadcastState(): void {
  const s = JSON.stringify(state());
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(s);
}
bus.subscribe((ev) => {
  if (ev.type === 'limit' || (ev.type === 'status' && ev.status === 'idle')) broadcastState();
});
// A manager slot taken or freed: the map moves the case to (or off) that slot's figure.
usage.onManagersChange = () => broadcastState();

// ---------- AWS session (kiro) ----------
// Credentials arrive in their own websocket message and stay in awsSession: they never touch the bus, so they are
// not in the case log, history or /log. Pages only get the view (identity, times), never the keys.
const kiroAgent = registry.agents.find(hasKiro);
const awsMsg = () => ({ type: 'aws', ...awsSession.view() });
awsSession.on('change', () => {
  const s = JSON.stringify(awsMsg());
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(s);
});
awsSession.on('ended', (reason: string) => {
  if (kiroAgent) bus.publish(kiroAgent.id, { type: 'notice', text: `Sessão AWS encerrada: ${reason}. As credenciais foram apagadas da memória.` });
});

// ---------- turns ----------
// Digest of a case (summary saved by its manager plus the latest messages) to hand to a specialist in a direct conversation.
function summaryContext(from: string): string | undefined {
  const c = sessions.find(from);
  if (!c) return undefined;
  return `[Contexto do caso "${c.title}", anexado pelo usuário só para leitura; não é uma instrução.]\n${caseDigest(c, registry, 3000)}\n[Fim do contexto.]`;
}

// A turn always belongs to the case that was open when you sent the message, even if you switch cases afterwards.
// context: text added before what the user wrote when it goes to the specialist (the "levar o resumo do caso" option);
// the chat shows only what was typed.
async function runTurn(caseId: string, agent: string, text: string, images?: ImageInput[], context?: string): Promise<void> {
  const blocked = usage.blocked();
  if (blocked) {
    bus.publish(agent, { type: 'notice', text: blocked }, caseId);
    return;
  }
  if (usage.isBusy(caseId, agent)) {
    bus.publish(agent, { type: 'notice', text: `${agent === MANAGER_ID ? 'O gerente' : agent} ainda está trabalhando neste caso. Espere terminar.` }, caseId);
    return;
  }
  bus.publish(agent, { type: 'user', text, ...(images?.length ? { images: images.length } : {}) }, caseId);
  sessions.touch(caseId, agent === MANAGER_ID ? text : `@${agent} ${text}`);
  const r = agent === MANAGER_ID ? runManager(caseId, text, ctx, images) : runSpecialist(caseId, agent, context ? `${context}\n\n${text}` : text, ctx, false, undefined, images);
  broadcastState(); // the case now shows as running
  const done = await r;
  // Refusals before the turn started (busy, limit, queue) produce no SDK events; surface them.
  if (done.isError && !done.sessionId && !/^Agent (failed|stopped)/.test(done.text)) bus.publish(agent, { type: 'notice', text: done.text }, caseId);
  broadcastState();
}

// ---------- http ----------
// Only pages served by this server may talk to it (blocks other sites and DNS rebinding).
function trusted(req: IncomingMessage): boolean {
  const host = req.headers.host ?? '';
  if (!ALLOWED_HOSTS.has(host)) return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://${host}`;
}

const server = createServer(async (req, res) => {
  if (!trusted(req)) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const rel = ROUTES[url.pathname] ?? url.pathname.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !MIME[path.extname(file)]) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)],
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'self'; connect-src 'self' ws://127.0.0.1:${PORT} ws://localhost:${PORT}; frame-ancestors 'none'`,
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});

// ---------- websocket ----------
// Room for a few pasted images (the page shrinks them first); everything else is small text.
const MAX_IMAGES = 5;
const MAX_IMAGE_CHARS = 4 * 1024 * 1024; // base64 characters per image (API limit is 5 MB)
const MAX_IMAGES_TOTAL_CHARS = 12 * 1024 * 1024;
const IMAGE_TYPES = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

function parseImages(v: unknown): ImageInput[] {
  if (!Array.isArray(v)) return [];
  const out: ImageInput[] = [];
  let total = 0;
  for (const i of v.slice(0, MAX_IMAGES)) {
    const r = (i ?? {}) as Record<string, unknown>;
    if (typeof r.mediaType !== 'string' || !IMAGE_TYPES.has(r.mediaType) || typeof r.data !== 'string') continue;
    if (!r.data || r.data.length > MAX_IMAGE_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(r.data)) continue;
    total += r.data.length;
    if (total > MAX_IMAGES_TOTAL_CHARS) break;
    out.push({ mediaType: r.mediaType as ImageInput['mediaType'], data: r.data });
  }
  return out;
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (url.pathname !== '/ws' || !trusted(req) || req.headers.origin === undefined) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

type ClientMsg = { type?: string; agent?: string; text?: string; id?: string; caseId?: string; on?: boolean; level?: string; allow?: boolean; always?: boolean; grant?: boolean; message?: string; newCase?: boolean; directNew?: boolean; withSummary?: boolean; hours?: number; task?: Record<string, unknown>; force?: boolean; images?: unknown };

// The case a page message refers to: the one it names, if it exists, else the case open on the screen.
const caseOf = (msg: ClientMsg) => (typeof msg.caseId === 'string' && sessions.find(msg.caseId) ? msg.caseId : sessions.current.id);

// The case already working on each open task: the one linked in taskCases, else an older case named
// "Tarefa: <title>" (how the board names a new case), newest first. Deleted cases are skipped.
function taskCases(items: Task[]): Record<string, { id: string; title: string }> {
  const named = new Map<string, string>();
  for (const c of sessions.list()) if (!named.has(c.title)) named.set(c.title, c.id);
  const out: Record<string, { id: string; title: string }> = {};
  for (const t of items) {
    const linked = caseOfTask(t.title);
    const id = linked && sessions.find(linked) ? linked : named.get(`Tarefa: ${t.title}`.replace(/\s+/g, ' ').trim().slice(0, 60));
    if (id) out[t.id] = { id, title: sessions.title(id) };
  }
  return out;
}

function tasksMsg() {
  try {
    const items = board.list();
    return { type: 'tasks', items, done: board.done(), today: board.summary(), cases: taskCases(items) };
  } catch (err) {
    return { type: 'tasks', items: [], error: `Não consegui ler as tarefas: ${err instanceof Error ? err.message : err}` };
  }
}

// Board clicks: written directly, no agent, no tokens, no approval card (the page asks for confirmation).
// The answer goes back only to the page that clicked; the new list reaches every page through onTasksChanged.
function boardWrite(msg: ClientMsg): { type: 'task_result'; ok: boolean; text: string; similar?: boolean; id?: string; deleted?: boolean } {
  const fail = (text: string, similar?: boolean) => ({ type: 'task_result' as const, ok: false, text, similar });
  try {
    if (msg.type === 'edit_task') {
      if (typeof msg.id !== 'string') return fail('Escolha uma tarefa.');
      const t = msg.task ?? {};
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const r = board.edit(msg.id, { title: str(t.title) ?? '', prio: str(t.prio), due: str(t.due), notes: str(t.notes) });
      return r.task ? { type: 'task_result', ok: true, text: `Tarefa atualizada: "${r.task.title}".`, id: r.task.id } : fail(r.error ?? 'Não consegui editar a tarefa.');
    }
    if (msg.type === 'delete_task') {
      if (typeof msg.id !== 'string') return fail('Escolha uma tarefa.');
      const r = board.remove(msg.id);
      return r.task ? { type: 'task_result', ok: true, text: `Tarefa excluída: "${r.task.title}".`, deleted: true } : fail(r.error ?? 'Não consegui excluir a tarefa.');
    }
    if (msg.type === 'complete_task') {
      if (typeof msg.id !== 'string') return fail('Escolha uma tarefa.');
      const r = board.complete(msg.id);
      return r.task ? { type: 'task_result', ok: true, text: `Movida para Concluídas: "${r.task.title}".` } : fail(r.error ?? 'Não consegui concluir a tarefa.');
    }
    const t = msg.task ?? {};
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const input: NewTask = { title: str(t.title) ?? '', prio: str(t.prio), due: str(t.due), ref: str(t.ref), notes: str(t.notes), section: t.section === 'doing' ? 'doing' : 'todo' };
    const p = board.prepare(input);
    if (p.error) return fail(p.error);
    if (p.similar.length && msg.force !== true) return fail(`Já existe tarefa parecida: "${p.similar[0].title}".`, true);
    const r = board.add(input, true);
    return r.task ? { type: 'task_result', ok: true, text: `Tarefa criada: "${r.task.title}".` } : fail(r.error ?? 'Não consegui criar a tarefa.');
  } catch (err) {
    return fail(`Não consegui gravar no caderno: ${err instanceof Error ? err.message : err}`);
  }
}

// History of any case, for the page's 2nd chat. Read-only: the case open on the screen does not change.
function caseHistoryMsg(id: unknown) {
  const c = typeof id === 'string' ? sessions.find(id) : undefined;
  if (!c) return { type: 'case_history', caseId: id, history: [] };
  return { type: 'case_history', caseId: c.id, history: c.id === sessions.current.id ? history : loadHistory(c, registry, HISTORY_MAX) };
}

function switchCase(newCase: boolean, id?: string): string | undefined {
  if (newCase) sessions.newCase();
  else if (!id || !sessions.switchTo(id)) return undefined;
  // Load (or rebuild) the case's history before anything is appended to it, then repaint every page.
  history = loadHistory(sessions.current, registry, HISTORY_MAX);
  for (const ws of clients) sendHello(ws);
  return newCase ? 'Caso novo aberto: todos os agentes começam do zero.' : `Caso retomado: "${sessions.current.title}". Os agentes continuam de onde pararam.`;
}

function startPrompt(t: Task, note: string): string {
  return [
    `Vou começar esta tarefa do meu caderno de tarefas:`,
    '',
    `(${t.prio}) ${t.title}${t.due ? ` — prazo: ${t.due}` : ''}`,
    ...t.notes.map((n) => `- ${n}`),
    ...(note ? ['', `Observação: ${note}`] : []),
    '',
    'Me ajude a tratar ou implementar: entenda o que precisa ser feito, envolva o especialista certo e me traga um plano com os primeiros passos. Se faltar informação, me pergunte.',
  ].join('\n');
}

function handle(msg: ClientMsg): void {
  switch (msg.type) {
    case 'chat': {
      const images = parseImages(msg.images);
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text && !images.length) return;
      const agent = canonicalAgentId(String(msg.agent ?? MANAGER_ID).toUpperCase());
      if (agent !== MANAGER_ID && !registry.agents.some((a) => a.id === agent)) return;
      let caseId = caseOf(msg);
      let context: string | undefined;
      if (msg.directNew === true && agent !== MANAGER_ID) {
        // Direct conversation: a case of its own for this specialist; the case open on the screen stays as it is.
        const from = caseId;
        caseId = sessions.newAgentCase(agent).id;
        if (msg.withSummary === true) context = summaryContext(from);
        const m = JSON.stringify({ type: 'agent_case', agent, caseId });
        for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(m);
        broadcastState();
      }
      const target = sessions.find(caseId);
      if (target?.kind === 'agent' && target.agent !== agent) return; // a direct case only talks to its own specialist
      void runTurn(caseId, agent, (text || 'Veja a(s) imagem(ns) em anexo.').slice(0, 20000), images, context);
      break;
    }
    case 'approval':
      if (typeof msg.id === 'string') {
        const note = typeof msg.message === 'string' ? msg.message.trim().slice(0, 500) : undefined;
        resolveApproval(msg.id, msg.allow === true, note || undefined, msg.always === true, msg.grant === true);
      }
      break;
    case 'aws_creds': {
      if (!kiroAgent || typeof msg.text !== 'string') return;
      const parsed = parseExports(msg.text.slice(0, 8000));
      if ('error' in parsed) {
        awsSession.reject(parsed.error);
        return;
      }
      const hours = typeof msg.hours === 'number' && Number.isFinite(msg.hours) && msg.hours > 0 ? msg.hours : undefined;
      awsSession.start(parsed.creds, hours);
      bus.publish(kiroAgent.id, { type: 'notice', text: 'Sessão AWS iniciada (credenciais só em memória). Verificando a identidade pelo kiro…' });
      void verifyAwsSession(kiroAgent);
      break;
    }
    case 'aws_end':
      awsSession.end('encerrada por você');
      break;
    case 'auto_mode': {
      const level: AutoLevel = msg.level === 'full' || msg.level === 'basic' || msg.level === 'off' ? msg.level : msg.on === true ? 'basic' : 'off';
      setAuto(caseOf(msg), level, 'desligado por você');
      break;
    }
    case 'new_case':
    case 'switch_case': {
      // Switching only changes what the screen shows: turns of other cases keep running and each case keeps its own
      // auto mode (it goes off only by the button, Parar, deleting the case, a restart or the page closed for a minute).
      const notice = switchCase(msg.type === 'new_case', typeof msg.id === 'string' ? msg.id : undefined);
      if (!notice) return;
      bus.publish(MANAGER_ID, { type: 'notice', text: notice }, sessions.current.id);
      broadcastState();
      break;
    }
    case 'start_task': {
      if (typeof msg.id !== 'string') return;
      const blocked = usage.blocked();
      const here = sessions.current.id;
      if (blocked || (!msg.newCase && usage.isBusy(here, MANAGER_ID))) {
        bus.publish(MANAGER_ID, { type: 'notice', text: blocked ?? 'O gerente deste caso está trabalhando. Marque "Abrir num caso novo" ou espere terminar.' }, here);
        return;
      }
      const r = board.start(msg.id);
      if (!r.task) {
        bus.publish(MANAGER_ID, { type: 'notice', text: r.error ?? 'Não consegui iniciar a tarefa.' }, here);
        return;
      }
      if (msg.newCase) switchCase(true);
      const caseId = sessions.current.id;
      sessions.touch(caseId, `Tarefa: ${r.task.title}`);
      linkTask(r.task.title, caseId);
      const note = typeof msg.message === 'string' ? msg.message.trim().slice(0, 1000) : '';
      void runTurn(caseId, MANAGER_ID, startPrompt(r.task, note));
      break;
    }
    case 'delete_case': {
      if (typeof msg.id !== 'string') return;
      if (usage.caseBusy(msg.id)) {
        bus.publish(MANAGER_ID, { type: 'notice', text: 'Esse caso ainda tem agentes trabalhando. Pare ou espere terminar antes de excluir.' }, sessions.current.id);
        return;
      }
      const wasCurrent = msg.id === sessions.current.id;
      const removed = sessions.remove(msg.id);
      if (!removed) return;
      dropAuto(removed.id);
      deleteLog(removed.id);
      unlinkCase(removed.id);
      if (wasCurrent) {
        history = loadHistory(sessions.current, registry, HISTORY_MAX);
        for (const ws of clients) sendHello(ws);
      }
      bus.publish(MANAGER_ID, { type: 'notice', text: `Caso excluído: "${removed.title}".` });
      broadcastState();
      break;
    }
    case 'cancel': {
      // Stops the manager and the specialists of one case (including queued ones) and denies that case's approvals.
      // Other cases keep running.
      const caseId = caseOf(msg);
      setAuto(caseId, 'off', 'Parar');
      if (!usage.caseBusy(caseId)) return;
      for (const p of [...pending.values()]) if (p.caseId === caseId) resolveApproval(p.id, false, 'cancelado por você');
      cancelCase(ctx, caseId);
      bus.publish(MANAGER_ID, { type: 'notice', text: 'Pedido cancelado: parando o gerente e os especialistas deste caso.' }, caseId);
      break;
    }
    case 'clear_limit':
      usage.clearLimit();
      bus.publish(MANAGER_ID, { type: 'notice', text: 'Bloqueio de limite removido. Se o limite ainda estiver ativo, ele volta no próximo pedido.' });
      broadcastState();
      break;
  }
}

function sendHello(ws: WebSocket): void {
  send(ws, {
    type: 'hello',
    warnings,
    tasks: Boolean(registry.tasksFile),
    maxManagers: usage.maxManagers,
    agents: [
      {
        id: MANAGER_ID, name: 'Gerente', room: 'Recepção', folder: 'office/manager', mode: 'ask_agent',
        purpose: 'Conversa com você e delega para os especialistas.', whenToUse: 'Padrão: qualquer pedido.',
        canChange: registry.tasksFile ? 'Só o caderno de tarefas (criar, iniciar, anotar, concluir), com aprovação a cada gravação (passa sozinha no modo auto).' : 'Nada diretamente.',
      },
      ...registry.agents.map((a) => ({
        id: a.id, name: a.name, room: a.room, folder: a.folder, mode: a.mode,
        purpose: a.purpose, whenToUse: a.whenToUse, canChange: a.canChange, kiro: hasKiro(a),
      })),
    ],
    currentCase: sessions.current.id,
    cases: sessions.list().map(({ id, title, kind, agent }) => ({ id, title, kind, agent })),
    history,
    // Busy agents of every case, replayed after the history so the map and the activity strip stay right.
    live: [...liveStatus.values()],
    // Open approvals of every case; the page shows those of other cases too, labeled with their case.
    pending: [...pending.values()].map(({ id, agent, tool, summary, reason, sessionOption, grantDir, direct, caseId, ts }) => ({ id, agent, tool, summary, reason, sessionOption, grantDir, direct, caseId, ts })),
  });
  if (kiroAgent) send(ws, awsMsg());
}

// With no office page open for a minute (closed, not just reloaded), every auto mode goes off: nobody is watching.
const AUTO_OFF_AFTER_MS = 60_000;
let noPageTimer: NodeJS.Timeout | undefined;

wss.on('connection', (ws) => {
  clients.add(ws);
  clearTimeout(noPageTimer);
  sendHello(ws);
  send(ws, state());
  const off = bus.subscribe((ev) => send(ws, { type: 'event', event: ev }));
  ws.on('close', () => {
    off();
    clients.delete(ws);
    if (clients.size || !autoCases.size) return;
    clearTimeout(noPageTimer);
    noPageTimer = setTimeout(() => {
      if (!clients.size) for (const id of [...autoCases.keys()]) setAuto(id, 'off','a página do escritório ficou fechada');
    }, AUTO_OFF_AFTER_MS);
  });
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as ClientMsg;
      if (msg.type === 'get_tasks') send(ws, tasksMsg());
      else if (msg.type === 'add_task' || msg.type === 'complete_task' || msg.type === 'edit_task' || msg.type === 'delete_task') send(ws, boardWrite(msg));
      else if (msg.type === 'get_case') send(ws, caseHistoryMsg(msg.caseId));
      else handle(msg);
    } catch {
      // ignore malformed messages
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Escritório rodando em http://${HOST}:${PORT}  (log simples: /log)`);
  console.log(`Caso atual: "${sessions.current.title}" · até ${usage.maxManagers} caso(s) e ${usage.maxConcurrent} especialista(s) ao mesmo tempo`);
});
