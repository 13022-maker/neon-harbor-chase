'use strict';
/*
 * Tournament test: random groups 4-8, single/double elimination selectable.
 *
 *   node classroom/tourney-test.js
 *
 * Part 1 drives ClassroomRoom directly (group sizes, single 8->4->2,
 * double-elimination hearts, tie at the cut line, champion).
 * Part 2 runs two full 48-bot tournaments over real WebSockets against
 * the local server (double/double and single/single, shortened rounds:
 * 3s match + 2s break + 1s countdown; shipped defaults stay 90+20+3).
 */
const { ClassroomRoom, groupSizes } = require('./room');
const { createClassroomServer } = require('./server');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' — ' + detail : ''));
  if (!ok) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- part 1: unit ---------------- */
function makeRoom(students, cfg) {
  const room = new ClassroomRoom('UNIT01');
  room.join({ token: 'teacher', name: '老師', seat: '', create: true });
  for (let i = 1; i <= students; i++) {
    room.join({ token: 'stu' + i, name: '學生' + i, seat: String(i).padStart(2, '0') });
  }
  room.handle('teacher', { type: 'tConfig', on: true, matchSec: 3, breakSec: 2, countSec: 0, ...cfg }, 1000);
  room.handle('teacher', { type: 'tGroup', seed: 42 }, 1000);
  return room;
}
function playRound(room, now, cashFor) {
  room.tick(room.startAt + 1); // count -> play
  // finals for everyone expected, cash decided by cashFor(slot)
  for (const slot of [...room.expected]) {
    const p = [...room.players.values()].find((x) => x.slot === slot);
    room.handle(p.token, { type: 'final', kept: cashFor(slot), kind: 'time' }, now);
  }
}
function aliveCount(room, group) {
  return [...room.players.values()].filter(
    (p) => !p.left && p.t.alive && (group == null || p.t.group === group)).length;
}

function unit() {
  const expect = { 41: '7,7,7,7,7,6', 42: '7,7,7,7,7,7', 46: '8,8,8,8,7,7', 48: '8,8,8,8,8,8', 12: '6,6', 8: '8' };
  for (const [n, want] of Object.entries(expect)) {
    check('groupSizes(' + n + ')', groupSizes(+n).join(',') === want, groupSizes(+n).join(','));
  }

  // Single elimination, 8 students: 8 -> 4 -> 2 advance -> final -> champion.
  {
    const room = makeRoom(8, { groupLives: 1, finalLives: 1 });
    check('single: one group of 8', room.tourney.groups.length === 1 && room.tourney.groups[0].length === 8);
    room.handle('teacher', { type: 'tStart' }, 2000);
    check('single: round 1 expects 8', room.expected.size === 8);
    playRound(room, 3000, (slot) => 1000 - slot * 10);
    check('single: 8->4 after round 1', aliveCount(room, 0) === 4 && room.phase === 'break',
      'alive=' + aliveCount(room, 0));
    room.tick(room.tourney.nextAt + 1);
    check('single: round 2 auto-starts after break', (room.phase === 'count' || room.phase === 'play') && room.expected.size === 4);
    playRound(room, 9000, (slot) => 1000 - slot * 10);
    check('single: 4->2 advance to final', room.tourney.stage === 'final' &&
      [...room.players.values()].filter((p) => p.t.advanced).length === 2,
      'stage=' + room.tourney.stage);
    room.tick(room.tourney.nextAt + 1);
    check('single: final expects 2', room.expected.size === 2);
    playRound(room, 15000, (slot) => 1000 - slot * 10);
    check('single: champion crowned', room.tourney.stage === 'podium' &&
      room.tourney.podium && room.tourney.podium.champion != null &&
      room.tourney.podium.order.length === 2,
      'champion slot=' + (room.tourney.podium && room.tourney.podium.champion));
  }

  // Double elimination hearts: bottom half takes a loss, second loss eliminates.
  {
    const room = makeRoom(8, { groupLives: 2, finalLives: 2 });
    room.handle('teacher', { type: 'tStart' }, 2000);
    playRound(room, 3000, (slot) => 1000 - slot * 10);
    const hurt = [...room.players.values()].filter((p) => p.t.losses === 1);
    check('double: round 1 bottom 4 take a loss, nobody out',
      hurt.length === 4 && aliveCount(room, 0) === 8, 'hurt=' + hurt.length);
    room.tick(room.tourney.nextAt + 1);
    playRound(room, 9000, (slot) => 1000 - slot * 10);
    check('double: same bottom 4 eliminated on second loss', aliveCount(room, 0) === 4,
      'alive=' + aliveCount(room, 0));
  }

  // Tie at the cut line: nobody takes a loss; third straight tie breaks by rank.
  {
    const room = makeRoom(8, { groupLives: 2, finalLives: 2 });
    room.handle('teacher', { type: 'tStart' }, 2000);
    playRound(room, 3000, () => 500);
    check('tie: all tied -> no losses', [...room.players.values()].every((p) => p.t.losses === 0));
    room.tick(room.tourney.nextAt + 1);
    playRound(room, 9000, () => 500);
    check('tie: second tie -> still no losses', [...room.players.values()].every((p) => p.t.losses === 0));
    room.tick(room.tourney.nextAt + 1);
    playRound(room, 15000, () => 500);
    check('tie: third tie breaks by rank (4 losses)',
      [...room.players.values()].filter((p) => p.t.losses === 1).length === 4);
  }

  // Void restores hearts; pause freezes the break countdown.
  {
    const room = makeRoom(8, { groupLives: 1, finalLives: 1 });
    room.handle('teacher', { type: 'tStart' }, 2000);
    playRound(room, 3000, (slot) => 1000 - slot * 10);
    check('void setup: 4 alive', aliveCount(room, 0) === 4);
    room.handle('teacher', { type: 'tPause' }, 4000);
    const nextAt = room.tourney.nextAt;
    room.tick(nextAt + 60000);
    check('pause: break does not auto-start while paused', room.phase === 'break');
    room.handle('teacher', { type: 'tPause' }, 5000);
    room.handle('teacher', { type: 'tVoid' }, 5100);
    check('void: hearts/alive restored', aliveCount(room, 0) === 8 &&
      [...room.players.values()].every((p) => p.t.losses === 0));
  }

  // Cross-group hit is rejected; same-group hit passes.
  {
    const room = makeRoom(16, { groupLives: 2, finalLives: 2 });
    room.handle('teacher', { type: 'tStart' }, 2000);
    room.tick(2001); // count -> play (countSec 0)
    const parts = [...room.players.values()].filter((p) => p.t.group >= 0);
    const a = parts[0];
    const same = parts.find((p) => p.t.group === a.t.group && p !== a);
    const other = parts.find((p) => p.t.group !== a.t.group);
    for (const p of [a, same, other]) {
      room.handle(p.token, { type: 'state', x: 1000, y: 1000, a: 0, vx: 0, vy: 0, car: 1, cash: 0, stars: 0 }, 3000);
    }
    const cross = room.handle(a.token, { type: 'hit', to: 's' + other.slot, speed: 300 }, 4000);
    check('hit: cross-group rejected', cross.length === 0);
    const within = room.handle(a.token, { type: 'hit', to: 's' + same.slot, speed: 300 }, 7000);
    check('hit: same-group routed', within.length === 1 && within[0].to === same.token);
  }
}

/* ---------------- part 2: 48-bot full tournaments ---------------- */
class Bot {
  constructor(url, label, onMsg) {
    this.url = url; this.label = label; this.onMsg = onMsg;
    this.msgs = []; this.waiters = []; this.maxSnap = 0;
  }
  connect(firstMsg) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(this.label + ' timeout')), 8000);
      ws.onopen = () => this.send(firstMsg);
      ws.onmessage = (ev) => {
        let msg; try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
        if (msg.type === 'snapshot') this.maxSnap = Math.max(this.maxSnap, msg.players.length);
        this.msgs.push(msg);
        this.waiters = this.waiters.filter((w) => !w(msg));
        if (this.onMsg) this.onMsg(msg, this);
        if (msg.type === 'welcome' || msg.type === 'reject') { clearTimeout(timer); resolve(msg); }
      };
      ws.onerror = () => {};
    });
  }
  send(msg) { try { this.ws.send(JSON.stringify(msg)); } catch (e) { /* closed */ } }
  waitFor(pred, timeoutMs) {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(this.label + ' wait timeout')), timeoutMs);
      this.waiters.push((msg) => {
        if (pred(msg)) { clearTimeout(timer); resolve(msg); return true; }
        return false;
      });
    });
  }
  close() { try { this.ws.close(); } catch (e) { /* gone */ } }
}

async function runTournament(base, code, groupLives, finalLives, label) {
  const url = base + '?room=' + code;
  let rngState = groupLives * 1000 + finalLives * 77 + 13;
  const rnd = () => { rngState = (rngState * 1103515245 + 12345) % 2147483648; return rngState / 2147483648; };
  const bots = [];
  const teacher = new Bot(url + '&create=1', 'teacher');
  const tw = await teacher.connect({ type: 'create', code, name: '老師', seat: '' });
  bots.push(teacher);
  for (let i = 1; i < 48; i++) {
    const bot = new Bot(url, 'bot' + i, (msg, self) => {
      if (msg.type === 'start' && msg.tourney && msg.participants && msg.participants.includes(self.slot)) {
        const durMs = (msg.dur || 3) * 1000;
        const cash = Math.floor(rnd() * 1500);
        // stream a little state so snapshots carry this bot
        const iv = setInterval(() => self.send({
          type: 'state', x: 500 + self.slot * 60, y: 500, a: 0, vx: 10, vy: 0,
          car: 1, cash, stars: 1, down: 0,
        }), 250);
        setTimeout(() => {
          clearInterval(iv);
          self.send({ type: 'final', kept: cash, kind: 'time' });
        }, Math.max(200, msg.startAt - Date.now()) + durMs - 300);
      }
    });
    const w = await bot.connect({ type: 'join', code, seat: String(i).padStart(2, '0'), name: '學生' + i });
    bot.slot = w.slot;
    bots.push(bot);
  }
  teacher.slot = tw.slot;
  teacher.send({
    type: 'tConfig', on: true, groupLives, finalLives,
    matchSec: 3, breakSec: 2, countSec: 1,
  });
  await sleep(150);
  teacher.send({ type: 'tGroup', seed: 20261222 });
  const grouped = await teacher.waitFor(
    (m) => m.type === 'tourney' && m.tourney && m.tourney.stage === 'groups', 5000);
  const sizes = grouped.tourney.groups.map((g) => g.members.length);
  check(label + ': 47 students grouped 4-8, spread<=1',
    sizes.every((n) => n >= 4 && n <= 8) && Math.max(...sizes) - Math.min(...sizes) <= 1,
    sizes.join(','));
  const t0 = Date.now();
  teacher.send({ type: 'tStart' });
  const podiumMsg = await teacher.waitFor(
    (m) => m.type === 'tourney' && m.tourney && m.tourney.stage === 'podium', 150000)
    .catch(() => null);
  const elapsed = Math.round((Date.now() - t0) / 1000);
  check(label + ': full tournament reaches podium', !!podiumMsg,
    podiumMsg ? 'elapsed ' + elapsed + 's (shortened rounds)' : 'no podium in 150s');
  if (podiumMsg) {
    const t = podiumMsg.tourney;
    const groupRounds = t.groups.map((g) => g.rounds);
    check(label + ': champion + 12 finalists ranked',
      t.podium.champion != null && t.podium.order.length === 12,
      'champion slot=' + t.podium.champion + ' order=' + t.podium.order.length);
    const formalMin = Math.round((3 + (Math.max(...groupRounds) + t.finalRound) * 110 / 60 + 1) * 10) / 10;
    console.log('  ' + label + ': group rounds=' + groupRounds.join(',') +
      ' final rounds=' + t.finalRound +
      ' shortened elapsed=' + elapsed + 's' +
      ' formal-90s estimate≈' + formalMin + ' min (3 setup + rounds*110s + 1 podium)');
    const studentMaxSnap = Math.max(...bots.slice(1).map((b) => b.maxSnap));
    check(label + ': student snapshots filtered to pool (<=12)',
      studentMaxSnap <= 12, 'max snapshot players seen by a student=' + studentMaxSnap);
  }
  bots.forEach((b) => b.close());
  await sleep(200);
}

async function main() {
  unit();
  const { server } = createClassroomServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'ws://127.0.0.1:' + server.address().port + '/ws';
  await runTournament(base, 'T0UR22', 2, 2, 'double/double');
  await runTournament(base, 'T0UR11', 1, 1, 'single/single');
  server.close();
  console.log(failures ? 'TOURNEY TEST FAILED (' + failures + ')' : 'TOURNEY TEST ALL PASS');
  process.exit(failures ? 1 : 0);
}
main().catch((err) => { console.error('TOURNEY TEST ERROR', err); process.exit(1); });
