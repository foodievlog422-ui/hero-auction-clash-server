'use strict';
/**
 * Phase 4 Supabase-store contract test: runs src/supabase-store.js
 * against a LOCAL MOCK PostgREST HTTP server (no real Supabase here)
 * and verifies the full store interface roundtrip + that requests are
 * built correctly: /rest/v1 paths, apikey + Bearer headers, and the
 * `hac` schema profile headers (Accept-Profile / Content-Profile).
 * Exit code 0 = all assertions passed.
 */
const http = require('http');
const { SupabaseStore } = require('../src/supabase-store');
const accounts = require('../src/accounts');

const PORT = 18095;
let failures = 0;
function assert(cond, label) {
  if (cond) console.log('  ok -', label);
  else { failures++; console.error('  FAIL -', label); }
}

const table = { accounts: [], match_history: [] };
const seen = []; // {method, url, headers}

function parseQuery(u) {
  const out = {};
  for (const [k, v] of u.searchParams) out[k] = v;
  return out;
}

function applyFilters(rows, q) {
  let out = rows.slice();
  for (const [k, v] of Object.entries(q)) {
    if (k === 'select' || k === 'limit' || k === 'order') continue;
    if (v.startsWith('eq.')) {
      const want = v.slice(3);
      out = out.filter((r) => String(r[k]) === want);
    }
  }
  if (q.order) {
    const parts = q.order.split(',').map((s) => s.split('.'));
    out.sort((a, b) => {
      for (const [col, dir] of parts) {
        const d = (a[col] || 0) < (b[col] || 0) ? -1 : (a[col] || 0) > (b[col] || 0) ? 1 : 0;
        if (d !== 0) return dir === 'desc' ? -d : d;
      }
      return 0;
    });
  }
  if (q.limit) out = out.slice(0, parseInt(q.limit, 10));
  if (q.select && q.select !== '*') {
    const cols = q.select.split(',');
    out = out.map((r) => { const o = {}; for (const c of cols) o[c] = r[c]; return o; });
  }
  return out;
}

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  seen.push({ method: req.method, url: req.url, headers: req.headers });
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const tableName = u.pathname.replace('/rest/v1/', '');
    const rows = table[tableName];
    if (!rows) { res.writeHead(404); res.end('{}'); return; }
    const q = parseQuery(u);
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(applyFilters(rows, q)));
    } else if (req.method === 'POST') {
      const row = JSON.parse(body || '{}');
      rows.push(row);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([row]));
    } else if (req.method === 'PATCH') {
      const patch = JSON.parse(body || '{}');
      const matched = applyFilters(rows, q);
      for (const r of matched) Object.assign(r, patch);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(matched));
    } else {
      res.writeHead(405); res.end('{}');
    }
  });
});

async function main() {
  await new Promise((r) => mock.listen(PORT, r));
  try {
    const store = new SupabaseStore({ url: `http://127.0.0.1:${PORT}`, key: 'test-service-key' });
    assert(store.mode === 'supabase', 'mode reports supabase');
    await store.init();
    assert(true, 'init probe succeeded against mock PostgREST');

    console.log('SB1: account roundtrip');
    const acc = await accounts.createGuestAccount(store, 'sb-device-1');
    assert(/^HAC-/.test(acc.uid), 'guest account created: ' + acc.uid);
    const byDevice = await store.getByDevice('sb-device-1');
    assert(byDevice && byDevice.uid === acc.uid && byDevice.coins === 0, 'getByDevice roundtrip');
    const byUid = await store.getByUid(acc.uid);
    assert(byUid && byUid.deviceId === 'sb-device-1', 'getByUid roundtrip');
    assert((await store.getByUid('HAC-NOPE99')) === null, 'unknown uid -> null');

    console.log('SB2: save + firebase lookup + meta fields survive');
    acc.coins = 777;
    acc.totalEarned = 1234;
    acc.firebaseUid = 'fb-sb-1';
    acc.googleName = 'Sb Tester';
    acc.owned.RedCap = true;
    acc.equipped = 'RedCap';
    acc.achievements.unlocked.ImpossibleSlayer = true;
    acc.stats.bestStreak = 7;
    await store.save(acc);
    const back = await store.getByFirebaseUid('fb-sb-1');
    assert(back && back.uid === acc.uid, 'getByFirebaseUid finds the linked account');
    assert(back.coins === 777 && back.totalEarned === 1234, 'coins/totalEarned persisted');
    assert(back.owned.RedCap === true && back.equipped === 'RedCap', 'owned/equipped persisted');
    assert(back.achievements.unlocked.ImpossibleSlayer === true && back.stats.bestStreak === 7, 'achievements/stats jsonb persisted');

    console.log('SB3: match history + leaderboard');
    const acc2 = await accounts.createGuestAccount(store, 'sb-device-2');
    acc2.wins = 3; acc2.totalEarned = 200;
    await store.save(acc2);
    acc.wins = 9;
    await store.save(acc);
    await store.recordMatch({
      matchId: 'm-test', mode: 'solo', isRoom: false, winnerTeam: 'A',
      winnerUids: [acc.uid], playerUids: [acc.uid, acc2.uid],
      rewards: { [acc.uid]: 50 }, walkover: false, disconnectWin: false,
      finishedAt: 1700000000,
    });
    assert(table.match_history.length === 1 && table.match_history[0].match_id === 'm-test', 'match_history row inserted with snake_case fields');
    const lb = await store.leaderboard(10);
    assert(lb.wins[0].uid === acc.uid && lb.wins[0].score === 9, 'leaderboard wins ordered desc');
    assert(lb.coins[0].uid === acc.uid && lb.coins[0].score === 1234, 'leaderboard coins = total_earned desc');

    console.log('SB4: PostgREST request contract');
    const gets = seen.filter((s) => s.method === 'GET');
    const writes = seen.filter((s) => s.method === 'POST' || s.method === 'PATCH');
    assert(gets.length > 0 && gets.every((s) => s.url.startsWith('/rest/v1/accounts')), 'reads hit /rest/v1/accounts');
    assert(gets.every((s) => s.headers['accept-profile'] === 'hac'), 'reads send Accept-Profile: hac');
    assert(writes.every((s) => s.headers['content-profile'] === 'hac'), 'writes send Content-Profile: hac');
    assert(seen.every((s) => s.headers.apikey === 'test-service-key' && s.headers.authorization === 'Bearer test-service-key'), 'apikey + Authorization Bearer on every request');
    assert(seen.some((s) => s.method === 'POST' && s.url === '/rest/v1/match_history'), 'match_history insert path correct');
    assert(seen.some((s) => s.method === 'GET' && /order=wins\.desc/.test(s.url)), 'leaderboard wins query uses order=wins.desc');
    assert(seen.some((s) => s.method === 'GET' && /order=total_earned\.desc/.test(s.url)), 'leaderboard coins query uses order=total_earned.desc');
    assert(seen.some((s) => s.method === 'GET' && /firebase_uid=eq\.fb-sb-1/.test(s.url)), 'firebase lookup uses firebase_uid=eq. filter');
  } finally {
    mock.close();
  }
  console.log(failures === 0 ? '\nSUPABASE STORE TEST: ALL PASS' : `\nSUPABASE STORE TEST: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUPABASE STORE TEST ERROR', e); process.exit(1); });
