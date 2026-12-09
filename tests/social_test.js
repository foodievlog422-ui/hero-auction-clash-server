'use strict';
/**
 * Protocol-level test for the Phase 3 social layer (chat + voice + friends).
 * Spawns the real server (HAC_FAST=1, temp JSON store) and drives fake
 * WebSocket clients:
 *   S1 lobby chat reaches everyone; history replayed to a late joiner.
 *   S2 over-length message dropped; rate limit (5 / 5 s) drops the rest.
 *   S3 room chat reaches room members only.
 *   S4 duo match: team chat reaches the teammate ONLY (not opponents,
 *      not the lobby bystander).
 *   S5 voice frames: teammate receives byte-identical payload with the
 *      sender uid header; opponents/lobby get nothing; oversized frame
 *      dropped; lobby (no match) voice dropped; after the match ends,
 *      voice + team chat are dead.
 *   S6 friends: add by UID (+ online status), bad UID / self-add errors,
 *      one-directional list, invite -> decline notifies, invite ->
 *      accept lands both in the same room.
 * Exit code 0 = all assertions passed.
 */
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18092;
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
const DB = path.join(os.tmpdir(), `hac-social-db-${process.pid}.json`);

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
    this.log = [];     // JSON messages
    this.binLog = [];  // binary Buffers
    this.waiters = [];
    this.uid = null;
    this.profile = null;
  }
  connect(deviceId) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(URL, EXTERNAL ? wsOptions() : {});
      this.ws.on('open', () => { this.send({ t: 'hello', deviceId }); resolve(); });
      this.ws.on('message', (data, isBinary) => {
        if (isBinary) { this.binLog.push(Buffer.from(data)); return; }
        const msg = JSON.parse(data.toString());
        this.log.push(msg);
        if (msg.t === 'welcome') { this.uid = msg.profile.uid; this.profile = msg.profile; }
        if (msg.t === 'profile') this.profile = msg.profile;
        this.waiters = this.waiters.filter((w) => !w(msg));
      });
      this.ws.on('error', reject);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  sendBin(buf) { this.ws.send(buf); }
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
  /** Assert no JSON message matching pred arrives within ms (from now). */
  async expectNone(pred, ms, label) {
    const from = this.log.length;
    await sleep(ms);
    const hit = this.log.slice(from).find(pred);
    assert(!hit, label + (hit ? ` (got ${JSON.stringify(hit).slice(0, 120)})` : ''));
  }
  /** Assert no binary frame arrives within ms (from now). */
  async expectNoBin(ms, label) {
    const from = this.binLog.length;
    await sleep(ms);
    assert(this.binLog.length === from, label + (this.binLog.length > from ? ` (got ${this.binLog.length - from})` : ''));
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  const server = EXTERNAL ? null : spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (server) server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  try {
    let up = false;
    for (let i = 0; i < (EXTERNAL ? 300 : 50) && !up; i++) {
      try { const h = await health(); up = h.ok; } catch (e) { await sleep(200); }
    }
    assert(up, 'server health endpoint up');

    // ------------------------------------------------------------ connect
    const mk = async (name) => {
      const c = new Client(name);
      await c.connect('social-' + name);
      await c.waitFor((m) => m.t === 'welcome', 5000, 'welcome ' + name);
      return c;
    };
    const w = await mk('w'); const x = await mk('x'); const y = await mk('y');
    const z = await mk('z'); const L = await mk('L');
    assert([w, x, y, z, L].every((c) => /^HAC-/.test(c.uid)), 'all clients have uids');

    // ------------------------------------------------------- S1 lobby chat
    console.log('S1: lobby chat + history');
    w.send({ t: 'chat', channel: 'lobby', text: 'hello lobby' });
    for (const c of [w, x, y, z, L]) {
      const m = await c.waitFor((mm) => mm.t === 'chat' && mm.text === 'hello lobby', 5000, 'lobby chat ' + c.name);
      assert(m.channel === 'lobby' && m.from.uid === w.uid && m.from.name === w.profile.name,
        `lobby chat well-formed at ${c.name}`);
    }
    const L2 = await mk('L2');
    const hist = await L2.waitFor((m) => m.t === 'chat_history', 5000, 'chat history');
    assert(hist.messages.some((m) => m.text === 'hello lobby' && m.from.uid === w.uid),
      'late joiner got lobby history with the earlier message');
    assert(hist.messages.length <= 30, `history capped at 30 (got ${hist.messages.length})`);

    // ------------------------------------------- S2 validation + rate limit
    console.log('S2: length validation + rate limit');
    const big = 'a'.repeat(201);
    w.send({ t: 'chat', channel: 'lobby', text: big });
    await L.expectNone((m) => m.t === 'chat' && m.text === big, 500, 'over-length (201) message not relayed');
    const errLen = await w.waitFor((m) => m.t === 'error' && /200/.test(m.message || ''), 5000, 'length error');
    assert(!!errLen, 'sender got the length error');
    // Fresh sender L2 fires 8 rapid lobby messages: exactly 5 may pass.
    for (let i = 0; i < 8; i++) L2.send({ t: 'chat', channel: 'lobby', text: 'rl' + i });
    await sleep(700);
    const got = L.log.filter((m) => m.t === 'chat' && /^rl\d$/.test(m.text || ''));
    assert(got.length === 5, `rate limit: exactly 5 of 8 relayed (got ${got.length})`);
    const errRate = L2.log.find((m) => m.t === 'error' && /rate limit/i.test(m.message || ''));
    assert(!!errRate, 'rate-limited sender got a notice');

    // --------------------------------------------------------- S3 room chat
    console.log('S3: room chat');
    L.send({ t: 'room_create', mode: 'solo' });
    const rs = await L.waitFor((m) => m.t === 'room_state' && m.inRoom, 5000, 'room created');
    L2.send({ t: 'room_join', code: rs.code });
    await L2.waitFor((m) => m.t === 'room_state' && m.members && m.members.length === 2, 5000, 'room joined');
    L.send({ t: 'chat', channel: 'room', text: 'room secret' });
    const rc = await L2.waitFor((m) => m.t === 'chat' && m.text === 'room secret', 5000, 'room chat at member');
    assert(rc.channel === 'room', 'room chat channel tagged room');
    await w.expectNone((m) => m.t === 'chat' && m.text === 'room secret', 400, 'room chat did NOT leak to non-member');
    L.send({ t: 'room_leave' }); L2.send({ t: 'room_leave' });
    await sleep(200);

    // ------------------------------------------- S4 match: team chat + voice
    console.log('S4: duo match — team chat isolation');
    const order = [w, x, y, z];
    for (let i = 0; i < 4; i++) {
      order[i].send({ t: 'queue', mode: 'duo' });
      if (i < 3) await order[i].waitFor((m) => m.t === 'queue_state' && m.found === i + 1, 5000, 'queue found ' + (i + 1));
    }
    const starts = await Promise.all(order.map((c) => c.waitFor((m) => m.t === 'match_start', 8000, 'match_start')));
    const teams = starts[0].teams;
    const teamOf = (uid) => (teams.A.some((p) => p.uid === uid) ? 'A' : 'B');
    assert(teamOf(w.uid) === 'A' && teamOf(y.uid) === 'A' && teamOf(x.uid) === 'B' && teamOf(z.uid) === 'B',
      `alternating teams as expected (A=${teams.A.map((p) => p.uid).join(',')})`);
    w.send({ t: 'chat', channel: 'team', text: 'team plan' });
    const tc = await y.waitFor((m) => m.t === 'chat' && m.text === 'team plan', 5000, 'team chat at teammate');
    assert(tc.channel === 'team' && tc.from.uid === w.uid, 'team chat well-formed at teammate');
    await x.expectNone((m) => m.t === 'chat' && m.text === 'team plan', 400, 'team chat did NOT reach opponent x');
    await z.expectNone((m) => m.t === 'chat' && m.text === 'team plan', 300, 'team chat did NOT reach opponent z');
    await L.expectNone((m) => m.t === 'chat' && m.text === 'team plan', 300, 'team chat did NOT reach lobby bystander');

    console.log('S5: voice relay isolation');
    const payload = Buffer.alloc(440);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const frame = Buffer.concat([Buffer.from([0x56]), payload]);
    w.sendBin(frame);
    // wait until y has a binary frame
    for (let i = 0; i < 50 && y.binLog.length === 0; i++) await sleep(100);
    assert(y.binLog.length === 1, `teammate received exactly 1 voice frame (got ${y.binLog.length})`);
    if (y.binLog.length) {
      const got = y.binLog[0];
      assert(got[0] === 0x56, 'voice frame magic byte');
      const uidLen = got[1];
      assert(got.subarray(2, 2 + uidLen).toString() === w.uid, 'voice frame carries sender uid');
      assert(got.subarray(2 + uidLen).equals(payload), 'voice payload byte-identical');
    }
    await x.expectNoBin(300, 'opponent x got NO voice');
    await z.expectNoBin(300, 'opponent z got NO voice');
    await L.expectNoBin(300, 'lobby bystander got NO voice');
    // bidirectional: y -> w
    y.sendBin(frame);
    for (let i = 0; i < 50 && w.binLog.length === 0; i++) await sleep(100);
    assert(w.binLog.length === 1, 'voice works teammate -> teammate both ways');
    // oversized frame dropped
    const bigFrame = Buffer.concat([Buffer.from([0x56]), Buffer.alloc(9000, 7)]);
    const yBinsBefore = y.binLog.length;
    w.sendBin(bigFrame);
    await sleep(500);
    assert(y.binLog.length === yBinsBefore, 'oversized (9000 B) voice frame dropped');
    // lobby client has no match -> voice dropped
    L.sendBin(frame);
    await w.expectNoBin(300, 'no-match voice from lobby client reached nobody (w)');
    await y.expectNoBin(300, 'no-match voice from lobby client reached nobody (y)');

    // End the match: everyone leaves; teardown must kill team channels.
    for (const c of order) c.send({ t: 'leave_match' });
    let h = await health();
    for (let i = 0; i < 60 && h.matches !== 0; i++) { await sleep(500); h = await health(); }
    assert(h.matches === 0, `match torn down (matches=${h.matches})`);
    const yBinsAfter = y.binLog.length;
    w.sendBin(frame);
    await sleep(500);
    assert(y.binLog.length === yBinsAfter, 'voice after match end is dropped');
    w.send({ t: 'chat', channel: 'team', text: 'still team?' });
    const errTeam = await w.waitFor((m) => m.t === 'error' && /Team chat/.test(m.message || ''), 5000, 'team chat dead error');
    assert(!!errTeam, 'team chat after match end rejected');

    // ------------------------------------------------------------ S6 friends
    console.log('S6: friends add / invite / accept / decline');
    L.send({ t: 'friend_add', uid: L2.uid });
    const fl = await L.waitFor(
      (m) => m.t === 'friends' && (m.friends || []).some((f) => f.uid === L2.uid),
      5000, 'friends list after add');
    const entry = (fl.friends || []).find((f) => f.uid === L2.uid);
    assert(!!entry && entry.online === true, 'friend added with online=true');
    L.send({ t: 'friend_add', uid: 'HAC-ZZZZZZ' });
    const eBad = await L.waitFor((m) => m.t === 'error' && /nahi mila/.test(m.message || ''), 5000, 'bad uid error');
    assert(!!eBad, 'adding a nonexistent UID errors');
    L.send({ t: 'friend_add', uid: L.uid });
    const eSelf = await L.waitFor((m) => m.t === 'error' && /Apna UID/.test(m.message || ''), 5000, 'self add error');
    assert(!!eSelf, 'adding yourself errors');
    L2.send({ t: 'friend_list' });
    const fl2 = await L2.waitFor((m) => m.t === 'friends', 5000, 'L2 friends list');
    assert(!(fl2.friends || []).some((f) => f.uid === L.uid), 'friend list is one-directional (L2 does not have L)');
    // invite -> decline
    L.send({ t: 'friend_invite', uid: L2.uid });
    const inv = await L2.waitFor((m) => m.t === 'friend_invite' && m.fromUid === L.uid, 5000, 'invite received');
    assert(/^[A-Z2-9]{5}$/.test(inv.code), 'invite carries a room code: ' + inv.code);
    L2.send({ t: 'friend_invite_decline', code: inv.code });
    const dec = await L.waitFor((m) => m.t === 'friend_invite_declined' && m.byUid === L2.uid, 5000, 'decline notice');
    assert(!!dec, 'inviter notified of decline');
    // invite -> accept (inviter still sits in the room from the first invite)
    const invBefore = L2.log.filter((m) => m.t === 'friend_invite').length;
    L.send({ t: 'friend_invite', uid: L2.uid });
    let inv2 = null;
    for (let i = 0; i < 50 && !inv2; i++) {
      await sleep(100);
      const invs = L2.log.filter((m) => m.t === 'friend_invite');
      if (invs.length > invBefore) inv2 = invs[invs.length - 1];
    }
    assert(!!inv2, 'second invite received');
    const markA = L.log.length; const markB = L2.log.length;
    L2.send({ t: 'friend_invite_accept', code: inv2.code });
    // Only room_state messages received AFTER the accept count (older logs
    // hold a previous room's states with a different code).
    const freshRoom = async (client, mark) => {
      for (let i = 0; i < 50; i++) {
        const hit = client.log.slice(mark).find(
          (m) => m.t === 'room_state' && m.inRoom && m.code === inv2.code && m.members && m.members.length === 2);
        if (hit) return hit;
        await sleep(100);
      }
      return null;
    };
    const rsA = await freshRoom(L, markA);
    const rsB = await freshRoom(L2, markB);
    assert(!!rsA && !!rsB, 'both landed in the same room after accept');
    L.send({ t: 'room_leave' }); L2.send({ t: 'room_leave' });

    for (const c of [w, x, y, z, L, L2]) c.close();
  } finally {
    if (server) server.kill('SIGTERM');
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nALL SOCIAL TESTS PASSED' : `\n${failures} ASSERTION(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('HARNESS ERROR:', e.message); process.exit(2); });
