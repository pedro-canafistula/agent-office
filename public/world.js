// Pixel-art map of the office in the style of Gather: rooms, desks and walking avatars on a small canvas.
// Built to stay open all day: the map is pre-rendered once, the loop only runs while someone walks
// (requestAnimationFrame) or an agent is busy (4 fps timer), and a hidden tab draws nothing.
// Agent text only ever reaches the page through textContent.
const World = (() => {
  const T = 16;
  const MANAGER = 'MANAGER';
  // Reception first, the caretaker's closet last, other rooms in the order they appear in agents.json.
  const ROOM_ORDER = { 'Recepção': 0, 'Zeladoria': 2 };
  // Small rooms get a single row of desks and no hallway below them (the caretaker's closet).
  const SMALL = new Set(['Zeladoria']);
  // MANAGER2..: extra figures for the manager slots (maxManagers), drawn in the reception.
  const SHIRTS = { MANAGER: '#2f6fde', MANAGER2: '#2a9bb8', MANAGER3: '#5566d6', MANAGER4: '#2fae9a', CARETAKER: '#3f7d4e' };
  const SLOT_W = 5, SLOT_H = 4, SLOTS_PER_ROW = 2, ROOMS_PER_ROW = 3, HALL_H = 4;
  const INNER_W = 1 + SLOTS_PER_ROW * SLOT_W;
  const SPEED = 6 * T; // px per second
  const ANIMATED = new Set(['thinking', 'using_tool', 'waiting_approval']);
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const C = {
    outline: '#1f1b2b', wallTop: '#2d2a3e', wallEdge: '#45405e', face: '#6d6a8c', faceHi: '#8582a6', faceLine: '#605d7d', baseboard: '#46435f',
    hall: ['#c9c4b8', '#c2bdb0'], grout: '#b3ad9f', shade: 'rgba(0,0,0,.18)',
    desk: '#a8714b', deskHi: '#c08a5f', deskDark: '#7c4f33', deskEdge: '#5e3b26', monitor: '#1d1f2a',
    chair: '#3b3f4f', chairHi: '#555b70', pot: '#9a5b3a', potRim: '#7a4329', leaf: '#3e9b4f', leafHi: '#5cc26a',
    sofa: '#b5484d', sofaDark: '#8e3439',
  };
  const WOOD = { kind: 'wood', a: '#b7865a', b: '#a0714a' };
  const TILE = { kind: 'tile', a: '#c7d0d6', b: '#a9b6bf' };
  const CARPETS = [
    { kind: 'carpet', a: '#4f8f8a', b: '#4a8681' },
    { kind: 'carpet', a: '#6d6f9e', b: '#666895' },
    { kind: 'carpet', a: '#8f6a8a', b: '#866382' },
    { kind: 'carpet', a: '#7d8f5a', b: '#758654' },
  ];
  const BOOKS = ['#d1343e', '#2f6fde', '#e8a63a', '#3ccf7f', '#b292ff', '#f2efe6'];
  const SKINS = ['#f1c9a5', '#e0ac7e', '#c68a5c', '#8d5a3b'];
  const HAIRS = ['#2b2118', '#5a3a22', '#a0522d', '#d9b36c', '#3a3a46', '#7b2f2f'];
  const SCREEN = {
    idle: '#232934', queued: '#4a5160', thinking: ['#35538f', '#4568b0'], using_tool: ['#7a4fd0', '#9a72ea'],
    waiting_approval: ['#e8a63a', '#a8711d'], done: '#3ccf7f', error: '#ff6b73',
  };

  // 12x16 sprites. o outline, h hair, s skin, e eyes, c shirt, p pants, b shoes.
  const DOWN = [
    '....oooo....',
    '...ohhhho...',
    '..ohhhhhho..',
    '..ohssssho..',
    '..osesseso..',
    '..osssssso..',
    '...osssso...',
    '..occcccco..',
    '.occcccccco.',
    '.osccccccso.',
    '.osccccccso.',
    '..occcccco..',
    '..oppppppo..',
    '..opo..opo..',
    '..opo..opo..',
    '..obo..obo..',
  ];
  const UP = DOWN.map((row, i) => (i >= 3 && i <= 5 ? '..ohhhhhho..' : i === 6 ? '...ohhhho...' : row));
  const SIDE = [
    '....oooo....',
    '...ohhhho...',
    '..ohhhhhho..',
    '..ohhhssso..',
    '..ohhhseso..',
    '..ohhsssso..',
    '...osssso...',
    '...occcco...',
    '..occccco...',
    '..occcsco...',
    '..occcsco...',
    '...occcco...',
    '...opppo....',
    '...oppo.....',
    '...oppo.....',
    '...obbo.....',
  ];
  const FRONT_WALK = [
    ['..opo..opo..', '..obo..opo..', '.......obo..'],
    ['..opo..opo..', '..opo..obo..', '..obo.......'],
  ];
  const SIDE_WALK = [['..opo.opo...', '..opo.opo...', '..obo.obo...'], SIDE.slice(13)];
  const TYPING = ['.occcccccco.', '.osccccccso.', '.osccccccso.'];

  // 7x7 icons; any letter takes the icon color.
  const ICONS = {
    gear: ['..k.k..', '.kkkkk.', 'kkk.kkk', '.k...k.', 'kkk.kkk', '.kkkkk.', '..k.k..'],
    bang: ['...k...', '..kkk..', '..kkk..', '..kkk..', '...k...', '.......', '...k...'],
    check: ['......k', '.....kk', 'k...kk.', 'kk.kk..', '.kkk...', '..k....', '.......'],
    cross: ['k.....k', '.k...k.', '..k.k..', '...k...', '..k.k..', '.k...k.', 'k.....k'],
    hourglass: ['kkkkkkk', '.k...k.', '..k.k..', '...k...', '..kkk..', '.kkkkk.', 'kkkkkkk'],
    mail: ['.......', 'kkkkkkk', 'kk...kk', 'k.k.k.k', 'k..k..k', 'k.....k', 'kkkkkkk'],
    z: ['kkkk', '..k.', '.k..', 'kkkk'],
  };

  const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  const STEPS = Object.values(DIRS);
  const KEYS = {
    ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    w: 'up', s: 'down', a: 'left', d: 'right', W: 'up', S: 'down', A: 'left', D: 'right',
  };

  let W = 0, H = 0, grid = [], solid = [], decor = [], rooms = [];
  // Things you can use with X, like the task board: { id, label, x, y (tile you stand on), box, tag }.
  let spots = [];
  const chars = new Map();
  let user = null, near = null, opts = {};
  let container, root, canvas, ctx, overlay, hint, bg, front, resizeObs;
  let scale = 1, k = 1;
  let raf = 0, timer = 0, lastT = 0;
  const held = [];

  // ---------- small helpers ----------
  const r = (g, x, y, w, h, col) => { g.fillStyle = col; g.fillRect(x, y, w, h); };
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function hash(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; }
  function palette(id, shirt) {
    const h = hash(id);
    return {
      key: id, o: C.outline, e: C.outline, p: '#3b3f58', b: '#2a2230',
      s: SKINS[h % SKINS.length], h: HAIRS[(h >> 3) % HAIRS.length], c: shirt ?? `hsl(${h % 360} 55% 50%)`,
    };
  }

  const cache = new Map();
  function paintTemplate(key, rows, colorOf) {
    let cv = cache.get(key);
    if (cv) return cv;
    cv = document.createElement('canvas');
    cv.width = rows[0].length;
    cv.height = rows.length;
    const g = cv.getContext('2d');
    rows.forEach((row, y) => [...row].forEach((ch, x) => { const col = colorOf(ch); if (col) r(g, x, y, 1, 1, col); }));
    cache.set(key, cv);
    return cv;
  }
  function sprite(pal, dir, step, typing) {
    let rows = (dir === 'up' ? UP : dir === 'down' ? DOWN : SIDE).slice();
    if (step) rows.splice(13, 3, ...(dir === 'left' || dir === 'right' ? SIDE_WALK : FRONT_WALK)[step - 1]);
    if (typing) rows.splice(9, 3, ...TYPING);
    if (dir === 'left') rows = rows.map((row) => [...row].reverse().join(''));
    return paintTemplate(`${pal.key}|${dir}|${step}|${typing ? 1 : 0}`, rows, (ch) => pal[ch]);
  }
  const icon = (name, color) => paintTemplate(`icon|${name}|${color}`, ICONS[name], (ch) => (ch === '.' ? null : color));

  // ---------- map ----------
  function open(x, y, kind) { grid[y][x] = kind; solid[y][x] = false; }
  function addDecor(t, x, y, w = 1, h = 1, blocks = true) {
    decor.push({ t, x, y, w, h });
    if (blocks) for (let dx = 0; dx < w; dx++) for (let dy = 0; dy < h; dy++) solid[y + dy][x + dx] = true;
  }

  function addAgent(a, sx, sy) {
    const c = {
      id: a.id, label: a.label ?? a.id, name: a.name, purpose: a.purpose, pal: palette(a.id, SHIRTS[a.id]),
      desk: { x: sx, y: sy }, seat: { x: sx + 1, y: sy }, tx: sx + 1, ty: sy, x: (sx + 1) * T, y: sy * T,
      dir: 'down', path: [], seated: true, goal: null, status: 'idle', text: '', carry: false, step: 0, stepT: 0,
    };
    solid[sy][sx + 1] = true;
    for (let x = sx; x < sx + 3; x++) solid[sy + 1][x] = true;
    chars.set(a.id, c);
  }

  function buildMap(agents) {
    const rank = (n) => ROOM_ORDER[n] ?? 1;
    const names = [...new Set(agents.map((a) => a.room))].sort((a, b) => rank(a) - rank(b));
    const perRow = Math.min(names.length, ROOMS_PER_ROW);
    const rows = [];
    for (let i = 0; i < names.length; i += perRow) rows.push(names.slice(i, i + perRow));
    const inRoom = (n) => agents.filter((a) => a.room === n);
    const small = rows.map((row) => row.every((n) => SMALL.has(n)));
    const heights = rows.map((row, ri) => 1 + SLOT_H * Math.max(small[ri] ? 1 : 2, ...row.map((n) => Math.ceil(inRoom(n).length / SLOTS_PER_ROW))));
    const halls = small.map((sm) => (sm ? 0 : HALL_H));
    W = 1 + perRow * (INNER_W + 1);
    H = heights.reduce((sum, h, ri) => sum + 2 + h + 1 + halls[ri], 0) + 1;
    grid = Array.from({ length: H }, () => Array(W).fill('wall'));
    solid = Array.from({ length: H }, () => Array(W).fill(true));
    decor = [];
    rooms = [];
    spots = [];
    chars.clear();

    let y0 = 0, spawn = null;
    rows.forEach((row, ri) => {
      const innerH = heights[ri];
      const oy = y0 + 2, yb = oy + innerH, hy = yb + 1;
      row.forEach((name, i) => {
        const ox = 1 + i * (INNER_W + 1);
        const closet = SMALL.has(name);
        const floor = name === 'Recepção' ? WOOD : closet ? TILE : CARPETS[rooms.filter((rm) => rm.name !== 'Recepção' && !SMALL.has(rm.name)).length % CARPETS.length];
        rooms.push({ name, ox, faceY: y0 + 1 });
        for (let x = ox; x < ox + INNER_W; x++) {
          grid[y0 + 1][x] = 'face';
          for (let y = oy; y < yb; y++) open(x, y, floor);
        }
        for (let x = ox + 4; x <= ox + 6; x++) {
          if (!small[ri]) open(x, yb, 'hall');
          if (ri > 0) { open(x, y0, 'hall'); open(x, y0 + 1, 'hall'); }
        }
        decor.push({ t: 'window', x: ox + 1, y: y0 + 1, w: 1, h: 1 }, { t: closet ? 'supplies' : 'shelf', x: ox + 8, y: y0 + 1, w: 2, h: 1 });
        addDecor(closet ? 'broom' : 'plant', ox, oy);
        addDecor(closet ? 'bucket' : 'plant', ox + INNER_W - 1, oy);
        const list = inRoom(name);
        for (let s = 0; s < ((innerH - 1) / SLOT_H) * SLOTS_PER_ROW; s++) {
          const sx = ox + 1 + (s % SLOTS_PER_ROW) * SLOT_W, sy = oy + 1 + Math.floor(s / SLOTS_PER_ROW) * SLOT_H;
          if (list[s]) addAgent(list[s], sx, sy);
          else if (name === 'Recepção' && opts.board && !spots.length) {
            addDecor('board', sx, sy, 3);
            spots.push({ id: 'BOARD', label: 'Mural', title: 'Mural de tarefas', x: sx + 1, y: sy + 1, box: [sx * T, sy * T - 12, 3 * T, T + 12] });
          } else if (closet) { addDecor('cart', sx, sy, 2); addDecor('wetsign', sx + 3, sy + 2); }
          else if (s % SLOTS_PER_ROW === 0) { addDecor('rug', sx, sy + 1, 3, 2, false); addDecor('sofa', sx, sy, 3); }
          else addDecor('plant', sx + 1, sy);
        }
      });
      if (small[ri]) { y0 = hy; return; }
      for (let y = hy; y < hy + HALL_H; y++) for (let x = 1; x < W - 1; x++) open(x, y, 'hall');
      const hb = hy + HALL_H - 1;
      addDecor('plant', 1, hb);
      addDecor('cooler', 2, hb);
      addDecor('plant', W - 2, hb);
      addDecor('sofa', W - 5, hb, 3);
      spawn ??= { x: Math.floor(W / 2), y: hy + 1 };
      y0 = hy + HALL_H;
    });
    return spawn;
  }

  // ---------- static layers ----------
  function drawTile(g, kind, tx, ty) {
    const x = tx * T, y = ty * T;
    if (kind === 'wall') {
      r(g, x, y, T, T, C.wallTop);
      if (ty + 1 < H && grid[ty + 1][tx] !== 'wall') r(g, x, y + T - 2, T, 2, C.wallEdge);
      return;
    }
    if (kind === 'face') {
      r(g, x, y, T, T, C.face);
      r(g, x, y, T, 2, C.faceHi);
      r(g, x + T - 1, y + 2, 1, T - 5, C.faceLine);
      r(g, x, y + T - 3, T, 3, C.baseboard);
      return;
    }
    if (kind === 'hall') {
      r(g, x, y, T, T, C.hall[(tx + ty) % 2]);
      r(g, x + T - 1, y, 1, T, C.grout);
      r(g, x, y + T - 1, T, 1, C.grout);
    } else if (kind.kind === 'wood') {
      r(g, x, y, T, T, kind.a);
      for (let i = 0; i < 4; i++) {
        r(g, x, y + i * 4 + 3, T, 1, kind.b);
        r(g, x + ((tx * 5 + (ty * 4 + i) * 7) % T), y + i * 4, 1, 3, kind.b);
      }
    } else if (kind.kind === 'tile') {
      r(g, x, y, T, T, (tx + ty) % 2 ? kind.a : kind.b);
      r(g, x + T - 1, y, 1, T, C.grout); r(g, x, y + T - 1, T, 1, C.grout);
    } else {
      r(g, x, y, T, T, (tx + ty) % 2 ? kind.a : kind.b);
      r(g, x + 2 + ((tx * 7 + ty * 3) % 12), y + 2 + ((tx * 3 + ty * 5) % 12), 1, 1, kind.b);
    }
    // Soft shadow under the walls.
    const above = grid[ty - 1]?.[tx];
    if (above === 'wall' || above === 'face') r(g, x, y, T, 3, C.shade);
    if (grid[ty][tx - 1] === 'wall') r(g, x, y, 2, T, C.shade);
  }

  const DRAW = {
    plant(g, x, y) {
      r(g, x + 4, y + 9, 8, 6, C.pot); r(g, x + 3, y + 8, 10, 2, C.potRim);
      r(g, x + 5, y + 1, 6, 8, C.leaf); r(g, x + 2, y + 3, 4, 5, C.leaf); r(g, x + 10, y + 3, 4, 5, C.leaf);
      r(g, x + 6, y - 2, 4, 4, C.leafHi); r(g, x + 3, y + 4, 2, 2, C.leafHi); r(g, x + 11, y + 4, 2, 2, C.leafHi);
    },
    cooler(g, x, y) {
      r(g, x + 3, y + 4, 10, 11, '#d6dbe2'); r(g, x + 3, y + 14, 10, 1, '#9aa3b0');
      r(g, x + 4, y - 5, 8, 9, '#7fc4ea'); r(g, x + 5, y - 4, 2, 6, '#b8e2f7'); r(g, x + 6, y + 7, 4, 2, '#4a5160');
    },
    sofa(g, x, y, w) {
      const L = w * T;
      r(g, x + 1, y + 1, L - 2, 7, C.sofaDark); r(g, x + 1, y + 7, L - 2, 7, C.sofa);
      r(g, x, y + 3, 3, 11, C.sofaDark); r(g, x + L - 3, y + 3, 3, 11, C.sofaDark); r(g, x + 1, y + 14, L - 2, 1, C.outline);
    },
    rug(g, x, y, w, h) {
      r(g, x + 2, y + 2, w * T - 4, h * T - 4, '#c75b4a'); r(g, x + 5, y + 5, w * T - 10, h * T - 10, '#e0a24a');
      r(g, x + 8, y + 8, w * T - 16, h * T - 16, '#c75b4a');
    },
    window(g, x, y) {
      r(g, x + 2, y + 2, 12, 9, '#f2efe6'); r(g, x + 3, y + 3, 10, 7, '#8fd3ff');
      r(g, x + 7, y + 3, 1, 7, '#f2efe6'); r(g, x + 3, y + 6, 10, 1, '#f2efe6'); r(g, x + 4, y + 4, 2, 1, '#d8f1ff');
    },
    shelf(g, x, y) {
      r(g, x + 1, y + 1, 30, 13, '#6e452d'); r(g, x + 2, y + 2, 28, 5, '#4a2e1e'); r(g, x + 2, y + 8, 28, 5, '#4a2e1e');
      for (let i = 0; i < 9; i++) {
        const short = i % 3 === 0 ? 1 : 0;
        r(g, x + 3 + i * 3, y + 3 + short, 2, 4 - short, BOOKS[i % BOOKS.length]);
        r(g, x + 3 + i * 3, y + 9, 2, 4, BOOKS[(i + 2) % BOOKS.length]);
      }
    },
  };

  // Caretaker's closet and the task board.
  Object.assign(DRAW, {
    board(g, x, y) {
      r(g, x + 1, y - 12, 46, 22, '#5e3b26'); r(g, x + 3, y - 10, 42, 18, '#c99a5b');
      r(g, x + 6, y + 10, 2, 6, '#5e3b26'); r(g, x + 40, y + 10, 2, 6, '#5e3b26');
      const NOTES = [[6, -8, '#ffd23f'], [16, -7, '#8fd3ff'], [27, -8, '#3ccf7f'], [36, -6, '#ff9eb0'], [9, 0, '#f2efe6'], [21, 0, '#ffd23f'], [32, 1, '#b292ff']];
      for (const [nx, ny, col] of NOTES) {
        r(g, x + nx, y + ny, 7, 6, col); r(g, x + nx + 1, y + ny + 2, 5, 1, 'rgba(0,0,0,.25)');
        r(g, x + nx + 3, y + ny - 1, 1, 1, '#d1343e');
      }
    },
    supplies(g, x, y) {
      r(g, x + 1, y + 1, 30, 13, '#8a8f99'); r(g, x + 2, y + 2, 28, 5, '#5d626c'); r(g, x + 2, y + 8, 28, 5, '#5d626c');
      const BOTTLES = ['#3ccf7f', '#2f6fde', '#e8a63a', '#ff6b73', '#b292ff'];
      for (let i = 0; i < 6; i++) {
        r(g, x + 3 + i * 5, y + 3, 3, 4, BOTTLES[i % BOTTLES.length]); r(g, x + 4 + i * 5, y + 2, 1, 1, '#f2efe6');
        r(g, x + 3 + i * 5, y + 9, 4, 4, i % 2 ? '#f2efe6' : '#d6dbe2');
      }
    },
    broom(g, x, y) {
      r(g, x + 7, y - 6, 2, 15, '#a8714b');
      r(g, x + 4, y + 9, 8, 2, '#5e3b26'); r(g, x + 3, y + 11, 10, 4, '#e8c56a'); r(g, x + 3, y + 14, 10, 1, '#b8963f');
    },
    bucket(g, x, y) {
      r(g, x + 3, y + 6, 10, 9, '#2f6fde'); r(g, x + 2, y + 5, 12, 2, '#4a86f0'); r(g, x + 4, y + 6, 8, 1, '#8fd3ff');
      r(g, x + 9, y - 5, 2, 11, '#a8714b'); r(g, x + 7, y + 3, 6, 3, '#d6dbe2');
    },
    cart(g, x, y) {
      r(g, x + 2, y + 2, 28, 3, '#ffd23f'); r(g, x + 3, y + 5, 2, 8, '#8a8f99'); r(g, x + 27, y + 5, 2, 8, '#8a8f99');
      r(g, x + 5, y + 6, 10, 7, '#2f6fde'); r(g, x + 17, y + 6, 9, 7, '#3f7d4e'); r(g, x + 6, y + 6, 8, 1, '#8fd3ff');
      r(g, x + 20, y - 4, 2, 10, '#a8714b'); r(g, x + 18, y - 6, 6, 3, '#f2efe6');
      r(g, x + 4, y + 13, 3, 2, C.outline); r(g, x + 25, y + 13, 3, 2, C.outline);
    },
    wetsign(g, x, y) {
      r(g, x + 5, y + 1, 6, 2, '#ffd23f'); r(g, x + 4, y + 3, 8, 10, '#ffd23f'); r(g, x + 3, y + 13, 10, 2, '#c9a21f');
      r(g, x + 7, y + 5, 2, 4, C.outline); r(g, x + 7, y + 10, 2, 2, C.outline);
    },
  });

  function drawChair(g, c) {
    const x = c.seat.x * T, y = c.seat.y * T;
    r(g, x + 2, y - 1, 12, 10, C.chair); r(g, x + 3, y, 10, 2, C.chairHi);
  }
  function drawDesk(g, c) {
    const x = c.desk.x * T, top = (c.desk.y + 1) * T - 6, w = 3 * T;
    r(g, x + 1, top, w - 2, 10, C.desk); r(g, x + 1, top, w - 2, 1, C.deskHi);
    r(g, x + 1, top + 10, w - 2, 6, C.deskDark); r(g, x + 1, top + 16, w - 2, 1, C.deskEdge);
    r(g, x + 2, top + 17, 2, 4, C.deskEdge); r(g, x + w - 4, top + 17, 2, 4, C.deskEdge);
    r(g, x + 4, top - 9, 13, 10, C.monitor); r(g, x + 9, top + 1, 3, 2, C.monitor);
    r(g, x + 19, top + 3, 11, 3, '#c9ced6');
    r(g, x + 31, top + 2, 5, 6, '#f4f1e8');
    r(g, x + 37, top + 1, 4, 4, '#e8e4dc'); r(g, x + 41, top + 2, 1, 2, '#e8e4dc');
  }

  function layer(paint) {
    const cv = document.createElement('canvas');
    cv.width = W * T * k;
    cv.height = H * T * k;
    const g = cv.getContext('2d');
    g.setTransform(k, 0, 0, k, 0, 0);
    g.imageSmoothingEnabled = false;
    paint(g);
    return cv;
  }
  function renderStatic() {
    bg = layer((g) => {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) drawTile(g, grid[y][x], x, y);
      for (const d of decor) DRAW[d.t](g, d.x * T, d.y * T, d.w, d.h);
      for (const c of chars.values()) drawChair(g, c);
    });
    front = layer((g) => { for (const c of chars.values()) drawDesk(g, c); });
  }

  // ---------- frame ----------
  function bubbleBox(x, top, fill) {
    r(ctx, x, top, 12, 11, C.outline); r(ctx, x + 1, top + 1, 10, 9, fill); r(ctx, x + 5, top + 11, 2, 1, C.outline);
  }
  function drawIcon(c, phase) {
    const x = c.x + 2, top = c.y - (c.seated ? 2 : 4) - 13;
    let name, color = C.outline, fill = '#fbfaf5';
    if (c.carry) name = 'mail';
    else switch (c.status) {
      case 'idle':
        if (c.seated) ctx.drawImage(icon('z', '#9aa0b4'), c.x + 12, c.y - 8);
        return;
      case 'thinking':
        bubbleBox(x, top, fill);
        for (let i = 0; i < 3; i++) r(ctx, x + 2 + i * 3, top + 5, 2, 2, i <= phase % 3 ? C.outline : '#c3c6d0');
        return;
      case 'queued': name = 'hourglass'; break;
      case 'using_tool': name = 'gear'; color = '#6b3fc2'; break;
      case 'waiting_approval': name = 'bang'; color = '#7a3d00'; fill = phase % 2 ? '#ffd84a' : '#ffb020'; break;
      case 'done': name = 'check'; color = '#1f8a45'; break;
      case 'error': name = 'cross'; color = '#c62f3a'; break;
      default: return;
    }
    bubbleBox(x, top, fill);
    ctx.drawImage(icon(name, color), x + 3, top + 2);
  }
  function drawChar(c, phase) {
    const typing = c.seated && c.status === 'using_tool' && phase % 2 === 1;
    if (!c.seated) r(ctx, c.x + 4, c.y + 11, 8, 2, 'rgba(0,0,0,.25)');
    ctx.drawImage(sprite(c.pal, c.dir, c.step, typing), c.x + 2, c.y - (c.seated ? 2 : 4));
  }
  function screenColor(c, phase) {
    const s = SCREEN[c.status] ?? SCREEN.idle;
    return Array.isArray(s) ? s[phase % 2] : s;
  }

  function draw() {
    if (!ctx || document.hidden) return;
    const phase = reduceMotion ? 0 : Math.floor(performance.now() / 250);
    const all = [...chars.values()];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(bg, 0, 0);
    ctx.setTransform(k, 0, 0, k, 0, 0);
    ctx.imageSmoothingEnabled = false;
    for (const c of all) if (c.seated) drawChar(c, phase);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(front, 0, 0);
    ctx.setTransform(k, 0, 0, k, 0, 0);
    for (const c of all) r(ctx, c.desk.x * T + 5, (c.desk.y + 1) * T - 14, 11, 7, screenColor(c, phase));
    for (const c of [...all.filter((c) => !c.seated), user].sort((a, b) => a.y - b.y)) drawChar(c, phase);
    for (const c of all) drawIcon(c, phase);
  }

  // ---------- movement ----------
  function findPath(sx, sy, gx, gy) {
    if (sx === gx && sy === gy) return [];
    const prev = new Int32Array(W * H).fill(-1);
    const start = sy * W + sx, goal = gy * W + gx;
    prev[start] = start;
    const q = [start];
    for (let i = 0; i < q.length && prev[goal] === -1; i++) {
      const cx = q[i] % W, cy = (q[i] - cx) / W;
      for (const [dx, dy] of STEPS) {
        const nx = cx + dx, ny = cy + dy, ni = ny * W + nx;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || prev[ni] !== -1) continue;
        if (solid[ny][nx] && ni !== goal) continue;
        prev[ni] = q[i];
        q.push(ni);
      }
    }
    if (prev[goal] === -1) return null;
    const path = [];
    for (let n = goal; n !== start; n = prev[n]) path.push({ x: n % W, y: Math.floor(n / W) });
    return path.reverse();
  }

  function goTo(c, gx, gy) {
    const from = c.path[0] ?? { x: c.tx, y: c.ty };
    const p = findPath(from.x, from.y, gx, gy);
    if (!p) return;
    c.path = c.path.length ? [c.path[0], ...p] : p;
    if (reduceMotion || document.hidden) {
      c.x = gx * T; c.y = gy * T; c.tx = gx; c.ty = gy; c.path = [];
      arrive(c);
      draw();
      return;
    }
    kick();
  }

  function arrive(c) {
    c.step = 0;
    c.stepT = 0;
    if (c !== user) {
      if (c.goal === 'home') { c.seated = true; c.dir = 'down'; c.carry = false; }
      else if (c.goal === 'visit') { c.dir = 'up'; c.carry = false; }
      c.goal = null;
    }
    place(c);
    updateNear();
  }

  function stepTo(c, dir) {
    const [dx, dy] = DIRS[dir];
    c.dir = dir;
    const nx = c.tx + dx, ny = c.ty + dy;
    if (solid[ny]?.[nx] === false) c.path.push({ x: nx, y: ny });
  }
  const heldDir = () => held[held.length - 1];

  function update(dt) {
    if (!user.path.length && heldDir()) stepTo(user, heldDir());
    for (const c of [...chars.values(), user]) {
      if (!c.path.length) continue;
      let left = SPEED * dt;
      while (left > 0 && c.path.length) {
        const n = c.path[0], gx = n.x * T, gy = n.y * T, dx = gx - c.x, dy = gy - c.y;
        if (dx || dy) c.dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
        const dist = Math.abs(dx) + Math.abs(dy);
        if (dist <= left) {
          c.x = gx; c.y = gy; c.tx = n.x; c.ty = n.y;
          c.path.shift();
          left -= dist;
          if (c === user && !c.path.length && heldDir()) stepTo(user, heldDir());
        } else {
          c.x += Math.sign(dx) * left;
          c.y += Math.sign(dy) * left;
          left = 0;
        }
      }
      c.stepT += dt;
      c.step = 1 + (Math.floor(c.stepT / 0.16) % 2);
      if (c.path.length) place(c);
      else arrive(c);
    }
  }

  // Runs frames only while needed: rAF while someone walks, a slow timer while an agent is busy, nothing otherwise.
  function moving() { return held.length > 0 || user.path.length > 0 || [...chars.values()].some((c) => c.path.length); }
  function kick() {
    if (!ctx || document.hidden) return;
    if (moving()) {
      if (timer) { clearTimeout(timer); timer = 0; }
      if (!raf) { lastT = performance.now(); raf = requestAnimationFrame(frame); }
    } else if (!raf && !timer && !reduceMotion && [...chars.values()].some((c) => ANIMATED.has(c.status))) {
      timer = setTimeout(() => { timer = 0; draw(); kick(); }, 250);
    }
  }
  function frame(t) {
    raf = 0;
    update(Math.min(0.1, Math.max(0, t - lastT) / 1000));
    lastT = t;
    draw();
    kick();
  }

  // ---------- overlays (names, speech, hint) ----------
  function place(c) {
    const cx = (c.x + T / 2) * scale;
    c.tag.style.transform = `translate(${cx}px, ${(c.y + (c.seated ? 19 : 13)) * scale}px) translate(-50%, 0)`;
    if (c.bubble) c.bubble.style.transform = `translate(${cx}px, ${(c.y - (c.seated ? 2 : 4) - 15) * scale}px) translate(-50%, -100%)`;
  }
  function syncBubble(c) {
    const show = Boolean(c.text) && c.status !== 'idle';
    c.bubble.hidden = !show;
    if (show) c.bubble.textContent = c.text;
  }
  const HINT_IDLE = 'Ande com as setas ou WASD · clique no chão para ir até lá · chegue perto de alguém e aperte X';
  function updateNear() {
    let best = null, bd = 2;
    for (const c of [...chars.values(), ...spots]) {
      const fx = c.seat ? (c.seated ? c.seat.x : c.tx) : c.x, fy = c.seat ? (c.seated ? c.seat.y + 2 : c.ty) : c.y;
      const d = Math.max(Math.abs(fx - user.tx), Math.abs(fy - user.ty));
      if (d < bd) { bd = d; best = c; }
    }
    if (best === near) return;
    near?.tag.classList.remove('near');
    near = best;
    near?.tag.classList.add('near');
    const what = !near ? '' : near.title ? `abrir o ${near.title.toLowerCase()}` : `falar com ${near.id.startsWith(MANAGER) ? 'o gerente' : near.id}`;
    hint.textContent = near ? `Aperte X para ${what}` : HINT_IDLE;
    hint.classList.toggle('on', Boolean(near));
  }

  function spotAt(px, py) {
    return spots.find(({ box: [x, y, w, h] }) => px >= x && px < x + w && py >= y && py < y + h) ?? null;
  }

  function agentAt(px, py) {
    for (const c of chars.values()) {
      const top = c.y - (c.seated ? 2 : 4);
      if (px >= c.x + 2 && px < c.x + 14 && py >= top && py < top + 16) return c;
      if (c.seated && px >= c.desk.x * T && px < (c.desk.x + 3) * T && py >= (c.desk.y + 1) * T - 6 && py < (c.desk.y + 2) * T) return c;
    }
    return null;
  }

  function layout() {
    if (!root) return;
    const cw = container.clientWidth - 24, ch = container.clientHeight - hint.offsetHeight - 24;
    scale = Math.max(0.5, Math.min(cw / (W * T), ch / (H * T)));
    const dpr = window.devicePixelRatio || 1;
    const nk = Math.min(4, Math.max(1, Math.ceil(scale * dpr - 0.01)));
    root.style.width = `${W * T * scale}px`;
    root.style.height = `${H * T * scale}px`;
    canvas.classList.toggle('px', Math.abs(nk - scale * dpr) < 0.01);
    if (nk !== k || !bg) {
      k = nk;
      canvas.width = W * T * k;
      canvas.height = H * T * k;
      renderStatic();
    }
    for (const r of rooms) {
      r.sign.style.transform = `translate(${(r.ox + INNER_W / 2) * T * scale}px, ${(r.faceY + 0.45) * T * scale}px) translate(-50%, -50%)`;
    }
    for (const c of chars.values()) place(c);
    for (const sp of spots) sp.tag.style.transform = `translate(${(sp.x + 0.5) * T * scale}px, ${(sp.y * T - 1) * scale}px) translate(-50%, 0)`;
    place(user);
    draw();
  }

  // ---------- public ----------
  function build(target, agents, handlers) {
    opts = handlers; // { open(id), board: show the task board in the reception }
    container = target;
    const prev = user && { x: user.tx, y: user.ty };
    const spawn = buildMap(agents);
    const start = prev && solid[prev.y]?.[prev.x] === false ? prev : spawn;
    user = {
      id: 'VOCE', pal: palette('VOCE', '#f08a24'), tx: start.x, ty: start.y, x: start.x * T, y: start.y * T,
      dir: 'down', path: [], seated: false, step: 0, stepT: 0,
    };
    near = null;
    bg = null;

    root = el('div', 'world');
    canvas = el('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    ctx = canvas.getContext('2d');
    overlay = el('div', 'w-ov');
    hint = el('div', 'w-hint', HINT_IDLE);
    for (const rm of rooms) { rm.sign = el('div', 'w-sign', rm.name); overlay.append(rm.sign); }
    for (const c of chars.values()) {
      c.bubble = el('div', 'w-bubble');
      c.bubble.hidden = true;
      c.tag = el('button', 'w-tag', c.label);
      c.tag.type = 'button';
      c.tag.dataset.status = 'idle';
      c.tag.title = `${c.name}: ${c.purpose}`;
      c.tag.setAttribute('aria-label', `${c.id}, ${c.name}. Abrir conversa.`);
      c.tag.onclick = () => opts.open?.(c.id);
      overlay.append(c.bubble, c.tag);
    }
    for (const sp of spots) {
      sp.tag = el('button', 'w-tag spot', sp.label);
      sp.tag.type = 'button';
      sp.tag.title = sp.title;
      sp.tag.onclick = () => opts.open?.(sp.id);
      overlay.append(sp.tag);
    }
    user.tag = el('div', 'w-tag me', 'Você');
    overlay.append(user.tag);
    root.append(canvas, overlay);
    container.replaceChildren(root, hint);

    canvas.addEventListener('pointerdown', (e) => {
      const rect = canvas.getBoundingClientRect();
      const px = ((e.clientX - rect.left) / rect.width) * W * T, py = ((e.clientY - rect.top) / rect.height) * H * T;
      const sp = spotAt(px, py);
      if (sp) {
        goTo(user, sp.x, sp.y);
        opts.open?.(sp.id);
        return;
      }
      const hit = agentAt(px, py);
      if (hit) {
        if (hit.seated) goTo(user, hit.seat.x, hit.seat.y + 2);
        opts.open?.(hit.id);
        return;
      }
      const tx = Math.floor(px / T), ty = Math.floor(py / T);
      if (solid[ty]?.[tx] === false) goTo(user, tx, ty);
    });
    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const px = ((e.clientX - rect.left) / rect.width) * W * T, py = ((e.clientY - rect.top) / rect.height) * H * T;
      canvas.style.cursor = agentAt(px, py) || spotAt(px, py) ? 'pointer' : '';
    });

    resizeObs?.disconnect();
    resizeObs = new ResizeObserver(layout);
    resizeObs.observe(container);
    layout();
    updateNear();
  }

  function setStatus(id, status) {
    const c = chars.get(id);
    if (!c) return;
    c.status = status;
    c.tag.dataset.status = status;
    if (status === 'idle' && !c.seated && c.goal !== 'home') goHome(id, false);
    syncBubble(c);
    draw();
    kick();
  }

  function say(id, text) {
    const c = chars.get(id);
    if (!c) return;
    c.text = text;
    syncBubble(c);
  }

  // Name tag under a figure (the manager slots show the case they serve). Text only, never HTML.
  function setLabel(id, text, title) {
    const c = chars.get(id);
    if (!c?.tag || c.tag.textContent === text) return;
    c.tag.textContent = text;
    if (title) c.tag.title = title; // tags are centered with translate(-50%), so no re-layout is needed
  }

  // Badge on a spot's tag (e.g. the task board): text, plus "late" for the red pulsing style. Text only.
  function setSpotBadge(id, text, late) {
    const sp = spots.find((s) => s.id === id);
    if (!sp?.tag) return;
    sp.tag.textContent = text ? `${sp.label} · ${text}` : sp.label;
    sp.tag.classList.toggle('late', Boolean(late));
  }

  // The manager walks to the specialist's desk carrying the task.
  function visit(from, to) {
    const c = chars.get(from), t = chars.get(to);
    if (!c || !t || c === t) return;
    c.seated = false;
    c.goal = 'visit';
    c.carry = true;
    goTo(c, t.seat.x, t.seat.y + 2);
  }

  function goHome(id, carry = true) {
    const c = chars.get(id);
    if (!c || (c.seated && !c.path.length)) return;
    c.goal = 'home';
    c.carry = carry;
    goTo(c, c.seat.x, c.seat.y);
  }

  const typingTarget = (t) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  document.addEventListener('keydown', (e) => {
    if (!user || typingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const d = KEYS[e.key];
    if (d) {
      e.preventDefault();
      if (!held.includes(d)) held.push(d);
      kick();
    } else if ((e.key === 'x' || e.key === 'X') && near) {
      e.preventDefault();
      opts.open?.(near.id);
    }
  });
  document.addEventListener('keyup', (e) => {
    const d = KEYS[e.key];
    if (d) held.splice(held.indexOf(d) >>> 0, 1);
  });
  window.addEventListener('blur', () => { held.length = 0; });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { draw(); kick(); } });

  return { build, setStatus, say, setLabel, setSpotBadge, visit, goHome };
})();
