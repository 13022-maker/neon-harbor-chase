'use strict';
/*
 * Zero-dependency local classroom server for Neon Harbor Chase.
 *
 *   node classroom/server.js            # http://127.0.0.1:8787/
 *   PORT=9000 HOST=0.0.0.0 node classroom/server.js   # LAN trial
 *
 * Serves index.html and a WebSocket endpoint at /ws using only Node's
 * built-in http/crypto modules (RFC 6455 framing implemented below).
 * Room rules live in room.js so they can move to Cloudflare Durable
 * Objects later; this file is only transport + static files.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { ClassroomRoom } = require('./room');

const ROOT = path.join(__dirname, '..');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/og.png': ['og.png', 'image/png'],
};
const MAX_MESSAGE = 65536;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function genCode(rooms) {
  for (let tries = 0; tries < 100; tries++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (!rooms.has(code)) return code;
  }
  throw new Error('could not allocate room code');
}
const genToken = () => crypto.randomBytes(18).toString('base64url');

/* LAN IPv4 addresses of this machine, best first. Teachers often open
 * the page via 127.0.0.1; the QR/share link must instead carry a LAN
 * address students can reach. Private ranges score highest; other
 * non-internal IPv4 (e.g. CGNAT 198.18/15 in some sandboxes) is kept
 * as a fallback. Link-local 169.254/16 is useless for joining. */
function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      let score = 0;
      if (a.address.startsWith('192.168.')) score = 40;
      else if (a.address.startsWith('10.')) score = 30;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score = 20;
      else score = 10;
      if (/^(en|eth|wlan|wi-?fi|ethernet)/i.test(name)) score += 5;
      if (/(vmware|virtualbox|vethernet|docker|tailscale|zerotier|utun|tun|tap)/i.test(name)) score -= 8;
      out.push({ iface: name, address: a.address, score });
    }
  }
  out.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return out.map(({ iface, address }) => ({ iface, address }));
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

/* ---------- WebSocket framing (RFC 6455, server side) ---------- */
function acceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/* Incremental frame parser. Calls onMessage(text), onPing(payload),
 * onClose(). Client frames must be masked per RFC 6455. */
class FrameParser {
  constructor(onMessage, onPing, onClose) {
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.fragBytes = 0;
    this.onMessage = onMessage;
    this.onPing = onPing;
    this.onClose = onClose;
    this.dead = false;
  }
  push(chunk) {
    if (this.dead) return;
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = !!(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = !!(b1 & 0x80);
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        const big = this.buf.readBigUInt64BE(off);
        if (big > BigInt(MAX_MESSAGE)) return this.fail();
        len = Number(big);
        off += 8;
      }
      if (len > MAX_MESSAGE) return this.fail();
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

      if (opcode === 0x8) {
        this.dead = true;
        this.onClose();
        return;
      }
      if (opcode === 0x9) {
        this.onPing(payload);
        continue;
      }
      if (opcode === 0xa) continue; // pong
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.frags.push(payload);
        this.fragBytes += payload.length;
        if (this.fragBytes > MAX_MESSAGE) return this.fail();
        if (fin) {
          const whole = Buffer.concat(this.frags);
          this.frags = [];
          this.fragBytes = 0;
          this.onMessage(whole.toString('utf8'));
        }
        continue;
      }
      return this.fail();
    }
  }
  fail() {
    this.dead = true;
    this.onClose();
  }
}

function createClassroomServer(options) {
  const opts = options || {};
  const logEnabled = !!opts.log;
  const rooms = new Map(); // code -> ClassroomRoom
  const sockets = new Map(); // code -> Map(token -> conn)
  const stats = {
    startedAt: Date.now(),
    connectionsTotal: 0,
    messagesIn: 0,
    messagesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    snapshotsOut: 0,
  };
  function log(event, detail) {
    if (logEnabled) console.log('[' + stamp() + '] ' + event + (detail ? ' ' + detail : ''));
  }
  function roomSummary(room) {
    return '房 ' + room.code + ' 人數 ' + room.rosterList().length + '/48 連線中 ' +
      room.connectedCount + ' 階段 ' + room.phase;
  }
  function statsSnapshot() {
    let players = 0;
    let connected = 0;
    const roomList = [];
    for (const room of rooms.values()) {
      const n = room.rosterList().length;
      players += n;
      connected += room.connectedCount;
      roomList.push({ phase: room.phase, players: n, connected: room.connectedCount });
    }
    return {
      ok: true,
      uptimeSec: Math.round((Date.now() - stats.startedAt) / 1000),
      rooms: rooms.size,
      players,
      connected,
      connectionsTotal: stats.connectionsTotal,
      messagesIn: stats.messagesIn,
      messagesOut: stats.messagesOut,
      bytesIn: stats.bytesIn,
      bytesOut: stats.bytesOut,
      snapshotsOut: stats.snapshotsOut,
      roomList,
    };
  }

  function roomSockets(code) {
    if (!sockets.has(code)) sockets.set(code, new Map());
    return sockets.get(code);
  }

  function send(conn, msg) {
    if (conn.closed) return 0;
    const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
    try {
      conn.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
      const bytes = Buffer.byteLength(text);
      stats.messagesOut++;
      stats.bytesOut += bytes;
      if (msg && msg.type === 'snapshot') stats.snapshotsOut++;
      return bytes;
    } catch (e) {
      return 0;
    }
  }

  function deliver(room, events) {
    const map = roomSockets(room.code);
    for (const ev of events || []) {
      if (ev.to === 'all') {
        for (const [token, conn] of map) if (token !== ev.except) send(conn, ev.msg);
      } else {
        const conn = map.get(ev.to);
        if (conn) {
          send(conn, ev.msg);
          if (ev.close) {
            map.delete(ev.to);
            conn.closed = true;
            try {
              conn.socket.end(encodeFrame(0x8, Buffer.alloc(0)));
            } catch (e) { /* already gone */ }
          }
        }
      }
    }
  }

  function handleJoin(conn, msg) {
    let room;
    let create = false;
    /* Room routing query (?room=CODE&create=1) mirrors the Cloudflare
       Durable Object version, where the object is selected before the
       WebSocket upgrade. Teacher-generated codes can collide; report
       error:'room_exists' so the client retries with a fresh code.
       Legacy clients without the query keep working. */
    const routeCode = conn.routeCode || '';
    const msgCode = String(msg.code || '').trim().toUpperCase();
    if (routeCode && msgCode && routeCode !== msgCode) {
      send(conn, { type: 'reject', error: 'code_mismatch', reason: '房號不一致，請重新加入。' });
      return;
    }
    if (msg.type === 'create') {
      const wanted = msgCode || routeCode;
      if (wanted && !/^[A-Z0-9]{6}$/.test(wanted)) {
        send(conn, { type: 'reject', error: 'bad_code', reason: '房號格式不正確，請再試一次。' });
        return;
      }
      if (wanted && rooms.has(wanted)) {
        send(conn, {
          type: 'reject',
          error: 'room_exists',
          reason: '這個房號已經有人用了，正在自動換新房號。',
        });
        return;
      }
      const code = wanted || genCode(rooms);
      room = new ClassroomRoom(code);
      rooms.set(code, room);
      create = true;
    } else {
      const code = msgCode || routeCode;
      room = rooms.get(code);
      if (!room) {
        send(conn, {
          type: 'reject',
          reason: '找不到教室房 ' + code + '，請確認房號，或請老師重新建立房間。',
        });
        return;
      }
    }
    const presentedToken =
      typeof msg.token === 'string' && msg.token.length <= 64 ? msg.token : null;
    const result = room.join({
      token: genToken(),
      presentedToken,
      name: msg.name,
      seat: msg.seat,
      create,
    });
    if (result.error) {
      if (create && room.isEmpty) rooms.delete(room.code);
      log('加入被拒', '房 ' + room.code + ' 原因：' + result.error);
      send(conn, { type: 'reject', reason: result.error });
      return;
    }
    const map = roomSockets(room.code);
    const old = map.get(result.player.token);
    if (old && old !== conn) {
      old.closed = true;
      try { old.socket.destroy(); } catch (e) { /* replaced by reconnect */ }
    }
    conn.room = room;
    conn.token = result.player.token;
    map.set(conn.token, conn);
    const welcome = (result.events || []).find((e) => e.msg && e.msg.type === 'welcome');
    const reconnected = !!(welcome && welcome.msg.reconnected);
    log(
      create ? '建房' : reconnected ? '重連' : '加入',
      roomSummary(room) + ' slot ' + result.player.slot +
        (result.player.seat ? ' 座號 ' + result.player.seat : ''),
    );
    deliver(room, result.events);
  }

  function handleMessage(conn, text) {
    stats.messagesIn++;
    stats.bytesIn += Buffer.byteLength(text);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (!conn.room) {
      if (msg.type === 'create' || msg.type === 'join') handleJoin(conn, msg);
      return;
    }
    const room = conn.room;
    const token = conn.token;
    const phaseBefore = room.phase;
    const events = room.handle(token, msg, Date.now());
    deliver(room, events);
    if (msg.type === 'start' && room.phase !== phaseBefore) log('開始', roomSummary(room));
    else if (msg.type === 'lobby' && room.phase === 'lobby') log('回等待室', roomSummary(room));
    else if (msg.type === 'lock') log(room.locked ? '鎖定房間' : '解鎖房間', roomSummary(room));
    else if (msg.type === 'kick') log('移出學生', roomSummary(room) + ' slot ' + msg.slot);
    else if (msg.type === 'leave') log('離開', roomSummary(room));
    else if (msg.type === 'final') {
      const done = (events || []).some((e) => e.msg && e.msg.type === 'results' && e.msg.complete);
      log(done ? '結算完成' : '收到結算', roomSummary(room));
    }
    if (msg.type === 'leave') {
      roomSockets(room.code).delete(token);
      conn.room = null;
      conn.token = null;
      if (room.isEmpty) rooms.delete(room.code);
    }
  }

  function handleDisconnect(conn) {
    if (!conn.room || !conn.token) return;
    const room = conn.room;
    const map = roomSockets(room.code);
    // Only the current socket for a token counts as a disconnect;
    // a replaced socket (reconnect) must not mark the player offline.
    if (map.get(conn.token) === conn) {
      map.delete(conn.token);
      const events = room.disconnect(conn.token);
      log('斷線（座位保留）', roomSummary(room));
      deliver(room, events);
    }
    conn.room = null;
    conn.token = null;
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz' || url.pathname === '/classroom-stats') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(statsSnapshot()));
      return;
    }
    if (url.pathname === '/classroom-info') {
      // Lets a teacher who opened the page via 127.0.0.1 build a QR /
      // share link with a LAN address students can actually reach.
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        port,
        lan: lanAddresses().map((a) => ({
          iface: a.iface,
          address: a.address,
          url: port ? 'http://' + a.address + ':' + port + '/?class=1' : null,
        })),
        stats: statsSnapshot(),
      }));
      return;
    }
    const entry = STATIC[url.pathname];
    if (!entry || req.method !== 'GET') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    fs.readFile(path.join(ROOT, entry[0]), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('read error');
        return;
      }
      res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    const key = req.headers['sec-websocket-key'];
    if (url.pathname !== '/ws' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n',
    );
    socket.setNoDelay(true);
    stats.connectionsTotal++;
    const routeRoom = String(url.searchParams.get('room') || '').trim().toUpperCase();
    const conn = {
      socket,
      room: null,
      token: null,
      closed: false,
      routeCode: /^[A-Z0-9]{6}$/.test(routeRoom) ? routeRoom : '',
      routeCreate: url.searchParams.get('create') === '1',
    };
    const parser = new FrameParser(
      (text) => handleMessage(conn, text),
      (payload) => {
        try { socket.write(encodeFrame(0xa, payload)); } catch (e) { /* gone */ }
      },
      () => {
        try { socket.end(encodeFrame(0x8, Buffer.alloc(0))); } catch (e) { /* gone */ }
      },
    );
    socket.on('data', (chunk) => parser.push(chunk));
    socket.on('close', () => handleDisconnect(conn));
    socket.on('error', () => handleDisconnect(conn));
  });

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      deliver(room, room.tick(now));
      if (room.isEmpty) rooms.delete(code);
      else if (room.connectedCount === 0 && now - room.lastActivityAt > 30 * 60 * 1000) {
        rooms.delete(code);
        sockets.delete(code);
      }
    }
  }, 20);
  timer.unref();
  let summaryTimer = null;
  if (logEnabled) {
    summaryTimer = setInterval(() => {
      const s = statsSnapshot();
      if (s.rooms > 0 || s.connected > 0) {
        log('摘要', '房間 ' + s.rooms + ' 連線中 ' + s.connected + '/' + s.players +
          ' 訊息 in/out ' + s.messagesIn + '/' + s.messagesOut +
          ' 流量 in/out ' + Math.round(s.bytesIn / 1024) + '/' +
          Math.round(s.bytesOut / 1024) + ' KB 快照送出 ' + s.snapshotsOut);
      }
    }, 30000);
    summaryTimer.unref();
  }
  server.on('close', () => {
    clearInterval(timer);
    if (summaryTimer) clearInterval(summaryTimer);
  });

  return { server, rooms, stats: statsSnapshot };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createClassroomServer({ log: process.env.CLASSROOM_LOG !== '0' });
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error('連接埠 ' + port + ' 已被占用（可能教室伺服器已在執行）。');
      console.error('換一個連接埠再啟動，例如：PORT=8788 HOST=0.0.0.0 node classroom/server.js');
      console.error('（Windows PowerShell：$env:PORT=8788; $env:HOST="0.0.0.0"; node classroom/server.js）');
    } else {
      console.error('伺服器啟動失敗：' + (err && err.message ? err.message : err));
    }
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log('霓港追逐教室模式本機伺服器已啟動（Ctrl+C 結束）');
    console.log('老師開這個網址建房：http://127.0.0.1:' + port + '/?class=1');
    const lan = lanAddresses();
    if (host === '0.0.0.0' || host === '::') {
      if (lan.length) {
        console.log('學生在同一 Wi-Fi 可開（QR 會自動用第一個區網位址）：');
        for (const a of lan) {
          console.log('  http://' + a.address + ':' + port + '/?class=1  （' + a.iface + '）');
        }
      } else {
        console.log('警告：找不到區網 IPv4，學生可能連不到。請確認老師電腦已連上 Wi-Fi／有線網路。');
      }
    } else {
      console.log('注意：目前只綁 ' + host + '，學生裝置連不到。真機小測請用 HOST=0.0.0.0 啟動（或用一鍵啟動腳本）。');
    }
    console.log('事件 log 會印在這個視窗；統計：http://127.0.0.1:' + port + '/classroom-stats');
  });
}

module.exports = { createClassroomServer, lanAddresses };
