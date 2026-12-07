// Office UI. Event text from agents is always inserted as text nodes, never parsed as HTML.
// Chat rendering, approval cards and the composer live in chatview.js (shared with the pop-out chat, chat.js).
const MODE_PT = { readonly: 'somente leitura', ask: 'pergunta antes de alterar', 'auto-local': 'edita a própria pasta', 'ask-local': 'grava só na própria pasta, com aprovação', ask_agent: 'só delega (ask_agent)' };
const MAX_PER_AGENT = 600;

const floorEl = $('floor');
const chatLog = $('chat-log');
const drawer = $('drawer');
const drawerLog = $('drawer-log');

let ws;
let agents = [];
let hasTasks = false;        // the server has a tasksFile, so the reception shows the task board
const desks = new Map();    // id -> { status }
const stores = new Map();   // id -> events[]
const settleTimers = new Map();
let openAgent = null;
let drawerMode = 'case';   // "case": talks inside the open case; "direct": its own conversation (a case of kind "agent")
let drawerCase = null;     // case id of the direct conversation in the drawer (null until its first message opens it)
let directStore = [];      // events of that direct conversation
let directWait = false;    // the first message of a direct conversation was sent and its case is not known yet
const lastDirect = new Map(); // agent id -> its latest direct conversation (this page)
// Several cases can run at once. The screen shows one (currentCase); events of the others only move the map,
// the activity strip and their approval cards.
let currentCase = null;
const caseTitles = new Map();
let busyCases = new Set();
let autoCases = new Set();  // cases in auto mode (common approvals pass on their own)
let autoFull = new Set();   // subset of autoCases in "Auto total" (also writes/shell of agents with allowFullAuto)
const busyBy = new Map();   // agent id -> Map(caseId -> busy status)
const caseName = (id) => caseTitles.get(id) ?? 'outro caso';

// ---------- office floor (pixel map in world.js) ----------
// One manager figure per manager slot (maxManagers): MANAGER is slot 1, MANAGER2 slot 2... Only visual: each figure
// shows the case its slot is serving, from managerSlots in the server state. There is a single manager agent.
let maxManagers = 1;
let managerSlots = [];      // case id in each manager slot, or null
const mgrStatus = new Map(); // case id -> last manager status { status, detail }
const appliedMgr = new Map(); // figure id -> "status|detail" last shown
const slotIds = () => Array.from({ length: maxManagers }, (_, i) => (i ? `${MANAGER}${i + 1}` : MANAGER));
const isMgr = (id) => slotIds().includes(id);
// The figure serving this case (slot 1 when the case has no slot, e.g. replaying history).
function mgrFig(cid) {
  const i = managerSlots.indexOf(cid);
  return i > 0 ? `${MANAGER}${i + 1}` : MANAGER;
}
const who = (agent, cid) => (agent === MANAGER ? mgrFig(cid) : agent);

function buildFloor() {
  desks.clear();
  appliedMgr.clear();
  const extra = slotIds().slice(1).map((id, i) => ({
    id, label: `GERENTE ${i + 2}`, name: `Gerente (vaga ${i + 2})`, room: 'Recepção',
    purpose: 'Mesmo gerente, outra vaga: mostra o caso que esta vaga está atendendo.',
  }));
  const figures = agents.flatMap((a) => (a.id === MANAGER ? [{ ...a, label: maxManagers > 1 ? 'GERENTE 1' : a.id }, ...extra] : [a]));
  for (const a of figures) desks.set(a.id, { status: 'idle' });
  World.build(floorEl, figures, { board: hasTasks, open: (id) => (isMgr(id) ? openSlot(id) : id === 'BOARD' ? openBoard() : openDrawer(id)) });
  renderManagers();
}

// Clicking a manager figure opens the case of its slot (or the chat, when it is the open case or the slot is free).
function openSlot(id) {
  const cid = managerSlots[slotIds().indexOf(id)];
  if (cid && cid === pane2.cid) $('chat2-text').focus();
  else if (cid && cid !== currentCase) send({ type: 'switch_case', id: cid });
  else $('chat-text').focus();
}

function renderManagers() {
  slotIds().forEach((id, i) => {
    const cid = managerSlots[i];
    const st = cid ? mgrStatus.get(cid) ?? { status: 'thinking' } : { status: 'idle' };
    const key = `${st.status}|${st.detail ?? ''}`;
    if (appliedMgr.get(id) !== key) {
      appliedMgr.set(id, key);
      setStatus(id, st.status, st.detail);
    }
    const name = maxManagers > 1 ? `GERENTE ${i + 1}` : MANAGER;
    World.setLabel(id, cid ? `${name} · ${clip(caseName(cid), 22)}` : maxManagers > 1 ? `${name} · livre` : name,
      cid ? `Vaga ${i + 1}: caso "${caseName(cid)}". Clique para abrir.` : `Vaga ${i + 1} do gerente: livre`);
  });
  const mine = mgrStatus.get(currentCase)?.status ?? 'idle';
  $('mgr-status').textContent = STATUS_PT[mine] ?? mine;
  const other = mgrStatus.get(pane2.cid)?.status ?? 'idle';
  $('mgr2-status').textContent = STATUS_PT[other] ?? other;
}

function setStatus(id, status, detail) {
  const d = desks.get(id);
  if (!d) return;
  clearTimeout(settleTimers.get(id));
  // Keep "done"/"error" visible for a moment before going back to idle.
  if (status === 'idle' && (d.status === 'done' || d.status === 'error') && live) {
    settleTimers.set(id, setTimeout(() => applyStatus(id, 'idle'), d.status === 'error' ? 8000 : 4000));
    return;
  }
  applyStatus(id, status, detail);
}

function applyStatus(id, status, detail) {
  const d = desks.get(id);
  d.status = status;
  World.setStatus(id, status);
  if (status === 'using_tool' && detail) say(id, detail);
  else if (status === 'waiting_approval') say(id, `Pedindo aprovação: ${detail ?? ''}`);
  else if (status === 'queued') say(id, 'Na fila, esperando vaga…');
  else if (status === 'error') say(id, `Erro${detail ? `: ${detail}` : ''}`);
  else if (status === 'thinking' && detail === 'resuming session') say(id, 'Retomando o caso…');
  else if (status === 'thinking' && detail === 'new session') say(id, 'Começando…');
  else if (status === 'idle') say(id, '');
}

function say(id, text) {
  World.say(id, clip(text, 90));
}

// An agent (the manager above all) may be busy in more than one case: the desk shows the open case's status first,
// then any other case where it is still working.
function onStatus(ev, cid, here) {
  // The manager runs once per case: its status goes to the figure of the slot serving that case.
  if (ev.agent === MANAGER) {
    mgrStatus.set(cid, { status: ev.status, detail: ev.detail });
    return renderManagers();
  }
  let m = busyBy.get(ev.agent);
  if (!m) busyBy.set(ev.agent, (m = new Map()));
  if (BUSY.has(ev.status)) m.set(cid, ev.status); else m.delete(cid);
  const mine = m.get(currentCase);
  if (BUSY.has(ev.status) && (here || !mine)) return setStatus(ev.agent, ev.status, ev.detail);
  if (mine) return setStatus(ev.agent, mine);
  const other = [...m.values()][0];
  if (other) setStatus(ev.agent, other);
  else setStatus(ev.agent, ev.status, ev.detail);
}

// ---------- activity strip: continuous feedback while agents work ----------
const BUSY = new Set(['queued', 'thinking', 'using_tool', 'waiting_approval']);
const activity = new Map(); // "caseId|agent id" -> { id, cid, status, detail, since, last }
let activityTimer = 0;
const fmtTime = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const caseActive = (cid = currentCase) => [...activity.values()].some((a) => a.cid === cid);

function trackActivity(ev, cid) {
  const t = Date.parse(ev.ts) || Date.now();
  const key = `${cid}|${ev.agent}`;
  const a = activity.get(key);
  if (ev.type === 'status') {
    if (!BUSY.has(ev.status)) activity.delete(key);
    else activity.set(key, {
      id: ev.agent,
      cid,
      status: ev.status,
      detail: ev.status === 'waiting_approval' ? 'esperando você aprovar' : ev.status === 'queued' ? 'esperando vaga' : a?.detail ?? '',
      since: a?.since ?? t,
      last: t,
    });
  } else if (a && ev.type === 'handoff') {
    a.detail = `esperando a resposta de ${ev.to}`;
    a.last = t;
  } else if (a && (ev.type === 'tool' || ev.type === 'text') && !/ask_agent$/.test(ev.tool ?? '')) {
    a.detail = ev.type === 'tool' ? `${ev.tool}: ${clip(ev.input, 80)}` : `escrevendo: ${clip(firstLine(ev.text), 80)}`;
    a.last = t;
  } else return;
  renderActivity();
}

function activityRow(a, now) {
  const id = a.id;
  const elsewhere = a.cid !== currentCase;
  const row = el('button', `act s-${a.status}`);
  row.type = 'button';
  const quiet = now - a.last;
  row.append(
    el('span', 'act-dot'),
    el('strong', '', (id === MANAGER ? 'Gerente' : id) + (elsewhere ? ` · ${clip(caseName(a.cid), 24)}` : '')),
    el('span', 'act-st', STATUS_PT[a.status] ?? a.status),
    el('span', 'act-detail', a.detail),
    el('span', 'act-time', quiet > 15000 ? `${fmtTime(now - a.since)} · sem novidade há ${fmtTime(quiet)}` : fmtTime(now - a.since)),
  );
  row.title = elsewhere ? `Caso "${caseName(a.cid)}" (clique para abrir): ${a.detail}` : a.detail;
  row.onclick = () => (a.cid === pane2.cid ? $('chat2-text').focus() : elsewhere ? openCase(a.cid) : id === MANAGER ? $('chat-text').focus() : openDrawer(id));
  return row;
}

function renderActivity() {
  const now = Date.now();
  // The open case first.
  const rows = [...activity.values()].sort((x, y) => (x.cid === currentCase ? 0 : 1) - (y.cid === currentCase ? 0 : 1));
  for (const box of [$('activity'), $('drawer-activity')]) {
    box.hidden = activity.size === 0;
    box.replaceChildren(...rows.map((a) => activityRow(a, now)));
  }
  // "Parar" stops only the open case.
  for (const b of document.querySelectorAll('.stop')) b.hidden = !caseActive(stopCase(b));
  $('chat2-stop').hidden = !pane2.cid || !caseActive(pane2.cid);
  if (activity.size && !activityTimer) activityTimer = setInterval(renderActivity, 1000);
  if (!activity.size && activityTimer) { clearInterval(activityTimer); activityTimer = 0; }
}

function updateTitle() {
  const open = [...approvals.values()].filter((a) => !a.result && pendingIds.has(a.ev.id)).length;
  const late = lastTasks?.today?.late?.length ?? 0;
  const lateTag = late ? `(${late}⚠) ` : '';
  document.title = open ? `${lateTag}(${open}) Aprovação pendente · Escritório` : `${lateTag}Escritório de Agentes`;
  // The board covers the chat: warn in its header, and the button closes it to show the card.
  const warn = $('board-approval');
  warn.hidden = !open;
  warn.textContent = `⚠ ${open} aprovação(ões) pendente(s)`;
}

// ---------- chat panels (manager) ----------
// Pane 1 follows the open case (currentCase); pane 2 shows another case side by side (pane2.cid).
const pane1 = { log: chatLog, last: '' };
const pane2 = { log: $('chat2-log'), last: '', cid: null, wait: 0 };
function chatAppend(node) { paneAppend(pane1, node); }
const notice = (text) => chatAppend(el('div', 'msg notice', text));

// ---------- drawer (one agent) ----------
function openAgentDrawer(id) { openDrawer(id); }
function openDrawer(id) {
  const a = agents.find((x) => x.id === id);
  if (!a) return;
  if (openAgent !== id) { drawerMode = 'case'; drawerCase = null; directStore = []; } // another specialist: back to "dentro do caso"
  openAgent = id;
  $('drawer-title').textContent = `${a.id} · ${a.name}`;
  $('drawer-sub').textContent = `Sala ${a.room} · pasta ${a.folder}`;
  const info = $('drawer-info');
  info.replaceChildren();
  for (const [k, v] of [['Função', a.purpose], ['Quando usar', a.whenToUse], ['Pode alterar', a.canChange], ['Permissão', MODE_PT[a.mode] ?? a.mode]]) {
    info.append(el('dt', '', k), el('dd', '', v));
  }
  $('aws-panel').hidden = !a.kiro;
  renderAws();
  syncDetails();
  renderDrawerMode();
  refillDrawer();
  drawer.hidden = false;
  drawerLog.scrollTop = drawerLog.scrollHeight;
  $('drawer-text').focus();
}

function refillDrawer() {
  drawerLog.replaceChildren();
  const direct = drawerMode === 'direct';
  let last = '';
  for (const ev of direct ? directStore : stores.get(openAgent) ?? []) last = renderDrawerEvent(ev, last, direct);
  drawerLastText = last;
  drawerLog.scrollTop = drawerLog.scrollHeight;
}

// The drawer always says where the conversation goes, so a specialist is never taken for the manager.
function renderDrawerMode() {
  const a = agents.find((x) => x.id === openAgent);
  if (!a) return;
  const direct = drawerMode === 'direct';
  $('mode-case').setAttribute('aria-pressed', String(!direct));
  $('mode-direct').setAttribute('aria-pressed', String(direct));
  const badge = $('drawer-badge');
  badge.className = 'drawer-badge ' + (direct ? 'direct' : 'incase');
  badge.textContent = direct
    ? (drawerCase
      ? 'Conversa direta com ' + a.id + ' · caso próprio "' + clip(caseName(drawerCase), 50) + '"; o gerente não participa'
      : 'Conversa direta com ' + a.id + ' · a primeira mensagem abre um caso próprio (🔧), separado do caso aberto')
    : 'Dentro do caso "' + clip(caseName(currentCase), 50) + '" · o gerente enxerga esta conversa e ' + a.id + ' conhece o caso';
  $('direct-opts').hidden = !direct;
  $('direct-summary-wrap').hidden = !(direct && !drawerCase);
  $('direct-tools').hidden = !(direct && drawerCase);
  const auto = Boolean(drawerCase) && autoCases.has(drawerCase);
  $('direct-auto').textContent = auto ? '⚡ Auto ligado' : 'Auto: desligado';
  $('direct-auto').classList.toggle('auto-on', auto);
  $('direct-auto').setAttribute('aria-pressed', String(auto));
  $('drawer-text').placeholder = direct ? 'Conversa direta com ' + a.id + ' (sem o gerente)' : 'Fale com ' + a.id + ' dentro do caso aberto (sem passar pelo gerente)';
}

// Shows a direct conversation (caseId) in the drawer, or an empty one that its first message will open (null).
function setDirect(caseId) {
  drawerMode = 'direct';
  drawerCase = caseId;
  directStore = [];
  if (caseId) {
    lastDirect.set(openAgent, caseId);
    dropCaseToasts(caseId); // its cards are in the drawer now
    send({ type: 'get_case', caseId });
  }
  renderDrawerMode();
  refillDrawer();
}
function openDirect(c) {
  openDrawer(c.agent);
  setDirect(c.id);
}
// A case of the list or a pop-up: direct conversations open in the drawer, the others switch the manager's chat.
function openCase(cid) {
  const c = caseList.find((x) => x.id === cid);
  if (c?.kind === 'agent' && agents.some((a) => a.id === c.agent)) openDirect(c);
  else send({ type: 'switch_case', id: cid });
}
$('mode-case').onclick = () => {
  if (drawerMode === 'case') return;
  drawerMode = 'case'; drawerCase = null; directStore = [];
  renderDrawerMode();
  refillDrawer();
};
$('mode-direct').onclick = () => {
  if (drawerMode === 'direct') return;
  const last = lastDirect.get(openAgent);
  setDirect(last && caseTitles.has(last) ? last : null);
  $('drawer-text').focus();
};
$('direct-new').onclick = () => { lastDirect.delete(openAgent); setDirect(null); $('drawer-text').focus(); };
$('direct-auto').onclick = () => {
  if (!drawerCase) return;
  if (autoCases.has(drawerCase)) return send({ type: 'auto_mode', caseId: drawerCase, level: 'off' });
  if (confirm('Ligar o modo auto nesta conversa direta com ' + openAgent + '?\n\nAs aprovações comuns (escritas na pasta do agente, shell sem regra especial) passam sozinhas. Produção, destrutivo, fora da pasta e configurações de segurança continuam pedindo.')) {
    send({ type: 'auto_mode', caseId: drawerCase, level: 'basic' });
  }
};
$('direct-del').onclick = () => {
  if (drawerCase && confirm('Excluir esta conversa direta com ' + openAgent + '? O histórico dela é apagado e não dá para desfazer.')) send({ type: 'delete_case', id: drawerCase });
};
// "Ocultar detalhes": Função, Quando usar, Pode alterar and Permissão of the specialist. Kept in this browser.
let detailsHidden = (() => { try { return localStorage.getItem('office.drawer.details') === '0'; } catch { return false; } })();
function syncDetails() {
  $('drawer-info').hidden = detailsHidden;
  $('info-toggle').textContent = detailsHidden ? 'Mostrar detalhes' : 'Ocultar detalhes';
}
$('info-toggle').onclick = () => { detailsHidden = !detailsHidden; try { localStorage.setItem('office.drawer.details', detailsHidden ? '0' : '1'); } catch { /* private mode: not kept */ } syncDetails(); };

function renderDrawerEvent(ev, lastText, replay = false) {
  let node = null;
  switch (ev.type) {
    case 'user': node = el('div', 'msg user', userText(ev)); break;
    case 'text': node = el('div', 'msg agent'); node.append(renderMd(ev.text)); lastText = ev.text; break;
    case 'result':
      if (ev.text !== lastText) { node = el('div', 'msg agent'); node.append(renderMd(ev.text)); }
      lastText = '';
      break;
    case 'tool': node = el('div', 'ev tool', `⚙ ${ev.tool}: ${ev.input}`); break;
    case 'tool_result': node = el('div', `ev${ev.isError ? ' err' : ''}`, `↳ ${clip(ev.output, 240)}`); break;
    case 'notice': node = el('div', 'msg notice', ev.text); break;
    case 'approval': node = approvalCard(ev, replay); break;
    case 'auto_approved': node = autoLine(ev); break;
    case 'limit': node = el('div', 'msg error', limitText(ev)); break;
    case 'handoff': node = el('div', 'msg small', `Recebeu tarefa do gerente${ev.model ? ` (${ev.model})` : ''}: ${clip(firstLine(ev.task), 90)}`); break;
    case 'status':
      if (ev.status === 'error') node = el('div', 'msg error', `Erro: ${ev.detail ?? ''}`);
      else if (ev.status === 'waiting_approval') node = el('div', 'msg notice', `Aguardando aprovação: ${ev.detail ?? ''}`);
      break;
  }
  if (node) scrollStick(drawerLog, () => drawerLog.append(node));
  return lastText;
}
let drawerLastText = '';

function closeDrawer() { drawer.hidden = true; openAgent = null; drawerMode = 'case'; drawerCase = null; directStore = []; renderAws(); }

// ---------- AWS credentials panel (agent with kiro) ----------
// The pasted text goes straight to the server in its own message and the field is cleared; the page only ever
// receives the session view back (identity and times), never the keys.
let aws = { active: false };
let awsTimer = 0;
const fmtLeft = (iso) => {
  const min = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60000));
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min` : `${min} min`;
};

function renderAws() {
  const panel = $('aws-panel');
  const visible = !drawer.hidden && !panel.hidden;
  if (visible && aws.active && !awsTimer) awsTimer = setInterval(renderAws, 60000);
  if ((!visible || !aws.active) && awsTimer) { clearInterval(awsTimer); awsTimer = 0; }
  if (!visible) return;
  const status = $('aws-status');
  status.textContent = !aws.active ? 'sem sessão' : aws.verifying ? 'verificando…' : 'ativa';
  status.className = `pill${aws.active ? (aws.verifying ? ' wait' : ' on') : ''}`;
  const info = $('aws-info');
  info.replaceChildren();
  const row = (k, v, cls) => { const dd = el('dd', cls, v); info.append(el('dt', '', k), dd); };
  if (aws.active) {
    const id = aws.identity;
    if (id) {
      row('Conta', id.account);
      row(id.permissionSet ? 'Permission set' : 'Role', id.permissionSet ?? id.role,
        id.readOnly === true ? 'good' : id.readOnly === false ? 'bad' : '');
      if (id.readOnly === false) row('Atenção', 'este permission set não parece ser só leitura', 'bad');
      else if (id.readOnly === null) row('Atenção', 'não sei se este permission set é só leitura; confira', 'bad');
      row('ARN', id.arn);
    } else if (aws.verifying) row('Identidade', 'verificando pelo kiro (sts get-caller-identity)…');
    row('Expira', aws.expiryKnown ? `em ${fmtLeft(aws.expiresAt)}` : `no primeiro ExpiredToken (máx. ${fmtLeft(aws.expiresAt)})`);
    row('Consultas', aws.allowAllCases?.includes(currentCase) ? 'todas liberadas neste caso' : 'pedem aprovação a cada vez');
  }
  $('aws-error').hidden = !aws.error;
  $('aws-error').textContent = aws.error ?? '';
  $('aws-end').disabled = !aws.active;
}

$('aws-form').onsubmit = (e) => {
  e.preventDefault();
  const box = $('aws-text');
  const text = box.value;
  box.value = '';
  const hours = Number($('aws-hours').value);
  if (text.trim()) send({ type: 'aws_creds', text, hours: hours > 0 ? hours : undefined });
};
$('aws-end').onclick = () => send({ type: 'aws_end' });

// ---------- task board (reads and writes the tasksFile through the server) ----------
const board = $('board');
let selectedTask = null;
let selectedTaskData = null; // the chosen open task as the server sent it (feeds the edit form)
let pendingEdit = false;     // an "edit_task" was sent and its answer has not come yet
let pendingNewTask = null; // the last "Nova tarefa" sent, resent with force after confirming a similar one
let pendingDockTask = false; // that "Nova tarefa" came from the form in the dock under the map
// t: a task chosen in the dock under the map, opened already selected.
function openBoard(t = null) {
  selectTask(t);
  $('board-new').hidden = true;
  $('board-editform').hidden = true;
  $('board-msg').hidden = true;
  board.hidden = false;
  if (lastTasks) renderTasks(lastTasks);
  else $('board-list').replaceChildren(el('p', 'muted', 'Carregando…'));
  const sel = t && $('board-list').querySelector('.task[aria-selected="true"]');
  if (sel) { sel.scrollIntoView({ block: 'nearest' }); sel.focus(); } else $('board-close').focus();
  send({ type: 'get_tasks' });
}
function closeBoard() { board.hidden = true; }

// Last task list from the server, kept even with the board closed: it feeds the top pill, the map badge and the title.
let lastTasks = null;
let lastTasksDay = '';
const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localDay = () => dayOf(new Date());
function updateTaskIndicators() {
  const n = hasTasks ? (lastTasks?.items?.length ?? 0) : 0;
  const late = hasTasks ? (lastTasks?.today?.late?.length ?? 0) : 0;
  const pill = $('tasks-pill');
  pill.hidden = !n;
  pill.textContent = late ? `⚠ ${late} atrasada(s)` : `${n} pendente(s)`;
  pill.classList.toggle('late', late > 0);
  World.setSpotBadge('BOARD', late ? `⚠ ${late}` : n ? String(n) : '', late > 0);
  updateTitle();
}
$('tasks-pill').onclick = () => openBoard();
// Lateness depends on the date: refresh when the tab comes back and when the day changes while it stays open.
const refetchTasks = () => { if (hasTasks) send({ type: 'get_tasks' }); };
document.addEventListener('visibilitychange', () => { if (!document.hidden) refetchTasks(); });
setInterval(() => { if (!document.hidden && lastTasksDay && lastTasksDay !== localDay()) refetchTasks(); }, 60000);

function boardMsg(text, error) {
  const p = pendingDockTask ? $('dock-msg') : !$('board-editform').hidden ? $('edit-msg') : $('board-new').hidden ? $('board-msg') : $('new-msg');
  p.textContent = text;
  p.className = `board-msg${error ? ' error' : ''}`;
  p.hidden = false;
}

// The "Hoje" block (same view as /hoje, computed by the server without a model).
function renderToday(s, items) {
  const box = $('board-today');
  box.hidden = !s?.open;
  if (!s?.open) return box.replaceChildren();
  const first = items.find((t) => t.id === s.order[0]);
  const late = s.late.length ? `${s.late.length} atrasada(s)` : 'nenhuma atrasada';
  box.replaceChildren(
    el('strong', '', `Hoje · ${s.open} aberta(s), ${s.doing} em andamento`),
    el('span', s.late.length ? 'late' : '', `${late} · ${s.soon.length} vence(m) em até 7 dias · ${s.p1} P1 · ${s.security.length} de segurança`),
    ...(first ? [el('span', '', `Comece por: ${clip(first.title, 100)}`)] : []),
  );
}

// The case already working on each open task ({ taskId: { id, title } }), sent by the server with the list.
let boardCases = {};
const taskCase = (id) => { const c = id && boardCases[id]; return c && caseTitles.has(c.id) ? c : null; };

// The action bar only exists while an open task is chosen.
function selectTask(t) {
  selectedTask = t?.id ?? null;
  selectedTaskData = t ?? null;
  $('board-form').hidden = !t;
  if (!t) return;
  $('board-selected').textContent = t.title;
  $('board-start').textContent = t.section === 'todo' ? 'Iniciar com o gerente' : 'Continuar com o gerente';
  const c = taskCase(t.id);
  $('board-resume').hidden = !c;
  $('board-resume').title = c ? `Abre o caso "${c.title}", onde você já trabalhou nesta tarefa` : '';
}

// One card. Open tasks are buttons (click again to unselect); completed ones are only for reading.
// With onPick (the dock under the map) a click hands the task over instead of selecting it here.
function taskCard(t, today, security, onPick) {
  const done = t.section === 'done';
  const late = !done && t.due && t.due < today;
  const card = el(done ? 'div' : 'button', `task${late ? ' is-late' : ''}${done ? ' is-done' : ''}`);
  card.title = [t.title, ...t.notes].join('\n');
  const top = el('span', 't-top');
  top.append(el('span', `prio ${t.prio}`, t.prio), el('span', 't-title', t.title));
  card.append(top);
  const ref = t.notes.find((n) => /^ref:/i.test(n));
  const closed = t.notes.find((n) => /^concluída em/i.test(n));
  const chips = el('span', 't-chips');
  if (late) {
    const days = Math.round((new Date(`${today}T12:00:00`) - new Date(`${t.due}T12:00:00`)) / 864e5);
    chips.append(el('span', 'late', `⚠ atrasada há ${days} dia${days === 1 ? '' : 's'}`));
  }
  if (closed) chips.append(el('span', '', closed));
  if (t.due) chips.append(el('span', '', `prazo ${t.due}`));
  if (t.postponed) chips.append(el('span', 'postponed', `postergada ${t.postponed}x`));
  if (ref) chips.append(el('span', '', ref));
  if (security.has(t.id)) chips.append(el('span', 'sec', 'segurança'));
  if (chips.childElementCount) card.append(chips);
  const notes = t.notes.filter((n) => n !== ref && n !== closed).join(' · ');
  if (notes) card.append(el('span', 't-notes', clip(notes, 140)));
  if (done) return card;
  card.type = 'button';
  if (onPick) {
    card.onclick = () => onPick(t);
    return card;
  }
  card.setAttribute('role', 'option');
  card.setAttribute('aria-selected', String(selectedTask === t.id));
  card.onclick = () => {
    selectTask(selectedTask === t.id ? null : t);
    for (const x of $('board-list').querySelectorAll('button.task')) x.setAttribute('aria-selected', String(x === card && selectedTask === t.id));
  };
  return card;
}

// Board views: "board" (kanban), "today" and "week" (Monday to Sunday). Both preferences live in this browser only.
const DONE_MAX = 100; // done() in the server sends at most the last 100
const boardPref = (k, d) => { try { return localStorage.getItem(`office.board.${k}`) ?? d; } catch { return d; } };
const setBoardPref = (k, v) => { try { localStorage.setItem(`office.board.${k}`, v); } catch { /* private mode: not kept */ } };
let boardView = ['board', 'today', 'week'].includes(boardPref('view', 'board')) ? boardPref('view', 'board') : 'board';
let showDone = boardPref('showdone', '0') === '1'; // completed tasks start hidden

const doneDay = (t) => t.notes.find((n) => /^concluída em/i.test(n))?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '';
const byPrio = (a, b) => a.prio.localeCompare(b.prio) || (a.due ?? '9999').localeCompare(b.due ?? '9999');
const dayAdd = (day, n) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); return dayOf(d); };
const WEEKDAYS = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];

function boardColumn(label, tasks, ctx, o = {}) {
  const head = el('h3', '', label);
  head.append(el('span', 'count', o.count ?? String(tasks.length)));
  const cards = el('div', 'kanban-cards');
  if (!o.readOnly && !ctx.onPick) {
    cards.setAttribute('role', 'listbox');
    cards.setAttribute('aria-label', label);
  }
  if (tasks.length) cards.append(...tasks.map((t) => taskCard(t, ctx.today, ctx.security, ctx.onPick)));
  else cards.append(el('p', 'muted', o.empty ?? 'Nada aqui.'));
  const col = el('section', `kanban-col${o.cls ? ` ${o.cls}` : ''}`);
  col.append(head, cards);
  return col;
}

function boardColumns(msg, ctx) {
  const open = [...(msg.items ?? [])].sort(byPrio);
  const doneAll = msg.done ?? [];
  const late = open.filter((t) => t.due && t.due < ctx.today);
  if (boardView === 'today') {
    const cols = [
      boardColumn('Atrasadas', late, ctx, { cls: late.length ? 'has-late' : '' }),
      boardColumn('Vencem hoje', open.filter((t) => t.due === ctx.today), ctx),
      boardColumn('Em andamento, sem prazo para hoje', open.filter((t) => t.section === 'doing' && !(t.due && t.due <= ctx.today)), ctx),
    ];
    if (showDone) cols.push(boardColumn('Concluídas hoje', doneAll.filter((t) => doneDay(t) === ctx.today), ctx, { readOnly: true }));
    return cols;
  }
  if (boardView === 'week') {
    const mon = dayAdd(ctx.today, -((new Date(`${ctx.today}T12:00:00`).getDay() + 6) % 7));
    const days = WEEKDAYS.map((_, i) => dayAdd(mon, i));
    const cols = [boardColumn('Atrasadas', late, ctx, { cls: late.length ? 'has-late' : '' })];
    days.forEach((day, i) => {
      const tasks = [...open.filter((t) => t.due === day), ...(showDone ? doneAll.filter((t) => doneDay(t) === day) : [])];
      cols.push(boardColumn(`${WEEKDAYS[i]} ${day.slice(8)}/${day.slice(5, 7)}`, tasks, ctx, { cls: day === ctx.today ? 'is-today' : '', empty: '—' }));
    });
    cols.push(boardColumn('Depois da semana ou sem prazo', open.filter((t) => !t.due || t.due > days[6]), ctx));
    return cols;
  }
  const cols = [
    boardColumn('A fazer', open.filter((t) => t.section === 'todo'), ctx),
    boardColumn('Em andamento', open.filter((t) => t.section === 'doing'), ctx),
  ];
  if (showDone) {
    cols.push(boardColumn('Concluídas', doneAll, ctx, {
      readOnly: true,
      count: doneAll.length >= DONE_MAX ? `últimas ${doneAll.length}` : String(doneAll.length),
      empty: msg.done ? 'Nada aqui.' : 'Reinicie o servidor para ver as concluídas.',
    }));
  }
  return cols;
}

function renderTasks(msg) {
  const list = $('board-list');
  const items = msg.items ?? [];
  boardCases = msg.cases ?? {};
  // The board is repainted after a change: keep the selection only if the task is still open.
  selectTask(items.find((t) => t.id === selectedTask));
  renderToday(msg.today, items);
  if (msg.error) return list.replaceChildren(el('p', 'msg error', msg.error));
  const ctx = { today: msg.today?.today ?? localDay(), security: new Set(msg.today?.security ?? []) };
  const tops = [...list.querySelectorAll('.kanban-cards')].map((c) => c.scrollTop);
  const cols = boardColumns(msg, ctx);
  list.className = `kanban view-${boardView}`;
  list.style.setProperty('--cols', String(cols.length));
  list.replaceChildren(...cols);
  list.querySelectorAll('.kanban-cards').forEach((c, i) => { c.scrollTop = tops[i] ?? 0; });
}

function syncBoardControls() {
  for (const b of document.querySelectorAll('.seg [data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === boardView));
  $('board-showdone').checked = showDone;
}
for (const b of document.querySelectorAll('.seg [data-view]')) {
  b.onclick = () => { boardView = b.dataset.view; setBoardPref('view', boardView); syncBoardControls(); if (lastTasks) { renderTasks(lastTasks); renderDock(lastTasks); } };
}
$('board-showdone').onchange = (e) => { showDone = e.target.checked; setBoardPref('showdone', showDone ? '1' : '0'); if (lastTasks) { renderTasks(lastTasks); renderDock(lastTasks); } };
syncBoardControls();

// Dock under the map: the same columns as the board (same view and "Mostrar concluídas"), only for reading.
// A click on a card opens the full board with that task chosen. Shown or hidden is kept in this browser.
const dock = $('board-dock');
let dockOn = boardPref('dock', '1') === '1';
function syncDock() {
  dock.hidden = !hasTasks || !dockOn;
  $('dock-toggle').hidden = !hasTasks;
  $('dock-toggle').setAttribute('aria-pressed', String(dockOn));
  if (!dock.hidden) renderDock(lastTasks);
}
function renderDock(msg) {
  if (dock.hidden) return;
  const list = $('dock-list');
  const s = msg?.today;
  const today = $('dock-today');
  today.textContent = s?.open ? `Hoje · ${s.open} aberta(s), ${s.doing} em andamento · ${s.late.length ? `${s.late.length} atrasada(s)` : 'nenhuma atrasada'}` : '';
  today.classList.toggle('late', Boolean(s?.late?.length));
  if (!msg) return list.replaceChildren(el('p', 'muted', 'Carregando…'));
  const ctx = { today: s?.today ?? localDay(), security: new Set(s?.security ?? []), onPick: (t) => openBoard(t) };
  const cols = boardColumns(msg, ctx);
  list.className = `kanban dock-list view-${boardView}`;
  list.style.setProperty('--cols', String(cols.length));
  list.replaceChildren(...cols);
}
const setDock = (on) => { dockOn = on; setBoardPref('dock', on ? '1' : '0'); syncDock(); };
$('dock-hide').onclick = () => setDock(false);
$('dock-toggle').onclick = () => {
  setDock(!dockOn);
  if (dockOn) dock.scrollIntoView({ behavior: 'smooth', block: 'start' }); // show where it went
};
$('dock-open').onclick = () => openBoard();
$('dock-add').onclick = () => {
  $('dock-new').hidden = false;
  $('dock-msg').hidden = true;
  $('dock-title-in').focus();
};
$('dock-new-cancel').onclick = () => { $('dock-new').hidden = true; pendingDockTask = false; };
$('dock-new').onsubmit = (e) => {
  e.preventDefault();
  pendingNewTask = { title: $('dock-title-in').value, prio: $('dock-prio').value, due: $('dock-due').value, ref: '', notes: '', section: $('dock-section').value };
  pendingDockTask = send({ type: 'add_task', task: pendingNewTask });
};

$('board-close').onclick = closeBoard;
$('board-approval').onclick = closeBoard;
board.onclick = (e) => { if (e.target === board) closeBoard(); };
$('board-done').onclick = () => {
  if (!selectedTask || !confirm(`Mover para "Concluídas" no caderno, com a data de hoje?\n\n${$('board-selected').textContent}`)) return;
  send({ type: 'complete_task', id: selectedTask });
};
$('board-delete').onclick = () => {
  if (!selectedTask || !confirm(`EXCLUIR esta tarefa do caderno? Isso apaga a linha e não dá para desfazer.

${$('board-selected').textContent}`)) return;
  send({ type: 'delete_task', id: selectedTask });
};
$('board-add').onclick = () => {
  $('board-new').hidden = false;
  $('board-msg').hidden = true;
  $('new-msg').hidden = true;
  $('new-title').focus();
};
$('new-cancel').onclick = () => { $('board-new').hidden = true; };
// Edit the chosen open task (title, priority, due date, notes). Completed tasks have no edit button: read-only.
$('board-edit').onclick = () => {
  const t = selectedTaskData;
  if (!t) return;
  $('edit-title').value = t.title;
  $('edit-prio').value = t.prio;
  $('edit-due').value = t.due ?? '';
  $('edit-notes').value = t.notes.join('\n');
  $('edit-msg').hidden = true;
  $('board-editform').hidden = false;
  $('edit-title').focus();
};
$('edit-cancel').onclick = () => { $('board-editform').hidden = true; };
$('edit-clear-due').onclick = () => { $('edit-due').value = ''; };
$('board-editform').onsubmit = (e) => {
  e.preventDefault();
  if (!selectedTask || pendingEdit) return;
  if (!confirm(`Gravar as alterações desta tarefa no caderno?\n\n${$('edit-title').value}`)) return;
  pendingEdit = send({
    type: 'edit_task', id: selectedTask,
    task: { title: $('edit-title').value, prio: $('edit-prio').value, due: $('edit-due').value, notes: $('edit-notes').value },
  });
};
$('board-new').onsubmit = (e) => {
  e.preventDefault();
  pendingNewTask = {
    title: $('new-title').value, prio: $('new-prio').value, due: $('new-due').value,
    ref: $('new-ref').value, notes: $('new-notes').value, section: $('new-section').value,
  };
  send({ type: 'add_task', task: pendingNewTask });
};
// Answer to a board write (only this page gets it; the new list comes as a "tasks" message).
function onTaskResult(msg) {
  if (pendingEdit) {
    pendingEdit = false;
    if (msg.ok) {
      // The edited line has a new id (it is a hash of the line): choose it again so the action bar stays.
      $('board-editform').hidden = true;
      if (msg.id) selectedTask = msg.id;
      if (lastTasks) renderTasks(lastTasks);
    }
    boardMsg(msg.text, !msg.ok);
    return;
  }
  if (msg.similar && pendingNewTask && confirm(`${msg.text}\n\nCriar mesmo assim, como outra tarefa?`)) {
    send({ type: 'add_task', task: pendingNewTask, force: true });
    return;
  }
  if (msg.ok && pendingNewTask && msg.text.startsWith('Tarefa criada')) {
    pendingNewTask = null;
    if (pendingDockTask) $('dock-new').reset();
    else { $('board-new').reset(); $('board-new').hidden = true; }
  }
  boardMsg(msg.text, !msg.ok);
  pendingDockTask = false;
}
// Opens the case where this task was already being worked on, without sending anything to the manager.
$('board-resume').onclick = () => {
  const c = taskCase(selectedTask);
  if (!c) return;
  if (c.id !== currentCase) send({ type: 'switch_case', id: c.id });
  closeBoard();
  $('chat-text').focus();
};
$('board-form').onsubmit = (e) => {
  e.preventDefault();
  if (!selectedTask) return;
  const c = taskCase(selectedTask);
  if (c && $('board-newcase').checked && !confirm(`Esta tarefa já tem um caso: "${c.title}".\n\nAbrir outro caso novo mesmo assim? (Cancelar e usar "Continuar de onde parei" mantém tudo num caso só.)`)) return;
  if (send({ type: 'start_task', id: selectedTask, message: $('board-note').value, newCase: $('board-newcase').checked })) {
    $('board-note').value = '';
    closeBoard();
    $('chat-text').focus();
  }
};

// ---------- system notifications (Windows toast via service worker, sw.js) ----------
// Pending approvals (with Aprovar/Negar buttons) and finished manager turns. Only while the page is hidden or
// unfocused: with the page in front you already see the card. The text comes from events already masked by redact.ts.
const NOTIFY_KEY = 'office.notify';
const notifyBtn = $('notify-btn');
let swReg = null;
const notifySupported = 'Notification' in window && 'serviceWorker' in navigator;
const notifyOn = () => notifySupported && Notification.permission === 'granted' && localStorage.getItem(NOTIFY_KEY) === '1';

function drawNotifyBtn() {
  if (!notifySupported) { notifyBtn.hidden = true; return; }
  const denied = Notification.permission === 'denied';
  notifyBtn.textContent = notifyOn() ? 'Notificações: ligadas' : 'Ativar notificações';
  notifyBtn.setAttribute('aria-pressed', String(notifyOn()));
  notifyBtn.title = denied
    ? 'O navegador bloqueou as notificações deste site: libere em Configurações do site (cadeado na barra de endereço).'
    : 'Avisa no Windows quando uma aprovação for necessária (com Aprovar/Negar) e quando o gerente terminar.';
}
async function registerSw() {
  if (!notifySupported || swReg) return swReg;
  try { swReg = await navigator.serviceWorker.register('/sw.js'); } catch { swReg = null; }
  return swReg;
}
notifyBtn.onclick = async () => {
  if (!notifySupported) return;
  if (notifyOn()) {
    localStorage.setItem(NOTIFY_KEY, '0');
  } else {
    if (Notification.permission === 'default') await Notification.requestPermission();
    if (Notification.permission === 'granted') {
      localStorage.setItem(NOTIFY_KEY, '1');
      if (await registerSw()) {
        swReg.showNotification('Escritório de Agentes', { body: 'Notificações ativadas.', tag: 'office-test' });
      }
    }
  }
  drawNotifyBtn();
};
if (notifyOn()) registerSw();
drawNotifyBtn();

// Clicks on the notification buttons arrive from sw.js. Only approvals still waiting are answered.
if (notifySupported) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    const m = e.data;
    if (m?.type === 'office-approval' && typeof m.id === 'string' && pendingIds.has(m.id)) {
      send({ type: 'approval', id: m.id, allow: m.allow === true });
    } else if (m?.type === 'office-open' && typeof m.caseId === 'string') {
      send({ type: 'switch_case', id: m.caseId });
    }
  });
}

async function notify(title, body, tag, data, buttons) {
  const reg = swReg ?? (await registerSw());
  if (!reg) return;
  reg.showNotification(title, {
    body, tag, data, renotify: true, icon: '/favicon.ico',
    ...(buttons ? { requireInteraction: true, actions: [{ action: 'allow', title: 'Aprovar' }, { action: 'deny', title: 'Negar' }] } : {}),
  });
}
async function closeNotification(tag) {
  if (!swReg) return;
  for (const n of await swReg.getNotifications({ tag })) n.close();
}
function notifyEvent(ev, cid) {
  if (!notifyOn() || (!document.hidden && document.hasFocus())) return;
  if (ev.type === 'approval') {
    const line = `${ev.agent} · ${ev.tool} · ${clip(firstLine(ev.summary), 110)}`;
    notify(`Aprovação pendente · ${caseName(cid)}`, line, `appr-${ev.id}`, { kind: 'approval', id: ev.id, caseId: cid }, true);
  } else if (ev.type === 'result' && isMgr(ev.agent)) {
    const text = ev.isError ? 'terminou com erro' : clip(firstLine(ev.text), 120) || 'concluído';
    notify(`Caso concluído · ${caseName(cid)}`, text, `done-${cid}`, { kind: 'done', caseId: cid });
  }
}

// ---------- event routing ----------
function store(id, ev) {
  if (!stores.has(id)) stores.set(id, []);
  const arr = stores.get(id);
  arr.push(ev);
  if (arr.length > MAX_PER_AGENT) arr.shift();
}

// fromHistory: events of the case being opened (old logs have no caseId).
function onEvent(ev, fromHistory = false) {
  const cid = ev.caseId ?? currentCase;
  const here = fromHistory || cid === currentCase;
  if (ev.type === 'approval') {
    approvals.set(ev.id, { ev, cards: new Set(), result: null });
  } else if (ev.type === 'approval_resolved') {
    resolveCards(ev);
    dropToast(ev.id);
    closeNotification(`appr-${ev.id}`);
    updateTitle();
    return;
  }
  if (ev.type === 'approval' && live) pendingIds.add(ev.id);
  if (live) notifyEvent(ev, cid);
  trackActivity(ev, cid);
  if (ev.type === 'status') onStatus(ev, cid, here);
  if (drawerCase && cid === drawerCase) return directEvent(ev);
  if (!here) return otherCase(ev, cid);
  store(ev.agent, ev);
  // The specialist's drawer also shows the handoff it received.
  if (ev.type === 'handoff') store(ev.to, { ...ev, agent: ev.to });

  const fig = mgrFig(cid);
  if (ev.type === 'text') say(who(ev.agent, cid), firstLine(ev.text));
  else if (ev.type === 'result' && !ev.isError) say(who(ev.agent, cid), `Pronto: ${firstLine(ev.text)}`);
  else if (ev.type === 'handoff') {
    say(fig, `Delegando para ${ev.to}…`);
    say(ev.to, `Tarefa do gerente: ${firstLine(ev.task)}`);
    if (live) World.visit(fig, ev.to);
  } else if (ev.type === 'handoff_result') {
    say(fig, `Lendo a resposta de ${ev.to}…`);
    if (live) World.goHome(fig);
  }
  if (ev.type === 'approval') updateTitle();

  renderChat(ev, pane1);
  if (drawerMode === 'case' && openAgent && (ev.agent === openAgent || (ev.type === 'handoff' && ev.to === openAgent))) {
    drawerLastText = renderDrawerEvent(ev.type === 'handoff' ? { ...ev, agent: ev.to } : ev, drawerLastText);
  }
}

// Events of the direct conversation shown in the drawer. With the drawer elsewhere, its approvals still show as a pop-up.
function directEvent(ev) {
  directStore.push(ev);
  if (directStore.length > MAX_PER_AGENT) directStore.shift();
  if (drawerMode === 'direct' && !drawer.hidden) drawerLastText = renderDrawerEvent(ev, drawerLastText);
  else if (ev.type === 'approval') showToast(ev, ev.caseId ?? drawerCase);
  if (ev.type === 'approval') updateTitle();
}

function fillDirect(msg) {
  directStore = [];
  for (const ev of msg.history) {
    if (ev.type === 'approval_resolved') { resolveCards(ev); continue; }
    if (ev.type === 'approval' && !approvals.has(ev.id)) approvals.set(ev.id, { ev, cards: new Set(), result: null });
    directStore.push(ev);
  }
  if (drawerMode === 'direct') refillDrawer();
}

// Another case: its approvals still need you, and you get a heads-up when its manager answers. The rest stays in
// that case's log (switch to it to read), unless the case is open in the 2nd chat.
function otherCase(ev, cid) {
  // The other case's manager figure still walks to the specialists, so both managers are seen working.
  const slot = managerSlots.indexOf(cid);
  if (live && slot >= 0 && (ev.type === 'handoff' || ev.type === 'handoff_result')) {
    const fig = mgrFig(cid);
    say(fig, ev.type === 'handoff' ? `Delegando para ${ev.to}…` : `Lendo a resposta de ${ev.to}…`);
    if (ev.type === 'handoff') World.visit(fig, ev.to);
    else World.goHome(fig);
  }
  if (cid === pane2.cid) {
    renderChat(ev, pane2);
    if (ev.type === 'approval') updateTitle();
    return;
  }
  if (ev.type === 'approval') {
    showToast(ev, cid);
    updateTitle();
  } else if (live && ev.agent === MANAGER && ev.type === 'result' && !popped.has(cid)) {
    chatAppend(el('div', 'msg notice', `Caso "${caseName(cid)}": o gerente respondeu. Troque para esse caso para ler.`));
  } else if (live && ev.type === 'limit') {
    chatAppend(el('div', 'msg error', limitText(ev)));
  }
}

// Approvals of cases not shown in a chat of this page: a pop-up in the bottom-left corner, never in another case's chat.
const toasts = $('approval-toasts');
function showToast(ev, cid) {
  if (toasts.querySelector(`[data-id="${CSS.escape(ev.id)}"]`)) return;
  const box = el('div', 'toast');
  box.dataset.id = ev.id;
  box.dataset.cid = cid;
  const open = el('button', 'btn ghost', 'Abrir caso');
  open.type = 'button';
  open.onclick = () => openCase(cid);
  const card = approvalCard(ev);
  card.querySelector('.row-btns')?.append(open);
  box.append(card);
  toasts.append(box);
  toasts.hidden = false;
}
// Resolved (here, in another window or by timeout): show the verdict for a moment, then go away.
function dropToast(id, delay = 1500) {
  const box = toasts.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!box) return;
  setTimeout(() => { box.remove(); toasts.hidden = !toasts.childElementCount; }, delay);
}
function dropCaseToasts(cid) {
  for (const box of toasts.querySelectorAll('.toast')) if (box.dataset.cid === cid) dropToast(box.dataset.id, 0);
}

// ---------- connection ----------
function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(msg)); return true; }
  return false;
}

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { $('conn').textContent = 'conectado'; $('conn').className = 'conn on'; };
  ws.onclose = () => {
    $('conn').textContent = 'desconectado'; $('conn').className = 'conn off';
    setTimeout(connect, 2000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'state') {
      applyState(msg);
    } else if (msg.type === 'hello') {
      live = false;
      agents = msg.agents;
      hasTasks = msg.tasks;
      maxManagers = msg.maxManagers ?? 1;
      mgrStatus.clear();
      const prev = currentCase;
      currentCase = msg.currentCase;
      for (const c of msg.cases) caseTitles.set(c.id, c.title);
      stores.clear();
      activity.clear();
      busyBy.clear();
      approvals.clear();
      toasts.replaceChildren();
      toasts.hidden = true;
      pendingIds = new Set(msg.pending.map((p) => p.id));
      $('banners').replaceChildren(...msg.warnings.map((w) => el('div', 'banner warn', w)));
      buildFloor();
      updateTaskIndicators(); // the map was rebuilt: put the board badge back
      syncDock();
      refetchTasks();
      chatLog.replaceChildren();
      for (const ev of msg.history) onEvent(ev, true);
      if (!msg.history.length) chatAppend(el('div', 'msg small', 'Fale com o gerente aqui. No mapa, ande até um agente e aperte X (ou clique nele) para ver o log e falar direto.'));
      // Open approvals of other cases, then who is working right now in any case.
      for (const p of msg.pending) if (!approvals.has(p.id)) onEvent({ type: 'approval', ...p });
      for (const ev of msg.live) onEvent(ev);
      // Opening or switching a case starts at the latest message.
      chatLog.scrollTop = chatLog.scrollHeight;
      if (openAgent) {
        openDrawer(openAgent);
        if (drawerCase) send({ type: 'get_case', caseId: drawerCase });
      }
      live = true;
      updateTitle();
      // 2nd chat: reload its case (events may have been missed). Opening its case in the main chat swaps the two.
      const want = pane2.cid ?? (prev === null ? localStorage.getItem(PANE2_KEY) : null);
      if (want) openSecond(want === currentCase ? prev : want);
    } else if (msg.type === 'agent_case') {
      // The server opened the case of a direct conversation started in this drawer.
      directWait = false;
      if (drawerMode === 'direct' && openAgent === msg.agent && !drawerCase) {
        drawerCase = msg.caseId;
        lastDirect.set(msg.agent, msg.caseId);
        renderDrawerMode();
      }
    } else if (msg.type === 'case_history') {
      if (msg.caseId === drawerCase) fillDirect(msg);
      else fillSecond(msg);
    } else if (msg.type === 'aws') {
      aws = msg;
      renderAws();
    } else if (msg.type === 'tasks') {
      lastTasks = msg.error ? lastTasks : msg;
      lastTasksDay = localDay();
      updateTaskIndicators();
      renderDock(lastTasks);
      if (!board.hidden) renderTasks(msg);
    } else if (msg.type === 'task_result') {
      if (!board.hidden || pendingDockTask) onTaskResult(msg);
    } else if (msg.type === 'event') {
      onEvent(msg.event);
    }
  };
}

// Cases, concurrency and usage-limit state pushed by the server.
function applyState(s) {
  currentCase = s.currentCase;
  busyCases = new Set(s.busyCases);
  autoCases = new Set(s.autoCases ?? []);
  autoFull = new Set(s.autoFull ?? []);
  managerSlots = s.managerSlots ?? [];
  caseList = s.cases;
  caseTitles.clear();
  for (const c of s.cases) caseTitles.set(c.id, c.title);
  // The direct conversation in the drawer was deleted: back to an empty one.
  if (drawerCase && !caseTitles.has(drawerCase)) {
    lastDirect.delete(openAgent);
    if (openAgent && !drawer.hidden) setDirect(null); else { drawerCase = null; drawerMode = 'case'; }
  }
  if (pane2.cid && (!caseTitles.has(pane2.cid) || pane2.cid === currentCase)) closeSecond();
  renderSecondSelect();
  renderManagers();
  const sel = $('case-select');
  // ● marks cases with agents working right now; ⚡ cases in auto mode.
  sel.replaceChildren(...s.cases.map((c) => {
    const o = el('option', '', `${autoFull.has(c.id) ? '⚡⚡ ' : autoCases.has(c.id) ? '⚡ ' : ''}${busyCases.has(c.id) ? '● ' : ''}${c.title} · ${new Date(c.updatedAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`);
    o.value = c.id;
    o.selected = c.id === s.currentCase;
    return o;
  }));
  $('slots').textContent = `Capacidade: até ${s.maxManagers} caso${s.maxManagers > 1 ? 's' : ''} e ${s.maxConcurrent} especialista${s.maxConcurrent > 1 ? 's' : ''} por vez`;
  renderActivity();
  renderAuto();
  if (openAgent) renderDrawerMode();
  $('limit-banner').hidden = !s.limit;
  if (s.limit) $('limit-text').textContent = `${limitText(s.limit)} Novos pedidos estão bloqueados.`;
}

// Auto mode of the open case: button in the top bar, and pill in the chat.
function renderAuto() {
  const on = autoCases.has(currentCase);
  const full = autoFull.has(currentCase);
  const btn = $('auto-toggle');
  btn.textContent = full ? '⚡⚡ AUTO TOTAL' : on ? '⚡ AUTO LIGADO' : 'Auto: desligado';
  btn.classList.toggle('auto-on', on);
  btn.classList.toggle('auto-full', full);
  btn.setAttribute('aria-pressed', String(on));
  $('auto-pill').hidden = !on;
  $('auto-pill').textContent = full ? '⚡⚡ AUTO TOTAL' : '⚡ AUTO';
  $('auto-pill').classList.toggle('auto-full', full);
}

// ---------- 2nd chat: another case side by side ----------
const PANE2_KEY = 'office.chat2';
let caseList = []; // cases from the last state, most recent first

function openSecond(cid) {
  if (!cid || cid === currentCase || !caseTitles.has(cid) || popped.has(cid)) return closeSecond();
  pane2.cid = cid;
  localStorage.setItem(PANE2_KEY, cid);
  $('chat2').hidden = false;
  renderSecondSelect();
  renderManagers();
  renderActivity();
  pane2.last = '';
  pane2.log.replaceChildren(el('div', 'msg small', 'Carregando a conversa do caso…'));
  clearTimeout(pane2.wait);
  pane2.wait = setTimeout(() => pane2.log.replaceChildren(el('div', 'msg error', 'O servidor não mandou a conversa. Se o escritório foi atualizado agora, ele precisa ser reiniciado para o 2º chat funcionar.')), 5000);
  send({ type: 'get_case', caseId: cid });
  layoutPanes();
}

function closeSecond() {
  clearTimeout(pane2.wait);
  pane2.cid = null;
  localStorage.removeItem(PANE2_KEY);
  $('chat2').hidden = true;
  pane2.log.replaceChildren();
  layoutPanes();
}

// History of the 2nd chat's case, sent by the server on get_case. Live events of that case come through otherCase.
function fillSecond(msg) {
  if (msg.caseId !== pane2.cid) return;
  clearTimeout(pane2.wait);
  dropCaseToasts(msg.caseId); // its cards are now in the 2nd chat
  pane2.log.replaceChildren();
  pane2.last = '';
  for (const ev of msg.history) {
    if (ev.type === 'approval_resolved') { resolveCards(ev); continue; }
    if (ev.type === 'approval' && !approvals.has(ev.id)) approvals.set(ev.id, { ev, cards: new Set(), result: null });
    renderChat(ev, pane2, true);
  }
  if (!pane2.log.childElementCount) paneAppend(pane2, el('div', 'msg small', 'Este caso ainda não tem conversa.'));
  pane2.log.scrollTop = pane2.log.scrollHeight;
}

function renderSecondSelect() {
  if (!pane2.cid) return;
  const list = caseList.length ? caseList : [...caseTitles].map(([id, title]) => ({ id, title }));
  $('chat2-case').replaceChildren(...list.filter((c) => c.id !== currentCase && !popped.has(c.id) && c.kind !== 'agent').map((c) => {
    const o = el('option', '', `${busyCases.has(c.id) ? '● ' : ''}${c.title}`);
    o.value = c.id;
    o.selected = c.id === pane2.cid;
    return o;
  }));
}

$('chat2-open').onclick = () => {
  if (pane2.cid) return $('chat2-text').focus();
  // A case that is running first, else the most recent one.
  const others = caseList.filter((c) => c.id !== currentCase && !popped.has(c.id) && c.kind !== 'agent');
  const pick = others.find((c) => busyCases.has(c.id)) ?? others[0];
  if (pick) openSecond(pick.id);
  else chatAppend(el('div', 'msg small', 'Não há outro caso para abrir. Crie um em "Novo caso"; depois o caso de agora pode ser aberto no 2º chat.'));
};
$('chat2-close').onclick = closeSecond;
$('chat2-case').onchange = (e) => openSecond(e.target.value);
$('chat2-stop').onclick = () => pane2.cid && send({ type: 'cancel', caseId: pane2.cid });

// ---------- pop-out chat: a case's manager chat in its own window (/chat?case=<id>, chat.js) ----------
// The windows say on a BroadcastChannel which case they show; a case in a window leaves the 2nd chat.
const popped = new Set(); // cases open in a pop-out window
const chatChannel = new BroadcastChannel('office.chat');
chatChannel.onmessage = ({ data }) => {
  if (typeof data?.cid !== 'string') return;
  if (data.type === 'here') {
    popped.add(data.cid);
    if (pane2.cid === data.cid) closeSecond();
  } else if (data.type === 'bye') popped.delete(data.cid);
  renderSecondSelect();
};
chatChannel.postMessage({ type: 'who' });

// One window per case (named by the case): opening it again only brings it to the front.
function popOut(cid) {
  if (!cid) return;
  const w = open('', `office-chat-${cid}`, 'popup,width=460,height=720');
  if (!w) return notice('O navegador bloqueou a janela. Libere os pop-ups para esta página e tente de novo.');
  if (w.location.href === 'about:blank') w.location.replace(`/chat?case=${encodeURIComponent(cid)}`);
  w.focus();
  popped.add(cid);
  if (pane2.cid === cid) closeSecond();
}
$('chat1-pop').onclick = () => popOut(currentCase);
$('chat2-pop').onclick = () => popOut(pane2.cid);

// ---------- chat panels: side of the map and width, saved in this browser ----------
const LAYOUT_KEY = 'office.chatLayout';
const PANE_W = 380;
const PANE_MIN = 280;
const paneEls = [$('chat1'), $('chat2')];
const layoutPrefs = (() => { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY)) ?? {}; } catch { return {}; } })();
const pref = (i) => (layoutPrefs[i] ??= { side: 'right', w: PANE_W });
const saveLayout = () => localStorage.setItem(LAYOUT_KEY, JSON.stringify(layoutPrefs));
const maxW = () => Math.max(PANE_MIN + 20, Math.round(innerWidth * 0.6));

function layoutPanes() {
  paneEls.forEach((p, i) => {
    const { side, w } = pref(i);
    p.dataset.side = side;
    // Left panes come before the map, right ones after it; pane 1 stays next to the map.
    p.style.order = String((side === 'left' ? -1 : 1) * (i + 1));
    p.style.setProperty('--w', `${Math.min(Math.max(w, PANE_MIN), maxW())}px`);
  });
}

paneEls.forEach((p, i) => {
  p.querySelector('.side-btn').onclick = () => {
    pref(i).side = pref(i).side === 'left' ? 'right' : 'left';
    saveLayout();
    layoutPanes();
  };
  // Drag the header: drops on the left or right half of the window dock the chat on that side.
  const head = p.querySelector('.chat-head');
  head.onpointerdown = (e) => {
    if (e.button !== 0 || e.target.closest('button, select')) return;
    const layout = p.parentElement;
    const x0 = e.clientX;
    let side = null;
    head.setPointerCapture(e.pointerId);
    head.onpointermove = (m) => {
      if (side === null && Math.abs(m.clientX - x0) < 8) return;
      const r = layout.getBoundingClientRect();
      side = m.clientX < r.left + r.width / 2 ? 'left' : 'right';
      p.classList.add('dragging');
      layout.classList.toggle('drop-left', side === 'left');
      layout.classList.toggle('drop-right', side === 'right');
    };
    head.onpointerup = head.onpointercancel = (u) => {
      head.onpointermove = head.onpointerup = head.onpointercancel = null;
      p.classList.remove('dragging');
      layout.classList.remove('drop-left', 'drop-right');
      if (side && u.type === 'pointerup') { pref(i).side = side; saveLayout(); layoutPanes(); }
    };
  };
  // Drag the inner edge to change the width; double click goes back to the default.
  const grip = p.querySelector('.chat-resize');
  grip.onpointerdown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = p.getBoundingClientRect().width;
    const left = pref(i).side === 'left';
    grip.setPointerCapture(e.pointerId);
    p.classList.add('resizing');
    grip.onpointermove = (m) => {
      pref(i).w = Math.round(Math.min(Math.max(w0 + (left ? m.clientX - x0 : x0 - m.clientX), PANE_MIN), maxW()));
      layoutPanes();
    };
    grip.onpointerup = grip.onpointercancel = () => {
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
      p.classList.remove('resizing');
      saveLayout();
    };
  };
  grip.ondblclick = () => { pref(i).w = PANE_W; saveLayout(); layoutPanes(); };
});
addEventListener('resize', layoutPanes);
layoutPanes();

wireComposer('chat-form', 'chat-text', () => MANAGER, () => currentCase, notice);
// "Conversa direta" without a case yet: the first message asks the server to open one (and to send the case summary, if ticked).
wireComposer('drawer-form', 'drawer-text', () => openAgent, () => (drawerMode === 'direct' ? drawerCase ?? (directWait ? null : currentCase) : currentCase), notice, () => {
  if (drawerMode !== 'direct' || drawerCase) return {};
  directWait = true;
  setTimeout(() => { directWait = false; }, 5000);
  return { directNew: true, withSummary: $('direct-summary').checked };
});
wireComposer('chat2-form', 'chat2-text', () => MANAGER, () => pane2.cid, notice);
$('drawer-close').onclick = closeDrawer;
// Stops the manager and the specialists of the open case only; other cases keep running.
// The drawer's "Parar" stops its direct conversation when one is shown there.
function stopCase(b) { return b.closest('#drawer') && drawerMode === 'direct' && drawerCase ? drawerCase : currentCase; }
for (const b of document.querySelectorAll('.stop')) b.onclick = () => send({ type: 'cancel', caseId: stopCase(b) });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (e.target === $('chat-text') && caseActive()) send({ type: 'cancel', caseId: currentCase });
  else if (e.target === $('chat2-text') && pane2.cid && caseActive(pane2.cid)) send({ type: 'cancel', caseId: pane2.cid });
  else if (!board.hidden && !$('board-new').hidden) $('board-new').hidden = true;
  else if (!board.hidden) closeBoard();
  else if (!drawer.hidden) closeDrawer();
});
// With the board open, keys must not walk the map figure or open a desk behind it (Esc still closes it).
window.addEventListener('keydown', (e) => { if (!board.hidden && e.key !== 'Escape') e.stopPropagation(); }, true);
$('auto-toggle').onclick = () => {
  // Cycle: off → ⚡ auto → ⚡⚡ auto total → off. Each step up asks for confirmation.
  if (autoFull.has(currentCase)) return send({ type: 'auto_mode', caseId: currentCase, level: 'off' });
  if (autoCases.has(currentCase)) {
    const okFull = confirm([
      `Subir para AUTO TOTAL no caso "${caseName(currentCase)}"?`,
      '',
      'Por 30 minutos, além das aprovações comuns, passam sozinhas (sem cartão, registradas no log):',
      '• escritas (Write/Edit) dentro da pasta do agente;',
      '• comandos de shell que gravam arquivos dentro da pasta do agente (caminhos relativos);',
      '• outros comandos de shell comuns dos agentes de ask-local.',
      'Vale só para agentes com "allowFullAuto": true no agents.json.',
      '',
      'Continuam pedindo aprovação: executar scripts (.ps1, -File, -EncodedCommand, iex, Start-Process, Add-Type, & chamada, download encadeado), comandos destrutivos, regras alwaysAsk, produção do Elastic, escritas fora da pasta, configurações de segurança do escritório, ferramentas externas que escrevem.',
      'Atenção: um agente que leia texto de terceiros (logs, alertas, tickets) pode ser induzido a gravar arquivos. Confira a política de segurança da empresa antes de usar.',
      '',
      'Depois de 30 minutos volta ao modo auto comum. Também desliga com Parar, ao excluir o caso, ao reiniciar o servidor ou com a página fechada por 1 minuto.',
    ].join('\n'));
    if (okFull) send({ type: 'auto_mode', caseId: currentCase, level: 'full' });
    else if (confirm('Desligar o modo auto deste caso?')) send({ type: 'auto_mode', caseId: currentCase, level: 'off' });
    return;
  }
  const ok = confirm([
    `Ligar o modo auto no caso "${caseName(currentCase)}"?`,
    '',
    'As aprovações comuns deste caso passam sozinhas (ficam registradas no log do caso).',
    'Continuam pedindo aprovação: produção do Elastic (chave admin, escritas e objetos de cluster), comandos destrutivos, escritas fora da pasta do agente, mudanças nas configurações de segurança do escritório, ferramentas externas que escrevem e escritas por shell de agentes somente leitura.',
    '',
    'Continua ligado se você trocar de caso. Desliga sozinho com Parar, ao excluir o caso, ao reiniciar o servidor ou com a página fechada por 1 minuto.',
  ].join('\n'));
  if (ok) send({ type: 'auto_mode', caseId: currentCase, level: 'basic' });
};
$('newcase').onclick = () => send({ type: 'new_case' });
// Two clicks to delete: the first arms the button for a few seconds (the ⋯ menu stays open meanwhile).
let delTimer = 0;
$('delcase').onclick = (e) => {
  const btn = e.currentTarget;
  if (!delTimer) {
    btn.textContent = `Clique de novo para excluir "${clip(caseName($('case-select').value), 30)}"`;
    btn.classList.add('armed');
    delTimer = setTimeout(disarmDelete, 4000);
    return;
  }
  disarmDelete();
  topMenu.open = false;
  send({ type: 'delete_case', id: $('case-select').value });
};
function disarmDelete() {
  clearTimeout(delTimer);
  delTimer = 0;
  $('delcase').textContent = 'Excluir caso…';
  $('delcase').classList.remove('armed');
}
// ⋯ menu of the top bar: closes on a click outside, on Esc and after choosing an item (except arming "Excluir").
const topMenu = $('top-menu');
topMenu.ontoggle = () => { if (!topMenu.open) disarmDelete(); };
document.addEventListener('click', (e) => { if (topMenu.open && !topMenu.contains(e.target)) topMenu.open = false; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && topMenu.open) { topMenu.open = false; topMenu.querySelector('summary').focus(); } });
topMenu.querySelector('.menu-pop').addEventListener('click', (e) => {
  const item = e.target.closest('.menu-item');
  if (item && item.id !== 'delcase') topMenu.open = false;
});
$('case-select').onchange = (e) => {
  const id = e.target.value;
  if (caseList.find((c) => c.id === id)?.kind === 'agent') e.target.value = currentCase; // the manager's chat stays on its case
  openCase(id);
};
$('limit-retry').onclick = () => send({ type: 'clear_limit' });

connect();
