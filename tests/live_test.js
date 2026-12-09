'use strict';
/**
 * LIVE end-to-end test against an already-running server (default: the
 * production Render deployment). Does NOT spawn a server and does NOT
 * use HAC_FAST pacing -- everything runs at real production speed, so
 * a full match takes minutes. Run:
 *   node tests/live_test.js
 *   SERVER_URL=wss://example.com node tests/live_test.js
 *
 *   L0 health endpoint answers ok.
 *   L1 guest login -> server issues HAC-XXXXXX uids, unique per client.
 *   L2 matchmaking queue join -> queue_state queued:true, then
 *      queue_cancel -> queue_state queued:false.
 *   L3 full Solo match between 2 harness clients (scripted BuyNow bots)
 *      played to match_end; rewards are winner +50 / loser +15 and the
 *      awards are really in the accounts afterwards (reconnect check).
 *   L4 Duo match: a team-chat message reaches the sender's teammate
 *      and does NOT reach either opponent.
 * Exit code 0 = all assertions passed.
 */
const http = require('http');
const https = require('https');
const WebSocket = require('ws');

const URL = process.env.SERVER_URL || 'wss://hero-auction-clash-server.onrender.com';
const HEALTH_URL = URL.replace(/^ws/, 'http') + '/health';
const RUN = Date.now().toString(36);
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
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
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
      this.ws = new WebSocket(URL, wsOptions());
      this.ws.on('open', () => { this.send({ t: 'hello', deviceId }); resolve(); });
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        this.log.push(msg);
        if (msg.t === 'welcome') { this.uid = msg.profile.uid; this.profile = msg.profile; }
        if (msg.t === 'profile') this.profile = msg.profile;
        this.waiters = this.waiters.filter((w) => !w(msg));
      });
      this.ws.on('error', reject);
      this.ws.on('close', (code, reason) => {
        this.closeInfo = { code, reason: String(reason || '') };
        console.log(`  [${this.name}] ws closed code=${code} ${this.closeInfo.reason}`);
      });
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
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
  close() { try { this.ws.close(); } catch (e) {} }
}

/** Auction bot (same strategy as online_test.js): BuyNow on its parity
 * lots while affordable, Pass everything else, Decline offers.
 * LIVE-PACING GUARD: at production speed the server broadcasts state on
 * a 500 ms tick, so a naive fast bot re-sends actions the server has
 * already applied -- and every rejected action counts toward the
 * server's >50-invalid-calls session drop. This bot therefore acts at
 * most once per lot per phase and only on a fresh auction_state. */
function botPlay(client, buyParity) {
  const state = { actedLot: -1, passedLot: -1, offeredLot: -1, seen: 0 };
  const iv = setInterval(() => {
    const states = client.log.filter((m) => m.t === 'auction_state');
    if (states.length === state.seen) return; // no fresh state -> no action
    state.seen = states.length;
    const s = states[states.length - 1];
    const me = s.players.find((p) => p.uid === client.uid);
    if (!me || me.forfeited) return;
    if (s.phase === 'Bidding') {
      if (s.lot % 2 === buyParity && !me.passed && state.actedLot !== s.lot) {
        state.actedLot = s.lot;
        client.send({ t: 'action', action: 'BuyNow' });
      } else if (!me.passed && state.passedLot !== s.lot) {
        state.passedLot = s.lot;
        client.send({ t: 'action', action: 'Pass' });
      }
    } else if (s.phase === 'Offer' && s.offerToUid === client.uid && state.offeredLot !== s.lot) {
      state.offeredLot = s.lot;
      client.send({ t: 'action', action: 'Decline' });
    }
  }, 200);
  return () => clearInterval(iv);
}

async function main() {
  console.log('LIVE TEST against', URL, '(run', RUN + ')');

  // ---------------------------------------------------------- L0 health
  console.log('L0: health');
  let h0 = null;
  for (let i = 0; i < 60 && !h0; i++) {
    try { const h = await health(); if (h.ok) h0 = h; } catch (e) { await sleep(2000); }
  }
  assert(!!h0, `health ok (version=${h0 && h0.version}, persistence=${h0 && h0.persistence}, online=${h0 && h0.online})`);

  // -------------------------------------------------- L1 guest login/uid
  console.log('L1: guest login -> UID issued');
  const a = new Client('A');
  const b = new Client('B');
  await a.connect(`livetest-${RUN}-a`);
  await b.connect(`livetest-${RUN}-b`);
  await a.waitFor((m) => m.t === 'welcome', 15000, 'welcome A');
  await b.waitFor((m) => m.t === 'welcome', 15000, 'welcome B');
  assert(/^HAC-[A-Z2-9]{6}$/.test(a.uid), `A got uid ${a.uid}`);
  assert(/^HAC-[A-Z2-9]{6}$/.test(b.uid), `B got uid ${b.uid}`);
  assert(a.uid !== b.uid, 'uids unique');
  const aCoins0 = a.profile.coins;
  const bCoins0 = b.profile.coins;
  console.log(`  A=${a.uid} coins=${aCoins0}; B=${b.uid} coins=${bCoins0}`);

  // ------------------------------------------- L2 queue join + queue leave
  console.log('L2: matchmaking queue join/leave');
  const q = new Client('Q');
  await q.connect(`livetest-${RUN}-q`);
  await q.waitFor((m) => m.t === 'welcome', 15000, 'welcome Q');
  q.send({ t: 'queue', mode: 'solo' });
  const qs = await q.waitFor((m) => m.t === 'queue_state' && m.queued === true, 15000, 'queued:true');
  assert(qs.mode === 'solo', `queued for solo (found=${qs.found}, needed=${qs.needed})`);
  q.send({ t: 'queue_cancel' });
  const qc = await q.waitFor((m) => m.t === 'queue_state' && m.queued === false, 15000, 'queued:false');
  assert(!!qc, 'queue_cancel -> queued:false');
  q.close();
  await sleep(500);

  // ------------------------------------------------------ L3 solo match
  console.log('L3: full Solo match (real pacing -- this takes minutes)');
  a.send({ t: 'queue', mode: 'solo' });
  b.send({ t: 'queue', mode: 'solo' });
  const starts = await Promise.all([a, b].map((c) => c.waitFor((m) => m.t === 'match_start' && m.mode === 'solo', 30000, 'solo match_start')));
  assert(!!starts[0], 'solo match formed');
  const soloTeams = starts[0].teams;
  const stops = [botPlay(a, 0), botPlay(b, 1)];
  const [endA, endB] = await Promise.all([
    a.waitFor((m) => m.t === 'match_end', 1200000, 'match_end A'),
    b.waitFor((m) => m.t === 'match_end', 1200000, 'match_end B'),
  ]);
  stops.forEach((f) => f());
  const end = endA;
  assert(end.winnerTeam === 'A' || end.winnerTeam === 'B', `match_end winner team: ${end.winnerTeam}`);
  assert(!!endB, 'both clients received match_end');
  const attacks = a.log.filter((m) => m.t === 'battle_event' && m.kind === 'attack').length;
  const kos = a.log.filter((m) => m.t === 'battle_event' && m.kind === 'ko').length;
  assert(attacks >= 3, `battle actually fought (${attacks} attack events)`);
  assert(kos >= 1, `at least one KO (${kos})`);
  const teamOf = (uid) => (soloTeams.A.some((p) => p.uid === uid) ? 'A' : 'B');
  const rewardOf = (uid) => (end.rewards.find((r) => r.uid === uid) || {}).coins;
  let rewardsOk = true;
  for (const c of [a, b]) {
    const want = teamOf(c.uid) === end.winnerTeam ? 50 : 15;
    if (rewardOf(c.uid) !== want) rewardsOk = false;
    console.log(`  ${c.name} team=${teamOf(c.uid)} reward=${rewardOf(c.uid)} want=${want}`);
  }
  assert(rewardsOk, 'rewards are winner +50 / loser +15');
  // Awards really landed: reconnect and compare coin balances.
  await sleep(2000);
  a.close(); b.close();
  await sleep(1000);
  const a2 = new Client('A2');
  const b2 = new Client('B2');
  await a2.connect(`livetest-${RUN}-a`);
  await b2.connect(`livetest-${RUN}-b`);
  await a2.waitFor((m) => m.t === 'welcome', 15000, 'reconnect A');
  await b2.waitFor((m) => m.t === 'welcome', 15000, 'reconnect B');
  const wantA = (teamOf(a.uid) === end.winnerTeam ? 50 : 15);
  const wantB = (teamOf(b.uid) === end.winnerTeam ? 50 : 15);
  assert(a2.profile.coins - aCoins0 === wantA, `A coins ${aCoins0} -> ${a2.profile.coins} (+${wantA})`);
  assert(b2.profile.coins - bCoins0 === wantB, `B coins ${bCoins0} -> ${b2.profile.coins} (+${wantB})`);
  a2.close(); b2.close();

  // ------------------------------------------------------ L4 team chat
  console.log('L4: team chat reaches teammate only (Duo)');
  const four = [];
  for (let i = 0; i < 4; i++) {
    const c = new Client('D' + i);
    await c.connect(`livetest-${RUN}-d${i}`);
    await c.waitFor((m) => m.t === 'welcome', 15000, 'welcome D' + i);
    four.push(c);
  }
  for (const c of four) c.send({ t: 'queue', mode: 'duo' });
  const dStart = await four[0].waitFor((m) => m.t === 'match_start' && m.mode === 'duo', 30000, 'duo match_start');
  const teams = dStart.teams;
  const byUid = Object.fromEntries(four.map((c) => [c.uid, c]));
  const sender = byUid[teams.A[0].uid];
  const mate = byUid[teams.A[1].uid];
  const opps = teams.B.map((p) => byUid[p.uid]);
  const text = `live-team-chat-${RUN}`;
  // Give every client a moment to be inside the match, then send.
  await sleep(1000);
  sender.send({ t: 'chat', channel: 'team', text });
  let mateGot = null;
  try {
    mateGot = await mate.waitFor((m) => m.t === 'chat' && m.channel === 'team' && m.text === text, 8000, 'teammate receives team chat');
  } catch (e) { mateGot = null; }
  assert(!!mateGot, 'teammate received the team-chat message');
  if (mateGot) assert(mateGot.from && mateGot.from.uid === sender.uid, 'message carries sender uid');
  await sleep(4000);
  const oppLeaked = opps.some((c) => c.log.some((m) => m.t === 'chat' && m.text === text));
  assert(!oppLeaked, 'opponents did NOT receive the team-chat message');
  for (const c of four) { c.send({ t: 'leave_match' }); }
  await sleep(1000);
  for (const c of four) c.close();

  // ------------------------------------------------------- teardown check
  let hEnd = null;
  for (let i = 0; i < 75; i++) {
    try { hEnd = await health(); } catch (e) {}
    if (hEnd && hEnd.matches === 0) break;
    await sleep(2000);
  }
  assert(hEnd && hEnd.matches === 0, `live server back to 0 matches (matches=${hEnd && hEnd.matches})`);

  console.log(failures === 0 ? '\nLIVE TESTS PASSED' : `\n${failures} ASSERTION(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('HARNESS ERROR:', e.message); process.exit(2); });
