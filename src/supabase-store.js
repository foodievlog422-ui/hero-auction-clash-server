'use strict';
/**
 * Permanent storage over Supabase PostgREST (Phase 4) -- same store
 * interface as src/store.js (init/getByDevice/getByUid/getByFirebaseUid/
 * create/save/recordMatch/leaderboard, .mode) but talking HTTP to
 * `${SUPABASE_URL}/rest/v1` with the service_role key, in the dedicated
 * `hac` schema (tables hac.accounts / hac.match_history -- DDL in
 * server/sql/supabase-hac-schema.sql, run once by the parent in the
 * Supabase SQL editor).
 *
 * Env: SUPABASE_URL + SUPABASE_SERVICE_KEY. server.js selects this
 * store when both are set (and DATABASE_URL is not -- pg wins first,
 * per the Phase 4 spec order: DATABASE_URL -> pg, SUPABASE -> REST,
 * else JSON file).
 *
 * PostgREST schema selection: reads send `Accept-Profile: hac`, writes
 * send `Content-Profile: hac`. The service key bypasses RLS; the schema
 * still needs `grant usage` + table grants for service_role (in the SQL
 * file -- same lesson as the Phase 2 public-schema grants).
 */
const { rowToAccount } = require('./store');
const accounts = require('./accounts');

class SupabaseStore {
  constructor(opts = {}) {
    this.mode = 'supabase';
    this.base = (opts.url || process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    this.key = opts.key || process.env.SUPABASE_SERVICE_KEY || '';
    this.fetch = opts.fetch || globalThis.fetch;
    if (!this.base || !this.key) {
      throw new Error('SupabaseStore needs SUPABASE_URL + SUPABASE_SERVICE_KEY');
    }
    if (typeof this.fetch !== 'function') {
      throw new Error('SupabaseStore needs global fetch (Node >= 18)');
    }
  }

  async init() {
    // Cheap reachability probe: one row, uid only. A failure here is
    // fatal on purpose -- silently falling back to a local JSON file on
    // the production host would LOSE accounts; better to crash loudly.
    await this._get('accounts', 'select=uid&limit=1');
    console.log('[store] persistence: Supabase REST (schema hac) at', this.base);
  }

  _headers(write) {
    const h = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      Accept: 'application/json',
    };
    if (write) {
      h['Content-Type'] = 'application/json';
      h['Content-Profile'] = 'hac';
    } else {
      h['Accept-Profile'] = 'hac';
    }
    return h;
  }

  async _get(table, query) {
    const res = await this.fetch(`${this.base}/rest/v1/${table}?${query}`, {
      headers: this._headers(false),
    });
    if (!res.ok) throw new Error(`PostgREST GET ${table} -> ${res.status}: ${await res.text()}`);
    return res.json();
  }

  async _post(table, body, prefer) {
    const headers = this._headers(true);
    if (prefer) headers.Prefer = prefer;
    const res = await this.fetch(`${this.base}/rest/v1/${table}`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`PostgREST POST ${table} -> ${res.status}: ${await res.text()}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async _patch(table, query, body) {
    const headers = this._headers(true);
    headers.Prefer = 'return=representation';
    const res = await this.fetch(`${this.base}/rest/v1/${table}?${query}`, {
      method: 'PATCH', headers, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`PostgREST PATCH ${table} -> ${res.status}: ${await res.text()}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  _row(a) {
    accounts.ensureShape(a);
    return {
      uid: a.uid, device_id: a.deviceId, firebase_uid: a.firebaseUid,
      google_name: a.googleName, google_email: a.googleEmail, name: a.name,
      coins: a.coins, total_earned: a.totalEarned, wins: a.wins, losses: a.losses,
      matches_played: a.matchesPlayed, coin_window_start: a.coinWindowStart,
      coin_match_count: a.coinMatchCount, friends: a.friends || [],
      recent_players: a.recentPlayers || [],
      last_spin: a.lastSpin || 0, owned: a.owned || {}, equipped: a.equipped,
      quests: a.quests, achievements: a.achievements, stats: a.stats,
      created_at: a.createdAt || 0,
    };
  }

  async _one(query) {
    const rows = await this._get('accounts', query);
    return rows.length ? rowToAccount(rows[0]) : null;
  }

  async getByDevice(deviceId) {
    if (!deviceId) return null;
    return this._one(`select=*&device_id=eq.${encodeURIComponent(deviceId)}&limit=1`);
  }

  async getByUid(uid) {
    if (!uid) return null;
    return this._one(`select=*&uid=eq.${encodeURIComponent(uid)}&limit=1`);
  }

  async getByFirebaseUid(firebaseUid) {
    if (!firebaseUid) return null;
    return this._one(`select=*&firebase_uid=eq.${encodeURIComponent(firebaseUid)}&limit=1`);
  }

  async create(acc) {
    await this._post('accounts', this._row(acc));
    return acc;
  }

  async save(acc) {
    const row = this._row(acc);
    delete row.uid;
    delete row.device_id;
    delete row.created_at;
    await this._patch('accounts', `uid=eq.${encodeURIComponent(acc.uid)}`, row);
  }

  /** Append one finished-match row (audit log). Never throws. */
  async recordMatch(row) {
    try {
      await this._post('match_history', {
        match_id: row.matchId, mode: row.mode, is_room: !!row.isRoom,
        winner_team: row.winnerTeam, winner_uids: row.winnerUids || [],
        player_uids: row.playerUids || [], rewards: row.rewards || {},
        walkover: !!row.walkover, disconnect_win: !!row.disconnectWin,
        finished_at: row.finishedAt,
      });
    } catch (e) {
      console.warn('[store] recordMatch failed:', e.message);
    }
  }

  async leaderboard(limit = 10) {
    const pick = (rows, key) => rows.map((r) => ({
      uid: r.uid, name: r.name, score: Number(r[key]) || 0,
    }));
    const wins = await this._get('accounts',
      `select=uid,name,wins&order=wins.desc,uid.asc&limit=${limit}`);
    const coins = await this._get('accounts',
      `select=uid,name,total_earned&order=total_earned.desc,uid.asc&limit=${limit}`);
    return { wins: pick(wins, 'wins'), coins: pick(coins, 'total_earned') };
  }
}

module.exports = { SupabaseStore };
