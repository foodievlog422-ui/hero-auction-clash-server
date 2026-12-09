'use strict';
/**
 * Matchmaking queues + private rooms + Team-Code parties + table matches.
 * Modes: solo (1v1), duo (2v2), squad (4v4). A match needs 2 x teamSize
 * players; strangers are teamed by alternating assignment (A, B, A, B…)
 * in queue-join order, so early queuers are split across teams.
 * Rooms: 5-char codes from the RoomService alphabet; join errors are the
 * EXACT Roblox strings: "Room nahi mila" / "Room full" /
 * "Match shuru ho chuka".
 *
 * Team Update additions:
 *  - PARTY QUEUES (src/teams.js): a party (2..teamSize players who joined
 *    by team code) queues as ONE unit and is always placed on the SAME
 *    team; the remaining slots are filled from the solo queue of the
 *    same mode. Pure-solo filling is byte-for-byte the old behaviour.
 *  - TABLE MATCHES (src/sociallobby.js): 2/3/4 players seated at one
 *    social-lobby table start a private match among exactly themselves
 *    (2 -> solo 1v1, 3 -> duo 2v1, 4 -> duo 2v2, seat order decides).
 *  - RECENT PLAYERS: every match start records each player's co-players
 *    into account.recentPlayers (cap 12, newest first) for the social
 *    lobby's Recent Players panel.
 */
const { Match } = require('./match');

const TEAM_SIZES = { solo: 1, duo: 2, squad: 4 };
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECENT_CAP = 12;

class Matchmaking {
  constructor(store, gameData, meta = null) {
    this.store = store;
    this.gameData = gameData;
    this.meta = meta; // Phase 4 meta hooks, passed through to Match
    this.queues = { solo: [], duo: [], squad: [] }; // sessions
    this.partyQueues = { duo: [], squad: [] }; // [{ team, sessions: [] }]
    this.rooms = new Map(); // code -> room
    this.matches = new Set();
    // Wired by server.js after construction (avoid require cycles):
    this.teamHooks = null; // { onMatchStart(team), onMatchEnd(team) }
    this.socialLobby = null; // { detach(session) } -- presence cleanup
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

  /**
   * opts.teams: optional explicit assignment { A: [sessions], B: [sessions] }
   * (party + table matches); default is the alternating solo assignment.
   * opts.parties: team objects (src/teams.js) taking part — their state
   * hooks fire on start/end. opts.tableMatch flags a social-table match.
   */
  _startMatch(sessions, mode, opts = {}) {
    let players;
    if (opts.teams) {
      players = [
        ...opts.teams.A.map((s) => this._player(s, 'A')),
        ...opts.teams.B.map((s) => this._player(s, 'B')),
      ];
    } else {
      players = sessions.map((s, i) => this._player(s, i % 2 === 0 ? 'A' : 'B'));
    }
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
        if (opts.parties && this.teamHooks) {
          for (const t of opts.parties) this.teamHooks.onMatchEnd(t);
        }
      },
    });
    this.matches.add(match);
    for (const s of sessions) {
      s.match = match; s.queueMode = null; s.partyTeam = null; s.room = null;
    }
    if (this.socialLobby) {
      for (const s of sessions) this.socialLobby.detach(s);
    }
    this._recordRecent(players);
    if (opts.parties && this.teamHooks) {
      for (const t of opts.parties) this.teamHooks.onMatchStart(t);
    }
    match.broadcast({
      t: 'match_start', matchId: match.id, mode,
      isRoom: !!opts.isRoom, roomCode: opts.roomCode || null,
      tableMatch: !!opts.tableMatch,
      teams: {
        A: players.filter((p) => p.team === 'A').map((p) => ({ uid: p.uid, name: p.name })),
        B: players.filter((p) => p.team === 'B').map((p) => ({ uid: p.uid, name: p.name })),
      },
    });
    match.run(this.gameData);
    return match;
  }

  /** Team Update: remember co-players on every account (newest first). */
  _recordRecent(players) {
    const now = Math.floor(Date.now() / 1000);
    for (const p of players) {
      const acc = p.account;
      if (!acc) continue;
      const others = players
        .filter((o) => o.uid !== p.uid)
        .map((o) => ({ uid: o.uid, name: o.name, ts: now }));
      const seen = new Set();
      const out = [];
      for (const e of [...others, ...(acc.recentPlayers || [])]) {
        if (seen.has(e.uid)) continue;
        seen.add(e.uid);
        out.push(e);
        if (out.length >= RECENT_CAP) break;
      }
      acc.recentPlayers = out;
      this.store.save(acc).catch(() => {});
    }
  }

  // --------------------------------------------------------------- queues
  joinQueue(session, mode) {
    if (!TEAM_SIZES[mode]) { session.send({ t: 'error', message: 'Unknown mode' }); return; }
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    if (session.room) { session.send({ t: 'error', message: 'Room me ho — pehle room chhodo' }); return; }
    if (session.partyTeam) {
      session.send({ t: 'error', message: 'Team ke saath queue me ho — leader hi control karega' });
      return;
    }
    this.leaveQueue(session, true);
    session.queueMode = mode;
    this.queues[mode].push(session);
    this._broadcastQueue(mode);
    this._tryFill(mode);
  }

  leaveQueue(session, silent = false) {
    // Party-queued sessions are owned by their party entry: a silent
    // internal cleanup removes just that member from the entry; an
    // explicit cancel is routed by server.js (leader cancels for all).
    if (session.partyTeam) {
      if (silent) this.partyQueueRemove(session);
      return;
    }
    const mode = session.queueMode;
    if (!mode) return;
    const q = this.queues[mode];
    const i = q.indexOf(session);
    if (i >= 0) q.splice(i, 1);
    session.queueMode = null;
    if (!silent) session.send({ t: 'queue_state', queued: false, mode });
    this._broadcastQueue(mode);
  }

  /** Players waiting in a mode: solo queue + every party's members. */
  _poolSize(mode) {
    let n = this.queues[mode].length;
    for (const e of this.partyQueues[mode] || []) n += e.sessions.length;
    return n;
  }

  _broadcastQueue(mode) {
    const need = TEAM_SIZES[mode] * 2;
    const found = this._poolSize(mode);
    for (const s of this.queues[mode]) {
      s.send({ t: 'queue_state', queued: true, mode, found, needed: need });
    }
    for (const e of this.partyQueues[mode] || []) {
      for (const s of e.sessions) {
        s.send({ t: 'queue_state', queued: true, mode, found, needed: need });
      }
    }
  }

  _tryFill(mode) {
    if ((this.partyQueues[mode] || []).length > 0) { this._tryFillParty(mode); return; }
    const need = TEAM_SIZES[mode] * 2;
    while (this.queues[mode].length >= need) {
      const group = this.queues[mode].splice(0, need);
      this._startMatch(group, mode);
    }
  }

  // --------------------------------------------------------- party queues
  /** Teams.start() lands here: the whole party queues as one unit. */
  joinPartyQueue(team) {
    const mode = team.mode;
    const sessions = team.members.filter((s) => s.isConnected());
    for (const s of sessions) {
      // Detach from any solo queue first (party membership wins).
      const oldMode = s.queueMode;
      const qi = oldMode && this.queues[oldMode] ? this.queues[oldMode].indexOf(s) : -1;
      if (qi >= 0) {
        this.queues[oldMode].splice(qi, 1);
        if (oldMode !== mode) this._broadcastQueue(oldMode);
      }
      s.queueMode = mode;
      s.partyTeam = team;
    }
    this.partyQueues[mode].push({ team, sessions });
    this._broadcastQueue(mode);
    this._tryFill(mode);
  }

  /** Remove ONE member from their party's queue entry (leave/disconnect). */
  partyQueueRemove(session) {
    const team = session.partyTeam;
    if (!team) return;
    const mode = team.mode;
    const entry = (this.partyQueues[mode] || []).find((e) => e.team === team);
    if (entry) {
      entry.sessions = entry.sessions.filter((s) => s !== session);
      if (entry.sessions.length === 0) {
        this.partyQueues[mode] = this.partyQueues[mode].filter((e) => e !== entry);
      }
    }
    session.queueMode = null;
    session.partyTeam = null;
    if (session.isConnected()) session.send({ t: 'queue_state', queued: false, mode });
    this._broadcastQueue(mode);
    this._tryFill(mode);
  }

  /** Leader cancelled: the whole party leaves the queue together. */
  cancelPartyQueue(team) {
    const mode = team.mode;
    const entry = (this.partyQueues[mode] || []).find((e) => e.team === team);
    if (entry) {
      this.partyQueues[mode] = this.partyQueues[mode].filter((e) => e !== entry);
      for (const s of entry.sessions) {
        s.queueMode = null;
        s.partyTeam = null;
        s.send({ t: 'queue_state', queued: false, mode });
      }
    }
    this._broadcastQueue(mode);
  }

  /**
   * Party-aware fill: parties (FIFO) are placed whole onto the emptier
   * team; a party that fits on neither side is skipped for this round;
   * remaining slots are filled FIFO from the solo queue. Nothing is
   * consumed unless a full match can be formed.
   */
  _tryFillParty(mode) {
    const teamSize = TEAM_SIZES[mode];
    const need = teamSize * 2;
    while ((this.partyQueues[mode] || []).length > 0) {
      const parties = this.partyQueues[mode].map((e) => ({ team: e.team, sessions: [...e.sessions] }));
      const solos = [...this.queues[mode]];
      const pool = solos.length + parties.reduce((n, p) => n + p.sessions.length, 0);
      if (pool < need) return;
      const teamA = [];
      const teamB = [];
      const usedParties = [];
      for (const p of parties) {
        const first = teamA.length <= teamB.length ? teamA : teamB;
        const second = first === teamA ? teamB : teamA;
        if (first.length + p.sessions.length <= teamSize) { first.push(...p.sessions); usedParties.push(p); }
        else if (second.length + p.sessions.length <= teamSize) { second.push(...p.sessions); usedParties.push(p); }
      }
      const usedSolos = [];
      while ((teamA.length < teamSize || teamB.length < teamSize) && usedSolos.length < solos.length) {
        const target = teamA.length <= teamB.length ? teamA : teamB;
        if (target.length >= teamSize) break;
        target.push(solos[usedSolos.length]);
        usedSolos.push(solos[usedSolos.length]);
      }
      if (teamA.length !== teamSize || teamB.length !== teamSize) return;
      // Commit: drop the used solos + party entries, then start.
      this.queues[mode].splice(0, usedSolos.length);
      const usedTeams = new Set(usedParties.map((p) => p.team));
      this.partyQueues[mode] = this.partyQueues[mode].filter((e) => !usedTeams.has(e.team));
      this._startMatch([...teamA, ...teamB], mode, {
        teams: { A: teamA, B: teamB },
        parties: usedParties.map((p) => p.team),
      });
    }
    // Parties drained: the plain solo fill may now complete a match.
    this._tryFill(mode);
  }

  // --------------------------------------------------------- table match
  /**
   * Social-lobby table match: exactly the seated players, nobody else.
   * Seat order decides the split (2 -> 1v1 solo, 3 -> 2v1 duo,
   * 4 -> 2v2 duo). Rewards are the normal public rates (the hourly cap
   * still applies); isRoom stays false -- this is not a private room.
   */
  startTableMatch(sessions) {
    let mode;
    let teamA;
    let teamB;
    if (sessions.length === 2) {
      mode = 'solo'; teamA = [sessions[0]]; teamB = [sessions[1]];
    } else if (sessions.length === 3) {
      mode = 'duo'; teamA = [sessions[0], sessions[1]]; teamB = [sessions[2]];
    } else {
      mode = 'duo'; teamA = [sessions[0], sessions[1]]; teamB = [sessions[2], sessions[3]];
    }
    for (const s of sessions) this.leaveQueue(s, true);
    return this._startMatch([...teamA, ...teamB], mode, {
      teams: { A: teamA, B: teamB }, tableMatch: true,
    });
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
    if (session.partyTeam) {
      session.send({ t: 'error', message: 'Team ke saath queue me ho — leader hi control karega' });
      return;
    }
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
    if (session.partyTeam) {
      session.send({ t: 'error', message: 'Team ke saath queue me ho — leader hi control karega' });
      return;
    }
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
      parties: { duo: this.partyQueues.duo.length, squad: this.partyQueues.squad.length },
    };
  }
}

module.exports = { Matchmaking, TEAM_SIZES };
