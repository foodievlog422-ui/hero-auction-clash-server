'use strict';
/**
 * Persistence layer (direct Postgres mode).
 * - If DATABASE_URL is set AND the `pg` package loads, accounts live in
 *   Supabase Postgres (schema: server/sql/schema.sql).
 * - Otherwise everything runs on a local JSON file (default
 *   server/data/db.json, override with HAC_DB_FILE) so the server is
 *   fully testable anywhere with zero setup.
 * The Supabase REST mode lives in src/supabase-store.js (same interface;
 * server.js picks the backend by env: DATABASE_URL -> this store's pg
 * mode, SUPABASE_URL+SUPABASE_SERVICE_KEY -> supabase-store, else JSON).
 *
 * Account record shape (all backends) -- see src/accounts.js:
 *   { uid, deviceId, firebaseUid|null, googleName, googleEmail, name,
 *     coins, totalEarned, wins, losses, matchesPlayed,
 *     coinWindowStart (unix s), coinMatchCount, friends: [uid...],
 *     lastSpin, owned {}, equipped (itemId|null), quests {...},
 *     achievements {...}, stats {...}, recentPlayers [{uid,name,ts}],
 *     createdAt }
 */
const fs = require('fs');
const path = require('path');
const accounts = require('./accounts');

function jsonCol(v) {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (e) { return undefined; }
  }
  return v;
}

function rowToAccount(r) {
  if (!r) return null;
  const friends = jsonCol(r.friends);
  const recentPlayers = jsonCol(r.recent_players);
  const owned = jsonCol(r.owned);
  const quests = jsonCol(r.quests);
  const achievementsCol = jsonCol(r.achievements);
  const stats = jsonCol(r.stats);
  return accounts.ensureShape({
    uid: r.uid,
    deviceId: r.device_id || null,
    firebaseUid: r.firebase_uid || null,
    googleName: r.google_name || null,
    googleEmail: r.google_email || null,
    name: r.name,
    coins: Number(r.coins) || 0,
    totalEarned: Number(r.total_earned) || 0,
    wins: Number(r.wins) || 0,
    losses: Number(r.losses) || 0,
    matchesPlayed: Number(r.matches_played) || 0,
    coinWindowStart: Number(r.coin_window_start) || 0,
    coinMatchCount: Number(r.coin_match_count) || 0,
    friends: Array.isArray(friends) ? friends : [],
    recentPlayers: Array.isArray(recentPlayers) ? recentPlayers : [],
    lastSpin: Number(r.last_spin) || 0,
    owned: (owned && typeof owned === 'object' && !Array.isArray(owned)) ? owned : {},
    equipped: r.equipped || null,
    quests: (quests && typeof quests === 'object') ? quests : undefined,
    achievements: (achievementsCol && typeof achievementsCol === 'object') ? achievementsCol : undefined,
    stats: (stats && typeof stats === 'object') ? stats : undefined,
    createdAt: Number(r.created_at) || 0,
  });
}

function accountToRow(a) {
  accounts.ensureShape(a);
  return [
    a.uid, a.deviceId, a.firebaseUid, a.googleName, a.googleEmail, a.name,
    a.coins, a.totalEarned, a.wins, a.losses, a.matchesPlayed,
    a.coinWindowStart, a.coinMatchCount, JSON.stringify(a.friends || []),
    a.lastSpin || 0, JSON.stringify(a.owned || {}), a.equipped,
    JSON.stringify(a.quests), JSON.stringify(a.achievements), JSON.stringify(a.stats),
    a.createdAt || 0, JSON.stringify(a.recentPlayers || []),
  ];
}

const INSERT_SQL =
  `INSERT INTO accounts (uid, device_id, firebase_uid, google_name, google_email, name,
   coins, total_earned, wins, losses, matches_played, coin_window_start, coin_match_count,
   friends, last_spin, owned, equipped, quests, achievements, stats, created_at,
   recent_players)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`;

const UPDATE_SQL =
  `UPDATE accounts SET firebase_uid=$2, google_name=$3, google_email=$4, name=$5,
   coins=$6, total_earned=$7, wins=$8, losses=$9, matches_played=$10,
   coin_window_start=$11, coin_match_count=$12, friends=$13, last_spin=$14,
   owned=$15, equipped=$16, quests=$17, achievements=$18, stats=$19,
   recent_players=$20 WHERE uid=$1`;

class Store {
  constructor() {
    this.mode = 'json';
    this.file = process.env.HAC_DB_FILE || path.join(__dirname, '..', 'data', 'db.json');
    this.accounts = new Map(); // uid -> account (json mode cache)
    this.byDevice = new Map(); // deviceId -> uid
    this.pool = null;
    this._saveTimer = null;
  }

  async init() {
    if (process.env.DATABASE_URL) {
      try {
        const { Pool } = require('pg');
        this.pool = new Pool({
          connectionString: process.env.DATABASE_URL,
          ssl: { rejectUnauthorized: false }, // Supabase requires SSL
          max: 4,
        });
        await this.pool.query('SELECT 1');
        this.mode = 'pg';
        console.log('[store] persistence: Supabase Postgres (DATABASE_URL)');
        return;
      } catch (e) {
        console.warn('[store] DATABASE_URL set but Postgres unavailable, falling back to JSON file:', e.message);
        this.pool = null;
      }
    }
    console.log('[store] persistence: JSON file at', this.file);
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      for (const rawAcc of data.accounts || []) {
        const acc = accounts.ensureShape(rawAcc);
        this.accounts.set(acc.uid, acc);
        if (acc.deviceId) this.byDevice.set(acc.deviceId, acc.uid);
      }
      console.log(`[store] loaded ${this.accounts.size} accounts from disk`);
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('[store] db file unreadable, starting fresh:', e.message);
    }
  }

  _scheduleSave() {
    if (this.mode !== 'json') return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ accounts: [...this.accounts.values()], matches: this.matchLog || [] }, null, 1));
        fs.renameSync(tmp, this.file);
      } catch (e) {
        console.warn('[store] save failed:', e.message);
      }
    }, 250);
  }

  async getByDevice(deviceId) {
    if (this.mode === 'pg') {
      const r = await this.pool.query('SELECT * FROM accounts WHERE device_id = $1', [deviceId]);
      return r.rows.length ? rowToAccount(r.rows[0]) : null;
    }
    const uid = this.byDevice.get(deviceId);
    return uid ? this.accounts.get(uid) || null : null;
  }

  async getByUid(uid) {
    if (this.mode === 'pg') {
      const r = await this.pool.query('SELECT * FROM accounts WHERE uid = $1', [uid]);
      return r.rows.length ? rowToAccount(r.rows[0]) : null;
    }
    return this.accounts.get(uid) || null;
  }

  /** Phase 4: Google link conflict check (one Firebase uid = one account). */
  async getByFirebaseUid(firebaseUid) {
    if (!firebaseUid) return null;
    if (this.mode === 'pg') {
      const r = await this.pool.query('SELECT * FROM accounts WHERE firebase_uid = $1', [firebaseUid]);
      return r.rows.length ? rowToAccount(r.rows[0]) : null;
    }
    for (const acc of this.accounts.values()) {
      if (acc.firebaseUid === firebaseUid) return acc;
    }
    return null;
  }

  async create(acc) {
    if (this.mode === 'pg') {
      await this.pool.query(INSERT_SQL, accountToRow(acc));
    } else {
      this.accounts.set(acc.uid, acc);
      if (acc.deviceId) this.byDevice.set(acc.deviceId, acc.uid);
      this._scheduleSave();
    }
    return acc;
  }

  /** Append one finished-match row (audit log). Never throws. */
  async recordMatch(row) {
    try {
      if (this.mode === 'pg') {
        await this.pool.query(
          `INSERT INTO match_history (match_id, mode, is_room, winner_team, winner_uids,
           player_uids, rewards, walkover, disconnect_win, finished_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [row.matchId, row.mode, row.isRoom, row.winnerTeam, row.winnerUids,
           row.playerUids, JSON.stringify(row.rewards || {}), row.walkover,
           row.disconnectWin, row.finishedAt]);
      } else {
        this.matchLog = this.matchLog || [];
        this.matchLog.push(row);
        if (this.matchLog.length > 200) this.matchLog.splice(0, this.matchLog.length - 200);
        this._scheduleSave();
      }
    } catch (e) {
      console.warn('[store] recordMatch failed:', e.message);
    }
  }

  async save(acc) {
    if (this.mode === 'pg') {
      const row = accountToRow(acc);
      // UPDATE_SQL params: $1=uid, then the mutable fields in row order
      // minus deviceId and createdAt.
      await this.pool.query(UPDATE_SQL, [
        row[0], row[2], row[3], row[4], row[5], row[6], row[7], row[8], row[9],
        row[10], row[11], row[12], row[13], row[14], row[15], row[16], row[17],
        row[18], row[19], row[21],
      ]);
    } else {
      this.accounts.set(acc.uid, acc);
      this._scheduleSave();
    }
  }

  /**
   * LeaderboardService port: Top Wins + Top Coins EARNED (TotalEarned).
   * Returns { wins: [{uid,name,score}], coins: [{uid,name,score}] }.
   */
  async leaderboard(limit = 10) {
    if (this.mode === 'pg') {
      const w = await this.pool.query(
        'SELECT uid, name, wins AS score FROM accounts ORDER BY wins DESC, uid ASC LIMIT $1', [limit]);
      const c = await this.pool.query(
        'SELECT uid, name, total_earned AS score FROM accounts ORDER BY total_earned DESC, uid ASC LIMIT $1', [limit]);
      const map = (rows) => rows.map((r) => ({ uid: r.uid, name: r.name, score: Number(r.score) || 0 }));
      return { wins: map(w.rows), coins: map(c.rows) };
    }
    const all = [...this.accounts.values()];
    const by = (key) => all.slice()
      .sort((a, b) => ((b[key] || 0) - (a[key] || 0)) || (a.uid < b.uid ? -1 : 1))
      .slice(0, limit)
      .map((a) => ({ uid: a.uid, name: a.name, score: a[key] || 0 }));
    return { wins: by('wins'), coins: by('totalEarned') };
  }
}

module.exports = { Store, rowToAccount, accountToRow };
