'use strict';
/**
 * Hero Auction Clash — online game server (Team Update, v0.5).
 * One Node process: HTTP health/status + Google auth pages + one
 * WebSocket endpoint. Authoritative: clients send only intentions
 * (hello / set_name / queue / room_* / action / ready / leave_match /
 * chat / friend_* / spin / shop_* / quest claims / spectate /
 * link_google / team_* / social_* / recent_players); the server
 * validates and owns every number.
 * Invalid-call counter mirrors the Roblox SecurityService:
 * >50 invalid calls in a session -> connection dropped.
 *
 * Persistence (first match wins): DATABASE_URL -> Postgres (pg),
 * SUPABASE_URL + SUPABASE_SERVICE_KEY -> Supabase REST (schema hac),
 * otherwise a local JSON file.
 *
 * Run:  node server.js            (PORT env, default 8080)
 *       HAC_FAST=1 node server.js (test pacing)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { Store } = require('./src/store');
const accounts = require('./src/accounts');
const { Matchmaking } = require('./src/matchmaking');
const { Social } = require('./src/social');
const { Meta } = require('./src/meta');
const { GoogleAuth } = require('./src/auth');
const { Teams } = require('./src/teams');
const { SocialLobby } = require('./src/sociallobby');

const PORT = parseInt(process.env.PORT || '8080', 10);
const gameData = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'game-data.json'), 'utf8'));

// Store selection by env (Phase 4 spec order).
let store;
if (!process.env.DATABASE_URL && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
  const { SupabaseStore } = require('./src/supabase-store');
  store = new SupabaseStore();
} else {
  store = new Store();
}
const meta = new Meta(store);
const auth = new GoogleAuth(store);
const mm = new Matchmaking(store, gameData, meta);
const sessions = new Set();
const byUid = new Map(); // uid -> session (presence for friends/voice)
const social = new Social({
  sessions: () => sessions,
  sessionByUid: (uid) => byUid.get(uid) || null,
  store,
  matchmaking: mm,
});
// Team Update: Team-Code parties + the slide-over social lobby.
const teams = new Teams({
  store,
  matchmaking: mm,
  sessionByUid: (uid) => byUid.get(uid) || null,
});
const socialLobby = new SocialLobby({
  store,
  matchmaking: mm,
  sessionByUid: (uid) => byUid.get(uid) || null,
});
mm.teamHooks = {
  onMatchStart: (team) => teams.onMatchStart(team),
  onMatchEnd: (team) => teams.onMatchEnd(team),
};
mm.socialLobby = socialLobby;

function onlineCount() { return sessions.size; }

function broadcastPresence() {
  const msg = { t: 'online_count', online: onlineCount() };
  for (const s of sessions) s.send(msg);
}

// ------------------------------------------------------------------ HTTP
const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health' || url.pathname === '/') {
    const c = mm.counts();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, name: 'Hero Auction Clash Server', version: '0.5',
      online: onlineCount(), ...c, persistence: store.mode,
      googleAuth: auth.configured() ? 'configured' : 'not-configured',
      teams: teams.count(), social: socialLobby.counts(),
    }));
    return;
  }
  if (url.pathname === '/auth/google' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(auth.pageHtml());
    return;
  }
  if (url.pathname === '/auth/code' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 65536) req.destroy();
    });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const out = await auth.createCode(parsed.idToken);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message || 'token invalid' }));
      }
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

// -------------------------------------------------------------------- WS
const wss = new WebSocketServer({ server: httpServer });

class Session {
  constructor(ws) {
    this.ws = ws;
    this.account = null;
    this.queueMode = null;
    this.room = null;
    this.match = null;
    this.team = null; // Team Update: party (src/teams.js) or null
    this.partyTeam = null; // set while queued as part of a party
    this.socialInstance = null; // Team Update: social lobby instance
    this.spectating = null; // Phase 4: Match being watched, or null
    this.invalid = 0;
    this.helloTimer = setTimeout(() => {
      if (!this.account) { try { ws.close(4001, 'hello timeout'); } catch (e) {} }
    }, 10000);
  }
  isConnected() { return this.ws.readyState === 1; }
  send(obj) {
    if (this.isConnected()) {
      try { this.ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
    }
  }
  sendBinary(buf) {
    if (this.isConnected()) {
      try { this.ws.send(buf); } catch (e) { /* ignore */ }
    }
  }
  badCall() {
    this.invalid += 1;
    if (this.invalid > 50) {
      try { this.ws.close(4003, 'too many invalid calls'); } catch (e) {}
    }
  }
}

wss.on('connection', (ws) => {
  const session = new Session(ws);
  ws.on('message', async (raw, isBinary) => {
    if (isBinary) {
      // Push-to-talk voice frame (Phase 3): relayed to teammates only.
      if (session.account) social.handleVoice(session, raw);
      return;
    }
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { session.badCall(); return; }
    if (!msg || typeof msg.t !== 'string') { session.badCall(); return; }
    try {
      await route(session, msg);
    } catch (e) {
      console.error('[server] route error', e);
      session.send({ t: 'error', message: 'Server error' });
    }
  });
  ws.on('close', () => {
    clearTimeout(session.helloTimer);
    if (session.account) {
      sessions.delete(session);
      byUid.delete(session.account.uid);
      socialLobby.onDisconnect(session);
      teams.onDisconnect(session); // also cleans the party queue entry
      social.onDisconnect(session);
      meta.onDisconnect(session);
      mm.stopSpectate(session, true);
      mm.leaveQueue(session, true);
      if (session.match) session.match.handleLeave(session.account.uid);
      mm.leaveRoom(session, true);
      broadcastPresence();
    }
  });
  ws.on('error', () => {});
});

async function route(session, msg) {
  // ---- handshake
  if (msg.t === 'hello') {
    if (session.account) { session.badCall(); return; }
    const deviceId = String(msg.deviceId || '').slice(0, 128);
    if (!deviceId) { session.badCall(); return; }
    let acc = await store.getByDevice(deviceId);
    if (!acc) {
      acc = await accounts.createGuestAccount(store, deviceId);
    }
    if (typeof msg.name === 'string' && msg.name.trim()) {
      acc.name = cleanName(msg.name);
      await store.save(acc);
    }
    session.account = acc;
    clearTimeout(session.helloTimer);
    sessions.add(session);
    byUid.set(acc.uid, session);
    session.send({
      t: 'welcome', profile: accounts.publicProfile(acc), online: onlineCount(),
    });
    meta.pushState(session); // Phase 4: shop/quests/spin state up front
    social.onConnect(session);
    broadcastPresence();
    return;
  }
  if (!session.account) { session.badCall(); return; }

  switch (msg.t) {
    case 'set_name': {
      const name = cleanName(msg.name);
      if (!name) { session.badCall(); return; }
      session.account.name = name;
      await store.save(session.account);
      session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
      return;
    }
    case 'queue':
      mm.joinQueue(session, String(msg.mode || ''));
      return;
    case 'queue_cancel':
      // A party's queue is leader-controlled: route it to Teams.
      if (session.team && session.team.state === 'queued') teams.cancelQueue(session);
      else mm.leaveQueue(session);
      return;

    // ------------------------------------------------- Team Update: party
    case 'team_create':
      teams.create(session, String(msg.mode || ''));
      return;
    case 'team_join':
      teams.join(session, msg.code);
      return;
    case 'team_leave':
      teams.leave(session);
      return;
    case 'team_ready':
      teams.setReady(session, msg.ready !== false);
      return;
    case 'team_start':
      teams.start(session);
      return;
    case 'team_invite':
      teams.invite(session, msg.uid);
      return;
    case 'team_invite_accept':
      teams.inviteAccept(session, msg.code);
      return;
    case 'team_invite_decline':
      teams.inviteDecline(session, msg.code);
      return;

    // ------------------------------------------- Team Update: social lobby
    case 'social_enter':
      socialLobby.enter(session);
      return;
    case 'social_leave':
      socialLobby.leave(session);
      return;
    case 'social_sit':
      socialLobby.sit(session, msg.seat);
      return;
    case 'social_stand':
      socialLobby.stand(session);
      return;
    case 'social_table_start':
      socialLobby.tableStart(session);
      return;
    case 'recent_players':
      await socialLobby.sendRecent(session);
      return;
    case 'room_create':
      mm.createRoom(session, String(msg.mode || 'solo'));
      return;
    case 'room_join':
      mm.joinRoom(session, msg.code);
      return;
    case 'room_leave':
      mm.leaveRoom(session);
      return;
    case 'room_start':
      mm.startRoom(session);
      return;
    case 'action': {
      // Spectators are read-only: session.match is null for them, so a
      // spectator action lands here as an invalid call (state untouched).
      const m = session.match;
      if (!m) { session.badCall(); return; }
      const ok = m.handleAction(session.account.uid, String(msg.action || ''));
      if (!ok) session.badCall();
      return;
    }
    case 'ready': {
      const m = session.match;
      if (!m) { session.badCall(); return; }
      m.handleReady(session.account.uid, msg.ready !== false);
      return;
    }
    case 'leave_match': {
      const m = session.match;
      if (!m) { session.badCall(); return; }
      m.handleLeave(session.account.uid);
      session.match = null;
      session.send({ t: 'match_closed', reason: 'left' });
      return;
    }
    case 'chat':
      social.handleChat(session, msg);
      return;
    case 'friend_add':
      await social.handleFriendAdd(session, msg);
      return;
    case 'friend_list':
      await social.sendFriendsList(session);
      return;
    case 'friend_invite':
      await social.handleFriendInvite(session, msg);
      return;
    case 'friend_invite_accept':
      social.handleFriendInviteAccept(session, msg);
      return;
    case 'friend_invite_decline':
      social.handleFriendInviteDecline(session, msg);
      return;

    // ------------------------------------------------------ Phase 4 meta
    case 'meta_state':
      meta.pushState(session);
      return;
    case 'spin': {
      const out = meta.trySpin(session);
      if (out.ok) {
        session.send({
          t: 'spin_result', coins: out.coins, segmentIndex: out.segmentIndex,
          nextSpinAt: out.nextSpinAt,
        });
        meta.pushState(session);
      } else {
        session.send({ t: 'spin_error', message: out.msg, nextSpinAt: out.nextSpinAt || 0 });
      }
      return;
    }
    case 'spin_done':
      meta.spinDone(session);
      return;
    case 'shop_buy': {
      const out = meta.buy(session.account, String(msg.itemId || ''));
      if (out.ok) await store.save(session.account);
      session.send({ t: 'shop_result', action: 'buy', ok: out.ok, message: out.msg });
      if (out.ok) {
        session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
        meta.pushState(session);
      }
      return;
    }
    case 'shop_equip': {
      const out = meta.equip(session.account, String(msg.itemId || ''));
      if (out.ok) await store.save(session.account);
      session.send({ t: 'shop_result', action: 'equip', ok: out.ok, message: out.msg });
      if (out.ok) {
        session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
        meta.pushState(session);
      }
      return;
    }
    case 'shop_unequip': {
      const out = meta.unequip(session.account);
      await store.save(session.account);
      session.send({ t: 'shop_result', action: 'unequip', ok: out.ok, message: out.msg });
      session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
      meta.pushState(session);
      return;
    }
    case 'quest_claim': {
      const out = meta.claimQuest(session.account, String(msg.questId || ''));
      if (out.ok) await store.save(session.account);
      session.send({ t: 'claim_result', kind: 'quest', ok: out.ok, message: out.msg });
      if (out.ok) {
        session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
        meta.pushState(session);
      }
      return;
    }
    case 'achievement_claim': {
      const out = meta.claimAchievement(session.account, String(msg.achievementId || ''));
      if (out.ok) await store.save(session.account);
      session.send({ t: 'claim_result', kind: 'achievement', ok: out.ok, message: out.msg });
      if (out.ok) {
        session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
        meta.pushState(session);
      }
      return;
    }
    case 'leaderboard': {
      const boards = await store.leaderboard(10);
      session.send({ t: 'leaderboard', wins: boards.wins, coins: boards.coins });
      return;
    }
    case 'impossible_cleared': {
      // Offline Impossible win (client-run by design; the offline
      // economy is local). Grants ONLY the Slayer unlock flag -- the
      // 1000-coin achievement reward still goes through the normal
      // claim path, and the flag alone buys nothing.
      const toasts = meta.markImpossibleCleared(session.account);
      if (toasts.length) {
        await store.save(session.account);
        for (const text of toasts) session.send({ t: 'toast', text });
        meta.pushState(session);
      }
      return;
    }
    case 'link_google': {
      const out = await auth.link(session, msg.code);
      session.send({ t: 'link_result', ok: out.ok, message: out.msg });
      if (out.ok) {
        session.send({ t: 'profile', profile: accounts.publicProfile(session.account) });
      }
      return;
    }
    case 'matches_list':
      session.send({ t: 'matches_list', matches: mm.listPublicMatches() });
      return;
    case 'spectate':
      mm.spectate(session, String(msg.matchId || ''));
      return;
    case 'spectate_stop':
      mm.stopSpectate(session);
      return;

    case 'ping':
      session.send({ t: 'pong' });
      return;
    default:
      session.badCall();
  }
}

function cleanName(name) {
  const n = String(name || '').trim().slice(0, 20);
  return n.length >= 2 ? n : '';
}

// -------------------------------------------------------------- watchdog
setInterval(() => {
  mm.watchdog();
  teams.sweep(Date.now()); // dissolve teams idle 30 min in the lobby state
}, 5000);

store.init().then(() => {
  httpServer.listen(PORT, () => {
    console.log(`[server] Hero Auction Clash listening on :${PORT} (ws + http)`);
  });
}).catch((e) => {
  console.error('[server] store init failed:', e.message);
  process.exit(1);
});
