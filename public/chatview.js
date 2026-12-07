// Chat rendering shared by the office page (app.js) and the pop-out chat window (chat.js).
// Event text from agents is always inserted as text nodes, never parsed as HTML.
// The page that loads this file defines send(msg) and caseName(id).
const MANAGER = 'MANAGER';
const STATUS_PT = {
  idle: 'parado', queued: 'na fila', thinking: 'pensando', using_tool: 'usando ferramenta',
  waiting_approval: 'aguardando aprovação', done: 'concluído', error: 'erro',
};

const $ = (id) => document.getElementById(id);
let live = false;           // false while replaying history (no animations, old approvals marked expired)
const approvals = new Map(); // approval id -> { ev, cards: Set<HTMLElement>, result }
let pendingIds = new Set();

// ---------- helpers ----------
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.replace(/^[#*\s>-]+/, '').trim()).find(Boolean) ?? '';
function scrollStick(box, fn) {
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  fn();
  if (stick) box.scrollTop = box.scrollHeight;
}

// Minimal safe markdown: headings, lists, code fences, tables, **bold**, `code`.
function inline(parent, text) {
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const tok = m[0];
    parent.append(tok.startsWith('**') ? el('strong', '', tok.slice(2, -2)) : el('code', '', tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}
// Tables (GFM). Cells go through inline(), so they are text nodes like the rest: never HTML.
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
function splitRow(line) {
  // Pipes inside `code` or escaped as \| belong to the cell.
  const s = line.trim().replace(/`[^`]*`/g, (m) => m.replaceAll('|', '\u0000')).replace(/\\\|/g, '\u0000').replace(/^\|/, '').replace(/\|$/, '');
  return s.split('|').map((c) => c.replaceAll('\u0000', '|').trim());
}
const cellAlign = (s) => (/^:-+:$/.test(s) ? 'center' : /-:$/.test(s) ? 'right' : '');
function mdTable(head, aligns, rows) {
  const n = head.length;
  const cell = (tag, text, i) => {
    const c = el(tag);
    if (aligns[i]) c.className = `al-${aligns[i]}`;
    inline(c, text);
    return c;
  };
  const row = (tag, cells) => {
    const tr = el('tr');
    for (let i = 0; i < n; i++) tr.append(cell(tag, cells[i] ?? '', i));
    return tr;
  };
  const table = el('table');
  const thead = el('thead'); thead.append(row('th', head));
  const tbody = el('tbody'); tbody.append(...rows.map((r) => row('td', r)));
  table.append(thead, tbody);
  const wrap = el('div', 'md-table'); wrap.append(table);
  return wrap;
}
function renderMd(text) {
  const root = el('div', 'md');
  const lines = String(text ?? '').split('\n');
  let list = null; let para = null;
  const close = () => { list = null; para = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      const buf = [];
      while (++i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i]);
      root.append(el('pre', '', buf.join('\n'))); close(); continue;
    }
    // GFM table: header row + separator row, then rows until a blank line. No blank line is needed before it.
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('|')) {
      const head = splitRow(line);
      const sep = splitRow(lines[i + 1]);
      if (head.length === sep.length) {
        const rows = [];
        i++;
        while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|') && !lines[i + 1].startsWith('```')) rows.push(splitRow(lines[++i]));
        root.append(mdTable(head, sep.map(cellAlign), rows)); close(); continue;
      }
    }
    // Pipe rows without a separator: with 2+ rows of the same width, the first one is taken as the header.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const buf = [line];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) buf.push(lines[++i]);
      const rows = buf.map(splitRow);
      if (rows.length >= 2 && rows[0].length >= 2 && rows.every((r) => r.length === rows[0].length)) root.append(mdTable(rows[0], [], rows.slice(1)));
      else root.append(el('pre', '', buf.join('\n')));
      close(); continue;
    }
    const q = line.match(/^\s*>\s?(.*)/);
    if (q) {
      const buf = [q[1]];
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1])) buf.push(lines[++i].replace(/^\s*>\s?/, ''));
      const bq = el('blockquote'); bq.append(renderMd(buf.join('\n'))); root.append(bq); close(); continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)/);
    const ul = line.match(/^\s*[-*]\s+(.*)/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)/);
    if (h) { const d = el('div', 'h'); inline(d, h[1]); root.append(d); close(); }
    else if (ul || ol) {
      const tag = ul ? 'UL' : 'OL';
      if (!list || list.tagName !== tag) { list = el(tag.toLowerCase()); root.append(list); }
      const li = el('li'); inline(li, (ul ?? ol)[1]); list.append(li); para = null;
    } else if (!line.trim()) close();
    else {
      if (!para) { para = el('p'); root.append(para); list = null; } else para.append(el('br'));
      inline(para, line);
    }
  }
  return root;
}

// ---------- approvals ----------
function approvalCard(ev, replay = !live) {
  const card = el('div', 'approval');
  if (ev.caseId) card.append(el('div', 'muted', `Caso: ${caseName(ev.caseId)}`));
  card.append(
    el('div', 'who', `${ev.agent} pede aprovação para ${ev.tool}`),
    el('div', 'why', `Motivo: ${ev.reason}`),
    el('pre', '', ev.summary),
  );
  const btns = el('div', 'row-btns');
  const note = el('input');
  note.placeholder = 'Motivo da negação (opcional)';
  note.setAttribute('aria-label', 'Motivo da negação');
  const yes = el('button', 'btn approve', ev.sessionOption ? 'Aprovar só esta consulta' : 'Aprovar');
  const no = el('button', 'btn deny', 'Negar');
  yes.type = no.type = 'button';
  yes.onclick = () => send({ type: 'approval', id: ev.id, allow: true });
  no.onclick = () => send({ type: 'approval', id: ev.id, allow: false, message: note.value });
  btns.append(yes);
  // Write approval: also allow every write in the file's folder for this agent (saved; asks again for anything else).
  if (ev.grantDir) {
    const dir = el('button', 'btn session', 'Aprovar e liberar esta pasta');
    dir.type = 'button';
    dir.title = `Libera toda escrita de ${ev.agent} dentro de ${ev.grantDir}, agora e nas próximas vezes. Segredos e arquivos de segurança do escritório continuam bloqueados.`;
    dir.onclick = () => send({ type: 'approval', id: ev.id, allow: true, grant: true });
    btns.append(dir);
  }
  // query_kiro: one approval for every query of this case until the AWS session expires or is ended.
  if (ev.sessionOption) {
    const all = el('button', 'btn session', 'Permitir todas neste caso (até a sessão AWS acabar)');
    all.type = 'button';
    all.onclick = () => send({ type: 'approval', id: ev.id, allow: true, always: true });
    btns.append(all);
  }
  btns.append(no, note);
  card.append(btns, el('div', 'verdict'));
  const entry = approvals.get(ev.id);
  entry.cards.add(card);
  if (entry.result) markCard(card, entry.result);
  else if (replay && !pendingIds.has(ev.id)) markCard(card, { allow: false, message: 'expirou (servidor reiniciado)' });
  return card;
}

function directStrip(ev, replay = !live) {
  const box = el('div', 'msg direct-strip');
  const open = el('button', 'btn ghost', 'Abrir conversa');
  open.type = 'button';
  open.onclick = () => openAgentDrawer(ev.agent);
  box.append(el('span', '', ev.agent + ' (conversa direta) pede aprovação para ' + ev.tool), open, el('div', 'verdict'));
  const entry = approvals.get(ev.id);
  entry.cards.add(box);
  if (entry.result) markCard(box, entry.result);
  else if (replay && !pendingIds.has(ev.id)) markCard(box, { allow: false, message: 'expirou (servidor reiniciado)' });
  return box;
}

function markCard(card, result) {
  card.classList.add('done');
  const v = card.querySelector('.verdict');
  v.className = `verdict ${result.allow ? 'ok' : 'no'}`;
  v.textContent = result.allow
    ? result.always ? 'Aprovado por você para todas as consultas deste caso nesta sessão AWS' : result.granted ? `Aprovado por você; escrita liberada em ${result.granted}` : 'Aprovado por você'
    : `Negado${result.message ? `: ${result.message}` : ''}`;
}

function resolveCards(ev) {
  const a = approvals.get(ev.id);
  pendingIds.delete(ev.id);
  if (!a) return;
  a.result = { allow: ev.allow, message: ev.message, always: ev.always, granted: ev.granted };
  for (const card of a.cards) markCard(card, a.result);
}

// ---------- manager chat ----------
// A pane is { log: element, last: text of the last manager message } (the result repeats it).
const paneAppend = (p, node) => scrollStick(p.log, () => p.log.append(node));

const userText = (ev) => (ev.images ? `${ev.text}\n📎 ${ev.images} imagem(ns) anexada(s)` : ev.text);

function renderChat(ev, p, replay = !live) {
  const chatAppend = (node) => paneAppend(p, node);
  if (ev.type === 'limit') return chatAppend(el('div', 'msg error', limitText(ev)));
  if (ev.type === 'notice') return chatAppend(el('div', 'msg notice', ev.agent === MANAGER ? ev.text : `${ev.agent}: ${ev.text}`));
  // A specialist the user talks to directly (not through a handoff): its cards live in its drawer; here, one compact line.
  const inDrawer = ev.direct && ev.agent !== MANAGER && typeof openAgentDrawer === 'function';
  if (ev.type === 'approval') return chatAppend(inDrawer ? directStrip(ev, replay) : approvalCard(ev, replay));
  if (ev.type === 'auto_approved') return inDrawer ? undefined : chatAppend(autoLine(ev));
  if (ev.agent !== MANAGER) return;
  switch (ev.type) {
    case 'user': chatAppend(el('div', 'msg user', userText(ev))); break;
    case 'text': {
      p.last = ev.text;
      const m = el('div', 'msg agent'); m.append(renderMd(ev.text)); chatAppend(m); break;
    }
    case 'result':
      if (ev.text !== p.last) { const m = el('div', 'msg agent'); m.append(renderMd(ev.text)); chatAppend(m); }
      p.last = '';
      break;
    case 'handoff': {
      const m = el('div', 'msg handoff');
      const det = el('details');
      const sum = el('summary', '', `Gerente → ${ev.to}: ${clip(firstLine(ev.task), 70)}`);
      if (ev.model) sum.prepend(el('span', `badge model-${ev.model === 'opus' ? 'opus' : 'sonnet'}`, ev.model));
      det.append(sum, el('pre', '', ev.task), el('div', 'muted', `Contexto: ${ev.context || '(nenhum)'}`));
      m.append(det); chatAppend(m); break;
    }
    case 'handoff_result': {
      const m = el('div', 'msg handoff back');
      const det = el('details');
      det.append(el('summary', '', `${ev.to} → Gerente${ev.isError ? ' (erro)' : ''}: ${clip(firstLine(ev.summary), 70)}`));
      det.append(renderMd(ev.summary));
      m.append(det); chatAppend(m); break;
    }
    case 'status':
      if (ev.status === 'error') chatAppend(el('div', 'msg error', `Erro: ${ev.detail ?? ''}`));
      break;
  }
}

function autoLine(ev) {
  const m = el('div', ev.level === 'full' ? 'msg auto auto-full' : 'msg auto', `${ev.level === 'full' ? '⚡⚡ Aprovado pelo auto total' : '⚡ Aprovado pelo modo auto'} · ${ev.agent} · ${ev.tool}: ${clip(ev.summary, 160)}`);
  m.title = `Motivo: ${ev.reason}\n${ev.summary}`;
  return m;
}

function limitText(ev) {
  const when = ev.resetsAt ? ` Libera em ${new Date(ev.resetsAt * 1000).toLocaleString('pt-BR')}.` : '';
  return `Limite de uso do plano atingido${ev.limitType ? ` (${ev.limitType})` : ''}.${when}`;
}

// ---------- composer with attached images and dictation ----------
// Pasted (Ctrl+V), dropped or picked images are shrunk here (max side 1600 px) and sent as base64; the server
// only forwards them to the agent. Thumbnails are drawn on a canvas (the CSP allows no data:/blob: images).
const MAX_IMAGES = 5;
const IMG_SIDE = 1600;
const IMG_MAX_CHARS = 3 * 1024 * 1024;

async function readImage(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, IMG_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext('2d');
  if (file.type !== 'image/png') { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); } // JPEG has no transparency
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  let mediaType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  let url = c.toDataURL(mediaType, 0.88);
  if (url.length > IMG_MAX_CHARS && mediaType === 'image/png') {
    g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    mediaType = 'image/jpeg'; url = c.toDataURL(mediaType, 0.85);
  }
  if (url.length > IMG_MAX_CHARS) url = c.toDataURL('image/jpeg', 0.6);
  if (url.length > IMG_MAX_CHARS) throw new Error('imagem grande demais');
  const thumb = document.createElement('canvas');
  const t = 56 / Math.max(c.width, c.height);
  thumb.width = Math.max(1, Math.round(c.width * t)); thumb.height = Math.max(1, Math.round(c.height * t));
  thumb.getContext('2d').drawImage(c, 0, 0, thumb.width, thumb.height);
  return { mediaType: url.slice(5, url.indexOf(';')), data: url.slice(url.indexOf(',') + 1), thumb };
}

// target(): agent id to talk to; caseOf(): case of the message (none = do not send); notify(text): a warning line.
// extra: optional, fields added to the "chat" message (the drawer uses it to open a direct conversation).
function wireComposer(formId, textId, target, caseOf, notify, extra) {
  const form = $(formId); const text = $(textId);
  const images = [];
  const strip = el('div', 'attach-strip'); strip.hidden = true;
  form.before(strip);
  const pick = el('input'); pick.type = 'file'; pick.accept = 'image/png,image/jpeg,image/gif,image/webp'; pick.multiple = true; pick.hidden = true;
  const clipBtn = el('button', 'btn ghost attach-btn', '📎'); clipBtn.type = 'button'; clipBtn.title = 'Anexar imagem (ou cole com Ctrl+V)';
  clipBtn.onclick = () => pick.click();
  form.append(pick);
  text.after(clipBtn);

  const redraw = () => {
    strip.hidden = !images.length;
    strip.replaceChildren(...images.map((im, i) => {
      const box = el('span', 'attach-thumb');
      const x = el('button', 'attach-x', '✕'); x.type = 'button'; x.title = 'Remover imagem';
      x.onclick = () => { images.splice(i, 1); redraw(); };
      box.append(im.thumb, x);
      return box;
    }));
  };
  const add = async (files) => {
    for (const f of files) {
      if (images.length >= MAX_IMAGES) { notify(`No máximo ${MAX_IMAGES} imagens por mensagem.`); break; }
      try { images.push(await readImage(f)); } catch { notify('Não consegui ler essa imagem (use PNG, JPEG, GIF ou WebP).'); }
    }
    redraw();
  };
  const imageFiles = (list) => [...list].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
  pick.onchange = () => { add(imageFiles(pick.files)); pick.value = ''; };
  text.onpaste = (e) => {
    const files = imageFiles(e.clipboardData?.files ?? []);
    if (!files.length) return; // plain text pastes normally
    e.preventDefault();
    add(files);
  };
  text.ondragover = (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); };
  text.ondrop = (e) => {
    const files = imageFiles(e.dataTransfer?.files ?? []);
    if (!files.length) return;
    e.preventDefault();
    add(files);
  };

  // Dictation (Web Speech API of the browser, pt-BR). Only the text lands in the box; you still press Enter to send.
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  const stopDictation = () => rec?.stop();
  if (Rec) {
    const mic = el('button', 'btn ghost attach-btn', '🎤'); mic.type = 'button'; mic.title = 'Ditar (clique de novo para parar)';
    clipBtn.after(mic);
    mic.onclick = () => {
      if (rec) return stopDictation();
      const r = new Rec();
      r.lang = 'pt-BR'; r.continuous = true; r.interimResults = true;
      const base = text.value && !/\s$/.test(text.value) ? text.value + ' ' : text.value;
      let finals = '';
      r.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finals += e.results[i][0].transcript; else interim += e.results[i][0].transcript;
        }
        text.value = base + finals + interim;
      };
      r.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') notify('Microfone bloqueado. Libere o microfone para esta página no cadeado da barra de endereço.');
        else if (e.error === 'network') notify('O ditado precisa de internet (o navegador envia o áudio ao serviço de voz dele).');
      };
      r.onend = () => { rec = null; mic.classList.remove('rec'); mic.textContent = '🎤'; text.value = text.value.trimEnd() ? text.value : ''; text.focus(); };
      rec = r;
      mic.classList.add('rec'); mic.textContent = '⏹';
      r.start();
    };
  }

  form.onsubmit = (e) => {
    e.preventDefault();
    stopDictation();
    const value = text.value.trim();
    const caseId = caseOf();
    if (!(value || images.length) || !caseId) return;
    const sent = send({ type: 'chat', agent: target(), text: value, caseId, ...(extra ? extra() : {}), images: images.map(({ mediaType, data }) => ({ mediaType, data })) });
    if (sent) { text.value = ''; images.length = 0; redraw(); }
  };
  text.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
  };
}
