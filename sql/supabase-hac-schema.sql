-- Hero Auction Clash — Supabase PostgREST schema (Phase 4).
-- Run this ONCE in the Supabase SQL editor of the project whose
-- SUPABASE_URL + SUPABASE_SERVICE_KEY you give the server. The server's
-- src/supabase-store.js talks to these tables over PostgREST in the
-- dedicated `hac` schema (mirrors public-schema sql/schema.sql).
-- After running: also expose the `hac` schema in PostgREST —
-- Dashboard -> Settings -> API -> "Exposed schemas" must include `hac`
-- (Supabase usually adds new schemas automatically; check if requests
-- return 404/PGRST106).

create schema if not exists hac;

create table if not exists hac.accounts (
  uid               text primary key,              -- "HAC-XXXXXX" (server-issued)
  device_id         text unique,                   -- guest device id
  firebase_uid      text unique,                   -- set when Google sign-in is linked
  google_name       text,                          -- Google profile name at link time
  google_email      text,                          -- Google email at link time
  name              text not null default 'Player',
  coins             integer not null default 0,
  total_earned      integer not null default 0,    -- leaderboard: Top Coins EARNED
  wins              integer not null default 0,
  losses            integer not null default 0,
  matches_played    integer not null default 0,
  coin_window_start integer not null default 0,    -- hourly coin-cap window (unix seconds)
  coin_match_count  integer not null default 0,    -- coin-earning matches in window (cap 20)
  friends           jsonb not null default '[]',   -- ["HAC-XXXXXX", ...] friend UIDs
  last_spin         integer not null default 0,    -- last daily-spin time (unix seconds)
  owned             jsonb not null default '{}',   -- { itemId: true } dress-shop purchases
  equipped          text,                          -- equipped cosmetic itemId (one slot)
  quests            jsonb not null default '{}',   -- {day, assigned[], progress{}, claimed{}}
  achievements      jsonb not null default '{}',   -- {unlocked{}, claimed{}}
  stats             jsonb not null default '{}',   -- {currentStreak, bestStreak, totalCharsBought, charBuyCounts{}, favCharacter}
  recent_players    jsonb not null default '[]',   -- Team Update: [{uid, name, ts}] recent co-players
  created_at        integer not null default 0
);

-- Team Update migration for hac.accounts tables created in Phase 4:
alter table hac.accounts add column if not exists recent_players jsonb not null default '[]';

create index if not exists accounts_device_idx on hac.accounts (device_id);
create index if not exists accounts_firebase_idx on hac.accounts (firebase_uid);
create index if not exists accounts_wins_idx on hac.accounts (wins desc);
create index if not exists accounts_earned_idx on hac.accounts (total_earned desc);

create table if not exists hac.match_history (
  id             bigint generated always as identity primary key,
  match_id       text not null,
  mode           text not null,                    -- solo | duo | squad
  is_room        boolean not null default false,
  winner_team    text,                             -- 'A' | 'B' | null (no contest / abort)
  winner_uids    text[] not null default '{}',
  player_uids    text[] not null default '{}',
  rewards        jsonb not null default '{}',      -- { uid: coinsAwarded }
  walkover       boolean not null default false,
  disconnect_win boolean not null default false,
  finished_at    integer not null default 0
);

create index if not exists match_history_match_idx on hac.match_history (match_id);

-- PostgREST serves the API roles; the server uses the service_role key,
-- which still needs schema usage + table grants (RLS can stay off for
-- these server-only tables; service_role bypasses RLS if you enable it).
grant usage on schema hac to service_role, anon, authenticated;
grant all on all tables in schema hac to service_role;
grant all on all sequences in schema hac to service_role;
