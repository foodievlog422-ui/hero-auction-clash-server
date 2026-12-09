'use strict';
/**
 * Protocol-level test for the Team Update FEATURE B — Social Lobby.
 * Spawns the real server (HAC_FAST=1, temp JSON store) and drives fake
 * WebSocket clients:
 *   L1  two clients enter -> both appear in ONE instance roster with
 *       the 6-table layout; a bystander who never entered gets nothing.
 *   L2  sitting: A sits T1-1 -> B sees the seat; occupied seat and a
 *       bogus seat are rejected in Hinglish.
 *   L3  table start with 2 seated -> a match containing EXACTLY them
 *       (solo, tableMatch:true); they leave the social instance.
 *   L4  recent players: after the match, A's recent list contains B
 *       (online) and vice versa.
 *   L5  stand-up frees the seat; table start while standing errors.
 *   L6  sharding: an instance caps at 20; the 21st entrant opens a
 *       second instance.
 *   L7  a 3-player table starts a duo match split 2v1 with exactly
 *       the three seated players.
 * Exit code 0 = all assertions passed.
 */
const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18094;
const URL = `ws://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `hac-social-lobby-db-${process.pid}.json`);

let failures = 0;
function assert(cond, label) {
  if (cond) console.log('  ok -', label);
  else { failures++; console.error('  FAIL -', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function health() {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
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
      this.ws = new WebSocket(URL);
      this.ws.on('open', () => { this.send({ t: 'hello', deviceId }); resolve(); });
      this.ws.on('message', (data, isBinary) => {
        if (isBinary) return;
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
  waitFresh(pred, timeoutMs, label) {
    const from = this.log.length;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      const scan = () => {
        for (let i = from; i < this.log.length; i++) {
          if (pred(this.log[i])) { clearTimeout(timer); resolve(this.log[i]); return true; }
        }
        return false;
      };
      if (scan()) return;
      this.waiters.push(() => scan());
    });
  }
  rosterWith(pred) {
    return (m) => m.t === 'social_roster' && pred(m);
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitMatchesZero(tries = 60) {
  let h = await health();
  for (let i = 0; i < tries && h.matches !== 0; i++) { await sleep(500); h = await health(); }
  return h.matches === 0;
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const h = await health(); up = h.ok; } catch (e) { await sleep(200); }
    }
    assert(up, 'server health endpoint up');

    const mk = async (name) => {
      const c = new Client(name);
      await c.connect('slobby-' + name);
      await c.waitFor((m) => m.t === 'welcome', 5000, 'welcome ' + name);
      return c;
    };
    const A = await mk('A'); const B = await mk('B'); const Z = await mk('Z');

    // ------------------------------------------------------------- L1 enter
    console.log('L1: two clients enter one instance; bystander sees nothing');
    A.send({ t: 'social_enter' });
    const rA1 = await A.waitFor((m) => m.t === 'social_roster', 5000, 'roster A');
    assert(rA1.players.length === 1 && rA1.players[0].uid === A.uid, 'A alone in the first roster');
    assert(rA1.layout.tables.length === 6, 'layout carries 6 tables');
    const t5 = rA1.layout.tables.find((t) => t.id === 'T5');
    assert(t5 && t5.size === 4 && t5.seats.length === 4 && t5.seats[0] === 'T5-1', 'T5 seats 4 (T5-1..T5-4)');
    B.send({ t: 'social_enter' });
    const rB = await B.waitFor(
      (m) => m.t === 'social_roster' && m.players.length === 2, 5000, 'roster B');
    assert(rB.instanceId === rA1.instanceId, 'B landed in the SAME instance');
    assert(rB.players.every((p) => p.seat === null), 'both standing (seat null)');
    const rA2 = await A.waitFor((m) => m.t === 'social_roster' && m.players.length === 2, 5000, 'roster A updated');
    assert(rA2.players.some((p) => p.uid === B.uid), 'A sees B in the roster');
    await sleep(300);
    assert(!Z.log.some((m) => m.t === 'social_roster'),
      'bystander who never slid in received NO roster (avatars only for those inside)');

    // -------------------------------------------------------------- L2 sit
    console.log('L2: sitting + seat errors');
    A.send({ t: 'social_sit', seat: 'T1-1' });
    const rSit = await B.waitFresh(
      B.rosterWith((m) => (m.players.find((p) => p.uid === A.uid) || {}).seat === 'T1-1'),
      5000, 'B sees A seated');
    assert(!!rSit, 'B received the seat update (A at T1-1)');
    B.send({ t: 'social_sit', seat: 'T1-1' });
    const eOcc = await B.waitFresh((m) => m.t === 'error' && m.message === 'Ye seat bhari hai', 5000, 'occupied error');
    assert(!!eOcc, 'occupied seat -> "Ye seat bhari hai"');
    B.send({ t: 'social_sit', seat: 'T9-9' });
    const eBad = await B.waitFresh((m) => m.t === 'error' && m.message === 'Seat nahi mili', 5000, 'bogus seat error');
    assert(!!eBad, 'bogus seat -> "Seat nahi mili"');
    B.send({ t: 'social_sit', seat: 'T1-2' });
    await A.waitFresh(
      A.rosterWith((m) => (m.players.find((p) => p.uid === B.uid) || {}).seat === 'T1-2'),
      5000, 'A sees B seated');
    // ------------------------------------------------- L3 table match (2 seated)
    console.log('L3: table start launches a match with exactly the seated two');
    const C = await mk('C');
    C.send({ t: 'social_enter' });
    await C.waitFor((m) => m.t === 'social_roster' && m.players.length === 3, 5000, 'C inside');
    A.send({ t: 'social_table_start' });
    const msA = await A.waitFresh((m) => m.t === 'match_start', 8000, 'table match_start A');
    const msB = await B.waitFresh((m) => m.t === 'match_start', 8000, 'table match_start B');
    assert(msA.matchId === msB.matchId && msA.mode === 'solo' && msA.tableMatch === true,
      'one solo table match for both');
    const all = [...msA.teams.A, ...msA.teams.B].map((p) => p.uid).sort();
    assert(all.length === 2 && all.includes(A.uid) && all.includes(B.uid),
      'match contains EXACTLY A and B');
    assert(msA.teams.A.length === 1 && msA.teams.B.length === 1, 'split 1v1');
    const rC = await C.waitFor(
      C.rosterWith((m) => m.players.length === 1 && m.players[0].uid === C.uid),
      5000, 'C roster after start');
    assert(!!rC, 'A and B left the social instance when the match started');

    // ------------------------------------------------------- L4 recent players
    console.log('L4: recent players recorded from the match');
    A.send({ t: 'recent_players' });
    const recA = await A.waitFresh(
      (m) => m.t === 'recent_players' && (m.players || []).some((p) => p.uid === B.uid),
      5000, 'A recent list');
    const bEntry = recA.players.find((p) => p.uid === B.uid);
    assert(bEntry.online === true && bEntry.name === B.profile.name, 'B is in A\'s recents, online, named');
    B.send({ t: 'recent_players' });
    const recB = await B.waitFresh(
      (m) => m.t === 'recent_players' && (m.players || []).some((p) => p.uid === A.uid),
      5000, 'B recent list');
    assert(!!recB, 'A is in B\'s recents too');
    A.send({ t: 'leave_match' }); B.send({ t: 'leave_match' });
    assert(await waitMatchesZero(), 'table match torn down');

    // ------------------------------------------------------------- L5 stand
    console.log('L5: stand-up frees the seat; standing table-start errors');
    const D = await mk('D');
    D.send({ t: 'social_enter' });
    await D.waitFor((m) => m.t === 'social_roster', 5000, 'D inside');
    D.send({ t: 'social_table_start' });
    const eStand = await D.waitFresh(
      (m) => m.t === 'error' && /Pehle kisi table par baitho/.test(m.message || ''),
      5000, 'standing start error');
    assert(!!eStand, 'table start while standing is rejected');
    D.send({ t: 'social_sit', seat: 'T2-1' });
    await D.waitFresh(
      D.rosterWith((m) => (m.players.find((p) => p.uid === D.uid) || {}).seat === 'T2-1'),
      5000, 'D seated');
    D.send({ t: 'social_stand' });
    const rStand = await D.waitFresh(
      D.rosterWith((m) => (m.players.find((p) => p.uid === D.uid) || {}).seat === null),
      5000, 'D standing again');
    assert(!!rStand, 'stand-up broadcast with seat null');
    // A lone seated player cannot start a table match either.
    D.send({ t: 'social_sit', seat: 'T2-1' });
    await D.waitFresh(
      D.rosterWith((m) => (m.players.find((p) => p.uid === D.uid) || {}).seat === 'T2-1'),
      5000, 'D seated again');
    D.send({ t: 'social_table_start' });
    const eLone = await D.waitFresh(
      (m) => m.t === 'error' && /kam se kam 2 players/.test(m.message || ''),
      5000, 'lone seated error');
    assert(!!eLone, 'one seated player cannot start a table match');
    D.send({ t: 'social_leave' });
    await D.waitFresh((m) => m.t === 'social_left', 5000, 'D left ack');

    // ------------------------------------------------------------ L6 shard
    console.log('L6: instance cap 20 shards the 21st entrant');
    // Instance 1 currently holds only C (A/B matched out, D left).
    const fillers = [];
    for (let i = 0; i < 19; i++) {
      const f = await mk('F' + i);
      f.send({ t: 'social_enter' });
      fillers.push(f);
    }
    const rFull = await fillers[18].waitFor(
      (m) => m.t === 'social_roster' && m.players.length === 20, 8000, 'instance full at 20');
    const inst1 = rFull.instanceId;
    const X = await mk('X');
    X.send({ t: 'social_enter' });
    const rX = await X.waitFor((m) => m.t === 'social_roster', 5000, 'X roster');
    assert(rX.instanceId !== inst1 && rX.players.length === 1,
      `21st entrant opened a second instance (${rX.instanceId} != ${inst1})`);
    const hMid = await health();
    assert(hMid.social && hMid.social.instances === 2 && hMid.social.players === 21,
      `health social counts: ${JSON.stringify(hMid.social)}`);

    // ------------------------------------------------- L7 three-player table
    console.log('L7: 3-player table starts a 2v1 duo match of exactly them');
    const E = await mk('E'); const G = await mk('G'); const H = await mk('H');
    for (const c of [E, G, H]) {
      c.send({ t: 'social_enter' });
      await c.waitFor((m) => m.t === 'social_roster' && m.instanceId === rX.instanceId, 5000, 'joined instance 2');
    }
    E.send({ t: 'social_sit', seat: 'T3-1' });
    G.send({ t: 'social_sit', seat: 'T3-2' });
    H.send({ t: 'social_sit', seat: 'T3-3' });
    await X.waitFresh(
      X.rosterWith((m) => ['T3-1', 'T3-2', 'T3-3'].every(
        (s) => m.players.some((p) => p.seat === s))),
      5000, 'all three seated at T3');
    E.send({ t: 'social_table_start' });
    const msE = await E.waitFresh((m) => m.t === 'match_start', 8000, '3p match_start');
    assert(msE.mode === 'duo' && msE.tableMatch === true, '3-player table -> duo table match');
    const allThree = [...msE.teams.A, ...msE.teams.B].map((p) => p.uid);
    assert(allThree.length === 3 && [E.uid, G.uid, H.uid].every((u) => allThree.includes(u)),
      'match contains EXACTLY the three seated players (bystander X excluded)');
    const sizes = [msE.teams.A.length, msE.teams.B.length].sort();
    assert(sizes[0] === 1 && sizes[1] === 2, 'split is 2v1 by seat order');
    for (const c of [E, G, H]) c.send({ t: 'leave_match' });
    assert(await waitMatchesZero(), '3-player match torn down');

    for (const c of [A, B, C, Z, X, E, G, H, ...fillers]) c.close();
  } finally {
    server.kill('SIGTERM');
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nALL SOCIAL LOBBY TESTS PASSED' : `\n${failures} ASSERTION(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('HARNESS ERROR:', e.message); process.exit(2); });
