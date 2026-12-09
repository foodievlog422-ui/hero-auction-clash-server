'use strict';
/**
 * Social layer (Phase 3): text chat + push-to-talk team voice relay +
 * basic friends. Sits beside Matchmaking; the server stays authoritative
 * for every channel:
 *
 * CHAT  channels: lobby (every connected session), team (your current
 *       match team only -- resolved from session.match at send time, so
 *       the channel dies the moment the match ends), room (your private
 *       room members). Validation: trimmed text, 1..200 chars, sliding
 *       rate limit 5 messages / 5 s per player (excess is dropped with
 *       a notice, never counted as an invalid call). The last 30 lobby
 *       messages are replayed to a fresh connection as chat_history.
 *
 * VOICE binary frames over the same WebSocket (no WebRTC, no plugins):
 *       client -> server: [0x56][PCM payload]  (mono 11025 Hz 16-bit LE)
 *       server -> team:   [0x56][uidLen][uid utf8][PCM payload]
 *       Relayed ONLY to the sender's current teammates (never
 *       opponents, never lobby). Guards: payload 100..8192 bytes, even
 *       length, <=24 frames and <=48 KB per rolling second per player;
 *       anything else is dropped silently. No match -> no relay, so
 *       frames stop the instant the match ends.
 *
 * FRIENDS stored on the account record (acc.friends = [uid, ...]).
 *       Add by UID (one-directional list), list shows live online
 *       status, invite creates (or reuses) a private room and delivers
 *       an invite the target can accept (joins the room) or decline.
 */
const VOICE_MAGIC = 0x56; // 'V'
const VOICE_MAX_PAYLOAD = 8192;
const VOICE_MIN_PAYLOAD = 100;
const VOICE_MAX_FRAMES_PER_SEC = 24;
const VOICE_MAX_BYTES_PER_SEC = 48000;
const CHAT_MAX_LEN = 200;
const CHAT_RATE_MAX = 5;
const CHAT_RATE_WINDOW_MS = 5000;
const LOBBY_HISTORY_MAX = 30;
const INVITE_TTL_MS = 60000;

class Social {
  /**
   * ctx: {
   *   sessions: () => Iterable<Session>,
   *   sessionByUid: (uid) => Session|null,
   *   store, matchmaking
   * }
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.lobbyHistory = []; // [{from:{uid,name}, text, ts}]
    this.pendingInvites = new Map(); // targetUid -> {fromUid, code, expires}
    this.stats = { chatRelayed: 0, chatDropped: 0, voiceRelayed: 0, voiceDropped: 0 };
  }

  // ------------------------------------------------------------ lifecycle
  /** Called right after a session's hello succeeds. */
  onConnect(session) {
    if (this.lobbyHistory.length) {
      session.send({
        t: 'chat_history', channel: 'lobby',
        messages: this.lobbyHistory.map((m) => ({ ...m })),
      });
    }
    this.sendFriendsList(session).catch(() => {});
    this.notifyFriendsOf(session.account.uid);
  }

  /** Called when a session disconnects. */
  onDisconnect(session) {
    if (session.account) this.notifyFriendsOf(session.account.uid);
    this.pendingInvites.delete(session.account ? session.account.uid : '');
  }

  /** Push a fresh friends list to everyone who has `uid` as a friend. */
  notifyFriendsOf(uid) {
    for (const s of this.ctx.sessions()) {
      if (s.account && Array.isArray(s.account.friends) && s.account.friends.includes(uid)) {
        this.sendFriendsList(s).catch(() => {});
      }
    }
  }

  // ----------------------------------------------------------------- chat
  _chatRateOk(session) {
    const now = Date.now();
    session._chatTimes = (session._chatTimes || []).filter((t) => now - t < CHAT_RATE_WINDOW_MS);
    if (session._chatTimes.length >= CHAT_RATE_MAX) return false;
    session._chatTimes.push(now);
    return true;
  }

  /** Resolve the recipient sessions for a channel, or null if not eligible. */
  _recipients(session, channel) {
    if (channel === 'lobby') return [...this.ctx.sessions()];
    if (channel === 'team') {
      const m = session.match;
      if (!m) return null;
      const me = m.players.find((p) => p.uid === session.account.uid);
      if (!me) return null;
      return m.players
        .filter((p) => p.team === me.team && p.session && p.session.match === m && p.session.isConnected())
        .map((p) => p.session);
    }
    if (channel === 'room') {
      const room = session.room;
      if (!room) return null;
      return room.members.filter((s) => s.isConnected());
    }
    return null;
  }

  handleChat(session, msg) {
    const channel = ['lobby', 'team', 'room'].includes(msg.channel) ? msg.channel : 'lobby';
    const text = String(msg.text == null ? '' : msg.text).trim().slice(0, CHAT_MAX_LEN + 20);
    if (!text || text.length > CHAT_MAX_LEN) {
      this.stats.chatDropped += 1;
      session.send({ t: 'error', message: 'Message 1-200 characters ka ho' });
      return;
    }
    if (!this._chatRateOk(session)) {
      this.stats.chatDropped += 1;
      session.send({ t: 'error', message: 'Chat rate limit — thoda ruko' });
      return;
    }
    const targets = this._recipients(session, channel);
    if (!targets) {
      this.stats.chatDropped += 1;
      session.send({
        t: 'error',
        message: channel === 'team' ? 'Team chat sirf match me hai' : 'Room chat sirf room me hai',
      });
      return;
    }
    const out = {
      t: 'chat', channel,
      from: { uid: session.account.uid, name: session.account.name },
      text, ts: Date.now(),
    };
    for (const s of targets) s.send(out);
    this.stats.chatRelayed += 1;
    if (channel === 'lobby') {
      this.lobbyHistory.push({ from: out.from, text: out.text, ts: out.ts });
      if (this.lobbyHistory.length > LOBBY_HISTORY_MAX) {
        this.lobbyHistory.splice(0, this.lobbyHistory.length - LOBBY_HISTORY_MAX);
      }
    }
  }

  // ---------------------------------------------------------------- voice
  /** raw: Buffer from the ws binary frame. Returns true if relayed. */
  handleVoice(session, raw) {
    const drop = () => { this.stats.voiceDropped += 1; return false; };
    if (!session.account) return drop();
    if (!Buffer.isBuffer(raw) || raw.length < 1 + VOICE_MIN_PAYLOAD) return drop();
    if (raw[0] !== VOICE_MAGIC) return drop();
    const payload = raw.subarray(1);
    if (payload.length > VOICE_MAX_PAYLOAD || payload.length % 2 !== 0) return drop();
    // Rolling 1 s rate/size guard.
    const now = Date.now();
    const v = session._voiceWin || (session._voiceWin = { start: now, frames: 0, bytes: 0 });
    if (now - v.start >= 1000) { v.start = now; v.frames = 0; v.bytes = 0; }
    v.frames += 1; v.bytes += payload.length;
    if (v.frames > VOICE_MAX_FRAMES_PER_SEC || v.bytes > VOICE_MAX_BYTES_PER_SEC) return drop();
    // Teammates only, resolved live from the current match.
    const m = session.match;
    if (!m) return drop();
    const me = m.players.find((p) => p.uid === session.account.uid);
    if (!me) return drop();
    const uidBuf = Buffer.from(session.account.uid, 'utf8');
    const out = Buffer.concat([Buffer.from([VOICE_MAGIC, uidBuf.length]), uidBuf, payload]);
    let sent = 0;
    for (const p of m.players) {
      if (p.team !== me.team || p.uid === me.uid) continue;
      if (!p.session || p.session.match !== m || !p.session.isConnected()) continue;
      p.session.sendBinary(out);
      sent += 1;
    }
    if (sent > 0) this.stats.voiceRelayed += 1;
    return sent > 0;
  }

  // -------------------------------------------------------------- friends
  async sendFriendsList(session) {
    const acc = session.account;
    const uids = Array.isArray(acc.friends) ? acc.friends : [];
    const friends = [];
    for (const uid of uids) {
      const fa = await this.ctx.store.getByUid(uid);
      if (!fa) continue;
      friends.push({ uid: fa.uid, name: fa.name, online: !!this.ctx.sessionByUid(uid) });
    }
    session.send({ t: 'friends', friends });
  }

  async handleFriendAdd(session, msg) {
    const uid = String(msg.uid || '').trim().toUpperCase();
    const acc = session.account;
    if (!uid || uid === acc.uid) {
      session.send({ t: 'error', message: 'Apna UID friend nahi ban sakta' });
      return;
    }
    const target = await this.ctx.store.getByUid(uid);
    if (!target) {
      session.send({ t: 'error', message: 'Is UID ka player nahi mila' });
      return;
    }
    if (!Array.isArray(acc.friends)) acc.friends = [];
    if (acc.friends.includes(uid)) {
      session.send({ t: 'error', message: 'Pehle se friend hai' });
      await this.sendFriendsList(session);
      return;
    }
    acc.friends.push(uid);
    await this.ctx.store.save(acc);
    await this.sendFriendsList(session);
  }

  async handleFriendInvite(session, msg) {
    const mm = this.ctx.matchmaking;
    const targetUid = String(msg.uid || '').trim().toUpperCase();
    const acc = session.account;
    if (!Array.isArray(acc.friends) || !acc.friends.includes(targetUid)) {
      session.send({ t: 'error', message: 'Pehle is player ko friend banao' });
      return;
    }
    const target = this.ctx.sessionByUid(targetUid);
    if (!target) {
      session.send({ t: 'error', message: 'Friend abhi offline hai' });
      return;
    }
    if (session.match || target.match) {
      session.send({ t: 'error', message: 'Match ke beech invite nahi ja sakta' });
      return;
    }
    // Reuse the inviter's room if they already sit in one; else make one.
    let room = session.room;
    if (!room) room = mm.createRoom(session, 'duo');
    if (!room || session.room !== room) {
      session.send({ t: 'error', message: 'Room nahi ban paya' });
      return;
    }
    this.pendingInvites.set(targetUid, {
      fromUid: acc.uid, code: room.code, expires: Date.now() + INVITE_TTL_MS,
    });
    target.send({ t: 'friend_invite', fromUid: acc.uid, fromName: acc.name, code: room.code });
    session.send({ t: 'friend_invite_sent', toUid: targetUid, code: room.code });
  }

  handleFriendInviteAccept(session, msg) {
    const pending = this.pendingInvites.get(session.account.uid);
    const code = String(msg.code || '').toUpperCase();
    if (!pending || pending.code !== code || pending.expires < Date.now()) {
      this.pendingInvites.delete(session.account.uid);
      session.send({ t: 'error', message: 'Invite expire ho gaya ya galat hai' });
      return;
    }
    this.pendingInvites.delete(session.account.uid);
    this.ctx.matchmaking.joinRoom(session, code);
  }

  handleFriendInviteDecline(session, msg) {
    const pending = this.pendingInvites.get(session.account.uid);
    if (pending) {
      this.pendingInvites.delete(session.account.uid);
      const inviter = this.ctx.sessionByUid(pending.fromUid);
      if (inviter) {
        inviter.send({
          t: 'friend_invite_declined',
          byUid: session.account.uid, byName: session.account.name,
        });
      }
    }
  }
}

module.exports = { Social, VOICE_MAGIC };
