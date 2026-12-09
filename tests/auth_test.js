'use strict';
/**
 * Phase 4 Google device-code linking test.
 * Spawns the server with HAC_AUTH_TEST=1 (the ONLY mode in which
 * synthetic `test:` tokens are accepted) and proves the full flow:
 *   POST /auth/code (verified test token) -> 6-digit code
 *   WS link_google {code} -> account.firebaseUid set, profile shows
 *   googleLinked + googleName; codes are single-use; malformed /
 *   wrong / cross-account codes are rejected.
 * Also unit-checks the verifier WITHOUT the test bypass (a `test:`
 * token and a forged JWT must both be rejected when HAC_AUTH_TEST is
 * not set in the requiring process) and expired-code rejection.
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
const DB = path.join(os.tmpdir(), `hac-auth-db-${process.pid}.json`);

let failures = 0;
function assert(cond, label) {
  if (cond) console.log('  ok -', label);
  else { failures++; console.error('  FAIL -', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpReq(method, p, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

class Client {
  constructor() { this.log = []; this.waiters = []; this.uid = null; this.profile = null; }
  connect(deviceId) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(URL);
      this.ws.on('open', () => { this.send({ t: 'hello', deviceId }); resolve(); });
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
  waitForNew(pred, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  waitForSince(marker, pred, timeoutMs, label) {
    for (let i = marker; i < this.log.length; i++) if (pred(this.log[i])) return Promise.resolve(this.log[i]);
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

async function main() {
  // ---------------------------------------------------- unit: no test bypass here
  console.log('A0: verifier rejects test tokens + forged JWTs without HAC_AUTH_TEST');
  delete process.env.HAC_AUTH_TEST;
  const { GoogleAuth } = require('../src/auth');
  const unitAuth = new GoogleAuth({ getByFirebaseUid: async () => null, save: async () => {} });
  let threw = false;
  try { await unitAuth.verifyIdToken('test:fb-x:Name:x@example.com'); } catch (e) { threw = true; }
  assert(threw, 'test: token rejected when HAC_AUTH_TEST is not set');
  threw = false;
  try { await unitAuth.verifyIdToken('not-a-jwt'); } catch (e) { threw = true; }
  assert(threw, 'malformed token rejected');
  threw = false;
  const forged = [
    Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'no-such-kid', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ iss: 'https://securetoken.google.com/hero-auction-clash', aud: 'hero-auction-clash', sub: 'attacker', exp: 9999999999, iat: 1 })).toString('base64url'),
    Buffer.from('fakesig').toString('base64url'),
  ].join('.');
  try { await unitAuth.verifyIdToken(forged); } catch (e) { threw = true; }
  assert(threw, 'forged JWT (unknown kid / bad signature) rejected');
  // Expired code: mint through the class with a stubbed verifier.
  unitAuth.verifyIdToken = async () => ({ sub: 'fb-exp', name: 'Exp', email: 'e@x.com' });
  const minted = await unitAuth.createCode('anything');
  unitAuth.codes.get(minted.code).expiresAt = Date.now() - 1000;
  const fakeSession = { account: { uid: 'HAC-UNIT1', firebaseUid: null }, send: () => {} };
  const linkOut = await unitAuth.link(fakeSession, minted.code);
  assert(linkOut.ok === false, 'expired code rejected at link time');

  // ---------------------------------------------------- spawn with test bypass ON
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB, HAC_AUTH_TEST: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const clients = [];
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const r = await httpReq('GET', '/health'); up = JSON.parse(r.body).ok; } catch (e) { await sleep(250); }
    }
    if (!up) throw new Error('server did not come up');

    console.log('A1: /auth/google page + /auth/code minting');
    const page = await httpReq('GET', '/auth/google');
    assert(page.status === 200 && /Sign-In/.test(page.body), 'auth page serves 200');
    assert(/configured nahi/.test(page.body), 'without FIREBASE_WEB_CONFIG the page honestly says not-configured');
    const bad = await httpReq('POST', '/auth/code', { idToken: 'garbage-token' });
    assert(bad.status === 401, 'garbage token -> 401');
    const badTest = await httpReq('POST', '/auth/code', { idToken: 'test:' });
    assert(badTest.status === 401, 'empty test token -> 401');
    const good = await httpReq('POST', '/auth/code', { idToken: 'test:fb-uid-123:Test User:test@example.com' });
    const goodJson = JSON.parse(good.body);
    assert(good.status === 200 && /^\d{6}$/.test(goodJson.code || ''), 'valid test token mints a 6-digit code');
    assert(goodJson.name === 'Test User' && goodJson.email === 'test@example.com', 'code response carries the Google identity');

    console.log('A2: link flow over WebSocket');
    const c1 = new Client();
    await c1.connect('auth-device-1');
    await c1.waitFor((m) => m.t === 'welcome', 5000, 'c1 welcome');
    clients.push(c1);
    assert(c1.profile.googleLinked === false, 'guest starts unlinked');
    const wrongCode = goodJson.code === '123456' ? '654321' : '123456';
    c1.send({ t: 'link_google', code: wrongCode });
    let lr = await c1.waitForNew((m) => m.t === 'link_result', 5000, 'wrong code result');
    assert(lr.ok === false, 'wrong code rejected');
    c1.send({ t: 'link_google', code: 'abc' });
    lr = await c1.waitForNew((m) => m.t === 'link_result', 5000, 'malformed code result');
    assert(lr.ok === false && /6-digit/.test(lr.message), 'malformed code rejected with reason');
    const markLink = c1.log.length;
    c1.send({ t: 'link_google', code: goodJson.code });
    lr = await c1.waitForNew((m) => m.t === 'link_result', 5000, 'link result');
    assert(lr.ok === true, 'correct code links the account');
    const prof = await c1.waitForSince(markLink, (m) => m.t === 'profile', 5000, 'linked profile');
    assert(prof.profile.googleLinked === true && prof.profile.googleName === 'Test User', 'profile shows googleLinked + Google name');
    assert(prof.profile.uid === c1.uid, 'HAC- UID unchanged by linking');
    c1.send({ t: 'link_google', code: goodJson.code });
    lr = await c1.waitForNew((m) => m.t === 'link_result', 5000, 'reuse result');
    assert(lr.ok === false, 'consumed code cannot be reused');

    console.log('A3: one Google account = one HAC account');
    const good2 = await httpReq('POST', '/auth/code', { idToken: 'test:fb-uid-123:Test User:test@example.com' });
    const code2 = JSON.parse(good2.body).code;
    const c2 = new Client();
    await c2.connect('auth-device-2');
    await c2.waitFor((m) => m.t === 'welcome', 5000, 'c2 welcome');
    clients.push(c2);
    c2.send({ t: 'link_google', code: code2 });
    lr = await c2.waitForNew((m) => m.t === 'link_result', 5000, 'conflict result');
    assert(lr.ok === false && /aur HAC account/.test(lr.message), 'same Google on a second account rejected');

    console.log('A4: link persists across reconnect');
    const uid1 = c1.uid;
    c1.close();
    await sleep(400);
    const c1b = new Client();
    await c1b.connect('auth-device-1');
    const w = await c1b.waitFor((m) => m.t === 'welcome', 5000, 'reconnect welcome');
    clients.push(c1b);
    assert(w.profile.uid === uid1 && w.profile.googleLinked === true, 'reconnect: same UID, still linked');
  } finally {
    for (const c of clients) c.close();
    server.kill();
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nAUTH TEST: ALL PASS' : `\nAUTH TEST: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('AUTH TEST ERROR', e); process.exit(1); });
