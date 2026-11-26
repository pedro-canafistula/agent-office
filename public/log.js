// Simple live log of every office event. All event text is rendered with textContent (never as HTML).
const STATUS_PT = {
  idle: 'parado', queued: 'na fila', thinking: 'pensando', using_tool: 'usando ferramenta',
  waiting_approval: 'aguardando aprovação', done: 'concluído', error: 'erro',
};
const KIND_PT = {
  user: 'você', text: 'texto', tool: 'ferramenta', tool_result: 'retorno', handoff: 'passa →',
  handoff_result: '← volta', result: 'resultado', status: 'status', limit: 'limite', notice: 'aviso',
  approval: 'aprovação?', approval_resolved: 'decisão', auto_approved: 'auto ✓',
};

const logEl = document.getElementById('log');
const agentsEl = document.getElementById('agents');
const bannersEl = document.getElementById('banners');
const targetEl = document.getElementById('target');
const textEl = document.getElementById('text');
const connEl = document.getElementById('conn');

let ws;
let filter = null; // null = all agents
const statusDot = new Map();
const showStatus = new URLSearchParams(location.search).has('status');

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function banner(text, level) {
  bannersEl.append(el('div', `banner ${level}`, text));
}

function setAgents(agents) {
  agentsEl.replaceChildren();
  targetEl.replaceChildren();
  const all = el('button', 'chip', 'Todos');
  all.type = 'button';
  all.setAttribute('aria-pressed', 'true');
  all.onclick = () => applyFilter(null);
  agentsEl.append(all);
  for (const a of agents) {
    const chip = el('button', 'chip');
    chip.type = 'button';
    chip.dataset.agent = a.id;
    chip.setAttribute('aria-pressed', 'false');
    chip.title = `${a.name} (${a.room})`;
    const dot = el('span', 'dot idle');
    const st = el('span', 'st', STATUS_PT.idle);
    chip.append(dot, el('span', '', a.id), st);
    chip.onclick = () => applyFilter(a.id);
    agentsEl.append(chip);
    statusDot.set(a.id, { dot, st });
    const opt = el('option', '', a.id === 'MANAGER' ? 'Gerente' : `@${a.id}`);
    opt.value = a.id;
    targetEl.append(opt);
  }
}

function applyFilter(agent) {
  filter = agent;
  for (const chip of agentsEl.children) {
    chip.setAttribute('aria-pressed', String((chip.dataset.agent ?? null) === agent));
  }
  for (const row of logEl.children) row.hidden = agent !== null && row.dataset.agent !== agent;
}

function describe(ev) {
  switch (ev.type) {
    case 'status': return STATUS_PT[ev.status] + (ev.detail ? ` — ${ev.detail}` : '');
    case 'tool': return `${ev.tool}: ${ev.input}`;
    case 'tool_result': return (ev.isError ? '[erro] ' : '') + ev.output;
    case 'handoff': return `${ev.to}${ev.model ? ` [${ev.model}]` : ''}\n${ev.task}\nContexto: ${ev.context || '(nenhum)'}`;
    case 'handoff_result': return `${ev.to}${ev.isError ? ' [erro]' : ''}\n${ev.summary}`;
    case 'result': return ev.text;
    case 'approval': return `Pede aprovação para ${ev.tool} (${ev.reason}): ${ev.summary}`;
    case 'approval_resolved': return ev.allow ? 'Aprovado' : `Negado${ev.message ? `: ${ev.message}` : ''}`;
    case 'auto_approved': return `Aprovado pelo ${ev.level === 'full' ? 'auto total' : 'modo auto'}: ${ev.tool} (${ev.reason}): ${ev.summary}`;
    case 'limit': {
      const when = ev.resetsAt ? `, libera em ${new Date(ev.resetsAt * 1000).toLocaleString('pt-BR')}` : '';
      return `Limite de uso: ${ev.status}${ev.limitType ? ` (${ev.limitType})` : ''}${when}`;
    }
    default: return ev.text ?? '';
  }
}

function addEvent(ev) {
  if (ev.type === 'status') {
    const s = statusDot.get(ev.agent);
    if (s) {
      s.dot.className = `dot ${ev.status}`;
      s.st.textContent = STATUS_PT[ev.status] ?? ev.status;
      s.st.title = ev.detail ?? '';
    }
    if (!showStatus) return;
  }
  if (ev.type === 'limit') banner(describe(ev), 'err');
  const stick = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 40;
  const isErr = ev.isError || (ev.type === 'status' && ev.status === 'error');
  const row = el('div', `row ${ev.type}${isErr ? ' err' : ''}`);
  row.dataset.agent = ev.agent;
  row.hidden = filter !== null && ev.agent !== filter;
  row.append(
    el('span', 't', new Date(ev.ts).toLocaleTimeString('pt-BR')),
    el('span', 'a', ev.agent),
    el('span', 'k', KIND_PT[ev.type] ?? ev.type),
    el('span', 'm', describe(ev)),
  );
  logEl.append(row);
  while (logEl.children.length > 2000) logEl.firstChild.remove();
  if (stick) logEl.scrollTop = logEl.scrollHeight;
}

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { connEl.textContent = 'conectado'; connEl.className = 'conn on'; };
  ws.onclose = () => {
    connEl.textContent = 'desconectado'; connEl.className = 'conn off';
    setTimeout(connect, 2000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'hello') {
      bannersEl.replaceChildren();
      for (const w of msg.warnings) banner(w, 'warn');
      setAgents(msg.agents);
      logEl.replaceChildren();
      for (const ev of msg.history) addEvent(ev);
      applyFilter(filter);
    } else if (msg.type === 'event') {
      addEvent(msg.event);
    } else if (msg.type === 'state' && msg.limit) {
      banner(`Limite de uso atingido. Novos pedidos estão bloqueados (use a tela principal para liberar).`, 'err');
    }
  };
}

document.getElementById('composer').onsubmit = (e) => {
  e.preventDefault();
  const text = textEl.value.trim();
  if (!text || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'chat', agent: targetEl.value, text }));
  textEl.value = '';
};
textEl.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); document.getElementById('composer').requestSubmit(); }
};
document.getElementById('newcase').onclick = () => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'new_case' }));
};

connect();
