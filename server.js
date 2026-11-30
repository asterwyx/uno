'use strict';

/**
 * 局域网 UNO —— 零依赖服务端
 * HTTP 提供前端页面，WebSocket（手写 RFC6455）做实时同步。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Room } = require('./game');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/* ============ WebSocket 极简实现 ============ */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WS {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.open = true;
    this.onmessage = null;
    this.onclose = null;
    socket.on('data', (d) => this._feed(d));
    socket.on('close', () => this._close());
    socket.on('error', () => this._close());
  }

  _close() {
    if (!this.open) return;
    this.open = false;
    try {
      this.socket.destroy();
    } catch {}
    this.onclose && this.onclose();
  }

  _feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        const hi = this.buf.readUInt32BE(off);
        const lo = this.buf.readUInt32BE(off + 4);
        len = hi * 4294967296 + lo;
        off += 8;
      }
      if (len > 1 << 20) return this._close(); // 超大帧直接断开
      let mask = null;
      if (masked) {
        if (this.buf.length < off + 4) return;
        mask = this.buf.subarray(off, off + 4);
        off += 4;
      }
      if (this.buf.length < off + len) return;
      let payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

      if (op === 0x8) return this._close();
      if (op === 0x9) {
        this.send(payload, 0xa);
        continue;
      }
      if (op === 0xa) continue;
      if (op === 0x1 || op === 0x0) {
        if (!fin) continue; // 不支持分片，忽略
        this.onmessage && this.onmessage(payload.toString('utf8'));
      }
    }
  }

  send(data, op = 0x1) {
    if (!this.open) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.alloc(2);
      head[1] = len;
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[1] = 127;
      head.writeUInt32BE(Math.floor(len / 4294967296), 2);
      head.writeUInt32BE(len >>> 0, 6);
    }
    head[0] = 0x80 | op;
    try {
      this.socket.write(Buffer.concat([head, payload]));
    } catch {
      this._close();
    }
  }

  close() {
    if (!this.open) return;
    this.send(Buffer.alloc(0), 0x8);
    this._close();
  }
}

/* ============ HTTP ============ */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end('bad path');
    return;
  }
  if (p === '/') p = '/index.html';
  if (p === '/qr') return serveQr(req, res, url);
  if (p === '/api/info') return serveInfo(req, res);
  if (p === '/api/rooms') return serveRooms(req, res);
  if (p === '/api/health') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    return;
  }
  const file = path.join(PUBLIC, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
});

/** /api/info 返回本机局域网地址，前端据此生成分享链接 */
function serveInfo(req, res) {
  const body = JSON.stringify({ ips: localIPs(), port: PORT });
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(body);
}

/** /api/rooms 大厅里可以加入的房间（仅未开局的） */
function serveRooms(req, res) {
  const list = [];
  for (const r of rooms.values()) {
    if (r.phase !== 'lobby') continue;
    if (!r.players.length) continue;
    list.push({
      code: r.id,
      players: r.players.length,
      names: r.players.slice(0, 4).map((p) => p.name),
    });
  }
  list.sort((a, b) => b.players - a.players);
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(JSON.stringify(list.slice(0, 12)));
}

/** /qr?text=... 生成房间二维码（方便手机扫码进房） */
let qrcode = null;
try {
  qrcode = require('qrcode');
} catch {}

function serveQr(req, res, url) {
  const text = String(url.searchParams.get('text') || '').slice(0, 300);
  if (!qrcode || !text) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('qr unavailable');
    return;
  }
  qrcode.toBuffer(text, { type: 'png', width: 320, margin: 1, color: { dark: '#0b2e22', light: '#ffffff' } }, (err, buf) => {
    if (err) {
      res.writeHead(500).end('qr error');
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
    res.end(buf);
  });
}

/* ============ 房间管理 ============ */

const rooms = new Map();
const ROOM_TTL = 6 * 60 * 60 * 1000;

function getRoom(id) {
  const key = String(id || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!key) throw new Error('房间号不能为空');
  let r = rooms.get(key);
  if (!r) {
    if (rooms.size > 500) throw new Error('服务器房间过多，请稍后再试');
    r = new Room(key);
    r.lastActive = Date.now();
    rooms.set(key, r);
  }
  return r;
}

function randomRoomId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let s = '';
    for (let i = 0; i < 4; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!rooms.has(s)) return s;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [k, r] of rooms) {
    const idle = now - (r.lastActive || r.createdAt);
    const empty = r.players.every((p) => !p.connected);
    if (idle > ROOM_TTL || (empty && idle > 5 * 60 * 1000)) {
      if (r.sockets) for (const s of r.sockets) s.close();
      rooms.delete(k);
    }
  }
}, 60 * 1000).unref();

/* ============ WebSocket 连接处理 ============ */

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);
  const ws = new WS(socket);
  const conn = { ws, room: null, pid: null };

  ws.onclose = () => {
    const r = conn.room;
    if (!r || !conn.pid) return;
    if (r.sockets) r.sockets.delete(ws);
    const p = r.player(conn.pid);
    if (p && p.ws === ws) {
      p.connected = false;
      p.ws = null;
      r.addLog(`${p.name} 掉线了`);
      broadcast(r);
    }
  };

  ws.onmessage = (txt) => {
    let msg;
    try {
      msg = JSON.parse(txt);
    } catch {
      return;
    }
    try {
      handle(conn, msg);
    } catch (e) {
      conn.ws.send(JSON.stringify({ type: 'error', message: e.message || '出错了' }));
      // 出错后也刷新一下状态
      if (conn.room) sendState(conn.room, conn.pid);
    }
  };
});

function broadcast(room) {
  room.lastActive = Date.now();
  if (!room.sockets) return;
  for (const ws of room.sockets) {
    const pid = ws.pid;
    if (!pid) continue;
    try {
      ws.send(JSON.stringify({ type: 'state', state: room.stateFor(pid) }));
    } catch {}
  }
}

function sendState(room, pid) {
  if (!room.sockets) return;
  for (const ws of room.sockets) {
    if (ws.pid !== pid) continue;
    try {
      ws.send(JSON.stringify({ type: 'state', state: room.stateFor(pid) }));
    } catch {}
  }
}

function handle(conn, msg) {
  const t = msg.type;
  if (t === 'join') {
    const wanted = msg.room ? String(msg.room).toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    if (wanted && !rooms.has(wanted)) throw new Error('房间不存在，检查一下房间号');
    const roomId = wanted || randomRoomId();
    const room = getRoom(roomId);
    const isNew = !msg.token || !room.players.some((p) => p.token === msg.token);
    const newToken = crypto.randomBytes(18).toString('hex');
    const p = room.join(msg.name, isNew ? null : msg.token, newToken);
    if (conn.room && conn.room !== room) {
      conn.room.sockets && conn.room.sockets.delete(conn.ws);
    }
    conn.room = room;
    conn.pid = p.id;
    p.ws = conn.ws;
    room.sockets = room.sockets || new Set();
    room.sockets.add(conn.ws);
    conn.ws.pid = p.id;
    conn.ws.room = room;
    room.lastActive = Date.now();
    conn.ws.send(JSON.stringify({ type: 'joined', room: room.id, playerId: p.id, token: p.token }));
    broadcast(room);
    return;
  }

  const room = conn.room;
  if (!room) throw new Error('请先加入房间');
  const pid = conn.pid;
  switch (t) {
    case 'start':
      room.start(pid);
      break;
    case 'play':
      room.play(pid, msg.cardId, msg.color);
      break;
    case 'draw':
      room.draw(pid);
      break;
    case 'pass':
      room.pass(pid);
      break;
    case 'uno':
      room.callUno(pid);
      break;
    case 'catch':
      room.catchUno(pid, msg.targetId);
      break;
    case 'restart':
      room.start(pid);
      break;
    case 'chat': {
      const p = room.player(pid);
      const text = String(msg.text || '').slice(0, 120).trim();
      if (p && text) room.addLog(`${p.name}: ${text}`);
      break;
    }
    case 'leave':
      room.leave(pid);
      conn.room = null;
      conn.pid = null;
      if (room.sockets) room.sockets.delete(conn.ws);
      conn.ws.send(JSON.stringify({ type: 'left' }));
      break;
    case 'ping':
      conn.ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
      return;
    default:
      throw new Error('未知指令');
  }
  broadcast(room);
}

/* ============ 启动 ============ */

function localIPs() {
  const os = require('os');
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  // 常见局域网网段优先
  out.sort((a, b) => {
    const rank = (ip) =>
      ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3;
    return rank(a) - rank(b);
  });
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  const ips = localIPs();
  console.log('');
  console.log('  🎴 局域网 UNO 已启动');
  console.log('');
  console.log(`  本机:    http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  局域网:  http://${ip}:${PORT}`);
  console.log('');
  console.log('  同一 WiFi 下的手机/电脑打开上面的「局域网」地址即可同房对战。');
  console.log('  按 Ctrl+C 停止服务。');
  console.log('');
});
