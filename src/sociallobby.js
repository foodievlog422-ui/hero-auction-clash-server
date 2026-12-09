'use strict';
/**
 * Social Lobby (Team Update) — the slide-over second lobby.
 *
 * Presence model: players who slide into the social lobby join a
 * social INSTANCE (cap 20; a fresh instance shards open when the last
 * one is full). The server owns the roster and every seat; the client
 * only renders. There is NO free walking — an avatar either stands at
 * a standing spot or sits at a chair, which keeps the scene
 * glitch-free by construction.
 *
 * Layout (sent to the client inside every roster broadcast, so the
 * client builds exactly what the server models): 6 round tables —
 * T1/T2 seat 2, T3/T4 seat 3, T5/T6 seat 4. Seat ids are "<table>-<n>"
 * (1-based). Tables seat counts map onto the existing match sizes via
 * Matchmaking.startTableMatch (2 -> solo 1v1, 3 -> duo 2v1,
 * 4 -> duo 2v2, seat order decides the split).
 *
 * Every roster change broadcasts the FULL instance roster:
 * { t:'social_roster', instanceId, layout, players:
 *   [{ uid, name, equipped, seat|null }] }
 * — equipped is the account's dress-shop cosmetic id (or null), so
 * clients render the same cosmetic the rest of the game shows.
 *
 * A player only APPEARS here after they themselves slide in
 * (social_enter). Being online elsewhere in the game does not put an
 * avatar in this scene.
 *
 * Table Match Start: any player seated at a table with 2+ seated can
 * start it; exactly the seated players enter the match (they leave
 * the social instance), nobody is added.
 *
 * Recent Players: account.recentPlayers (recorded by Matchmaking at
 * every match start) is served with live online status on request.
 */
const INSTANCE_CAP = 20;
const LAYOUT = {
  tables: [
    { id: 'T1', size: 2 },
    { id: 'T2', size: 2 },
    { id: 'T3', size: 3 },
    { id: 'T4', size: 3 },
    { id: 'T5', size: 4 },
    { id: 'T6', size: 4 },
  ],
};

function layoutPayload() {
  return {
    tables: LAYOUT.tables.map((t) => ({
      id: t.id, size: t.size,
      seats: Array.from({ length: t.size }, (_, i) => `${t.id}-${i + 1}`),
    })),
  };
}

function seatTable(seatId) {
  const i = String(seatId || '').indexOf('-');
  return i > 0 ? String(seatId).slice(0, i) : '';
}

class SocialLobby {
  /**
   * ctx: { store, matchmaking, sessionByUid: (uid) => Session|null }
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.instances = []; // [{ id, members: Map<uid, entry> }]
    this.byUid = new Map(); // uid -> instance
    this._nextId = 1;
  }

  // ------------------------------------------------------------ helpers
  _entry(session) {
    const inst = this.byUid.get(session.account.uid);
    if (!inst) return null;
    return inst.members.get(session.account.uid) || null;
  }

  _rosterMsg(inst) {
    return {
      t: 'social_roster', instanceId: inst.id, layout: layoutPayload(),
      players: [...inst.members.values()].map((e) => ({
        uid: e.session.account.uid, name: e.session.account.name,
        equipped: e.session.account.equipped || null, seat: e.seat,
      })),
    };
  }

  _broadcast(inst) {
    const msg = this._rosterMsg(inst);
    for (const e of inst.members.values()) e.session.send(msg);
  }

  /** Remove a session from its instance (seat freed). Returns instance. */
  _remove(session, broadcast = true) {
    const inst = this.byUid.get(session.account.uid);
    if (!inst) return null;
    inst.members.delete(session.account.uid);
    this.byUid.delete(session.account.uid);
    session.socialInstance = null;
    if (inst.members.size === 0) {
      this.instances = this.instances.filter((i) => i !== inst);
    } else if (broadcast) {
      this._broadcast(inst);
    }
    return inst;
  }

  /** Matchmaking hook: a match starting pulls its players out of here. */
  detach(session) {
    if (session.account && this.byUid.has(session.account.uid)) {
      this._remove(session);
    }
  }

  // -------------------------------------------------------------- enter
  enter(session) {
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    if (session.room) { session.send({ t: 'error', message: 'Room me ho — pehle room chhodo' }); return; }
    const mm = this.ctx.matchmaking;
    mm.leaveQueue(session, true);
    mm.stopSpectate(session, true);
    if (this.byUid.has(session.account.uid)) {
      // Already inside: just re-send the roster (idempotent re-enter).
      const inst = this.byUid.get(session.account.uid);
      session.send(this._rosterMsg(inst));
      return;
    }
    let inst = this.instances.find((i) => i.members.size < INSTANCE_CAP);
    if (!inst) {
      inst = { id: 'S' + this._nextId++, members: new Map() };
      this.instances.push(inst);
    }
    inst.members.set(session.account.uid, { session, seat: null });
    this.byUid.set(session.account.uid, inst);
    session.socialInstance = inst;
    this._broadcast(inst);
  }

  leave(session) {
    if (!session.account) return;
    if (this._remove(session)) {
      session.send({ t: 'social_left' });
    }
  }

  // -------------------------------------------------------------- seats
  sit(session, rawSeat) {
    const entry = this._entry(session);
    if (!entry) { session.send({ t: 'error', message: 'Pehle social lobby me aao' }); return; }
    const seatId = String(rawSeat || '').trim().toUpperCase();
    const table = LAYOUT.tables.find((t) => t.id === seatTable(seatId));
    const seatNo = parseInt(seatId.slice(seatId.indexOf('-') + 1), 10);
    if (!table || !(seatNo >= 1 && seatNo <= table.size)) {
      session.send({ t: 'error', message: 'Seat nahi mili' });
      return;
    }
    const inst = this.byUid.get(session.account.uid);
    for (const e of inst.members.values()) {
      if (e.seat === seatId && e.session !== session) {
        session.send({ t: 'error', message: 'Ye seat bhari hai' });
        return;
      }
    }
    entry.seat = seatId; // sitting again elsewhere simply moves the seat
    this._broadcast(inst);
  }

  stand(session) {
    const entry = this._entry(session);
    if (!entry) { session.send({ t: 'error', message: 'Pehle social lobby me aao' }); return; }
    if (entry.seat) {
      entry.seat = null;
      this._broadcast(this.byUid.get(session.account.uid));
    }
  }

  // -------------------------------------------------------- table match
  tableStart(session) {
    const entry = this._entry(session);
    if (!entry || !entry.seat) {
      session.send({ t: 'error', message: 'Pehle kisi table par baitho' });
      return;
    }
    const inst = this.byUid.get(session.account.uid);
    const tableId = seatTable(entry.seat);
    const seated = [...inst.members.values()]
      .filter((e) => e.seat && seatTable(e.seat) === tableId)
      .sort((a, b) => (a.seat < b.seat ? -1 : 1)); // seat order decides teams
    if (seated.length < 2) {
      session.send({ t: 'error', message: 'Table match ke liye kam se kam 2 players baithe ho' });
      return;
    }
    for (const e of seated) {
      if (e.session.match) {
        session.send({ t: 'error', message: 'Table ka ek player match me hai' });
        return;
      }
      if (e.session.room) {
        session.send({ t: 'error', message: 'Table ka ek player room me hai' });
        return;
      }
    }
    const sessions = seated.map((e) => e.session);
    // Everyone leaves the social instance together, then the match starts
    // (Matchmaking._startMatch also detaches — already gone by then).
    for (const s of sessions) this._remove(s, false);
    if (inst.members.size > 0) this._broadcast(inst);
    this.ctx.matchmaking.startTableMatch(sessions);
  }

  // ------------------------------------------------------ recent players
  async sendRecent(session) {
    const acc = session.account;
    const list = Array.isArray(acc.recentPlayers) ? acc.recentPlayers : [];
    const players = [];
    for (const e of list) {
      const target = await this.ctx.store.getByUid(e.uid);
      players.push({
        uid: e.uid,
        name: target ? target.name : e.name,
        online: !!this.ctx.sessionByUid(e.uid),
        ts: e.ts || 0,
      });
    }
    session.send({ t: 'recent_players', players });
  }

  // ------------------------------------------------------------ lifecycle
  onDisconnect(session) {
    if (session.account) this._remove(session);
  }

  counts() {
    return {
      instances: this.instances.length,
      players: this.instances.reduce((n, i) => n + i.members.size, 0),
    };
  }
}

module.exports = { SocialLobby, LAYOUT, INSTANCE_CAP };
