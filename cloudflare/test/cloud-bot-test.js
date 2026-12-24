'use strict';
/*
 * Bot test for the Cloudflare classroom deployment (local simulation or
 * a deployed workers.dev URL). Zero dependencies; needs Node 22+ for the
 * global WebSocket client.
 *
 *   # terminal 1:  npx wrangler dev --local --port 8788   (in cloudflare/)
 *   # terminal 2:  node cloudflare/test/cloud-bot-test.js
 *   # against a deployment:
 *   CLASS_CLOUD_URL=https://neon-harbor-classroom.<sub>.workers.dev \
 *     node cloudflare/test/cloud-bot-test.js
 *
 * Verifies: page + health endpoints, teacher create with client-generated
 * code, collision -> room_exists, 48 joins, 49th rejected, start,
 * 8 Hz full-class snapshots, mid-match reconnect to the same slot,
 * late join rejected, complete finals, return to lobby.
 */
const BASE = (process.env.CLASS_CLOUD_URL || 'http://127.0.0.1:8788').replace(/\/$/, '');
const WS_BASE = BASE.replace(/^http/, 'ws') + '/ws';
const BOTS = 48;
const RUN_MS = 4000;
const STATE_MS = 125;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' — ' + detail : ''));
  if (!ok) failures++;
}
function genCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += A[Math.floor(Math.random() * A.length)];
  return s;
}

class Bot {
  constructor(url, label) {
    this.url = url;
    this.label = label;
    this.msgs = [];
    this.waiters = [];
    this.snapshots = [];
    this.ws = null;
  }
  connect(firstMsg) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(this.label + ' connect timeout')), 10000);
      ws.onopen = () => this.send(firstMsg);
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
        if (msg.type === 'snapshot') this.snapshots.push({ at: Date.now(), msg });
        this.msgs.push(msg);
        this.waiters = this.waiters.filter((w) => !w(msg));
        if (msg.type === 'welcome' || msg.type === 'reject') {
          clearTimeout(timer);
          resolve(msg);
        }
      };
      ws.onerror = () => {};
    });
  }
  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }
  waitFor(type, timeoutMs = 10000) {
    const found = this.msgs.find((m) => m.type === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(this.label + ' waiting for ' + type)),
        timeoutMs,
      );
      this.waiters.push((msg) => {
        if (msg.type === type) {
          clearTimeout(timer);
          resolve(msg);
          return true;
        }
        return false;
      });
    });
  }
  close() {
    try { this.ws.close(); } catch (e) { /* already closed */ }
  }
}

async function main() {
  console.log('target ' + BASE);

  const health = await fetch(BASE + '/healthz').then((r) => r.json()).catch(() => null);
  check('healthz ok', !!health && health.ok === true && health.cloud === true,
    health ? JSON.stringify(health) : 'no response');
  const page = await fetch(BASE + '/?class=1').then((r) => r.text()).catch(() => '');
  check('game page served', page.includes('教室模式') && page.includes('霓港追逐'),
    page.length + ' bytes');
  const info = await fetch(BASE + '/classroom-info').then((r) => r.json()).catch(() => null);
  check('classroom-info cloud', !!info && info.cloud === true, info ? JSON.stringify(info) : 'none');
  const missing = await fetch(BASE + '/classroom/room.js').then((r) => r.status).catch(() => 0);
  check('repo sources not exposed', missing === 404, 'status=' + missing);

  const code = genCode();
  const url = WS_BASE + '?room=' + code;
  const teacher = new Bot(url + '&create=1', 'teacher');
  const welcome = await teacher.connect({ type: 'create', code, name: '老師', seat: '' });
  check('teacher creates room', welcome.type === 'welcome' && welcome.host === true && welcome.code === code,
    'code=' + welcome.code + ' slot=' + welcome.slot);

  const collider = new Bot(url + '&create=1', 'collider');
  const collision = await collider.connect({ type: 'create', code, name: '另一位老師', seat: '' });
  check('create collision reports room_exists',
    collision.type === 'reject' && collision.error === 'room_exists',
    collision.error || collision.reason || '');
  collider.close();

  const ghostCode = genCode();
  const ghost = new Bot(WS_BASE + '?room=' + ghostCode, 'ghost');
  const ghostRes = await ghost.connect({ type: 'join', code: ghostCode, seat: '01', name: '幽靈' })
    .catch((e) => ({ type: 'error', reason: String(e) }));
  check('join unknown room rejected', ghostRes.type === 'reject',
    ghostRes.error || ghostRes.reason || '');
  ghost.close();

  const bots = [teacher];
  const welcomes = [welcome];
  for (let i = 1; i < BOTS; i++) {
    const bot = new Bot(url, 'bot' + i);
    const w = await bot.connect({
      type: 'join', code, seat: String(i).padStart(2, '0'), name: '學生' + i,
    });
    bots.push(bot);
    welcomes.push(w);
  }
  const slots = new Set(welcomes.map((w) => w.slot));
  check('48 bots joined with unique slots',
    welcomes.every((w) => w.type === 'welcome') && slots.size === BOTS,
    'slots=' + slots.size);

  const extra = new Bot(url, 'bot49');
  const rejected = await extra.connect({ type: 'join', code, seat: '49', name: '第49人' });
  check('49th player rejected as full', rejected.type === 'reject' && /48/.test(rejected.reason || ''),
    rejected.reason || '');
  extra.close();

  const startWait = teacher.waitFor('start');
  teacher.send({
    type: 'start',
    seed: 999,
    daily: { key: 'cloud-test', name: '雲端通緝令', target: 900, mult: 2, dur: 90 },
  });
  const start = await startWait;
  const waitMs = Math.max(0, start.startAt - Date.now());
  console.log('countdown ' + waitMs + 'ms, then ' + RUN_MS + 'ms of 8Hz state');
  await sleep(waitMs + 50);

  const stateTimers = bots.map((bot, i) => {
    let tick = 0;
    const sendState = () => {
      tick++;
      bot.send({
        type: 'state',
        x: 200 + ((i * 97 + tick * 13) % 4400),
        y: 200 + ((i * 61 + tick * 7) % 4400),
        a: (tick % 628) / 100,
        vx: 120, vy: -40, car: 1, cash: tick * 5 + i, stars: i % 6, down: 0,
        ...(tick === 1 ? { cc: '#1e90ff', eq: [1, 0, 2, 0, 0], ct: 2 } : {}),
      });
    };
    sendState();
    return setInterval(sendState, STATE_MS);
  });

  await sleep(1500);
  const dropSlot = welcomes[7].slot;
  const dropToken = welcomes[7].token;
  clearInterval(stateTimers[7]);
  bots[7].close();
  await sleep(500);
  const rejoined = new Bot(url, 'bot7-rejoin');
  const reWelcome = await rejoined.connect({
    type: 'join', code, token: dropToken, seat: '07', name: '學生7',
  });
  check('mid-match reconnect returns to same slot',
    reWelcome.type === 'welcome' && reWelcome.slot === dropSlot && reWelcome.reconnected === true,
    'slot ' + dropSlot + ' -> ' + reWelcome.slot + ', phase=' + reWelcome.phase);
  bots[7] = rejoined;
  let tick7 = 12;
  stateTimers[7] = setInterval(() => {
    tick7++;
    rejoined.send({
      type: 'state', x: 900 + tick7 * 3, y: 900, a: 0, vx: 50, vy: 0,
      car: 1, cash: tick7 * 5, stars: 1, down: 0,
    });
  }, STATE_MS);

  const late = new Bot(url, 'late');
  const lateRes = await late.connect({ type: 'join', code, seat: '51', name: '遲到者' });
  check('late join during match rejected', lateRes.type === 'reject', lateRes.reason || '');
  late.close();

  await sleep(Math.max(0, RUN_MS - 2000));
  stateTimers.forEach(clearInterval);

  const snaps = teacher.snapshots;
  const fullSnaps = snaps.filter((s) => s.msg.players.length === BOTS);
  const intervals = [];
  for (let i = 1; i < snaps.length; i++) intervals.push(snaps[i].at - snaps[i - 1].at);
  intervals.sort((a, b) => a - b);
  const median = intervals.length ? intervals[Math.floor(intervals.length / 2)] : 0;
  check('teacher received full-class snapshots', fullSnaps.length >= 20,
    snaps.length + ' snapshots, ' + fullSnaps.length + ' with all 48 players');
  check('snapshot cadence ~8Hz', median >= 100 && median <= 170,
    'median interval ' + median + 'ms');
  check('every bot received snapshots', bots.every((b) => b.snapshots.length >= 15),
    'min=' + Math.min(...bots.map((b) => b.snapshots.length)));

  bots.forEach((bot, i) => bot.send({ type: 'final', kept: 1000 - i * 10, kind: 'time' }));
  const results = await teacher.waitFor('results').catch(() => null);
  check('complete results for 48 players',
    !!results && results.complete === true && results.results.length === BOTS,
    results ? results.results.length + ' results' : 'no results');

  const lobbyWait = bots[5].waitFor('lobby', 5000);
  teacher.send({ type: 'lobby' });
  const lobby = await lobbyWait.catch(() => null);
  check('teacher returns class to lobby', !!lobby, lobby ? 'lobby received' : 'no lobby msg');

  bots.forEach((b) => b.close());
  await sleep(200);
  console.log(failures ? 'CLOUD BOT TEST FAILED (' + failures + ')' : 'CLOUD BOT TEST ALL PASS');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('CLOUD BOT TEST ERROR', err);
  process.exit(1);
});
