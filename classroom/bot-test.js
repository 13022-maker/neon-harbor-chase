'use strict';
/*
 * 48-bot load test for classroom mode (local only, zero dependencies).
 *
 *   node classroom/bot-test.js
 *
 * Starts the classroom server on an ephemeral port, joins 48 WebSocket
 * clients (teacher + 47 students), verifies the 49th is rejected, runs
 * a 10-second match at 8 Hz state / 8 Hz snapshots, checks one bot can
 * disconnect and reconnect to the same slot mid-match, then submits all
 * finals and verifies complete results. Prints measured traffic.
 * Requires Node with a global WebSocket client (Node 22+; verified on 24).
 */
const { createClassroomServer } = require('./server');

const BOTS = 48;
const RUN_MS = 10000;
const STATE_MS = 125;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' — ' + detail : ''));
  if (!ok) failures++;
}

class Bot {
  constructor(url, label) {
    this.url = url;
    this.label = label;
    this.msgs = [];
    this.waiters = [];
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.snapshots = [];
    this.ws = null;
  }
  connect(firstMsg) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(this.label + ' connect timeout')), 8000);
      ws.onopen = () => this.send(firstMsg);
      ws.onmessage = (ev) => {
        const text = String(ev.data);
        this.bytesIn += Buffer.byteLength(text);
        let msg;
        try { msg = JSON.parse(text); } catch (e) { return; }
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
    const text = JSON.stringify(msg);
    this.bytesOut += Buffer.byteLength(text);
    this.ws.send(text);
  }
  waitFor(type, timeoutMs = 8000) {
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
  const { server } = createClassroomServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = 'ws://127.0.0.1:' + port + '/ws';
  console.log('server on ' + base);
  // New room-routing protocol (shared with the Cloudflare version):
  // teacher generates the code and connects with ?room=CODE&create=1.
  const code = 'T3ST48';
  const url = base + '?room=' + code;
  const teacher = new Bot(url + '&create=1', 'teacher');
  const welcome = await teacher.connect({ type: 'create', code, name: '老師', seat: '' });
  check('teacher creates room', welcome.type === 'welcome' && welcome.host === true && welcome.code === code,
    'code=' + welcome.code + ' slot=' + welcome.slot);

  // A second create with the same code must report room_exists so the
  // real client can auto-retry with a fresh code.
  const collider = new Bot(url + '&create=1', 'collider');
  const collision = await collider.connect({ type: 'create', code, name: '另一位老師', seat: '' });
  check('create collision reports room_exists',
    collision.type === 'reject' && collision.error === 'room_exists',
    collision.error || collision.reason || '');
  collider.close();

  const bots = [teacher];
  const welcomes = [welcome];
  for (let i = 1; i < BOTS; i++) {
    const bot = new Bot(url, 'bot' + i);
    const w = await bot.connect({
      type: 'join',
      code,
      seat: String(i).padStart(2, '0'),
      name: '學生' + i,
    });
    bots.push(bot);
    welcomes.push(w);
  }
  const slots = new Set(welcomes.map((w) => w.slot));
  check('48 bots joined with unique slots', welcomes.every((w) => w.type === 'welcome') && slots.size === BOTS,
    'slots=' + slots.size);
  const colors = new Set(welcomes.map((w) => w.color));
  check('48 distinct colours', colors.size === BOTS, 'colours=' + colors.size);
  await sleep(300);
  const lastRoster = [...teacher.msgs].reverse().find((m) => m.type === 'roster');
  check('teacher roster shows 48/48', !!lastRoster && lastRoster.count === BOTS && lastRoster.roster.length === BOTS,
    lastRoster ? 'count=' + lastRoster.count : 'no roster');

  const extra = new Bot(url, 'bot49');
  const rejected = await extra.connect({ type: 'join', code, seat: '49', name: '第49人' });
  check('49th player rejected as full', rejected.type === 'reject' && /48/.test(rejected.reason || ''),
    rejected.reason || '');
  extra.close();

  // Teacher locks, a latecomer is refused, then unlocks (still full).
  teacher.send({ type: 'lock', locked: true });
  await sleep(200);
  const lockedBot = new Bot(url, 'locked');
  const lockedRes = await lockedBot.connect({ type: 'join', code, seat: '50', name: '遲到' });
  check('locked room rejects new join', lockedRes.type === 'reject' && /鎖定/.test(lockedRes.reason || ''),
    lockedRes.reason || '');
  lockedBot.close();
  teacher.send({ type: 'lock', locked: false });
  await sleep(200);

  // Start the match.
  const startWait = teacher.waitFor('start');
  teacher.send({
    type: 'start',
    seed: 12345,
    daily: { key: 'bot-test', name: '機器人通緝令', target: 900, mult: 2, dur: 90 },
  });
  const start = await startWait;
  const waitMs = Math.max(0, start.startAt - Date.now());
  console.log('countdown ' + waitMs + 'ms, then ' + RUN_MS + 'ms of 8Hz state');
  await sleep(waitMs + 50);

  const runStart = Date.now();
  const bytesAtStart = bots.map((b) => ({ in: b.bytesIn, out: b.bytesOut }));
  const stateTimers = bots.map((bot, i) => {
    let tick = 0;
    const sendState = () => {
      tick++;
      bot.send({
        type: 'state',
        x: 200 + ((i * 97 + tick * 13) % 4400),
        y: 200 + ((i * 61 + tick * 7) % 4400),
        a: (tick % 628) / 100,
        vx: 120,
        vy: -40,
        car: tick % 3 ? 1 : 0,
        cash: tick * 5 + i,
        stars: i % 6,
        down: 0,
        ...(tick === 1 ? { cc: '#1e90ff', eq: [1, 0, 2, 0, 0], ct: 2 } : {}),
      });
    };
    sendState();
    return setInterval(sendState, STATE_MS);
  });

  // Mid-match: bot 7 drops and reconnects with its token.
  await sleep(3000);
  const dropBot = bots[7];
  const dropSlot = welcomes[7].slot;
  const dropToken = welcomes[7].token;
  clearInterval(stateTimers[7]);
  dropBot.close();
  await sleep(600);
  const rejoined = new Bot(url, 'bot7-rejoin');
  const reWelcome = await rejoined.connect({
    type: 'join', code, token: dropToken, seat: '07', name: '學生7',
  });
  check('mid-match reconnect returns to same slot',
    reWelcome.type === 'welcome' && reWelcome.slot === dropSlot && reWelcome.reconnected === true,
    'slot ' + dropSlot + ' -> ' + reWelcome.slot + ', phase=' + reWelcome.phase);
  bots[7] = rejoined;
  let tick7 = 24;
  stateTimers[7] = setInterval(() => {
    tick7++;
    rejoined.send({
      type: 'state', x: 900 + tick7 * 3, y: 900, a: 0, vx: 50, vy: 0,
      car: 1, cash: tick7 * 5, stars: 1, down: 0,
    });
  }, STATE_MS);

  // Late joiner without a token is refused during the match.
  const late = new Bot(url, 'late');
  const lateRes = await late.connect({ type: 'join', code, seat: '51', name: '遲到者' });
  check('late join during match rejected', lateRes.type === 'reject', lateRes.reason || '');
  late.close();

  const remain = RUN_MS - (Date.now() - runStart);
  if (remain > 0) await sleep(remain);
  stateTimers.forEach(clearInterval);

  // Snapshot measurements (teacher's view).
  const snaps = teacher.snapshots;
  const fullSnaps = snaps.filter((s) => s.msg.players.length === BOTS);
  const intervals = [];
  for (let i = 1; i < snaps.length; i++) intervals.push(snaps[i].at - snaps[i - 1].at);
  intervals.sort((a, b) => a - b);
  const median = intervals.length ? intervals[Math.floor(intervals.length / 2)] : 0;
  const p95 = intervals.length ? intervals[Math.floor(intervals.length * 0.95)] : 0;
  check('teacher received full-class snapshots', fullSnaps.length >= 60,
    snaps.length + ' snapshots, ' + fullSnaps.length + ' with all 48 players');
  check('snapshot cadence ~8Hz', median >= 100 && median <= 160,
    'median interval ' + median + 'ms, p95 ' + p95 + 'ms');
  const everyBotGotSnapshots = bots.every((b) => b.snapshots.length >= 40);
  check('every bot received snapshots', everyBotGotSnapshots,
    'min=' + Math.min(...bots.map((b) => b.snapshots.length)));

  // Hit routing: put bot 1 and bot 2 at the same spot, then bot 1 hits bot 2.
  bots[1].send({ type: 'state', x: 1000, y: 1000, a: 0, vx: 300, vy: 0, car: 1, cash: 100, stars: 0, down: 0 });
  bots[2].send({ type: 'state', x: 1030, y: 1000, a: 0, vx: 0, vy: 0, car: 1, cash: 100, stars: 0, down: 0 });
  await sleep(300);
  const hitWait = bots[2].waitFor('hit', 4000);
  bots[1].send({ type: 'hit', to: 's' + welcomes[2].slot, speed: 300 });
  const hit = await hitWait.catch(() => null);
  check('hit routed to target only', !!hit && hit.from === 's' + welcomes[1].slot,
    hit ? 'from ' + hit.from : 'no hit received');

  // Finals from everyone; duplicate final must be ignored.
  bots.forEach((bot, i) => bot.send({ type: 'final', kept: 1000 - i * 10, kind: 'time' }));
  bots[3].send({ type: 'final', kept: 999999, kind: 'escape' });
  const results = await teacher.waitFor('results', 8000).catch(() => null);
  check('complete results for 48 players',
    !!results && results.complete === true && results.results.length === BOTS,
    results ? results.results.length + ' results, missing=' + (results.missing || []).length : 'no results');
  const dup = results && results.results.find((r) => r.slot === welcomes[3].slot);
  check('duplicate final ignored', !!dup && dup.kept === 1000 - 3 * 10,
    dup ? 'kept=' + dup.kept : 'missing');

  // Teacher returns everyone to the lobby; room survives for another round.
  const lobbyWait = bots[5].waitFor('lobby', 4000);
  teacher.send({ type: 'lobby' });
  const lobby = await lobbyWait.catch(() => null);
  check('teacher returns class to lobby', !!lobby, lobby ? 'lobby received' : 'no lobby msg');

  // Teacher disconnects: room must survive and teacher token restores host.
  teacher.close();
  await sleep(500);
  const teacher2 = new Bot(url, 'teacher-rejoin');
  const tw = await teacher2.connect({ type: 'join', code, token: welcome.token, name: '老師', seat: '' });
  check('teacher reconnect restores host, room survived',
    tw.type === 'welcome' && tw.host === true && tw.roster.length === BOTS,
    'host=' + tw.host + ' roster=' + (tw.roster || []).length);
  bots[0] = teacher2;

  const totalIn = bots.reduce((a, b, i) => a + b.bytesIn - (bytesAtStart[i] ? bytesAtStart[i].in : 0), 0);
  const totalOut = bots.reduce((a, b, i) => a + b.bytesOut - (bytesAtStart[i] ? bytesAtStart[i].out : 0), 0);
  const seconds = RUN_MS / 1000;
  console.log('--- traffic during ~' + seconds + 's match (payload bytes, all 48 bots) ---');
  console.log('client->server total ' + totalOut + ' B (' + Math.round(totalOut / seconds) + ' B/s, per bot ~' +
    Math.round(totalOut / seconds / BOTS) + ' B/s)');
  console.log('server->client total ' + totalIn + ' B (' + Math.round(totalIn / seconds) + ' B/s, per bot ~' +
    Math.round(totalIn / seconds / BOTS) + ' B/s)');
  const snapBytes = snaps.length
    ? Math.round(snaps.reduce((a, s) => a + Buffer.byteLength(JSON.stringify(s.msg)), 0) / snaps.length)
    : 0;
  console.log('average snapshot size ' + snapBytes + ' B at 8Hz = ' + Math.round(snapBytes * 8 / 1024) + ' KB/s per student');

  bots.forEach((b) => b.close());
  await sleep(200);
  server.close();
  console.log(failures ? 'BOT TEST FAILED (' + failures + ')' : 'BOT TEST ALL PASS');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('BOT TEST ERROR', err);
  process.exit(1);
});
