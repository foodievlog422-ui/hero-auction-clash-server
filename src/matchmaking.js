'use strict';
/**
 * Matchmaking queues + private rooms.
 * Modes: solo (1v1), duo (2v2), squad (4v4). A match needs 2 x teamSize
 * players; strangers are teamed by alternating assignment (A, B, A, B…)
 * in queue-join order, so early queuers are split across teams.
 * Rooms: 5-char codes from the RoomService alphabet; join errors are the
 * EXACT Roblox strings: "Room nahi mila" / "Room full" /
 * "Match shuru ho chuka".
 */
const { Match } = require('./match');

const TEAM_SIZES = { solo: 1, duo: 2, squad: 4 };
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

class Matchmaking {
  constructor(store, gameData, meta = null) {
    this.store = store;
    this.gameData = gameData;
    this.meta = meta; // Phase 4 meta hooks, passed through to Match
    this.queues = { solo: [], duo: [], squad: [] }; // sessions
    this.rooms = new Map(); // code -> room
    this.matches = new Set();
  }

  // ------------------------------------------------------------- sessions
  /** session: { account, name getter, send, isConnected, state fields } */
  _player(session, team) {
    return {
      uid: session.account.uid,
      name: session.account.name,
      team,
      account: session.account,
      send: (m) => session.send(m),
      isConnected: () => session.isConnected(),
      session,
    };
  }

  _startMatch(sessions, mode, opts = {}) {
    const teamSize = TEAM_SIZES[mode];
    const players = sessions.map((s, i) => this._player(s, i % 2 === 0 ? 'A' : 'B'));
    // Sanity: both teams must have someone (alternating guarantees it for >=2)
    const match = new Match(players, {
      mode, isRoom: !!opts.isRoom, roomCode: opts.roomCode || null,
      store: this.store, meta: this.meta,
      onEnd: (m) => {
        this.matches.delete(m);
        for (const p of m.players) {
          if (p.session.match === m) {
            p.session.match = null;
            // Room members fall back into their room lobby.
            if (opts.room && this.rooms.get(opts.room.code) === opts.room) {
              p.session.room = opts.room;
              opts.room.started = false;
              this._broadcastRoom(opts.room);
            }
          }
        }
        if (opts.room) opts.room.started = false;
      },
    });
    this.matches.add(match);
    for (const s of sessions) { s.match = match; s.queueMode = null; s.room = null; }
    match.broadcast({
      t: 'match_start', matchId: match.id, mode,
      isRoom: !!opts.isRoom, roomCode: opts.roomCode || null,
      teams: {
        A: players.filter((p) => p.team === 'A').map((p) => ({ uid: p.uid, name: p.name })),
        B: players.filter((p) => p.team === 'B').map((p) => ({ uid: p.uid, name: p.name })),
      },
    });
    match.run(this.gameData);
    return match;
  }

  // --------------------------------------------------------------- queues
  joinQueue(session, mode) {
    if (!TEAM_SIZES[mode]) { session.send({ t: 'error', message: 'Unknown mode' }); return; }
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    if (session.room) { session.send({ t: 'error', message: 'Room me ho — pehle room chhodo' }); return; }
    this.leaveQueue(session, true);
    session.queueMode = mode;
    this.queues[mode].push(session);
    this._broadcastQueue(mode);
    this._tryFill(mode);
  }

  leaveQueue(session, silent = false) {
    const mode = session.queueMode;
    if (!mode) return;
    const q = this.queues[mode];
    const i = q.indexOf(session);
    if (i >= 0) q.splice(i, 1);
    session.queueMode = null;
    if (!silent) session.send({ t: 'queue_state', queued: false, mode });
    this._broadcastQueue(mode);
  }

  _broadcastQueue(mode) {
    const need = TEAM_SIZES[mode] * 2;
    for (const s of this.queues[mode]) {
      s.send({ t: 'queue_state', queued: true, mode, found: this.queues[mode].length, needed: need });
    }
  }

  _tryFill(mode) {
    const need = TEAM_SIZES[mode] * 2;
    while (this.queues[mode].length >= need) {
      const group = this.queues[mode].splice(0, need);
      this._startMatch(group, mode);
    }
  }

  // ---------------------------------------------------------------- rooms
  _genCode() {
    let code;
    do {
      code = '';
      for (let i = 0; i < 5; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    } while (this.rooms.has(code));
    return code;
  }

  createRoom(session, mode) {
    if (!TEAM_SIZES[mode]) { session.send({ t: 'error', message: 'Unknown mode' }); return; }
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    this.leaveQueue(session, true);
    this.leaveRoom(session, true);
    const room = {
      code: this._genCode(), mode, hostUid: session.account.uid,
      members: [session], started: false,
    };
    this.rooms.set(room.code, room);
    session.room = room;
    this._broadcastRoom(room);
    return room;
  }

  joinRoom(session, rawCode) {
    const code = String(rawCode || '').toUpperCase();
    const room = this.rooms.get(code);
    // Exact Roblox error strings (RoomService.JoinError):
    if (!room) { session.send({ t: 'error', message: 'Room nahi mila' }); return; }
    if (room.started) { session.send({ t: 'error', message: 'Match shuru ho chuka' }); return; }
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    if (room.members.includes(session)) { this._broadcastRoom(room); return; }
    if (room.members.length >= TEAM_SIZES[room.mode] * 2) {
      session.send({ t: 'error', message: 'Room full' });
      return;
    }
    this.leaveQueue(session, true);
    this.leaveRoom(session, true);
    room.members.push(session);
    session.room = room;
    this._broadcastRoom(room);
  }

  leaveRoom(session, silent = false) {
    const room = session.room;
    if (!room) return;
    session.room = null;
    const i = room.members.indexOf(session);
    if (i >= 0) room.members.splice(i, 1);
    if (!silent) session.send({ t: 'room_state', inRoom: false });
    if (room.members.length === 0) {
      this.rooms.delete(room.code);
    } else {
      if (room.hostUid === session.account.uid) {
        room.hostUid = room.members[0].account.uid; // oldest member becomes host
      }
      this._broadcastRoom(room);
    }
  }

  startRoom(session) {
    const room = session.room;
    if (!room) { session.send({ t: 'error', message: 'Room nahi mila' }); return; }
    if (room.hostUid !== session.account.uid) { session.send({ t: 'error', message: 'Sirf host match start kar sakta hai' }); return; }
    if (room.started) { session.send({ t: 'error', message: 'Match shuru ho chuka' }); return; }
    if (room.members.length < 2) { session.send({ t: 'error', message: 'Match ke liye kam se kam 2 players chahiye' }); return; }
    room.started = true;
    const members = [...room.members];
    this._startMatch(members, room.mode, { isRoom: true, roomCode: room.code, room });
  }

  _broadcastRoom(room) {
    for (const s of room.members) {
      s.send({
        t: 'room_state', inRoom: true, code: room.code, mode: room.mode,
        hostUid: room.hostUid, started: room.started,
        capacity: TEAM_SIZES[room.mode] * 2,
        members: room.members.map((m) => ({ uid: m.account.uid, name: m.account.name })),
      });
    }
  }

  // ------------------------------------------------------------- spectate
  /** Phase 4: matches a lobby client may watch (in Auction or Battle). */
  listPublicMatches() {
    const out = [];
    for (const m of this.matches) {
      if (m.phase !== 'Auction' && m.phase !== 'Battle') continue;
      out.push({
        matchId: m.id, mode: m.mode, isRoom: m.isRoom, phase: m.phase,
        players: m.players.map((p) => p.name),
        spectatorCount: m.spectators.size,
      });
    }
    return out;
  }

  findMatch(matchId) {
    for (const m of this.matches) if (m.id === matchId) return m;
    return null;
  }

  /** Join a live match as a read-only spectator (max 10 per match). */
  spectate(session, matchId) {
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    if (session.queueMode) { session.send({ t: 'error', message: 'Pehle queue chhodo' }); return; }
    if (session.room) { session.send({ t: 'error', message: 'Pehle room chhodo' }); return; }
    if (session.spectating) this.stopSpectate(session, true);
    const match = this.findMatch(matchId);
    if (!match || (match.phase !== 'Auction' && match.phase !== 'Battle')) {
      session.send({ t: 'error', message: 'Match nahi mila ya khatam ho gaya' });
      return;
    }
    const spec = {
      uid: session.account.uid, name: session.account.name,
      send: (m) => session.send(m), isConnected: () => session.isConnected(),
      session,
    };
    if (!match.addSpectator(spec)) {
      session.send({ t: 'error', message: 'Spectator seats full hain (max 10)' });
      return;
    }
    session.spectating = match;
    session.send({
      t: 'spectate_start', matchId: match.id, mode: match.mode,
      isRoom: match.isRoom, roomCode: match.roomCode, phase: match.phase,
      teams: {
        A: match.players.filter((p) => p.team === 'A').map((p) => ({ uid: p.uid, name: p.name })),
        B: match.players.filter((p) => p.team === 'B').map((p) => ({ uid: p.uid, name: p.name })),
      },
      rosters: match.phase === 'Battle' ? match._rosterSnapshot : undefined,
    });
  }

  stopSpectate(session, silent = false) {
    const match = session.spectating;
    if (!match) return;
    session.spectating = null;
    match.removeSpectator(session.account.uid, silent);
  }

  // ------------------------------------------------------------- watchdog
  watchdog() {
    const now = Date.now();
    for (const m of [...this.matches]) m.watchdog(now);
  }

  counts() {
    return {
      matches: this.matches.size,
      rooms: this.rooms.size,
      queues: { solo: this.queues.solo.length, duo: this.queues.duo.length, squad: this.queues.squad.length },
    };
  }
}

module.exports = { Matchmaking, TEAM_SIZES };
