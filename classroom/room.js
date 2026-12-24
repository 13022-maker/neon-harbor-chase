'use strict';
/*
 * Classroom room logic for Neon Harbor Chase (48 players).
 *
 * This module is deliberately transport-agnostic: it knows nothing about
 * Node sockets or HTTP. The local server (server.js) feeds it parsed JSON
 * messages plus a connection id, and delivers the returned events.
 * The same class can later run inside a Cloudflare Durable Object:
 * keep one ClassroomRoom per room code, feed WebSocket messages into
 * handle(), and deliver events with the socket map.
 *
 * Event shape: { to: '<token>' | 'all', except?: '<token>', msg: {...} }
 * 'all' means every currently connected player in the room.
 */

const CAP = 48;
const WORLD = 4880;
const SNAPSHOT_MS = 125; // 8 Hz
const COUNTDOWN_MS = 3000;
const FINAL_GRACE_MS = 20000;
const STATE_MIN_MS = 90; // clients send at 8 Hz (125 ms); allow jitter
const HIT_MIN_MS = 2000;

const clamp = (v, a, b) => {
  v = Number(v);
  return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : a;
};
const cleanText = (v, max) =>
  String(v == null ? '' : v).replace(/[<>&"']/g, '').trim().slice(0, max);
const cleanName = (v) => cleanText(v, 12) || '玩家';
const cleanSeat = (v) => cleanText(v, 8);
const cleanColor = (v) =>
  /^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v) : '';
const cleanEquip = (v) => {
  const out = [0, 0, 0, 0, 0];
  if (Array.isArray(v)) {
    for (let i = 0; i < 5; i++) out[i] = Math.round(clamp(v[i], 0, 3));
  }
  return out;
};

/* 48 distinct colours: golden-angle hue walk in HSL, converted to hex
 * because the game's shading helper expects #rrggbb. */
function colorForSlot(slot) {
  const h = ((slot * 137.508) % 360) / 360;
  const s = 0.72;
  const l = slot % 2 ? 0.58 : 0.5;
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * c).toString(16).padStart(2, '0');
  };
  return '#' + f(0) + f(8) + f(4);
}

const GROUP_COLORS = ['#ff5d5d', '#ffb340', '#ffe14d', '#62d96b', '#3fd2c0', '#4da3ff',
  '#9b7bff', '#ff7bd5', '#c0c8d8', '#8be04e', '#ff8a5c', '#5cd6ff'];

/* Random grouping: every group 4-8 people, sizes differ by at most 1.
 * 41 -> 7,7,7,7,7,6 ; 46 -> 8,8,8,8,7,7 ; 48 -> 8x6 ; 12 -> 6,6. */
function groupSizes(n) {
  if (n < 4) return [];
  if (n <= 8) return [n];
  const groups = Math.ceil(n / 8);
  const base = Math.floor(n / groups);
  const rem = n - base * groups;
  return Array.from({ length: groups }, (_, i) => base + (i < rem ? 1 : 0));
}

class ClassroomRoom {
  constructor(code) {
    this.code = code;
    this.phase = 'lobby'; // lobby | count | play | done
    this.locked = false;
    this.players = new Map(); // token -> player (kept while disconnected)
    this.teacherToken = null;
    this.startAt = 0;
    this.daily = null;
    this.seed = 0;
    this.expected = new Set(); // slots expected to submit a final
    this.results = new Map(); // slot -> {kept, kind}
    this.resultsComplete = false;
    this.finalDeadline = 0;
    this.snapshotSeq = 0;
    this.lastSnapshotAt = 0;
    this.createdAt = Date.now();
    this.lastActivityAt = Date.now();
    this.tourney = null; // tournament state, see tourneyView()
    this.lastTourneyPushAt = 0;
  }

  /* ---------- views ---------- */
  rosterList() {
    return [...this.players.values()]
      .filter((p) => !p.left)
      .sort((a, b) => a.slot - b.slot)
      .map((p) => ({
        id: 's' + p.slot,
        slot: p.slot,
        seat: p.seat,
        name: p.name,
        color: p.color,
        host: p.token === this.teacherToken,
        connected: p.connected,
        ready: !!p.ready,
        done: this.results.has(p.slot),
        group: p.t ? p.t.group : -1,
        losses: p.t ? p.t.losses : 0,
        alive: !!(p.t && p.t.alive),
        advanced: !!(p.t && p.t.advanced),
      }));
  }

  profilesList() {
    return [...this.players.values()]
      .filter((p) => !p.left && p.profile)
      .map((p) => ({ id: 's' + p.slot, slot: p.slot, ...p.profile }));
  }

  rosterMsg() {
    const roster = this.rosterList();
    return {
      type: 'roster',
      code: this.code,
      phase: this.phase,
      locked: this.locked,
      count: roster.length,
      cap: CAP,
      roster,
    };
  }

  welcomeMsg(player, reconnected) {
    return {
      type: 'welcome',
      classMode: true,
      reconnected: !!reconnected,
      code: this.code,
      token: player.token,
      id: 's' + player.slot,
      slot: player.slot,
      seat: player.seat,
      name: player.name,
      color: player.color,
      host: player.token === this.teacherToken,
      phase: this.phase,
      locked: this.locked,
      cap: CAP,
      roster: this.rosterList(),
      profiles: this.profilesList(),
      startAt: this.startAt,
      seed: this.seed,
      daily: this.daily,
      results: [...this.results.entries()].map(([slot, r]) => ({
        id: 's' + slot,
        slot,
        kept: r.kept,
        kind: r.kind,
      })),
      resultsComplete: this.resultsComplete,
      tourney: this.tourneyView(),
    };
  }

  startMsg() {
    const d = this.daily || {};
    return {
      type: 'start',
      code: this.code,
      startAt: this.startAt,
      seed: this.seed,
      key: d.key,
      name: d.name,
      target: d.target,
      mult: d.mult,
      dur: d.dur,
      roster: this.rosterList(),
      tourney: this.tourneyView(),
      participants: this.tourney ? [...this.expected] : null,
    };
  }

  get connectedCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.connected && !p.left) n++;
    return n;
  }

  get isEmpty() {
    return this.rosterList().length === 0;
  }

  freeSlot() {
    const used = new Set(
      [...this.players.values()].filter((p) => !p.left).map((p) => p.slot),
    );
    for (let s = 0; s < CAP; s++) if (!used.has(s)) return s;
    return -1;
  }

  /* ---------- joining ---------- */
  addPlayer(token, { name, seat }, isTeacher) {
    const slot = this.freeSlot();
    if (slot < 0) return null;
    const player = {
      token,
      slot,
      name: cleanName(name),
      seat: cleanSeat(seat),
      color: colorForSlot(slot),
      connected: true,
      left: false,
      ready: false,
      state: null,
      profile: null,
      lastStateAt: 0,
      lastHitAt: 0,
      droppedStates: 0,
      t: { group: -1, losses: 0, alive: false, advanced: false, seed: 0, lastCash: 0 },
    };
    this.players.set(token, player);
    if (isTeacher) this.teacherToken = token;
    return player;
  }

  /*
   * Join or reconnect. `token` is generated by the transport for new
   * players; for reconnects the client presents its saved token and the
   * transport passes it through as `presentedToken`.
   * Returns { player, events } or { error }.
   */
  join({ token, presentedToken, name, seat, create }) {
    this.lastActivityAt = Date.now();
    if (presentedToken && this.players.has(presentedToken)) {
      const player = this.players.get(presentedToken);
      if (!player.left) {
        player.connected = true;
        return {
          player,
          events: [
            { to: player.token, msg: this.welcomeMsg(player, true) },
            { to: 'all', msg: this.rosterMsg() },
          ],
        };
      }
    }
    if (this.phase !== 'lobby' && !this.tourney) {
      return { error: '這場對戰已經開始了，等下一局再加入（遲到先觀戰下一局）。' };
    }
    if (this.locked && !create) {
      return { error: '老師已鎖定房間，暫時不能加入，請等老師解鎖。' };
    }
    if (this.rosterList().length >= CAP) {
      return { error: '教室房已滿（最多 48 人），請等下一局或請老師開新房。' };
    }
    const player = this.addPlayer(token, { name, seat }, !!create);
    if (!player) return { error: '教室房已滿（最多 48 人）。' };
    if (this.tourney && this.phase !== 'lobby') this.tourneyLateJoin(player);
    return {
      player,
      events: [
        { to: player.token, msg: this.welcomeMsg(player, false) },
        { to: 'all', except: player.token, msg: this.rosterMsg() },
      ],
    };
  }

  disconnect(token) {
    const player = this.players.get(token);
    if (!player || player.left) return [];
    player.connected = false;
    this.lastActivityAt = Date.now();
    // The room (and the player's slot) survives disconnects, including
    // the teacher's. Reconnecting with the saved token restores identity.
    return [{ to: 'all', msg: this.rosterMsg() }];
  }

  /* Explicit leave: frees the slot in the lobby; during a run the player
   * is marked gone and stops being expected in the results. Teacher
   * leaving hands the teacher role to the earliest remaining player. */
  leave(token) {
    const player = this.players.get(token);
    if (!player || player.left) return [];
    player.left = true;
    player.connected = false;
    this.expected.delete(player.slot);
    if (this.tourney && player.t) player.t.alive = false;
    const events = [];
    if (token === this.teacherToken) {
      const next = this.rosterList()[0];
      this.teacherToken = next
        ? [...this.players.values()].find((p) => p.slot === next.slot && !p.left).token
        : null;
      if (next) {
        events.push({
          to: 'all',
          msg: { type: 'notice', text: '老師離開了房間，' + next.name + ' 成為新房主。' },
        });
      }
    }
    events.push({ to: 'all', msg: this.rosterMsg() });
    events.push(...this.maybeCompleteResults());
    if (this.tourney) events.push(...this.tourneyMaybeComplete(Date.now()));
    return events;
  }

  /* ---------- teacher controls ---------- */
  isTeacher(token) {
    return token && token === this.teacherToken;
  }

  setLocked(token, locked) {
    if (!this.isTeacher(token)) return [];
    this.locked = !!locked;
    return [
      {
        to: 'all',
        msg: {
          type: 'notice',
          text: this.locked ? '老師已鎖定房間，新學生暫時不能加入。' : '老師已解鎖房間。',
        },
      },
      { to: 'all', msg: this.rosterMsg() },
    ];
  }

  kick(token, slot) {
    if (!this.isTeacher(token)) return [];
    const target = [...this.players.values()].find(
      (p) => p.slot === slot && !p.left && p.token !== token,
    );
    if (!target) return [];
    const events = [
      { to: target.token, msg: { type: 'kicked', reason: '你已被老師移出教室房。' }, close: true },
    ];
    events.push(...this.leave(target.token));
    return events;
  }

  start(token, msg, now) {
    if (!this.isTeacher(token) || this.phase !== 'lobby') return [];
    if (this.tourney && this.tourney.stage !== 'setup') return [];
    if (this.rosterList().length < 1) return [];
    const d = msg && msg.daily ? msg.daily : {};
    this.daily = {
      key: cleanText(d.key, 10) || 'class',
      name: cleanText(d.name, 20) || '教室通緝令',
      target: Math.round(clamp(d.target, 100, 100000)) || 900,
      mult: clamp(d.mult, 0.5, 5) || 2,
      dur: Math.round(clamp(d.dur, 10, 600)) || 90,
    };
    this.seed = Math.round(clamp(msg && msg.seed, 0, 1e9));
    this.startAt = now + COUNTDOWN_MS;
    this.phase = 'count';
    this.results.clear();
    this.resultsComplete = false;
    this.finalDeadline = 0;
    this.expected = new Set(this.rosterList().map((r) => r.slot));
    for (const p of this.players.values()) {
      p.ready = false;
      p.state = null;
      p.lastStateAt = 0;
    }
    this.lastSnapshotAt = this.startAt;
    return [{ to: 'all', msg: this.startMsg() }]; // start message carries the roster
  }

  returnLobby(token) {
    if (!this.isTeacher(token)) return [];
    this.tourney = null;
    for (const p of this.players.values()) {
      p.t = { group: -1, losses: 0, alive: false, advanced: false, seed: 0, lastCash: 0 };
    }
    this.phase = 'lobby';
    this.startAt = 0;
    this.results.clear();
    this.resultsComplete = false;
    this.finalDeadline = 0;
    this.expected.clear();
    // Players who explicitly left during the run are cleaned up now.
    for (const [tok, p] of this.players) if (p.left) this.players.delete(tok);
    for (const p of this.players.values()) {
      p.ready = false;
      p.state = null;
    }
    return [
      { to: 'all', msg: { type: 'lobby', code: this.code } },
      { to: 'all', msg: this.rosterMsg() },
    ];
  }

  /* ---------- gameplay ---------- */
  acceptState(player, msg, now) {
    if (this.phase === 'count' && now >= this.startAt) this.phase = 'play';
    // 'done' begins at the first final; everyone else is still racing,
    // so state keeps flowing until the teacher returns to the lobby.
    if (this.phase !== 'play' && this.phase !== 'done') return [];
    if (now - player.lastStateAt < STATE_MIN_MS) {
      player.droppedStates++;
      return [];
    }
    player.lastStateAt = now;
    player.state = [
      player.slot,
      Math.round(clamp(msg.x, 0, WORLD)),
      Math.round(clamp(msg.y, 0, WORLD)),
      Math.round(clamp(msg.a, -7, 7) * 1000) / 1000,
      Math.round(clamp(msg.vx, -700, 700)),
      Math.round(clamp(msg.vy, -700, 700)),
      msg.car ? 1 : 0,
      Math.round(clamp(msg.cash, 0, 999999)),
      Math.round(clamp(msg.stars, 0, 5)),
      msg.down ? 1 : 0,
    ];
    const events = [];
    if (msg.cc !== undefined || msg.eq !== undefined || msg.ct !== undefined) {
      const profile = {
        cc: cleanColor(msg.cc),
        eq: cleanEquip(msg.eq),
        ct: Math.round(clamp(msg.ct, -1, 5)),
      };
      const prev = player.profile;
      if (
        !prev ||
        prev.cc !== profile.cc ||
        prev.ct !== profile.ct ||
        prev.eq.join(',') !== profile.eq.join(',')
      ) {
        player.profile = profile;
        events.push({
          to: 'all',
          except: player.token,
          msg: { type: 'profile', id: 's' + player.slot, slot: player.slot, ...profile },
        });
      }
    }
    return events;
  }

  acceptHit(player, msg, now) {
    if (this.phase !== 'play') return [];
    if (now - player.lastHitAt < HIT_MIN_MS) return [];
    const target = [...this.players.values()].find(
      (p) => 's' + p.slot === String(msg.to || '') && !p.left && p.connected,
    );
    if (!target || target === player) return [];
    if (this.tourney && !this.tourneySamePool(player, target)) return [];
    // Both players must have reported a recent position and be close.
    if (!player.state || !target.state) return [];
    const dx = player.state[1] - target.state[1];
    const dy = player.state[2] - target.state[2];
    if (dx * dx + dy * dy > 200 * 200) return [];
    player.lastHitAt = now;
    return [
      {
        to: target.token,
        msg: {
          type: 'hit',
          from: 's' + player.slot,
          to: 's' + target.slot,
          name: player.name,
          speed: Math.round(clamp(msg.speed, 0, 700)),
        },
      },
    ];
  }

  acceptFinal(player, msg, now) {
    if (this.phase !== 'play' && this.phase !== 'done') return [];
    if (!this.expected.has(player.slot) || this.results.has(player.slot)) return [];
    const kinds = new Set(['escape', 'busted', 'time', 'wasted']);
    const kept = Math.round(clamp(msg.kept, 0, 999999));
    const kind = kinds.has(msg.kind) ? msg.kind : 'time';
    this.results.set(player.slot, { kept, kind });
    if (this.phase === 'play') this.phase = 'done';
    if (!this.finalDeadline) this.finalDeadline = now + FINAL_GRACE_MS;
    const events = [
      {
        to: 'all',
        except: player.token,
        msg: { type: 'final', from: 's' + player.slot, slot: player.slot, kept, kind },
      },
    ];
    if (this.tourney) events.push(...this.tourneyMaybeComplete(now));
    else events.push(...this.maybeCompleteResults());
    return events;
  }

  maybeCompleteResults() {
    if (this.phase !== 'done' || this.resultsComplete) return [];
    const missing = [...this.expected].filter((slot) => !this.results.has(slot));
    if (missing.length) return [];
    this.resultsComplete = true;
    return [{ to: 'all', msg: this.resultsMsg() }];
  }

  resultsMsg() {
    return {
      type: 'results',
      complete: this.resultsComplete,
      results: [...this.results.entries()].map(([slot, r]) => ({
        id: 's' + slot,
        slot,
        kept: r.kept,
        kind: r.kind,
      })),
      missing: [...this.expected].filter((slot) => !this.results.has(slot)),
    };
  }

  /* Called by the transport on a timer. Returns events to deliver. */
  tick(now) {
    const events = [];
    if (this.tourney && this.phase === 'break' && !this.tourney.paused &&
        this.tourney.nextAt && now >= this.tourney.nextAt) {
      events.push(...this.tourneyStartRound(now));
    }
    if (this.tourney && this.phase === 'play' && this.daily &&
        now >= this.startAt + this.daily.dur * 1000 + 4000) {
      // Missing finals (disconnects) count as their last reported cash.
      for (const slot of this.expected) {
        if (!this.results.has(slot)) {
          const p = [...this.players.values()].find((x) => x.slot === slot);
          this.results.set(slot, { kept: p && p.state ? p.state[7] : 0, kind: 'time' });
        }
      }
      events.push(...this.tourneyMaybeComplete(now));
    }
    if (this.tourney && this.phase === 'play' && now - this.lastTourneyPushAt >= 2000) {
      this.lastTourneyPushAt = now;
      events.push({ to: 'all', msg: { type: 'tourney', tourney: this.tourneyView() } });
    }
    if (this.phase === 'count' && now >= this.startAt) {
      this.phase = 'play';
      events.push({ to: 'all', msg: this.rosterMsg() });
    }
    if (
      this.phase === 'done' &&
      !this.resultsComplete &&
      this.finalDeadline &&
      now >= this.finalDeadline
    ) {
      this.resultsComplete = true;
      events.push({ to: 'all', msg: this.resultsMsg() });
    }
    if ((this.phase === 'play' || this.phase === 'done') && now - this.lastSnapshotAt >= SNAPSHOT_MS) {
      // Advance on a fixed grid so tick jitter does not drift the cadence;
      // if we fell far behind, resync instead of bursting.
      this.lastSnapshotAt += SNAPSHOT_MS;
      if (now - this.lastSnapshotAt >= SNAPSHOT_MS) this.lastSnapshotAt = now;
      const rows = [...this.players.values()]
        .filter((p) => !p.left && p.state)
        .sort((a, b) => a.slot - b.slot);
      const seq = ++this.snapshotSeq;
      if (!this.tourney) {
        events.push({
          to: 'all',
          msg: { type: 'snapshot', seq, t: now, players: rows.map((p) => p.state) },
        });
      } else {
        // Tournament: each student only sees their own group (finalists
        // see the final pool); the teacher and pure spectators see all.
        for (const p of this.players.values()) {
          if (p.left || !p.connected) continue;
          const vis = this.tourneyVisibleSlots(p);
          events.push({
            to: p.token,
            msg: {
              type: 'snapshot', seq, t: now,
              players: rows.filter((r) => !vis || vis.has(r.slot)).map((r) => r.state),
            },
          });
        }
      }
    }
    return events;
  }

  /* ---------- tournament: random groups, single/double elimination ----------
   * One room, one state machine. Groups play simultaneously in the same
   * room; snapshots and hits are filtered per group so groups cannot see
   * or ram each other. Each 90s round the bottom half of a group takes
   * a loss (ties at the cut line take none); 1 loss (single) or 2 losses
   * (double) eliminates. Last 2 alive per group advance to a 12-player
   * final played with the same rule until one champion remains. */
  tourneyView() {
    const t = this.tourney;
    if (!t) return null;
    const bySlot = {};
    for (const p of this.players.values()) {
      if (p.left) continue;
      bySlot[p.slot] = {
        group: p.t.group, losses: p.t.losses, alive: p.t.alive,
        advanced: p.t.advanced, seed: p.t.seed, lastCash: p.t.lastCash,
      };
    }
    return {
      phase: this.phase,
      stage: t.stage,
      groupLives: t.groupLives,
      finalLives: t.finalLives,
      teacherPlays: t.teacherPlays,
      matchSec: t.matchSec,
      breakSec: t.breakSec,
      round: t.round,
      finalRound: t.finalRound,
      paused: t.paused,
      nextAt: t.nextAt,
      voided: t.voided,
      groups: t.groups.map((g, gi) => {
        const members = [...this.players.values()]
          .filter((p) => !p.left && p.t.group === gi)
          .sort((a, b) => a.slot - b.slot);
        let leader = null;
        for (const p of members) {
          const cash = p.state ? p.state[7] : p.t.lastCash;
          if (p.t.alive && (!leader || cash > leader.cash)) leader = { slot: p.slot, cash };
        }
        return {
          id: gi,
          color: GROUP_COLORS[gi % GROUP_COLORS.length],
          members: members.map((p) => p.slot),
          alive: members.filter((p) => p.t.alive).length,
          rounds: t.groupRounds[gi] || 0,
          leader,
          champ: t.groupChamps[gi] != null ? t.groupChamps[gi] : null,
        };
      }),
      players: bySlot,
      lastRound: t.lastRound,
      podium: t.podium,
      participants: [...this.expected],
    };
  }

  tourneyMsg() {
    return { to: 'all', msg: { type: 'tourney', tourney: this.tourneyView(), roster: this.rosterList() } };
  }

  tourneyConfig(token, msg) {
    if (!this.isTeacher(token)) return [];
    if (msg.on === false) {
      if (this.phase !== 'lobby') return [];
      this.tourney = null;
      return [this.tourneyMsg(), { to: 'all', msg: this.rosterMsg() }];
    }
    if (this.tourney && this.tourney.stage !== 'setup' && this.tourney.stage !== 'groups') return [];
    if (!this.tourney) {
      this.tourney = {
        stage: 'setup', groupLives: 2, finalLives: 2, teacherPlays: false,
        matchSec: 90, breakSec: 20, countSec: 3,
        groups: [], groupRounds: {}, groupChamps: {}, round: 0, finalRound: 0,
        paused: false, pauseLeftMs: 0, nextAt: 0, lastRound: null, podium: null,
        preRound: null, finalElims: [], elimSeq: 0, voided: false, noLossStreak: {},
      };
    }
    const t = this.tourney;
    if (msg.groupLives != null) t.groupLives = Math.round(clamp(msg.groupLives, 1, 2));
    if (msg.finalLives != null) t.finalLives = Math.round(clamp(msg.finalLives, 1, 2));
    if (msg.teacherPlays != null) t.teacherPlays = !!msg.teacherPlays;
    // matchSec/breakSec/countSec exist so tests can shorten rounds;
    // the shipped defaults stay 90s match + 20s break + 3s countdown.
    if (msg.matchSec != null) t.matchSec = Math.round(clamp(msg.matchSec, 3, 600));
    if (msg.breakSec != null) t.breakSec = Math.round(clamp(msg.breakSec, 2, 60));
    if (msg.countSec != null) t.countSec = Math.round(clamp(msg.countSec, 0, 5));
    return [this.tourneyMsg()];
  }

  tourneyParticipants() {
    const t = this.tourney;
    return [...this.players.values()]
      .filter((p) => !p.left && (t.teacherPlays || p.token !== this.teacherToken))
      .sort((a, b) => a.slot - b.slot);
  }

  tourneyGroup(token, msg) {
    if (!this.isTeacher(token) || !this.tourney) return [];
    const t = this.tourney;
    if (t.stage !== 'setup' && t.stage !== 'groups') return [];
    const parts = this.tourneyParticipants();
    const sizes = groupSizes(parts.length);
    if (!sizes.length) {
      return [{ to: token, msg: { type: 'notice', text: '賽事模式至少要 4 位學生才能分組（目前 ' + parts.length + ' 位）。' } }];
    }
    let rnd = Math.random;
    if (msg && msg.seed != null) { // deterministic shuffle for tests
      let a = Math.round(clamp(msg.seed, 1, 1e9)) >>> 0;
      rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let x = a; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
    }
    const shuffled = [...parts];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    for (const p of this.players.values()) {
      p.t = { group: -1, losses: 0, alive: false, advanced: false, seed: 0, lastCash: 0 };
    }
    t.groups = [];
    let k = 0;
    sizes.forEach((size, gi) => {
      t.groups.push(shuffled.slice(k, k + size).map((p) => p.slot));
      for (const p of shuffled.slice(k, k + size)) { p.t.group = gi; p.t.alive = true; }
      k += size;
    });
    t.stage = 'groups';
    t.groupRounds = {}; t.groupChamps = {}; t.round = 0; t.finalRound = 0;
    t.lastRound = null; t.podium = null; t.finalElims = []; t.noLossStreak = {};
    return [this.tourneyMsg(), { to: 'all', msg: this.rosterMsg() }];
  }

  tourneyLateJoin(player) {
    const t = this.tourney;
    if (!t) return;
    if (t.stage === 'groups') {
      // Not started yet: fill the smallest group that still has room.
      let best = -1; let bestSize = 99;
      t.groups.forEach((g, gi) => {
        const size = [...this.players.values()].filter((p) => !p.left && p.t.group === gi).length;
        if (size < 8 && size < bestSize) { best = gi; bestSize = size; }
      });
      if (best >= 0) { player.t.group = best; player.t.alive = true; }
    }
    // Otherwise the latecomer spectates (group -1).
  }

  tourneyStart(token, now) {
    if (!this.isTeacher(token) || !this.tourney) return [];
    if (this.tourney.stage !== 'groups' || this.phase !== 'lobby') return [];
    this.tourney.stage = 'group';
    return this.tourneyStartRound(now);
  }

  tourneyPools() {
    const t = this.tourney;
    if (t.stage === 'final') {
      return [{ group: -1, members: [...this.players.values()].filter((p) => !p.left && p.t.advanced && p.t.alive) }];
    }
    return t.groups.map((g, gi) => ({
      group: gi,
      members: [...this.players.values()].filter((p) => !p.left && p.t.group === gi && p.t.alive),
    })).filter((pool) => pool.members.length > 2);
  }

  tourneySnapshotState() {
    const t = this.tourney;
    return {
      phase: this.phase,
      stage: t.stage, round: t.round, finalRound: t.finalRound,
      groupRounds: { ...t.groupRounds }, groupChamps: { ...t.groupChamps },
      finalElims: t.finalElims.map((e) => ({ ...e })), elimSeq: t.elimSeq,
      noLossStreak: { ...t.noLossStreak },
      players: [...this.players.values()].map((p) => [p.slot, { ...p.t }]),
    };
  }

  tourneyRestoreState(snap) {
    const t = this.tourney;
    t.stage = snap.stage; t.round = snap.round; t.finalRound = snap.finalRound;
    t.groupRounds = { ...snap.groupRounds }; t.groupChamps = { ...snap.groupChamps };
    t.finalElims = snap.finalElims.map((e) => ({ ...e })); t.elimSeq = snap.elimSeq;
    t.noLossStreak = { ...snap.noLossStreak }; t.podium = null;
    for (const [slot, pt] of snap.players) {
      const p = [...this.players.values()].find((x) => x.slot === slot);
      if (p) p.t = { ...pt };
    }
  }

  tourneyStartRound(now) {
    const t = this.tourney;
    const pools = this.tourneyPools();
    const parts = pools.flatMap((pool) => pool.members);
    if (!parts.length) return [];
    t.preRound = this.tourneySnapshotState();
    t.voided = false;
    t.paused = false;
    if (t.stage === 'final') t.finalRound++;
    else {
      t.round++;
      for (const pool of pools) t.groupRounds[pool.group] = (t.groupRounds[pool.group] || 0) + 1;
    }
    this.daily = {
      key: 'tourney', name: t.stage === 'final' ? '決賽' : '組內賽',
      target: 900, mult: 2, dur: t.matchSec,
    };
    this.seed = Math.floor(Math.random() * 1e9);
    this.startAt = now + t.countSec * 1000;
    this.phase = 'count';
    this.results.clear();
    this.resultsComplete = false;
    this.finalDeadline = 0;
    this.expected = new Set(parts.map((p) => p.slot));
    for (const p of this.players.values()) { p.ready = false; p.state = null; p.lastStateAt = 0; }
    this.lastSnapshotAt = this.startAt;
    this.lastTourneyPushAt = now;
    return [{ to: 'all', msg: this.startMsg() }, this.tourneyMsg()];
  }

  tourneyMaybeComplete(now) {
    if (!this.tourney) return [];
    if (this.phase !== 'play' && this.phase !== 'done' && this.phase !== 'count') return [];
    const missing = [...this.expected].filter((slot) => !this.results.has(slot));
    if (missing.length) return [];
    return this.tourneyCompleteRound(now);
  }

  tourneyCompleteRound(now) {
    const t = this.tourney;
    const lives = t.stage === 'final' ? t.finalLives : t.groupLives;
    const pools = this.tourneyPools();
    const lastPools = [];
    for (const pool of pools) {
      const rows = pool.members
        .map((p) => ({ p, cash: (this.results.get(p.slot) || { kept: 0 }).kept }))
        .sort((a, b) => b.cash - a.cash || a.p.slot - b.p.slot);
      const safe = Math.ceil(rows.length / 2);
      const cutCash = rows[safe - 1] ? rows[safe - 1].cash : 0;
      let losers = rows.filter((r) => r.cash < cutCash);
      const key = t.stage === 'final' ? 'final' : 'g' + pool.group;
      if (!losers.length) {
        // Everyone tied at the cut: nobody takes a loss, replay. After
        // two straight no-loss rounds, break the tie by rank so the
        // tournament cannot stall forever.
        t.noLossStreak[key] = (t.noLossStreak[key] || 0) + 1;
        if (t.noLossStreak[key] >= 3) losers = rows.slice(safe);
      } else t.noLossStreak[key] = 0;
      const loserSlots = new Set(losers.map((r) => r.p.slot));
      const outRows = rows.map((r, i) => {
        r.p.t.lastCash = r.cash;
        let loss = false; let elim = false;
        if (loserSlots.has(r.p.slot)) {
          loss = true;
          r.p.t.losses++;
          if (r.p.t.losses >= lives) {
            elim = true;
            r.p.t.alive = false;
            if (t.stage === 'final') {
              t.finalElims.push({ slot: r.p.slot, cash: r.cash, seq: ++t.elimSeq, round: t.finalRound });
            }
          }
        }
        return {
          slot: r.p.slot, rank: i + 1, cash: r.cash, loss, elim,
          hearts: Math.max(0, lives - r.p.t.losses), alive: r.p.t.alive,
        };
      });
      lastPools.push({ group: pool.group, rows: outRows });
    }
    t.lastRound = {
      stage: t.stage, round: t.stage === 'final' ? t.finalRound : t.round, pools: lastPools,
    };
    this.expected = new Set();
    // Stage transitions.
    if (t.stage === 'group') {
      const allDone = t.groups.every((g, gi) =>
        [...this.players.values()].filter((p) => !p.left && p.t.group === gi && p.t.alive).length <= 2);
      if (allDone) return this.tourneyAdvanceToFinal(now);
    } else if (t.stage === 'final') {
      const alive = [...this.players.values()].filter((p) => !p.left && p.t.advanced && p.t.alive);
      if (alive.length <= 1) return this.tourneyPodium(now);
    }
    this.phase = 'break';
    t.paused = false;
    t.nextAt = now + t.breakSec * 1000;
    return [this.tourneyMsg(), { to: 'all', msg: this.rosterMsg() }];
  }

  tourneyAdvanceToFinal(now) {
    const t = this.tourney;
    const finalists = [];
    t.groups.forEach((g, gi) => {
      const alive = [...this.players.values()]
        .filter((p) => !p.left && p.t.group === gi && p.t.alive)
        .sort((a, b) => a.t.losses - b.t.losses || b.t.lastCash - a.t.lastCash || a.slot - b.slot);
      alive.forEach((p, i) => {
        p.t.advanced = true;
        p.t.seed = i + 1;
        p.t.losses = 0;
        p.t.alive = true;
        finalists.push(p);
        if (i === 0) t.groupChamps[gi] = p.slot;
      });
    });
    t.stage = 'final';
    t.finalRound = 0;
    t.finalElims = [];
    if (finalists.length <= 1) return this.tourneyPodium(now);
    this.phase = 'break';
    t.paused = false;
    t.nextAt = now + t.breakSec * 1000;
    return [this.tourneyMsg(), { to: 'all', msg: this.rosterMsg() }];
  }

  tourneyPodium(now) {
    const t = this.tourney;
    const champ = [...this.players.values()].find((p) => !p.left && p.t.advanced && p.t.alive);
    const rest = [...t.finalElims].sort((a, b) => b.seq - a.seq || b.cash - a.cash);
    const order = [];
    if (champ) order.push(champ.slot);
    for (const e of rest) if (!order.includes(e.slot)) order.push(e.slot);
    t.podium = {
      order,
      champion: champ ? champ.slot : null,
      groupChamps: { ...t.groupChamps },
    };
    t.stage = 'podium';
    this.phase = 'done';
    t.nextAt = 0;
    return [this.tourneyMsg(), { to: 'all', msg: this.rosterMsg() }];
  }

  tourneyPause(token, now) {
    if (!this.isTeacher(token) || !this.tourney || this.phase !== 'break') return [];
    const t = this.tourney;
    if (t.paused) { t.paused = false; t.nextAt = now + Math.max(1000, t.pauseLeftMs); }
    else { t.paused = true; t.pauseLeftMs = Math.max(0, t.nextAt - now); }
    return [this.tourneyMsg()];
  }

  tourneyVoid(token, now) {
    if (!this.isTeacher(token) || !this.tourney || !this.tourney.preRound) return [];
    const t = this.tourney;
    if (this.phase !== 'play' && this.phase !== 'count' && this.phase !== 'break' && this.phase !== 'done') return [];
    if (t.voided && this.phase === 'break') return [];
    this.tourneyRestoreState(t.preRound);
    t.voided = true;
    t.lastRound = null;
    this.results.clear();
    this.expected = new Set();
    this.phase = 'break';
    t.paused = false;
    t.nextAt = now + t.breakSec * 1000;
    return [
      { to: 'all', msg: { type: 'notice', text: '老師判定本場不算，休息後重打這一場。' } },
      this.tourneyMsg(),
      { to: 'all', msg: this.rosterMsg() },
    ];
  }

  tourneyFinalNow(token, now) {
    if (!this.isTeacher(token) || !this.tourney) return [];
    const t = this.tourney;
    if (t.stage !== 'group') return [];
    // Take the current top 2 of each group (alive first, then fewest
    // losses, then last cash) and jump straight to the final.
    t.groups.forEach((g, gi) => {
      const members = [...this.players.values()]
        .filter((p) => !p.left && p.t.group === gi)
        .sort((a, b) =>
          (b.t.alive - a.t.alive) || a.t.losses - b.t.losses ||
          b.t.lastCash - a.t.lastCash || a.slot - b.slot);
      members.forEach((p) => { p.t.alive = false; });
      members.slice(0, 2).forEach((p) => { p.t.alive = true; });
    });
    this.results.clear();
    this.expected = new Set();
    return this.tourneyAdvanceToFinal(now);
  }

  tourneySamePool(a, b) {
    const t = this.tourney;
    if (!a.t.alive || !b.t.alive) return false;
    if (t.stage === 'final') return a.t.advanced && b.t.advanced;
    return a.t.group >= 0 && a.t.group === b.t.group;
  }

  /* null = see everyone (teacher / pure spectator). */
  tourneyVisibleSlots(player) {
    const t = this.tourney;
    if (player.token === this.teacherToken && !t.teacherPlays) return null;
    if (t.stage === 'final' || t.stage === 'podium') {
      if (player.t.advanced) {
        return new Set([...this.players.values()]
          .filter((p) => !p.left && p.t.advanced).map((p) => p.slot));
      }
      return null; // non-finalists spectate the final
    }
    if (player.t.group >= 0) {
      return new Set([...this.players.values()]
        .filter((p) => !p.left && p.t.group === player.t.group).map((p) => p.slot));
    }
    return null;
  }


  /* Single entry point for in-room messages from a joined player. */
  handle(token, msg, now) {
    const player = this.players.get(token);
    if (!player || player.left || !msg || typeof msg.type !== 'string') return [];
    this.lastActivityAt = now;
    switch (msg.type) {
      case 'state':
        return this.acceptState(player, msg, now);
      case 'hit':
        return this.acceptHit(player, msg, now);
      case 'final':
        return this.acceptFinal(player, msg, now);
      case 'ready':
        player.ready = true;
        return [{ to: 'all', msg: this.rosterMsg() }];
      case 'lock':
        return this.setLocked(token, msg.locked);
      case 'kick':
        return this.kick(token, Math.round(clamp(msg.slot, 0, CAP - 1)));
      case 'start':
        return this.start(token, msg, now);
      case 'lobby':
        return this.returnLobby(token);
      case 'tConfig':
        return this.tourneyConfig(token, msg);
      case 'tGroup':
        return this.tourneyGroup(token, msg);
      case 'tStart':
        return this.tourneyStart(token, now);
      case 'tPause':
        return this.tourneyPause(token, now);
      case 'tVoid':
        return this.tourneyVoid(token, now);
      case 'tFinalNow':
        return this.tourneyFinalNow(token, now);
      case 'leave':
        return this.leave(token);
      case 'ping':
        return [{ to: token, msg: { type: 'pong', t: msg.t || 0, now } }];
      default:
        return [];
    }
  }
}

module.exports = { ClassroomRoom, CAP, WORLD, SNAPSHOT_MS, colorForSlot, groupSizes, GROUP_COLORS };
