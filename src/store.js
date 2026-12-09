'use strict';
/**
 * Persistence layer.
 * - If DATABASE_URL is set AND the `pg` package loads, accounts live in
 *   Supabase Postgres (schema: server/sql/schema.sql).
 * - Otherwise everything runs on a local JSON file (default
 *   server/data/db.json, override with HAC_DB_FILE) so the server is
 *   fully testable anywhere with zero setup.
 * Account record shape (both backends):
 *   { uid, deviceId, firebaseUid|null, name, coins, wins, losses,
 *     matchesPlayed, coinWindowStart (unix s), coinMatchCount,
 *     friends: [uid, ...] (Phase 3), createdAt }
 */
const fs = require('fs');
const path = require('path');

class Store {
  constructor() {
    this.mode = 'json';
    this.file = process.env.HAC_DB_FILE || path.join(__dirname, '..', 'data', 'db.json');
    this.accounts = new Map(); // uid -> account (json mode cache / pg write-through cache)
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
      for (const acc of data.accounts || []) {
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

  async create(acc) {
    if (this.mode === 'pg') {
      await this.pool.query(
        `INSERT INTO accounts (uid, device_id, firebase_uid, name, coins, wins, losses,
         matches_played, coin_window_start, coin_match_count, friends, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [acc.uid, acc.deviceId, acc.firebaseUid, acc.name, acc.coins, acc.wins, acc.losses,
         acc.matchesPlayed, acc.coinWindowStart, acc.coinMatchCount,
         JSON.stringify(acc.friends || []), acc.createdAt]);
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
      await this.pool.query(
        `UPDATE accounts SET firebase_uid=$2, name=$3, coins=$4, wins=$5, losses=$6,
         matches_played=$7, coin_window_start=$8, coin_match_count=$9,
         friends=$10 WHERE uid=$1`,
        [acc.uid, acc.firebaseUid, acc.name, acc.coins, acc.wins, acc.losses,
         acc.matchesPlayed, acc.coinWindowStart, acc.coinMatchCount,
         JSON.stringify(acc.friends || [])]);
    } else {
      this.accounts.set(acc.uid, acc);
      this._scheduleSave();
    }
  }
}

function rowToAccount(r) {
  let friends = r.friends;
  if (typeof friends === 'string') {
    try { friends = JSON.parse(friends); } catch (e) { friends = []; }
  }
  return {
    uid: r.uid, deviceId: r.device_id, firebaseUid: r.firebase_uid, name: r.name,
    coins: r.coins, wins: r.wins, losses: r.losses, matchesPlayed: r.matches_played,
    coinWindowStart: r.coin_window_start, coinMatchCount: r.coin_match_count,
    friends: Array.isArray(friends) ? friends : [],
    createdAt: r.created_at,
  };
}

module.exports = { Store };
