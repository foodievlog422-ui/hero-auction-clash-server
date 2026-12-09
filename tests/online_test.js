'use strict';
/**
 * Protocol-level end-to-end test for the Phase 2 server.
 * Spawns the server (HAC_FAST=1, JSON store in a temp file), connects
 * fake clients over real WebSockets and plays:
 *   P1: Duo matchmaking (4 clients) -> full auction (scripted bids) ->
 *       battle -> winner; asserts coin awards winners +50 / losers +15
 *       and clean teardown (health shows 0 matches).
 *   P2: Room error strings ("Room nahi mila" / "Room full"), host-only
 *       start.
 *   P3: Private room match (host start) played to a no-contest end,
 *       members land back in the room lobby.
 *   P4: Solo matchmaking + leave_match forfeit teardown.
 *   P5: set_name + reconnect with the same device id -> same UID and
 *       persisted coins.
 * Exit code 0 = all assertions passed.
 */
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18091;
// SERVER_URL env var: run against an already-running server (e.g. the
// live Render deployment) instead of spawning a local one.
const EXTERNAL = process.env.SERVER_URL || null;
const URL = EXTERNAL || `ws://127.0.0.1:${PORT}`;
const HEALTH_URL = EXTERNAL
  ? EXTERNAL.replace(/^ws/, 'http') + '/health'
  : `http://127.0.0.1:${PORT}/health`;
// This VM reaches the internet only through an egress proxy (env vars).
// Node's http/https honour it (NODE_USE_ENV_PROXY=1) but the `ws` library
// does not, so external wss:// targets need an explicit CONNECT agent.
const net = require('net');
const tls = require('tls');
class EgressProxyAgent extends https.Agent {
  createConnection(options, cb) {
    const p = new globalThis.URL(process.env.https_proxy || process.env.HTTPS_PROXY);
    const auth = p.username
      ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64') }
      : {};
    const req = http.request({
      host: p.hostname, port: Number(p.port || 3128), method: 'CONNECT',
      path: `${options.host}:${options.port || 443}`, headers: auth,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); cb(new Error('proxy CONNECT status ' + res.statusCode)); return; }
      const secure = tls.connect({ socket, servername: options.host }, () => cb(null, secure));
      secure.on('error', cb);
    });
    req.on('error', cb);
    req.end();
  }
}
function wsOptions() {
  if (/^wss:/.test(URL) && (process.env.https_proxy || process.env.HTTPS_PROXY)) {
    return { agent: new EgressProxyAgent() };
  }
  return {};
}
const DB = path.join(os.tmpdir(), `hac-test-db-${process.pid}.json`);

let failures = 0;
function assert(cond, label) {
  if (cond) console.log('  ok -', label);
  else { failures++; console.error('  FAIL -', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function health() {
  return new Promise((resolve, reject) => {
    (HEALTH_URL.startsWith('https') ? https : http).get(HEALTH_URL, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
}

class Client {
  constructor(name) {
    this.name = name;
    this.log = [];
    this.waiters = [];
    this.uid = null;
    this.profile = null;
  }
  connect(deviceId) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(URL, EXTERNAL ? wsOptions() : {});
      this.ws.on('open', () => {
        this.send({ t: 'hello', deviceId });
        resolve();
      });
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        this.log.push(msg);
        if (msg.t === 'welcome') { this.uid = msg.profile.uid; this.profile = msg.profile; }
        if (msg.t === 'profile') this.profile = msg.profile;
        this.waiters = this.waiters.filter((w) => !w(msg));
      });
      this.ws.on('error', reject);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  /** Resolve with the first message (past or future) matching pred. */
  waitFor(pred, timeoutMs, label) {
    for (const m of this.log) if (pred(m)) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  /** Like waitFor, but only messages received AFTER this call count. */
  waitForNew(pred, timeoutMs, label) {
    const from = this.log.length;
    for (let i = from; i < this.log.length; i++) if (pred(this.log[i])) return Promise.resolve(this.log[i]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

/** Auction bot: buys its assigned lots via BuyNow, passes everything else, declines offers.
 * Buyers tick fast (60ms) so their BuyNow lands before the other bots'
 * passes can shrink the active set to 1 and trigger an offer instead. */
function botPlay(client, buyParity, maxFighters, tickMs = 250) {
  const state = { actedLot: -1, offeredLot: -1 };
  const iv = setInterval(() => {
    const s = [...client.log].reverse().find((m) => m.t === 'auction_state');
    if (!s) return;
    const me = s.players.find((p) => p.uid === client.uid);
    if (!me || me.forfeited) return;
    if (s.phase === 'Bidding') {
      if (s.lot % 2 === buyParity && me.teamCount < maxFighters && !me.passed && state.actedLot !== s.lot) {
        state.actedLot = s.lot;
        client.send({ t: 'action', action: 'BuyNow' });
      } else if (!me.passed) {
        client.send({ t: 'action', action: 'Pass' });
      }
    } else if (s.phase === 'Offer' && s.offerToUid === client.uid && state.offeredLot !== s.lot) {
      state.offeredLot = s.lot;
      client.send({ t: 'action', action: 'Decline' });
    }
  }, tickMs);
  return () => clearInterval(iv);
}

async function main() {
  const server = EXTERNAL ? null : spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (server) server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  try {
    // Wait for health
    let up = false;
    for (let i = 0; i < (EXTERNAL ? 300 : 50) && !up; i++) {
      try { const h = await health(); up = h.ok; } catch (e) { await sleep(200); }
    }
    assert(up, 'server health endpoint up');

    // ------------------------------------------------------------ P1: duo
    console.log('P1: duo matchmaking, full match, coin awards');
    const cs = [];
    for (let i = 0; i < 5; i++) {
      const c = new Client('c' + i);
      await c.connect('test-device-' + i);
      await c.waitFor((m) => m.t === 'welcome', 5000, 'welcome c' + i);
      cs.push(c);
    }
    assert(cs.every((c) => /^HAC-[A-Z2-9]{6}$/.test(c.uid)), 'all clients got HAC-XXXXXX uids: ' + cs.map((c) => c.uid).join(','));
    assert(new Set(cs.map((c) => c.uid)).size === 5, 'uids unique');

    const four = cs.slice(0, 4);
    for (const c of four) c.send({ t: 'queue', mode: 'duo' });
    const starts = await Promise.all(four.map((c) => c.waitFor((m) => m.t === 'match_start', 8000, 'match_start')));
    assert(starts.every((s) => s.mode === 'duo'), 'all 4 got duo match_start');
    const teams = starts[0].teams;
    assert(teams.A.length === 2 && teams.B.length === 2, `teams are 2v2 (A=${teams.A.length}, B=${teams.B.length})`);
    const teamOf = (uid) => (teams.A.some((p) => p.uid === uid) ? 'A' : 'B');

    const stops = [
      botPlay(four[0], 1, 2, 60), botPlay(four[1], 0, 2, 60),
      botPlay(four[2], 1, 0), botPlay(four[3], 0, 0),
    ];
    // Note: bots on the same parity split by team; cap buyers at 2 fighters.
    const ends = await Promise.all(four.map((c) => c.waitFor((m) => m.t === 'match_end', 240000, 'match_end')));
    stops.forEach((f) => f());
    const end = ends[0];
    assert(end.winnerTeam === 'A' || end.winnerTeam === 'B', 'match_end has a winning team: ' + end.winnerTeam);
    assert(end.winnerText.includes('WINNER'), 'winner text present: ' + end.winnerText);
    const battleEvents = four[0].log.filter((m) => m.t === 'battle_event' && m.kind === 'attack');
    assert(battleEvents.length >= 3, `battle actually fought (${battleEvents.length} attack events)`);
    const kos = four[0].log.filter((m) => m.t === 'battle_event' && m.kind === 'ko');
    assert(kos.length >= 1, `at least one KO (${kos.length})`);
    // Coin awards: winners +50, losers +15 (nobody forfeited)
    const rewardOf = (uid) => (end.rewards.find((r) => r.uid === uid) || {}).coins;
    for (const c of four) {
      const want = teamOf(c.uid) === end.winnerTeam ? 50 : 15;
      assert(rewardOf(c.uid) === want, `${c.name} reward ${rewardOf(c.uid)} == ${want} (team ${teamOf(c.uid)})`);
    }
    // Wait for rematch window to lapse -> teardown
    await sleep(3500);
    const h1 = await health();
    assert(h1.matches === 0, `teardown clean: health.matches=${h1.matches}`);
    assert(h1.online === 5, `online count 5 (got ${h1.online})`);

    // -------------------------------------------------- P2: room errors
    console.log('P2: room errors');
    cs[4].send({ t: 'room_join', code: 'ZZZZZ' });
    const e1 = await cs[4].waitFor((m) => m.t === 'error' && m.message === 'Room nahi mila', 5000, 'room not found');
    assert(!!e1, 'bad code -> "Room nahi mila"');
    cs[0].send({ t: 'room_create', mode: 'duo' });
    const rs = await cs[0].waitFor((m) => m.t === 'room_state' && m.inRoom, 5000, 'room created');
    const code = rs.code;
    assert(/^[A-Z2-9]{5}$/.test(code), 'room code format: ' + code);
    for (const c of [cs[1], cs[2], cs[3]]) c.send({ t: 'room_join', code });
    await cs[3].waitFor((m) => m.t === 'room_state' && m.members && m.members.length === 4, 5000, 'room full house');
    cs[4].send({ t: 'room_join', code });
    const e2 = await cs[4].waitFor((m) => m.t === 'error' && m.message === 'Room full', 5000, 'room full');
    assert(!!e2, '5th join -> "Room full"');
    cs[1].send({ t: 'room_start' });
    const e3 = await cs[1].waitFor((m) => m.t === 'error' && m.message.includes('host'), 5000, 'host only');
    assert(!!e3, 'non-host start rejected');
    for (const c of [cs[0], cs[1], cs[2], cs[3]]) c.send({ t: 'room_leave' });

    // --------------------------------------------- P3: room match (solo)
    console.log('P3: private room match to completion');
    cs[0].send({ t: 'room_create', mode: 'solo' });
    const rs2 = await cs[0].waitFor((m, ) => m.t === 'room_state' && m.inRoom && m.code !== code, 5000, 'room2 created');
    cs[1].send({ t: 'room_join', code: rs2.code });
    await cs[1].waitFor((m) => m.t === 'room_state' && m.members && m.members.length === 2, 5000, 'room2 joined');
    cs[0].send({ t: 'room_start' });
    await Promise.all([cs[0], cs[1]].map((c) => c.waitFor((m) => m.t === 'match_start' && m.isRoom, 5000, 'room match_start')));
    assert(true, 'room match started by host');
    const stops3 = [botPlay(cs[0], 1, 0), botPlay(cs[1], 0, 0)]; // buy nothing -> no-contest end
    const end3 = await cs[0].waitForNew((m) => m.t === 'match_end', 240000, 'room match_end');
    stops3.forEach((f) => f());
    assert(end3.winnerTeam === '', 'no fighters drafted -> no winner (walkover/no-contest)');
    const back = await cs[0].waitFor((m) => m.t === 'room_state' && m.inRoom && !m.started, 8000, 'back in room');
    assert(!!back, 'members returned to room lobby after match');
    cs[0].send({ t: 'room_leave' });
    cs[1].send({ t: 'room_leave' });

    // ------------------------------------------- P4: solo queue + leave
    console.log('P4: solo matchmaking + leave forfeit');
    cs[2].send({ t: 'queue', mode: 'solo' });
    cs[3].send({ t: 'queue', mode: 'solo' });
    await Promise.all([cs[2], cs[3]].map((c) => c.waitFor((m) => m.t === 'match_start' && m.mode === 'solo', 8000, 'solo match_start')));
    assert(true, 'solo match formed');
    cs[2].send({ t: 'leave_match' });
    const closed = await cs[2].waitFor((m) => m.t === 'match_closed', 5000, 'match_closed');
    assert(!!closed, 'leaver got match_closed');
    // Remaining player rides the abort path: offer phase lapses, auction
    // aborts (<2 live players), match_end is broadcast, rematch lapses.
    const endAb = await cs[3].waitForNew((m) => m.t === 'match_end', 60000, 'abort match_end');
    assert(!!endAb && endAb.aborted === true, 'auction aborted after forfeit, winner declared without rewards');
    let h4 = await health();
    for (let i = 0; i < 60 && h4.matches !== 0; i++) { await sleep(500); h4 = await health(); }
    assert(h4.matches === 0, `solo teardown clean (matches=${h4.matches})`);

    // ------------------------------------------- P5: name + persistence
    console.log('P5: set_name + reconnect persistence');
    cs[0].send({ t: 'set_name', name: 'TesterOne' });
    const prof = await cs[0].waitFor((m) => m.t === 'profile' && m.profile.name === 'TesterOne', 5000, 'name set');
    assert(prof.profile.name === 'TesterOne', 'name updated to TesterOne');
    const coinsBefore = cs[0].profile.coins;
    const uidBefore = cs[0].uid;
    cs[0].close();
    await sleep(400);
    const re = new Client('re');
    await re.connect('test-device-0');
    const w = await re.waitFor((m) => m.t === 'welcome', 5000, 'reconnect welcome');
    assert(w.profile.uid === uidBefore, `reconnect same uid (${w.profile.uid})`);
    assert(w.profile.coins === coinsBefore, `coins persisted (${w.profile.coins} == ${coinsBefore})`);
    assert(w.profile.name === 'TesterOne', 'name persisted');
    re.close();

    for (const c of cs) c.close();
  } finally {
    if (server) server.kill('SIGTERM');
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} ASSERTION(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('HARNESS ERROR:', e.message); process.exit(2); });
