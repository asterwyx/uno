'use strict';

const $ = (id) => document.getElementById(id);

let ws = null;
let state = null;
let myId = null;
let roomId = null;
let pendingWild = null; // 等待选色的牌 id
let retry = 0;
let pingTimer = null;

/* ---------------- 本地存储 ---------------- */

const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
};

/* ---------------- 连接 ---------------- */

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);
  ws.onopen = () => {
    retry = 0;
    const room = store.get('uno.room');
    const token = store.get('uno.token');
    const name = store.get('uno.name');
    if (room && token && name) send({ type: 'join', room, token, name });
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: 'ping' }), 25000);
  };
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    onMessage(msg);
  };
  ws.onclose = () => {
    clearInterval(pingTimer);
    if (state) toast('连接断开，正在重连…');
    const wait = Math.min(8000, 500 * Math.pow(2, retry++));
    setTimeout(connect, wait);
  };
  ws.onerror = () => {};
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

/* 分享链接：本机用 localhost 打开时，换成局域网 IP 才能给手机扫码 */
let lanHost = null;
function loadLanInfo() {
  fetch('/api/info')
    .then((r) => r.json())
    .then((d) => {
      const ip = (d.ips || []).find((x) => !x.startsWith('198.18.')) || (d.ips || [])[0];
      if (ip) {
        lanHost = ip + (d.port ? ':' + d.port : '');
        if (roomId) refreshShareLinks(roomId);
      }
    })
    .catch(() => {});
}
function buildShareUrl(room) {
  const host = location.hostname;
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const base = isLocal && lanHost ? `http://${lanHost}` : location.origin;
  return `${base}/?room=${room}`;
}
function refreshShareLinks(room) {
  const url = buildShareUrl(room);
  $('share-url').value = url;
  $('menu-url').value = url;
  $('share-qr-img').src = `/qr?text=${encodeURIComponent(url)}`;
}

function onMessage(msg) {
  switch (msg.type) {    case 'joined': {
      roomId = msg.room;
      myId = msg.playerId;
      store.set('uno.room', msg.room);
      store.set('uno.token', msg.token);
      $('share').classList.remove('hidden');
      $('share-room').textContent = msg.room;
      const url = buildShareUrl(msg.room);
      $('share-url').value = url;
      $('menu-url').value = url;
      $('share-qr-img').src = `/qr?text=${encodeURIComponent(url)}`;
      $('room-code').textContent = msg.room;
      $('menu-room').textContent = msg.room;
      history.replaceState(null, '', `/?room=${msg.room}`);
      break;
    }
    case 'state':
      applyState(msg.state);
      break;
    case 'left':
      store.del('uno.room');
      store.del('uno.token');
      state = null;
      showLobby();
      break;
    case 'error':
      toast(msg.message || '出错了');
      pendingWild = null;
      $('color-modal').classList.add('hidden');
      if (/房间不存在/.test(msg.message || '')) {
        store.del('uno.room');
        store.del('uno.token');
        checkResume();
        loadRooms();
      }
      break;
  }
}

/* ---------------- 状态渲染 ---------------- */


let lastLogSig = '';
let clockOffset = 0;

function applyState(s) {
  const prev = state;
  state = s;
  myId = s.me ? s.me.id : myId;
  if (s.serverNow) clockOffset = s.serverNow - Date.now();

  if (s.me && store.get('uno.room') !== s.room) store.set('uno.room', s.room);

  // 大厅 <-> 游戏
  if (s.me) {
    $('lobby').classList.add('hidden');
    $('game').classList.remove('hidden');
  }
  $('game').classList.toggle('lobby-mode', s.phase === 'lobby');
  $('waiting').classList.toggle('hidden', s.phase !== 'lobby');
  if (s.phase === 'lobby') renderWaiting(s);
  renderOpponents(s);
  renderTable(s, prev);
  renderHand(s);
  renderLog(s);
  renderTurn(s);
  renderUno(s);

  // 菜单里的开始按钮只在大厅且是房主时出现
  $('btn-start').classList.toggle('hidden', !(s.phase === 'lobby' && s.hostId === myId));

  // 游戏结束弹层
  const overOpen = !$('over-modal').classList.contains('hidden');
  if (s.phase === 'ended' && s.winnerId) {
    const w = s.players.find((p) => p.id === s.winnerId);
    const iWin = s.winnerId === myId;
    $('over-icon').textContent = iWin ? '🏆' : '🃏';
    $('over-title').textContent = iWin ? '你赢了！' : `${w ? w.name : '有人'} 赢了`;
    $('over-sub').textContent = iWin ? '最后一张牌，干得漂亮' : '再来一局翻盘';
    $('btn-again').classList.toggle('hidden', false);
    if (!overOpen) {
      $('over-modal').classList.remove('hidden');
      if (navigator.vibrate) navigator.vibrate(iWin ? [40, 60, 40] : 30);
    }
  } else if (s.phase !== 'ended' && overOpen) {
    $('over-modal').classList.add('hidden');
  }

  // 自动隐藏颜色弹层（已经被别的操作处理）
  if (s.phase === 'ended') {
    pendingWild = null;
    $('color-modal').classList.add('hidden');
  }
}

function cardEl(card, opts = {}) {
  const el = document.createElement('div');
  el.className = 'card ' + (card.c === 'wild' ? 'wild' : card.c);
  if (opts.extra) el.className += ' ' + opts.extra;
  el.dataset.id = card.id;

  const corner = document.createElement('div');
  corner.className = 'corner tl';
  const corner2 = corner.cloneNode();
  corner2.className = 'corner br';

  let label = '';
  let sub = '';
  if (card.t === 'num') {
    label = String(card.v);
    sub = String(card.v);
  } else if (card.t === 'skip') {
    label = '⊘';
    sub = '⊘';
  } else if (card.t === 'rev') {
    label = '⇄';
    sub = '⇄';
  } else if (card.t === 'd2') {
    label = '+2';
    sub = '+2';
  } else if (card.t === 'wild') {
    label = 'W';
    sub = 'W';
  } else if (card.t === 'wd4') {
    label = '+4';
    sub = '+4';
  }
  corner.textContent = sub;
  corner2.textContent = sub;

  const oval = document.createElement('div');
  oval.className = 'oval';
  const face = document.createElement('div');
  face.className = 'face';
  const big = document.createElement('div');
  big.className = 'big' + (card.t === 'num' ? '' : ' sym') + (card.t === 'wd4' ? ' wild4' : '');
  big.textContent = label;
  face.appendChild(big);

  el.append(oval, corner, corner2, face);
  return el;
}

function renderWaiting(s) {
  $('wait-room').textContent = s.room;
  const url = buildShareUrl(s.room);
  $('wait-url').textContent = url;
  $('wait-qr').src = `/qr?text=${encodeURIComponent(url)}`;
  const box = $('waiting-players');
  box.innerHTML = '';
  for (const p of s.players) {
    const d = document.createElement('div');
    d.className = 'wait-player' + (p.id === myId ? ' me' : '') + (p.connected ? '' : ' off');
    d.textContent = p.name + (p.id === s.hostId ? ' 👑' : '');
    box.appendChild(d);
  }
  const isHost = s.hostId === myId;
  const enough = s.players.filter((p) => p.connected).length >= 2;
  $('btn-start-game').classList.toggle('hidden', !isHost || !enough);
  $('waiting-tip').textContent = !enough
    ? '至少需要 2 人，把房间分享给朋友吧'
    : isHost
      ? '人都到齐了就开局'
      : '等待房主开始…';
}

function renderOpponents(s) {
  const box = $('opponents');
  const others = s.players.filter((p) => p.id !== myId);
  const sig =
    others.map((p) => `${p.id}:${p.count}:${p.connected}:${p.turn}:${p.uno}:${p.unoReadyAt}`).join('|') +
    '#' + s.dir + '#' + Math.floor((Date.now() + clockOffset) / 1000);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.innerHTML = '';
  for (const p of others) {
    const d = document.createElement('div');
    d.className = 'opp' + (p.turn ? ' turn' : '') + (!p.connected ? ' off' : '') + (s.winnerId === p.id ? ' win' : '');
    const name = document.createElement('div');
    name.className = 'opp-name';
    name.textContent = p.name + (p.connected ? '' : ' (离线)');
    const cards = document.createElement('div');
    cards.className = 'opp-cards';
    const n = Math.min(p.count, 7);
    for (let i = 0; i < n; i++) {
      const m = document.createElement('i');
      m.className = 'mini-card';
      cards.appendChild(m);
    }
    const cnt = document.createElement('div');
    cnt.className = 'opp-count';
    cnt.textContent = p.count + ' 张';
    d.append(name, cards, cnt);

    if (unoCatchable(p) && s.phase === 'playing') {
      const b = document.createElement('div');
      b.className = 'opp-badge catch';
      b.textContent = '抓UNO';
      b.onclick = () => send({ type: 'catch', targetId: p.id });
      d.appendChild(b);
    } else if (p.uno) {
      const b = document.createElement('div');
      b.className = 'opp-badge';
      b.style.background = '#22a34a';
      b.textContent = 'UNO';
      d.appendChild(b);
    }
    box.appendChild(d);
  }
  scheduleUnoRefresh(s);
}

/** 3 秒保护期结束后要在界面上把「抓UNO」亮出来，这里补一次定时刷新 */
let unoTimer = null;
function unoCatchable(p) {
  return p.count === 1 && !p.uno && p.unoReadyAt > 0 && Date.now() + clockOffset >= p.unoReadyAt;
}
function scheduleUnoRefresh(s) {
  clearTimeout(unoTimer);
  const now = Date.now() + clockOffset;
  const pending = s.players
    .filter((p) => p.id !== myId && p.count === 1 && !p.uno && p.unoReadyAt > now)
    .map((p) => p.unoReadyAt);
  if (!pending.length) return;
  const wait = Math.min(...pending) - now + 60;
  unoTimer = setTimeout(() => {
    const box = $('opponents');
    box.dataset.sig = '';
    if (state) renderOpponents(state);
  }, Math.max(60, wait));
}

function renderTable(s, prev) {
  const disc = $('discard');
  if (s.top) {
    const changed = !prev || !prev.top || prev.top.id !== s.top.id;
    if (changed) {
      disc.innerHTML = '';
      disc.appendChild(cardEl(s.top));
    }
  } else {
    disc.innerHTML = '';
  }
  $('deck-count').textContent = s.deckCount;
  const dot = $('color-dot');
  const cmap = { red: 'var(--red)', yellow: 'var(--yellow)', green: 'var(--green)', blue: 'var(--blue)' };
  dot.style.background = cmap[s.color] || '#444';
  $('dir-ind').style.transform = s.dir === 1 ? 'rotate(0deg)' : 'rotate(180deg)';

  const drawPile = $('draw-pile');
  const canDraw = s.me && s.me.canDraw;
  drawPile.classList.toggle('disabled', !canDraw);
  const noMove = s.me && s.me.isMyTurn && (s.me.playable || []).length === 0;
  drawPile.classList.toggle('hint', !!(canDraw && noMove));
}

function renderHand(s) {
  if (!s.me) return;
  const hand = $('hand');
  const me = s.me;
  const playable = new Set(me.playable || []);

  // 重绘（牌数或顺序变化）
  const sig = me.hand.map((c) => c.id).join(',') + '#' + [...playable].join(',') + '#' + (me.isMyTurn ? 1 : 0);
  if (hand.dataset.sig !== sig) {
    hand.dataset.sig = sig;
    hand.innerHTML = '';
    for (const c of me.hand) {
      const canPlay = me.isMyTurn && playable.has(c.id);
      const el = cardEl(c, { extra: canPlay ? 'glow' : me.isMyTurn ? 'dim' : '' });
      if (me.isMyTurn) {
        el.onclick = () => onCardClick(c, canPlay);
      }
      hand.appendChild(el);
    }
  }

  $('my-name').innerHTML = '';
  $('my-name').append(document.createTextNode(me.name));
  const you = document.createElement('span');
  you.className = 'you';
  you.textContent = '  (你)';
  $('my-name').appendChild(you);
  fitHand();

  const canDraw = !!me.canDraw;
  const canPass = !!me.canPass;
  $('btn-draw').classList.toggle('hidden', !me.isMyTurn || canPass);
  $('btn-draw').disabled = !canDraw;
  $('btn-pass').classList.toggle('hidden', !canPass);
}

function renderTurn(s) {
  const hint = $('turn-hint');
  if (s.phase === 'lobby') {
    const enough = s.players.filter((p) => p.connected).length >= 2;
    hint.textContent = !enough
      ? '等待玩家加入 · ' + s.players.length + ' 人'
      : s.hostId === myId
        ? '人齐了，点开始游戏'
        : '等待房主开始…';
    hint.classList.remove('mine');
    return;
  }
  if (s.phase === 'ended') {
    const w = s.players.find((p) => p.id === s.winnerId);
    hint.textContent = (w ? w.name : '') + ' 获胜 🎉';
    hint.classList.remove('mine');
    return;
  }
  const t = s.players.find((p) => p.id === s.turnId);
  if (!t) return;
  if (s.turnId === myId) {
    hint.textContent = s.me && s.me.canPass ? '轮到你 · 刚抽到一张，可以出或跳过' : '轮到你出牌';
    hint.classList.add('mine');
  } else {
    hint.textContent = '等待 ' + t.name + ' 出牌';
    hint.classList.remove('mine');
  }
}

/** 手牌多时自动收拢重叠，尽量全部塞进一屏 */
function fitHand() {
  const hand = $('hand');
  const n = hand.children.length;
  if (!n) return;
  const cs = getComputedStyle(document.documentElement);
  const cw = parseFloat(cs.getPropertyValue('--card-w')) || 58;
  const avail = hand.clientWidth - 28;
  if (!avail) return;
  let overlap = -14;
  if (n * (cw + overlap) > avail) {
    overlap = Math.max(-(cw - 14), Math.min(-14, Math.floor((avail - n * cw) / (n - 1))));
  }
  hand.style.setProperty('--overlap', overlap + 'px');
}

function renderUno(s) {
  const zone = $('uno-zone');
  const me = s.me;
  if (!me || s.phase !== 'playing') {
    zone.innerHTML = '';
    return;
  }
  const mine = s.players.find((p) => p.id === myId);
  if (!mine) return;
  const need = mine.count === 1 && !mine.uno;
  if (need) {
    if (!zone.querySelector('.uno-btn')) {
      const b = document.createElement('button');
      b.className = 'uno-btn';
      b.textContent = 'UNO!';
      b.onclick = () => send({ type: 'uno' });
      zone.innerHTML = '';
      zone.appendChild(b);
    }
  } else {
    zone.innerHTML = '';
  }
}

function renderLog(s) {
  if (!s.log) return;
  const sig = s.log.map((l) => l.t + l.msg).join('|');
  if (sig === lastLogSig) return;
  lastLogSig = sig;
  const box = $('log');
  box.innerHTML = '';
  for (let i = s.log.length - 1; i >= 0; i--) {
    const d = document.createElement('div');
    d.textContent = s.log[i].msg;
    box.appendChild(d);
  }
}

/* ---------------- 交互 ---------------- */

function onCardClick(card, canPlay) {
  if (!canPlay) {
    if (card.c === 'wild') toast('变色牌随时能出，但现在轮不到你或颜色不匹配');
    else toast('要出同色或同数字的牌');
    return;
  }
  if (card.c === 'wild') {
    pendingWild = card.id;
    $('color-modal').classList.remove('hidden');
    return;
  }
  send({ type: 'play', cardId: card.id });
}

$('color-modal').querySelectorAll('.color-btn').forEach((b) => {
  b.onclick = () => {
    if (!pendingWild) return;
    send({ type: 'play', cardId: pendingWild, color: b.dataset.color });
    pendingWild = null;
    $('color-modal').classList.add('hidden');
  };
});

$('color-cancel').onclick = () => {
  pendingWild = null;
  $('color-modal').classList.add('hidden');
};

$('btn-draw').onclick = () => send({ type: 'draw' });
$('btn-pass').onclick = () => send({ type: 'pass' });
$('draw-pile').onclick = () => {
  if (state && state.me && state.me.canDraw) send({ type: 'draw' });
};

$('btn-again').onclick = () => {
  $('over-modal').classList.add('hidden');
  send({ type: 'restart' });
};
$('btn-quit').onclick = () => {
  $('over-modal').classList.add('hidden');
  send({ type: 'leave' });
};
$('btn-start').onclick = () => {
  $('menu-modal').classList.add('hidden');
  send({ type: 'start' });
};
$('btn-start-game').onclick = () => send({ type: 'start' });
$('btn-leave').onclick = () => {
  $('menu-modal').classList.add('hidden');
  send({ type: 'leave' });
};
$('btn-menu').onclick = () => {
  $('menu-modal').classList.remove('hidden');
};
$('btn-close-menu').onclick = () => $('menu-modal').classList.add('hidden');
$('btn-rules').onclick = () => $('rules-modal').classList.remove('hidden');
$('btn-close-rules').onclick = () => $('rules-modal').classList.add('hidden');

function showLobby() {
  $('game').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  $('share').classList.add('hidden');
  const saved = store.get('uno.name');
  if (saved) $('name').value = saved;
  checkResume();
  loadRooms();
}

/** 大厅里列出正在等人的房间 */
let roomsTimer = null;
async function loadRooms() {
  try {
    const r = await fetch('/api/rooms', { cache: 'no-store' });
    const list = await r.json();
    const box = $('room-list');
    const wrap = $('room-list-wrap');
    box.innerHTML = '';
    if (!Array.isArray(list) || !list.length) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    for (const room of list) {
      const d = document.createElement('div');
      d.className = 'room-item';
      const code = document.createElement('b');
      code.textContent = room.code;
      const names = document.createElement('span');
      names.textContent = room.names.join('、') + (room.players > 4 ? ' 等' : '');
      const cnt = document.createElement('em');
      cnt.textContent = room.players + ' 人';
      d.append(code, names, cnt);
      d.onclick = () => {
        $('room').value = room.code;
        $('room').focus();
        toast('已填入房间号，点「加入房间」');
      };
      box.appendChild(d);
    }
  } catch {}
}

function startRoomPolling() {
  clearInterval(roomsTimer);
  loadRooms();
  roomsTimer = setInterval(() => {
    if ($('lobby').classList.contains('hidden')) return;
    loadRooms();
  }, 5000);
}

function checkResume() {
  const room = store.get('uno.room');
  const token = store.get('uno.token');
  const btn = $('btn-resume');
  if (room && token) {
    btn.classList.remove('hidden');
    btn.textContent = `继续房间 ${room}`;
    btn.onclick = () => {
      const name = $('name').value.trim() || store.get('uno.name') || '';
      if (!name) return toast('先填写昵称');
      store.set('uno.name', name);
      send({ type: 'join', room, token, name });
    };
  } else {
    btn.classList.add('hidden');
  }
}

/* ---------------- 大厅按钮 ---------------- */

function doJoin(room) {
  const name = $('name').value.trim();
  if (!name) {
    toast('先填写昵称');
    $('name').focus();
    return;
  }
  if (name.length > 12) return toast('昵称最多 12 个字');
  store.set('uno.name', name);
  store.del('uno.token');
  send({ type: 'join', room: room || undefined, name });
}

$('btn-create').onclick = () => {
  store.del('uno.room');
  store.del('uno.token');
  doJoin('');
};
$('btn-join').onclick = () => {
  const r = $('room').value.trim().toUpperCase();
  if (!r) return toast('请输入房间号，或点「创建房间」');
  doJoin(r);
};

$('btn-copy').onclick = () => copyUrl($('share-url'));
$('btn-copy2').onclick = () => copyUrl($('menu-url'));

function copyUrl(input) {
  const v = input.value;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(v).then(
      () => toast('链接已复制'),
      () => fallbackCopy(input)
    );
  } else {
    fallbackCopy(input);
  }
}
function fallbackCopy(input) {
  input.removeAttribute('readonly');
  input.select();
  input.setSelectionRange(0, 999);
  try {
    document.execCommand('copy');
    toast('链接已复制');
  } catch {
    toast('复制失败，请手动长按选择');
  }
  input.setAttribute('readonly', '');
}

/* ---------------- Toast ---------------- */

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------------- 启动 ---------------- */

(function init() {
  const q = new URLSearchParams(location.search);
  const qroom = (q.get('room') || '').trim().toUpperCase();
  if (qroom) {
    $('room').value = qroom;
    // 如果之前正好在这个房间，尝试直接恢复
    if (store.get('uno.room') === qroom && store.get('uno.token')) {
      const name = store.get('uno.name');
      if (name) $('name').value = name;
    }
  } else {
    const saved = store.get('uno.name');
    if (saved) $('name').value = saved;
  }
  if (qroom) {
    // 带房间参数进来：昵称填好后可直接点加入
    setTimeout(() => $('name').focus(), 200);
  }
  checkResume();
  loadLanInfo();
  startRoomPolling();
  connect();

  // 回车快捷操作
  $('name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') (qroom ? $('btn-join') : $('btn-create')).focus();
  });
  $('room').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-join').click();
  });

  // 防止移动端双击缩放
  document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
  window.addEventListener('resize', () => fitHand());
  window.addEventListener('orientationchange', () => setTimeout(fitHand, 200));
})();
