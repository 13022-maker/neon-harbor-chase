/*
 * Neon Harbor Chase classroom mode on Cloudflare Workers + Durable Objects.
 *
 * One Durable Object per 6-char room code (idFromName(code)), so every
 * student in a class lands on the same object and the 8 Hz full-class
 * snapshot fan-out happens in one place. Room rules are shared with the
 * local Node server via ../../classroom/room.js — no forked logic.
 *
 * The game page (index.html) and og.png are bundled into the Worker with
 * Wrangler Text/Data module rules, so the page and wss:// endpoint share
 * one workers.dev origin and only those two files are exposed (the repo
 * root is NOT published as static assets).
 *
 * Privacy: player names/seats live only in Durable Object memory. The
 * only storage API used is setAlarm() for idle cleanup; nothing about
 * students is written to persistent storage, and the room state is
 * dropped when the room expires.
 */
import roomPkg from '../../classroom/room.js';
import indexHtml from '../../index.html';
import ogPng from '../../og.png';

const { ClassroomRoom } = roomPkg;

const MAX_MESSAGE = 16384; // state/start messages are a few hundred bytes
const JOIN_TIMEOUT_MS = 10000;
const IDLE_MS = 30 * 60 * 1000; // room with nobody connected expires
const MAX_ROOM_MS = 4 * 60 * 60 * 1000; // hard cap per room
const CODE_RE = /^[A-Z0-9]{6}$/;

/* Best-effort per-IP upgrade buckets in the Worker isolate. This is
 * abuse damping, not a hard quota: a whole class behind one school NAT
 * shares one public IP, so join limits are sized for 48 students
 * joining/reconnecting at once, while room creation (teacher-only in
 * normal use) is much tighter. */
const buckets = new Map(); // key -> timestamps[]
function rateLimited(key, limit, windowMs, now) {
  let arr = buckets.get(key);
  if (!arr) {
    arr = [];
    buckets.set(key, arr);
  }
  while (arr.length && now - arr[0] > windowMs) arr.shift();
  if (arr.length >= limit) return true;
  arr.push(now);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (!v.length || now - v[v.length - 1] > windowMs) buckets.delete(k);
  }
  return false;
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('expected websocket', { status: 426 });
      }
      const code = String(url.searchParams.get('room') || '').trim().toUpperCase();
      if (!CODE_RE.test(code)) return new Response('bad room code', { status: 400 });
      // Same-origin only: the game page is served from this Worker, so a
      // cross-site page has no business opening classroom sockets.
      const origin = request.headers.get('Origin');
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch (e) { /* reject below */ }
        if (originHost !== url.host) return new Response('bad origin', { status: 403 });
      }
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const now = Date.now();
      const create = url.searchParams.get('create') === '1';
      if (create && rateLimited('create:' + ip, 30, 10 * 60 * 1000, now)) {
        return new Response('too many rooms created, try again later', { status: 429 });
      }
      if (rateLimited('join:' + ip, 300, 60 * 1000, now)) {
        return new Response('too many connections, try again later', { status: 429 });
      }
      const id = env.CLASSROOM.idFromName(code);
      return env.CLASSROOM.get(id).fetch(request);
    }

    if (request.method !== 'GET') return new Response('not found', { status: 404 });
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(indexHtml, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    if (url.pathname === '/og.png') {
      return new Response(ogPng, {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
      });
    }
    if (url.pathname === '/healthz') return jsonResponse({ ok: true, cloud: true });
    if (url.pathname === '/classroom-info') {
      // The client only fetches this on local/private origins; answer
      // anyway so cloud checks can confirm the deployment shape.
      return jsonResponse({ ok: true, cloud: true, lan: [] });
    }
    return new Response('not found', { status: 404 });
  },
};

export class ClassroomDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.code = null;
    this.room = null; // ClassroomRoom, memory only
    this.sockets = new Map(); // token -> conn
    this.tickTimer = null;
    this.createdAt = 0;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const code = String(url.searchParams.get('room') || '').trim().toUpperCase();
    if (!CODE_RE.test(code)) return new Response('bad room code', { status: 400 });
    if (!this.code) this.code = code;
    const create = url.searchParams.get('create') === '1';

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Standard accept (not the Hibernation API): the object stays in
    // memory while sockets are open, so room state — including names —
    // never needs to be persisted. Duration is billed while a room is
    // open; a one-hour class is ~460 GB-s at 128 MB, far inside the
    // Workers Free daily allowance. See cloudflare/README.md.
    server.accept();

    const conn = {
      ws: server,
      token: null,
      joined: false,
      create,
      msgTimes: [],
      joinTimer: setTimeout(() => {
        if (!conn.joined) this.closeConn(conn, 1008, 'join timeout');
      }, JOIN_TIMEOUT_MS),
    };
    server.addEventListener('message', (event) => {
      try {
        this.handleMessage(conn, event.data);
      } catch (e) {
        this.closeConn(conn, 1011, 'server error');
      }
    });
    const drop = () => this.handleDisconnect(conn);
    server.addEventListener('close', drop);
    server.addEventListener('error', drop);

    return new Response(null, { status: 101, webSocket: client });
  }

  /* ---------- helpers ---------- */
  send(conn, msg) {
    try {
      conn.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
      return true;
    } catch (e) {
      return false;
    }
  }

  closeConn(conn, code, reason) {
    clearTimeout(conn.joinTimer);
    try { conn.ws.close(code || 1000, reason || ''); } catch (e) { /* gone */ }
  }

  deliver(events) {
    for (const ev of events || []) {
      if (ev.to === 'all') {
        for (const [token, conn] of this.sockets) {
          if (token !== ev.except) this.send(conn, ev.msg);
        }
      } else {
        const conn = this.sockets.get(ev.to);
        if (conn) {
          this.send(conn, ev.msg);
          if (ev.close) {
            this.sockets.delete(ev.to);
            this.closeConn(conn, 1000, 'removed');
          }
        }
      }
    }
  }

  ensureTicking() {
    if (this.tickTimer || !this.room) return;
    if (!['count', 'play', 'done', 'break'].includes(this.room.phase)) return;
    if (this.room.connectedCount === 0) return;
    this.tickTimer = setInterval(() => {
      if (!this.room) return this.stopTicking();
      this.deliver(this.room.tick(Date.now()));
      if (this.room.phase === 'lobby' || this.room.connectedCount === 0) this.stopTicking();
    }, 25);
  }

  stopTicking() {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  async scheduleAlarm() {
    if (!this.room) return;
    const idleAt = this.room.lastActivityAt + IDLE_MS;
    const hardAt = this.createdAt + MAX_ROOM_MS;
    const at = Math.min(idleAt, hardAt);
    try {
      await this.state.storage.setAlarm(Math.max(at, Date.now() + 1000));
    } catch (e) { /* alarm is cleanup only; room still works without it */ }
  }

  async alarm() {
    if (!this.room) return;
    const now = Date.now();
    const expired =
      now - this.createdAt >= MAX_ROOM_MS ||
      (this.room.connectedCount === 0 && now - this.room.lastActivityAt >= IDLE_MS);
    if (!expired) {
      await this.scheduleAlarm();
      return;
    }
    this.stopTicking();
    for (const conn of this.sockets.values()) this.closeConn(conn, 1001, 'room expired');
    this.sockets.clear();
    this.room = null;
    this.createdAt = 0;
    try { await this.state.storage.deleteAll(); } catch (e) { /* nothing stored */ }
  }

  /* ---------- join / create ---------- */
  handleJoin(conn, msg) {
    const code = this.code;
    const msgCode = String(msg.code || '').trim().toUpperCase();
    if (msgCode && msgCode !== code) {
      this.send(conn, { type: 'reject', error: 'code_mismatch', reason: '房號不一致，請重新加入。' });
      this.closeConn(conn, 1008, 'code mismatch');
      return;
    }

    let create = false;
    if (conn.create) {
      if (msg.type !== 'create') {
        this.send(conn, { type: 'reject', error: 'expected_create', reason: '建立房間訊息不正確，請再試一次。' });
        this.closeConn(conn, 1008, 'expected create');
        return;
      }
      if (this.room && !this.room.isEmpty) {
        // Teacher-generated code collided with a live room: tell the
        // client to retry with a fresh code (it does so automatically).
        this.send(conn, {
          type: 'reject',
          error: 'room_exists',
          reason: '這個房號已經有人用了，正在自動換新房號。',
        });
        this.closeConn(conn, 1008, 'room exists');
        return;
      }
      this.room = new ClassroomRoom(code);
      this.createdAt = Date.now();
      create = true;
    } else {
      if (msg.type !== 'join') {
        this.send(conn, { type: 'reject', error: 'expected_join', reason: '加入訊息不正確，請再試一次。' });
        this.closeConn(conn, 1008, 'expected join');
        return;
      }
      if (!this.room || this.room.isEmpty) {
        this.send(conn, {
          type: 'reject',
          error: 'not_found',
          reason: '找不到教室房 ' + code + '，請確認房號，或請老師重新建立房間。',
        });
        this.closeConn(conn, 1008, 'room not found');
        return;
      }
    }

    const presentedToken =
      typeof msg.token === 'string' && msg.token.length <= 64 ? msg.token : null;
    const result = this.room.join({
      token: crypto.randomUUID(),
      presentedToken,
      name: msg.name,
      seat: msg.seat,
      create,
    });
    if (result.error) {
      if (create && this.room.isEmpty) {
        this.room = null;
        this.createdAt = 0;
      }
      this.send(conn, { type: 'reject', reason: result.error });
      this.closeConn(conn, 1008, 'join rejected');
      return;
    }

    clearTimeout(conn.joinTimer);
    const old = this.sockets.get(result.player.token);
    if (old && old !== conn) this.closeConn(old, 1000, 'replaced by reconnect');
    conn.token = result.player.token;
    conn.joined = true;
    this.sockets.set(conn.token, conn);
    this.deliver(result.events);
    this.ensureTicking();
    this.scheduleAlarm();
  }

  /* ---------- messages ---------- */
  handleMessage(conn, data) {
    if (typeof data !== 'string') {
      this.closeConn(conn, 1003, 'text only');
      return;
    }
    if (data.length > MAX_MESSAGE) {
      this.closeConn(conn, 1009, 'message too large');
      return;
    }
    // Per-socket flood guard. Normal play is ~8 state msgs/s + pings;
    // 40/s leaves generous headroom for reconnect bursts.
    const now = Date.now();
    conn.msgTimes = conn.msgTimes.filter((t) => now - t < 1000);
    conn.msgTimes.push(now);
    if (conn.msgTimes.length > 40) {
      this.closeConn(conn, 1008, 'too many messages');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (!conn.joined) {
      if (msg.type === 'create' || msg.type === 'join') this.handleJoin(conn, msg);
      else this.closeConn(conn, 1008, 'join first');
      return;
    }
    if (!this.room || !conn.token) return;

    const events = this.room.handle(conn.token, msg, now);
    this.deliver(events);
    if (msg.type === 'start' || msg.type === 'tStart') this.ensureTicking();
    if (msg.type === 'lobby') this.stopTicking();
    if (msg.type === 'leave') {
      this.sockets.delete(conn.token);
      conn.joined = false;
      conn.token = null;
      this.closeConn(conn, 1000, 'left');
      if (this.room.isEmpty) {
        this.stopTicking();
        this.room = null;
        this.createdAt = 0;
      }
      this.scheduleAlarm();
    }
    // NOTE: do not scheduleAlarm() on every message. State arrives at
    // 8 Hz x 48 players; a storage write per message serialises behind
    // the Durable Object input gate and starves new connections
    // (reconnects timed out in local simulation). Join/disconnect/
    // leave/phase changes refresh the alarm often enough for a
    // 30-minute idle expiry.
  }

  handleDisconnect(conn) {
    clearTimeout(conn.joinTimer);
    if (!conn.joined || !conn.token || !this.room) return;
    // Only the current socket for a token counts; a replaced socket
    // (reconnect) must not mark the player offline. The slot and the
    // room survive disconnects, including the teacher's.
    if (this.sockets.get(conn.token) === conn) {
      this.sockets.delete(conn.token);
      this.deliver(this.room.disconnect(conn.token));
      if (this.room.connectedCount === 0) this.stopTicking();
      this.scheduleAlarm();
    }
    conn.joined = false;
    conn.token = null;
  }
}
