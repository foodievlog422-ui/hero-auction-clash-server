'use strict';
/**
 * Protocol-level test for the Team Update FEATURE A — Team Code parties.
 * Spawns the real server (HAC_FAST=1, temp JSON store) and drives fake
 * WebSocket clients:
 *   T1  leader creates a Duo team -> 6-char code, leader, capacity 2.
 *   T2  friend joins by code -> both see 2 members; ready flag toggles.
 *   T3  wrong code -> "Team nahi mila".
 *   T4  third join into a full Duo -> "Team full hai".
 *   T5  a member cannot create a second team.
 *   T6  leader starts matchmaking -> party + 2 strangers form a match
 *       with the party on the SAME team; team state queued -> inmatch
 *       -> lobby after the match ends.
 *   T7  joining a team that is in a match -> "Team match me hai".
 *   T8  leader leave passes leadership to the next member.
 *   T9  member disconnect removes just that member.
 *   T10 leader disconnect while queued cancels the party queue and
 *       passes leadership.
 *   T11 only the leader can cancel the party queue.
 *   T12 team invites: decline notifies; accept joins the team (inviter
 *       had no team -> a Duo team is auto-created).
 *   T13 idle expiry: a second server with HAC_TEAM_TTL_MS=1500
 *       dissolves an untouched lobby team.
 * Exit code 0 = all assertions passed.
 */
const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18093;
const PORT2 = 18095;
const URL = `ws://127.0.0.1:${PORT}`;
const URL2 = `ws://127.0.0.1:${PORT2}`;
const DB = path.join(os.tmpdir(), `hac-team-db-${process.pid}.json`);
const DB2 = path.join(os.tmpdir(), `hac-team-db2-${process.pid}.json`);

let failures = 0;
function assert(cond, label) {
  if (cond) console.log('  ok -', label);
  else { failures++; console.error('  FAIL -', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function health(port) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/health`, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
}

class Client {
  constructor(name, url) {
    this.name = name;
    this.url = url || URL;
    this.log = [];
    this.waiters = [];
    this.uid = null;
    this.profile = null;
  }
  connect(deviceId) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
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
  /** waitFor that only counts messages received from now on. Only safe
   *  when called synchronously right after the triggering send (no
   *  intervening await) — otherwise use waitFrom with an earlier mark. */
  waitFresh(pred, timeoutMs, label) {
    return this.waitFrom(this.log.length, pred, timeoutMs, label);
  }
  /** waitFor that only counts messages at/after a previously taken mark. */
  waitFrom(from, pred, timeoutMs, label) {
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitMatchesZero(port, tries = 60) {
  let h = await health(port);
  for (let i = 0; i < tries && h.matches !== 0; i++) { await sleep(500); h = await health(port); }
  return h.matches === 0;
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const server2 = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env, PORT: String(PORT2), HAC_FAST: '1',
      HAC_DB_FILE: DB2, HAC_TEAM_TTL_MS: '1500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server2.stderr.on('data', (d) => process.stderr.write('[server2] ' + d));
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const h = await health(PORT); up = h.ok; } catch (e) { await sleep(200); }
    }
    assert(up, 'server health endpoint up');
    const h0 = await health(PORT);
    assert(h0.version === '0.5' && typeof h0.teams === 'number', 'health reports version 0.5 + team count');

    const mk = async (name, url) => {
      const c = new Client(name, url);
      await c.connect('team-' + name + '-' + (url ? 'b' : 'a'));
      await c.waitFor((m) => m.t === 'welcome', 5000, 'welcome ' + name);
      return c;
    };
    const A = await mk('A'); const B = await mk('B'); const C = await mk('C');

    // ------------------------------------------------------------ T1 create
    console.log('T1: leader creates a Duo team');
    A.send({ t: 'team_create', mode: 'duo' });
    const ts1 = await A.waitFor((m) => m.t === 'team_state' && m.inTeam, 5000, 'team_state A');
    assert(/^[A-Z2-9]{6}$/.test(ts1.code), 'team code is 6 chars from the unambiguous alphabet: ' + ts1.code);
    assert(ts1.mode === 'duo' && ts1.capacity === 2, 'duo capacity 2');
    assert(ts1.leaderUid === A.uid && ts1.members.length === 1 && ts1.members[0].uid === A.uid,
      'leader is the only member');
    assert(ts1.members[0].ready === true && ts1.state === 'lobby', 'leader ready, state lobby');
    const code = ts1.code;

    // -------------------------------------------------------------- T2 join
    console.log('T2: friend joins by code; ready toggles');
    B.send({ t: 'team_join', code });
    const tsB = await B.waitFor((m) => m.t === 'team_state' && m.inTeam && m.members.length === 2, 5000, 'team_state B');
    assert(tsB.leaderUid === A.uid && tsB.members.some((m) => m.uid === B.uid), 'B sees both members, A leads');
    const tsA2 = await A.waitFor((m) => m.t === 'team_state' && m.members.length === 2, 5000, 'team_state A updated');
    assert(!!tsA2, 'A got the updated team_state too');
    const bEntry = tsB.members.find((m) => m.uid === B.uid);
    assert(bEntry.ready === false, 'joining member starts not-ready');
    B.send({ t: 'team_ready', ready: true });
    const tsR = await A.waitFor(
      (m) => m.t === 'team_state' && (m.members.find((x) => x.uid === B.uid) || {}).ready === true,
      5000, 'ready broadcast');
    assert(!!tsR, 'ready=true broadcast to the leader');

    // -------------------------------------------------------- T3 wrong code
    console.log('T3: wrong code rejected');
    C.send({ t: 'team_join', code: 'ZZZZZ1' }); // '1' is outside the alphabet: can never exist
    const e3 = await C.waitFor((m) => m.t === 'error' && m.message === 'Team nahi mila', 5000, 'Team nahi mila');
    assert(!!e3, 'wrong code -> "Team nahi mila"');

    // ------------------------------------------------------------ T4 full
    console.log('T4: full team rejects');
    C.send({ t: 'team_join', code });
    const e4 = await C.waitFor((m) => m.t === 'error' && m.message === 'Team full hai', 5000, 'Team full hai');
    assert(!!e4, 'third join into Duo -> "Team full hai"');

    // ------------------------------------------------- T5 one team per player
    console.log('T5: one team per player');
    B.send({ t: 'team_create', mode: 'squad' });
    const e5 = await B.waitFor((m) => m.t === 'error' && /Pehle se team me ho/.test(m.message || ''), 5000, 'second team error');
    assert(!!e5, 'member creating a second team is rejected');

    // ------------------------------------------- T6 party matchmaking (same team)
    console.log('T6: party matchmaking places the party on the SAME team');
    const S1 = await mk('S1'); const S2 = await mk('S2');
    A.send({ t: 'team_start' });
    const qs = await B.waitFresh((m) => m.t === 'queue_state' && m.queued && m.mode === 'duo', 5000, 'party queue_state');
    assert(qs.found === 2 && qs.needed === 4, `party of 2 queued (found=${qs.found}/${qs.needed})`);
    const tsQ = await A.waitFor((m) => m.t === 'team_state' && m.state === 'queued', 5000, 'team queued state');
    assert(!!tsQ, 'team state broadcast: queued');
    S1.send({ t: 'queue', mode: 'duo' });
    S2.send({ t: 'queue', mode: 'duo' });
    const starts = await Promise.all([A, B, S1, S2].map((c) => c.waitFor((m) => m.t === 'match_start', 10000, 'match_start ' + c.name)));
    assert(starts.every((s) => s.matchId === starts[0].matchId), 'all four landed in ONE match');
    const tm = starts[0].teams;
    const sideOf = (uid) => (tm.A.some((p) => p.uid === uid) ? 'A' : 'B');
    assert(sideOf(A.uid) === sideOf(B.uid), 'party members are on the SAME team');
    assert(sideOf(S1.uid) === sideOf(S2.uid) && sideOf(S1.uid) !== sideOf(A.uid),
      'the two strangers form the opposing team');
    const tsM = await A.waitFor((m) => m.t === 'team_state' && m.state === 'inmatch', 5000, 'team inmatch state');
    assert(!!tsM, 'team state broadcast: inmatch');
    const markEnd = A.log.length; // the post-match 'lobby' state must be a NEW message
    for (const c of [A, B, S1, S2]) c.send({ t: 'leave_match' });
    assert(await waitMatchesZero(PORT), 'match torn down');
    const tsL = await A.waitFrom(markEnd, (m) => m.t === 'team_state' && m.state === 'lobby', 8000, 'team back to lobby');
    assert(!!tsL, 'team state broadcast: lobby after match end');

    // ------------------------------------------------- T7 join while in match
    console.log('T7: joining a team that is in a match is rejected');
    const S3 = await mk('S3'); const S4 = await mk('S4');
    A.send({ t: 'team_start' });
    S3.send({ t: 'queue', mode: 'duo' });
    S4.send({ t: 'queue', mode: 'duo' });
    await Promise.all([A, B, S3, S4].map((c) => c.waitFresh((m) => m.t === 'match_start', 10000, 'match_start 2 ' + c.name)));
    C.send({ t: 'team_join', code });
    const e7 = await C.waitFresh((m) => m.t === 'error' && m.message === 'Team match me hai', 5000, 'Team match me hai');
    assert(!!e7, 'join during match -> "Team match me hai"');
    for (const c of [A, B, S3, S4]) c.send({ t: 'leave_match' });
    assert(await waitMatchesZero(PORT), 'second match torn down');
    S3.close(); S4.close();

    // ------------------------------------------------- T8 leadership handover
    console.log('T8: leader leave passes leadership');
    const D = await mk('D'); const E = await mk('E'); const F = await mk('F');
    D.send({ t: 'team_create', mode: 'squad' });
    const tsD = await D.waitFor((m) => m.t === 'team_state' && m.inTeam, 5000, 'squad created');
    E.send({ t: 'team_join', code: tsD.code });
    await E.waitFor((m) => m.t === 'team_state' && m.members.length === 2, 5000, 'E joined');
    F.send({ t: 'team_join', code: tsD.code });
    await F.waitFor((m) => m.t === 'team_state' && m.members.length === 3, 5000, 'F joined');
    D.send({ t: 'team_leave' });
    const leftD = await D.waitFresh((m) => m.t === 'team_state' && m.inTeam === false, 5000, 'D left state');
    assert(!!leftD, 'leaver got inTeam:false');
    const tsE = await E.waitFor(
      (m) => m.t === 'team_state' && m.leaderUid === E.uid && m.members.length === 2,
      5000, 'E is leader now');
    assert(!!tsE, 'leadership passed to the next member (E)');
    assert(tsE.members.every((m) => m.uid !== D.uid), 'D removed from the member list');

    // ------------------------------------------------- T9 disconnect removal
    console.log('T9: member disconnect removes just that member');
    F.close();
    const tsE2 = await E.waitFresh(
      (m) => m.t === 'team_state' && m.members.length === 1 && m.members[0].uid === E.uid,
      5000, 'E alone after F disconnect');
    assert(!!tsE2, 'disconnected member removed; team survives with the leader');
    E.send({ t: 'team_leave' });
    D.close(); E.close();

    // ------------------------------------- T10 leader disconnect while queued
    console.log('T10: leader disconnect while queued cancels the party queue');
    const G = await mk('G'); const H = await mk('H');
    G.send({ t: 'team_create', mode: 'duo' });
    const tsG = await G.waitFor((m) => m.t === 'team_state' && m.inTeam, 5000, 'G team');
    H.send({ t: 'team_join', code: tsG.code });
    await H.waitFor((m) => m.t === 'team_state' && m.members.length === 2, 5000, 'H joined');
    G.send({ t: 'team_start' });
    await H.waitFresh((m) => m.t === 'queue_state' && m.queued, 5000, 'H queued via party');
    G.close();
    const qOff = await H.waitFresh((m) => m.t === 'queue_state' && m.queued === false, 5000, 'H dequeued');
    assert(!!qOff, 'party queue cancelled for the remaining member');
    const tsH = await H.waitFor(
      (m) => m.t === 'team_state' && m.leaderUid === H.uid && m.state === 'lobby' && m.members.length === 1,
      5000, 'H leads a lobby-state team');
    assert(!!tsH, 'leadership passed and team is back in lobby state');
    H.send({ t: 'team_leave' });
    H.close();

    // ------------------------------------------- T11 leader-only queue cancel
    console.log('T11: only the leader can cancel the party queue');
    const I = await mk('I'); const J = await mk('J');
    I.send({ t: 'team_create', mode: 'duo' });
    const tsI = await I.waitFor((m) => m.t === 'team_state' && m.inTeam, 5000, 'I team');
    J.send({ t: 'team_join', code: tsI.code });
    await J.waitFor((m) => m.t === 'team_state' && m.members.length === 2, 5000, 'J joined');
    I.send({ t: 'team_start' });
    await J.waitFresh((m) => m.t === 'queue_state' && m.queued, 5000, 'J queued via party');
    J.send({ t: 'queue_cancel' });
    const e11 = await J.waitFresh((m) => m.t === 'error' && /Sirf team leader/.test(m.message || ''), 5000, 'member cancel error');
    assert(!!e11, 'member queue_cancel rejected');
    I.send({ t: 'queue_cancel' });
    const qOff2 = await J.waitFresh((m) => m.t === 'queue_state' && m.queued === false, 5000, 'J dequeued by leader');
    assert(!!qOff2, 'leader queue_cancel dequeues the whole party');
    const tsI2 = await I.waitFresh((m) => m.t === 'team_state' && m.state === 'lobby', 5000, 'team lobby again');
    assert(!!tsI2, 'team state back to lobby after cancel');
    I.send({ t: 'team_leave' }); J.send({ t: 'team_leave' });
    I.close(); J.close();

    // ------------------------------------------------------------ T12 invites
    console.log('T12: team invites (decline + accept, auto-create)');
    const K = await mk('K'); const L = await mk('L'); const M = await mk('M');
    K.send({ t: 'team_invite', uid: L.uid });
    const inv = await L.waitFor((m) => m.t === 'team_invite' && m.fromUid === K.uid, 5000, 'invite received');
    assert(/^[A-Z2-9]{6}$/.test(inv.code) && inv.mode === 'duo', 'invite carries a duo team code');
    const tsK = await K.waitFor((m) => m.t === 'team_state' && m.inTeam && m.code === inv.code, 5000, 'auto-created team');
    assert(tsK.leaderUid === K.uid, 'inviter auto-created a team and leads it');
    L.send({ t: 'team_invite_decline', code: inv.code });
    const dec = await K.waitFresh((m) => m.t === 'team_invite_declined' && m.byUid === L.uid, 5000, 'decline notice');
    assert(!!dec, 'inviter notified of the decline');
    K.send({ t: 'team_invite', uid: M.uid });
    const inv2 = await M.waitFor((m) => m.t === 'team_invite' && m.fromUid === K.uid, 5000, 'second invite');
    M.send({ t: 'team_invite_accept', code: inv2.code });
    const tsM2 = await M.waitFresh(
      (m) => m.t === 'team_state' && m.inTeam && m.members.length === 2, 5000, 'M joined via invite');
    assert(!!tsM2 && tsM2.leaderUid === K.uid, 'accept lands M in K\'s team');
    K.send({ t: 'team_leave' }); M.send({ t: 'team_leave' });
    K.close(); L.close(); M.close();
    A.close(); B.close(); C.close(); S1.close(); S2.close();

    // ------------------------------------------------------------- T13 expiry
    console.log('T13: idle team auto-dissolves (TTL server)');
    let up2 = false;
    for (let i = 0; i < 50 && !up2; i++) {
      try { const h = await health(PORT2); up2 = h.ok; } catch (e) { await sleep(200); }
    }
    assert(up2, 'TTL server up');
    const N = await mk('N', URL2);
    N.send({ t: 'team_create', mode: 'duo' });
    await N.waitFor((m) => m.t === 'team_state' && m.inTeam, 5000, 'N team created');
    const gone = await N.waitFresh((m) => m.t === 'team_state' && m.inTeam === false, 15000, 'team dissolved');
    assert(!!gone, 'untouched team dissolved after the idle TTL');
    const hEnd = await health(PORT2);
    assert(hEnd.teams === 0, 'no teams left on the TTL server');
    N.close();
  } finally {
    server.kill('SIGTERM');
    server2.kill('SIGTERM');
    try { fs.unlinkSync(DB); } catch (e) {}
    try { fs.unlinkSync(DB2); } catch (e) {}
  }
  console.log(failures === 0 ? '\nALL TEAM TESTS PASSED' : `\n${failures} ASSERTION(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('HARNESS ERROR:', e.message); process.exit(2); });
