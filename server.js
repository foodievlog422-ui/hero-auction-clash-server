'use strict';
/**
 * Hero Auction Clash — online game server (Phase 2).
 * One Node process: HTTP health/status + one WebSocket endpoint.
 * Authoritative: clients send only intentions (hello / set_name / queue /
 * room_* / action / ready / leave_match); the server validates and owns
 * every number. Invalid-call counter mirrors the Roblox SecurityService:
 * >50 invalid calls in a session -> connection dropped.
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

const PORT = parseInt(process.env.PORT || '8080', 10);
const gameData = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'game-data.json'), 'utf8'));

const store = new Store();
const mm = new Matchmaking(store, gameData);
const sessions = new Set();
const byUid = new Map(); // uid -> session (presence for friends/voice)
const social = new Social({
  sessions: () => sessions,
  sessionByUid: (uid) => byUid.get(uid) || null,
  store,
  matchmaking: mm,
});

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
      ok: true, name: 'Hero Auction Clash Server', version: '0.3',
      online: onlineCount(), ...c, persistence: store.mode,
    }));
  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  }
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
      social.onDisconnect(session);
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
      mm.leaveQueue(session);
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
setInterval(() => mm.watchdog(), 5000);

store.init().then(() => {
  httpServer.listen(PORT, () => {
    console.log(`[server] Hero Auction Clash listening on :${PORT} (ws + http)`);
  });
});
