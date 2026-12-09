-- Hero Auction Clash — Supabase Postgres schema (Phase 2).
-- Run this once in the Supabase SQL editor (or psql) for the project whose
-- DATABASE_URL you give the server. The server also runs WITHOUT any
-- database (JSON-file fallback), so this is only for production persistence.
-- Tables: accounts (players + wallet + stats), match_history (audit log).

create table if not exists public.accounts (
  uid               text primary key,              -- "HAC-XXXXXX" (server-issued)
  device_id         text unique,                   -- guest device id (null after Google link + device change)
  firebase_uid      text unique,                   -- set when Google sign-in is linked (Phase 2 hook)
  name              text not null default 'Player',
  coins             integer not null default 0,
  wins              integer not null default 0,
  losses            integer not null default 0,
  matches_played    integer not null default 0,
  coin_window_start integer not null default 0,    -- hourly coin-cap window (unix seconds)
  coin_match_count  integer not null default 0,    -- coin-earning matches used in the window (cap 20)
  friends           jsonb not null default '[]',   -- Phase 3: ["HAC-XXXXXX", ...] friend UIDs
  created_at        integer not null default 0
);

-- Phase 3 migration for databases created in Phase 2:
alter table public.accounts add column if not exists friends jsonb not null default '[]';

-- Phase 4 migration: Google link profile + spin/shop/quests/achievements/
-- stats blobs + total earned (leaderboard "coins" board = coins EARNED).
alter table public.accounts add column if not exists google_name text;
alter table public.accounts add column if not exists google_email text;
alter table public.accounts add column if not exists total_earned integer not null default 0;
alter table public.accounts add column if not exists last_spin integer not null default 0;
alter table public.accounts add column if not exists owned jsonb not null default '{}';
alter table public.accounts add column if not exists equipped text;
alter table public.accounts add column if not exists quests jsonb not null default '{}';
alter table public.accounts add column if not exists achievements jsonb not null default '{}';
alter table public.accounts add column if not exists stats jsonb not null default '{}';

-- Team Update migration: recent co-players for the social lobby panel.
alter table public.accounts add column if not exists recent_players jsonb not null default '[]';

create index if not exists accounts_device_idx on public.accounts (device_id);
create index if not exists accounts_firebase_idx on public.accounts (firebase_uid);

create table if not exists public.match_history (
  id            bigint generated always as identity primary key,
  match_id      text not null,
  mode          text not null,                     -- solo | duo | squad
  is_room       boolean not null default false,
  winner_team   text,                              -- 'A' | 'B' | null (no contest / abort)
  winner_uids   text[] not null default '{}',
  player_uids   text[] not null default '{}',
  rewards       jsonb not null default '{}',       -- { uid: coinsAwarded }
  walkover      boolean not null default false,
  disconnect_win boolean not null default false,
  finished_at   integer not null default 0
);

create index if not exists match_history_match_idx on public.match_history (match_id);

-- The server connects with the service_role / direct connection string and
-- needs plain table access (RLS stays off for these server-only tables, or
-- add a service_role bypass policy if you enable RLS).
grant all on public.accounts to service_role;
grant all on public.match_history to service_role;
