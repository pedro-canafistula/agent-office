// Pop-out chat: the manager's chat of one case in its own window (/chat?case=<id>), opened by the ↗ button of the
// office page. Rendering is shared with the office page (chatview.js). It only reads its case (get_case and the live
// events of that case) and never switches the case open on the office page.
const cid = new URLSearchParams(location.search).get('case') ?? '';
const pane = { log: $('pop-log'), last: '' };
const chatAppend = (node) => paneAppend(pane, node);
const caseTitles = new Map();
const caseName = (id) => caseTitles.get(id) ?? 'outro caso';
let ws;
let loaded = false; // history of the case received on this connection
let gone = false;   // the case was deleted
let waitTimer = 0;

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(msg)); return true; }
  return false;
}

function updateHead() {
  const title = caseTitles.get(cid);
  $('pop-case').textContent = gone ? 'Caso excluído' : title ?? 'Carregando…';
  $('pop-case').title = title ?? '';
  const open = [...approvals.values()].filter((a) => !a.result && pendingIds.has(a.ev.id)).length;
  document.title = `${open ? `(${open}) Aprovação pendente · ` : ''}${title ?? 'Chat'} · Escritório`;
}

function setGone() {
  if (gone) return;
  gone = true;
  $('pop-text').disabled = true;
  $('pop-stop').hidden = true;
  chatAppend(el('div', 'msg error', 'Este caso foi excluído. Pode fechar esta janela.'));
  updateHead();
}

// History of the case, sent by the server on get_case.
function fill(msg) {
  if (msg.caseId !== cid) return;
  clearTimeout(waitTimer);
  live = false;
  pane.log.replaceChildren();
  pane.last = '';
  for (const ev of msg.history) {
    if (ev.type === 'approval_resolved') { resolveCards(ev); continue; }
    if (ev.type === 'approval' && !approvals.has(ev.id)) approvals.set(ev.id, { ev, cards: new Set(), result: null });
    renderChat(ev, pane, true);
  }
  if (!pane.log.childElementCount) chatAppend(el('div', 'msg small', 'Este caso ainda não tem conversa.'));
  pane.log.scrollTop = pane.log.scrollHeight;
  live = true;
  loaded = true;
  updateHead();
}

function onEvent(ev) {
  if (ev.type === 'approval_resolved') { resolveCards(ev); return updateHead(); }
  if (ev.caseId !== cid) return;
  if (ev.type === 'approval') {
    approvals.set(ev.id, { ev, cards: new Set(), result: null });
    pendingIds.add(ev.id);
  }
  if (ev.type === 'status' && ev.agent === MANAGER) $('pop-status').textContent = STATUS_PT[ev.status] ?? ev.status;
  renderChat(ev, pane);
  if (ev.type === 'approval') updateHead();
}

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { $('conn').textContent = 'conectado'; $('conn').className = 'conn on'; };
  ws.onclose = () => {
    loaded = false;
    $('conn').textContent = 'desconectado'; $('conn').className = 'conn off';
    setTimeout(connect, 2000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'hello') {
      // Every page gets a hello when the office page switches case: only the titles and open approvals matter here.
      for (const c of msg.cases) caseTitles.set(c.id, c.title);
      pendingIds = new Set(msg.pending.map((p) => p.id));
      if (!msg.cases.some((c) => c.id === cid)) return setGone();
      if (!loaded) {
        send({ type: 'get_case', caseId: cid });
        clearTimeout(waitTimer);
        waitTimer = setTimeout(() => pane.log.replaceChildren(el('div', 'msg error', 'O servidor não mandou a conversa. Se o escritório foi atualizado agora, ele precisa ser reiniciado para esta janela funcionar.')), 5000);
      }
      updateHead();
    } else if (msg.type === 'state') {
      caseTitles.clear();
      for (const c of msg.cases) caseTitles.set(c.id, c.title);
      if (!caseTitles.has(cid)) return setGone();
      $('pop-stop').hidden = !(msg.busyCases ?? []).includes(cid);
      $('pop-auto').hidden = !(msg.autoCases ?? []).includes(cid);
      const full = (msg.autoFull ?? []).includes(cid);
      $('pop-auto').textContent = full ? '⚡⚡ AUTO TOTAL' : '⚡ AUTO';
      $('pop-auto').classList.toggle('auto-full', full);
      updateHead();
    } else if (msg.type === 'case_history') {
      fill(msg);
    } else if (msg.type === 'event') {
      onEvent(msg.event);
    }
  };
}

// The office page keeps this case out of its 2nd chat while this window is open.
const channel = new BroadcastChannel('office.chat');
const here = () => channel.postMessage({ type: 'here', cid });
channel.onmessage = ({ data }) => { if (data?.type === 'who') here(); };
addEventListener('pagehide', () => channel.postMessage({ type: 'bye', cid }));

wireComposer('pop-form', 'pop-text', () => MANAGER, () => (gone ? null : cid), (text) => chatAppend(el('div', 'msg notice', text)));
$('pop-stop').onclick = () => send({ type: 'cancel', caseId: cid });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target === $('pop-text') && !$('pop-stop').hidden) send({ type: 'cancel', caseId: cid });
});

if (cid) {
  here();
  connect();
} else {
  $('pop-case').textContent = 'Nenhum caso';
  $('pop-text').disabled = true;
  chatAppend(el('div', 'msg error', 'Abra esta janela pelo botão ↗ no chat do escritório.'));
}
