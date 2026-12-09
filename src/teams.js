'use strict';
/**
 * Team Code party system (Team Update) — Free Fire / BGMI style.
 *
 * A TEAM is a party for PUBLIC matchmaking (Duo max 2, Squad max 4),
 * NOT a private match — private matches stay with the Phase 2 room
 * system (room codes, host start, x0.25 rewards). A team exists so
 * friends land in the same public match on the same side:
 *
 *  - The leader creates a team -> the server issues a unique 6-char
 *    code from the same unambiguous alphabet as room codes / UIDs
 *    (no O/0/I/1). The client shows the code big, with a Copy button.
 *  - Friends join with team_join {code}. Errors mirror the room
 *    strings: "Team nahi mila" / "Team full hai" / "Team match me hai".
 *  - One team per player. Members can toggle a ready flag (shown in
 *    the team state; it does not gate the leader's start).
 *  - The LEADER starts matchmaking (team_start): Matchmaking queues
 *    the whole party as one unit and always places it on the same
 *    team; strangers fill the remaining slots (see matchmaking.js).
 *  - Member leave/disconnect removes just that member; leader
 *    leave/disconnect passes leadership to the next member in join
 *    order (and cancels a pending party queue — the new leader starts
 *    again). An empty team dissolves. A team idle in the lobby state
 *    for TEAM_TTL_MS (30 min; HAC_TEAM_TTL_MS overrides for tests)
 *    auto-dissolves via sweep().
 *  - Team invites reuse the Phase 3 invite shape (60 s TTL, accept /
 *    decline, inviter notified on decline) but target ANY online
 *    player by UID — the social lobby's Recent Players panel invites
 *    recent co-players, who are not necessarily friends. Accepting an
 *    invite is a team_join by the invite's code. If the inviter has
 *    no team yet, a Duo team is created for them first.
 *
 * Team state is broadcast to every member on EVERY change as
 * { t:'team_state', inTeam:true, code, mode, leaderUid, state,
 *   capacity, members:[{uid, name, ready}] }.
 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PARTY_SIZES = { duo: 2, squad: 4 };
const TEAM_TTL_MS = parseInt(process.env.HAC_TEAM_TTL_MS || String(30 * 60 * 1000), 10);
const INVITE_TTL_MS = 60000;

class Teams {
  /**
   * ctx: { store, matchmaking, sessionByUid: (uid) => Session|null }
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.teams = new Map(); // code -> team
    this.pendingInvites = new Map(); // targetUid -> {fromUid, code, expires}
  }

  // ------------------------------------------------------------ helpers
  _genCode() {
    let code;
    do {
      code = '';
      for (let i = 0; i < 6; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    } while (this.teams.has(code));
    return code;
  }

  teamOf(session) {
    return session.team || null;
  }

  _touch(team) {
    team.lastActivity = Date.now();
  }

  broadcast(team) {
    const msg = {
      t: 'team_state', inTeam: true, code: team.code, mode: team.mode,
      leaderUid: team.leaderUid, state: team.state,
      capacity: PARTY_SIZES[team.mode],
      members: team.members.map((s) => ({
        uid: s.account.uid, name: s.account.name,
        ready: team.ready.get(s.account.uid) === true,
      })),
    };
    for (const s of team.members) s.send(msg);
  }

  _sendLeft(session) {
    session.send({ t: 'team_state', inTeam: false });
  }

  _dissolve(team) {
    for (const s of [...team.members]) {
      s.team = null;
      this._sendLeft(s);
    }
    team.members = [];
    this.teams.delete(team.code);
  }

  // ------------------------------------------------------------- create
  create(session, mode) {
    if (!PARTY_SIZES[mode]) { session.send({ t: 'error', message: 'Unknown mode' }); return null; }
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return null; }
    if (session.team) {
      session.send({ t: 'error', message: 'Pehle se team me ho — pehle team chhodo' });
      return null;
    }
    const mm = this.ctx.matchmaking;
    mm.leaveQueue(session, true);
    mm.leaveRoom(session, true);
    const team = {
      code: this._genCode(), mode, leaderUid: session.account.uid,
      members: [session], ready: new Map([[session.account.uid, true]]),
      state: 'lobby', lastActivity: Date.now(),
    };
    this.teams.set(team.code, team);
    session.team = team;
    this.broadcast(team);
    return team;
  }

  // --------------------------------------------------------------- join
  join(session, rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    const team = this.teams.get(code);
    // Room-style error strings, same check order as Matchmaking.joinRoom.
    if (!team) { session.send({ t: 'error', message: 'Team nahi mila' }); return; }
    if (team.state !== 'lobby') { session.send({ t: 'error', message: 'Team match me hai' }); return; }
    if (session.match) { session.send({ t: 'error', message: 'Pehle se match me ho' }); return; }
    if (session.team === team) { this.broadcast(team); return; }
    if (team.members.length >= PARTY_SIZES[team.mode]) {
      session.send({ t: 'error', message: 'Team full hai' });
      return;
    }
    const mm = this.ctx.matchmaking;
    mm.leaveQueue(session, true);
    mm.leaveRoom(session, true);
    if (session.team) this.leave(session, true);
    team.members.push(session);
    team.ready.set(session.account.uid, false);
    session.team = team;
    this._touch(team);
    this.broadcast(team);
  }

  // -------------------------------------------------------------- leave
  /**
   * Remove the session from its team (if any). Leadership passes to the
   * next member in join order; a queued party loses just this member,
   * unless the LEADER leaves — then the whole party queue is cancelled
   * (the new leader starts matchmaking again). Empty team dissolves.
   */
  leave(session, silent = false) {
    const team = session.team;
    if (!team) return;
    session.team = null;
    const wasLeader = team.leaderUid === session.account.uid;
    if (team.state === 'queued') {
      if (wasLeader) this.ctx.matchmaking.cancelPartyQueue(team);
      else this.ctx.matchmaking.partyQueueRemove(session);
      team.state = 'lobby';
    }
    const i = team.members.indexOf(session);
    if (i >= 0) team.members.splice(i, 1);
    team.ready.delete(session.account.uid);
    if (!silent) this._sendLeft(session);
    if (team.members.length === 0) {
      this.teams.delete(team.code);
      return;
    }
    if (wasLeader) team.leaderUid = team.members[0].account.uid;
    this._touch(team);
    this.broadcast(team);
  }

  // -------------------------------------------------------------- ready
  setReady(session, ready) {
    const team = session.team;
    if (!team) { session.send({ t: 'error', message: 'Team nahi mila' }); return; }
    team.ready.set(session.account.uid, !!ready);
    this._touch(team);
    this.broadcast(team);
  }

  // ------------------------------------------------------ matchmaking
  start(session) {
    const team = session.team;
    if (!team) { session.send({ t: 'error', message: 'Team nahi mila' }); return; }
    if (team.leaderUid !== session.account.uid) {
      session.send({ t: 'error', message: 'Sirf team leader match start kar sakta hai' });
      return;
    }
    if (team.state !== 'lobby') { session.send({ t: 'error', message: 'Team match me hai' }); return; }
    for (const s of team.members) {
      if (s.match || s.room) {
        session.send({ t: 'error', message: 'Team ka ek member abhi busy hai' });
        return;
      }
    }
    team.state = 'queued';
    this._touch(team);
    this.ctx.matchmaking.joinPartyQueue(team);
    this.broadcast(team);
  }

  /** queue_cancel from a party member lands here (server.js routes it). */
  cancelQueue(session) {
    const team = session.team;
    if (!team || team.state !== 'queued') return;
    if (team.leaderUid !== session.account.uid) {
      session.send({ t: 'error', message: 'Sirf team leader queue cancel kar sakta hai' });
      return;
    }
    this.ctx.matchmaking.cancelPartyQueue(team);
    team.state = 'lobby';
    this._touch(team);
    this.broadcast(team);
  }

  // ------------------------------------------------------------ invites
  invite(session, rawUid) {
    const targetUid = String(rawUid || '').trim().toUpperCase();
    const acc = session.account;
    if (!targetUid || targetUid === acc.uid) {
      session.send({ t: 'error', message: 'Apne aap ko invite nahi bhej sakte' });
      return;
    }
    const target = this.ctx.sessionByUid(targetUid);
    if (!target) {
      session.send({ t: 'error', message: 'Player abhi offline hai' });
      return;
    }
    if (session.match || target.match) {
      session.send({ t: 'error', message: 'Match ke beech invite nahi ja sakta' });
      return;
    }
    // No team yet? Make a Duo team first (BGMI-style: invite = party up).
    let team = session.team;
    if (!team) team = this.create(session, 'duo');
    if (!team || session.team !== team) {
      session.send({ t: 'error', message: 'Team nahi ban payi' });
      return;
    }
    if (team.state !== 'lobby') { session.send({ t: 'error', message: 'Team match me hai' }); return; }
    if (target.team === team) {
      session.send({ t: 'error', message: 'Player pehle se tumhari team me hai' });
      return;
    }
    if (team.members.length >= PARTY_SIZES[team.mode]) {
      session.send({ t: 'error', message: 'Team full hai' });
      return;
    }
    this.pendingInvites.set(targetUid, {
      fromUid: acc.uid, code: team.code, expires: Date.now() + INVITE_TTL_MS,
    });
    target.send({
      t: 'team_invite', fromUid: acc.uid, fromName: acc.name,
      code: team.code, mode: team.mode,
    });
    session.send({ t: 'team_invite_sent', toUid: targetUid, code: team.code });
  }

  inviteAccept(session, rawCode) {
    const pending = this.pendingInvites.get(session.account.uid);
    const code = String(rawCode || '').trim().toUpperCase();
    if (!pending || pending.code !== code || pending.expires < Date.now()) {
      this.pendingInvites.delete(session.account.uid);
      session.send({ t: 'error', message: 'Invite expire ho gaya ya galat hai' });
      return;
    }
    this.pendingInvites.delete(session.account.uid);
    this.join(session, code);
  }

  inviteDecline(session, rawCode) {
    const pending = this.pendingInvites.get(session.account.uid);
    if (pending && pending.code === String(rawCode || '').trim().toUpperCase()) {
      this.pendingInvites.delete(session.account.uid);
      const inviter = this.ctx.sessionByUid(pending.fromUid);
      if (inviter) {
        inviter.send({
          t: 'team_invite_declined',
          byUid: session.account.uid, byName: session.account.name,
        });
      }
    }
  }

  // ---------------------------------------------------- match lifecycle
  /** Matchmaking hooks: a match containing this party started/ended. */
  onMatchStart(team) {
    if (!this.teams.has(team.code)) return;
    team.state = 'inmatch';
    this._touch(team);
    this.broadcast(team);
  }

  onMatchEnd(team) {
    if (!this.teams.has(team.code)) return;
    team.state = 'lobby';
    this._touch(team);
    this.broadcast(team);
  }

  // ------------------------------------------------------------ expiry
  /** Dissolve teams idle in the lobby state past the TTL. */
  sweep(now) {
    for (const team of [...this.teams.values()]) {
      if (team.state === 'lobby' && now - team.lastActivity > TEAM_TTL_MS) {
        this._dissolve(team);
      }
    }
  }

  onDisconnect(session) {
    this.pendingInvites.delete(session.account ? session.account.uid : '');
    if (session.team) this.leave(session, true);
  }

  count() {
    return this.teams.size;
  }
}

module.exports = { Teams, PARTY_SIZES, TEAM_TTL_MS };
