# Hero Auction Clash — Game Server (Phase 2)

Authoritative Node.js WebSocket server for the Godot client. One process:
HTTP status + one WS endpoint. No framework beyond `ws` (and `pg` only
when a database is configured).

## Run

```bash
npm install
node server.js            # PORT env (default 8080)
curl http://127.0.0.1:8080/health
```

Persistence: with no env, accounts live in `data/db.json` (created on
first save). With `DATABASE_URL` set (Supabase Postgres), accounts and
match history go to Postgres — run `sql/schema.sql` once first. If the
DB is unreachable the server logs a warning and falls back to the JSON
file; the game never blocks on the database.

Test pacing: `HAC_FAST=1` shortens result pauses / battle pacing /
rematch window (rules and timers that decide outcomes are unchanged).

## Protocol (JSON over WebSocket)

Client → server:
| Message | Fields | Meaning |
|---|---|---|
| `hello` | `deviceId`, `name?` | First message. Server returns the guest account for this device (creating it on first sight). |
| `set_name` | `name` | Rename (2–20 chars). |
| `queue` | `mode`: solo/duo/squad | Join a matchmaking queue. |
| `queue_cancel` | | Leave the queue. |
| `room_create` | `mode` | Create a private room, get a 5-char code. |
| `room_join` | `code` | Join by code. Errors are the exact Roblox strings: `Room nahi mila` / `Room full` / `Match shuru ho chuka`. |
| `room_leave` | | Leave the room (host migrates to the oldest member). |
| `room_start` | | Host only: start the room match (needs ≥ 2 members). |
| `action` | `action`: Bid1/Bid5/BuyNow/Pass/Accept/Decline/Ready… | Auction intentions only — the server validates budget, phase and turn. (`Accept`/`Decline` answer an offer; `ready` is sent as its own message, below.) |
| `ready` | `ready`: bool | Rematch vote on the result screen. |
| `leave_match` | | Forfeit the current match (Roblox rules). |
| `chat` | `channel`: lobby/team/room, `text` (≤200) | Phase 3 text chat. Team = your current match team only (dies with the match); rate limit 5 msgs / 5 s. |
| `friend_add` | `uid` | Add a friend by UID (stored on the account). |
| `friend_list` | | → `friends` with live online status. |
| `friend_invite` | `uid` | Create/reuse your room and invite the friend to it. |
| `friend_invite_accept` / `friend_invite_decline` | `code` | Answer an invite (accept joins the room). |
| `ping` | | → `pong`. |
| `meta_state` | | Phase 4: → `meta_state` {spin, shop, quests, achievements, stats} (also pushed on welcome and after every change). |
| `spin` / `spin_done` | | Daily Spin: server rolls (Roblox weights), sets LastSpin BEFORE the result, awards on `spin_done` or after 8 s — exactly once. |
| `shop_buy` / `shop_equip` / `shop_unequip` | `itemId` | Dress Shop: server-validated (TrySpend, never negative, one equipped slot; Impossible Crown equip needs the Slayer unlock). |
| `quest_claim` / `achievement_claim` | `questId` / `achievementId` | Claim-once rewards (Roblox QuestService semantics). |
| `leaderboard` | | → top 10 by Wins and by Coins EARNED (TotalEarned). |
| `matches_list` / `spectate` / `spectate_stop` | `matchId` | Spectate a live match read-only (max 10/match); spectators receive the normal state stream + `spectate_start`/`spectate_end`. |
| `impossible_cleared` | | Offline Impossible win report: sets ONLY the Impossible Slayer unlock flag on the account (the +5000 is paid by the local offline economy). |
| `link_google` | `code` | Link the 6-digit code from the `/auth/google` page (Firebase device-code linking; the HAC- UID stays). |
| `team_create` | `mode`: duo/squad | Team Update: create a Team-Code party (FF/BGMI style) → `team_state` with a 6-char code. A team is a party for PUBLIC matchmaking — NOT a private room. |
| `team_join` | `code` | Join a party by its 6-char code. Errors: `Team nahi mila` / `Team full hai` / `Team match me hai`. One team per player. |
| `team_leave` / `team_ready` | `ready`: bool | Leave the party (leadership passes in join order); toggle your ready flag (display only). |
| `team_start` | | Leader only: the whole party queues together and always lands on the SAME team; strangers fill the rest. Leader `queue_cancel` cancels for everyone. Idle lobby teams dissolve after 30 min. |
| `team_invite` / `team_invite_accept` / `team_invite_decline` | `uid` / `code` | Invite any online player to your team (60 s TTL; no team yet → a Duo team is auto-created). Accept = `team_join` by the invite code. |
| `social_enter` / `social_leave` | | Enter/leave the slide-over Social Lobby (instances of 20, sharded). → full `social_roster` on every change. You only appear after entering yourself. |
| `social_sit` / `social_stand` | `seat`: `T<1-6>-<n>` | Sit at a chair (layout: T1/T2 ×2, T3/T4 ×3, T5/T6 ×4) or stand up. No free walking by design. |
| `social_table_start` | | Seated at a table with ≥ 2 seated: start a match of EXACTLY the seated players (2 → solo 1v1, 3 → duo 2v1, 4 → duo 2v2). |
| `recent_players` | | → `recent_players` [{uid, name, online}] — co-players from your recent matches (recorded at every match start, cap 12). |
| *(binary frame)* | `[0x56][PCM]` | Push-to-talk voice: mono 11025 Hz 16-bit PCM, relayed ONLY to current teammates as `[0x56][uidLen][uid][PCM]`. ≤8192 B payload, ≤24 frames + ≤48 KB per second; dropped when not in a match. |

Server → client:
`welcome` {profile, online} • `profile` • `online_count` •
`queue_state` {queued, mode, found, needed} • `room_state` {inRoom,
code, mode, hostUid, members, capacity, started} • `match_start`
{matchId, mode, isRoom, teams:{A,B}} • `auction_state` {phase, lot,
char, price, highestUid, offerToUid, timeLeft, duration, players[]} •
`announce` {text} (auctioneer lines) • `auction_result` •
`battle_start` {rosters} • `battle_event` {kind: fight_start / attack /
rest / ko, …} • `match_end` {winnerTeam, winnerText, rewards[],
walkover, disconnectWin, rematchSeconds} • `rematch_state` {readyCount,
readyUids} • `match_closed` • `error` {message} • `chat` {channel,
from{uid,name}, text, ts} • `chat_history` {messages[]} (last 30 lobby
messages, sent on connect) • `friends` {friends[{uid,name,online}]} •
`friend_invite` {fromUid, fromName, code} • `friend_invite_sent` •
`friend_invite_declined` {byUid, byName} • `meta_state` {meta} •
`toast` {text} (quest/achievement unlock notices) • `spin_result`
{coins, segmentIndex, nextSpinAt} • `spin_awarded` {coins} •
`spin_error` {message, nextSpinAt} • `shop_result` / `claim_result`
{ok, message} • `leaderboard` {wins[], coins[]} • `matches_list`
{matches[]} • `spectate_start` / `spectate_end` • `link_result`
{ok, message} • `team_state` {inTeam, code, mode, leaderUid, state,
members[{uid,name,ready}], capacity} (broadcast on every team change) •
`team_invite` {fromUid, fromName, code, mode} • `team_invite_sent` •
`team_invite_declined` {byUid, byName} • `social_roster` {instanceId,
layout{tables[{id,size,seats[]}]}, players[{uid, name, equipped,
seat}]} • `social_left` • `recent_players` {players[{uid, name,
online, ts}]}.

HTTP: `GET /health` • `GET /auth/google` (Firebase sign-in page; needs
`FIREBASE_WEB_CONFIG`) • `POST /auth/code` {idToken} → {code} (the
server verifies the Firebase ID token itself against Google's public
certs — no firebase-admin, no service account).

## Rules (ported 1:1 from the Roblox version)

- Auction: $100 budget per player, max 7 fighters, 15 s rounds, Bid
  +$1/+$5, BuyNow at current price, Pass; a bid + everyone else out =
  instant win; no bid + exactly one eligible player left = 8 s offer.
- Battle: winner-stays 1v1, HP + stamina carry over, tier HP
  C75/B90/A105/S125/GOATED150, 40-turn cap → HP-% tiebreak. **Team
  rule:** each team's roster is its members' drafted fighters pooled
  in global draft order; the champion faces the next fighter from the
  opposing team's queue.
- Coins (human matches): winner +50, non-forfeited loser +15; private
  rooms ×0.25 (floor); walkover = 0 and no stats; disconnect-win = win
  stat, 0 coins; auction abort = winner declared, no coins/stats. All
  awards pass the hourly cap: max 20 coin-earning matches per rolling
  hour (Roblox `DataService.AwardMatchCoins`).
- Disconnect mid-match = forfeit. A watchdog force-progresses any
  phase that stalls (auction round > 60 s, battle silent > 45 s,
  result screen > 40 s). Sessions with > 50 invalid calls are dropped
  (Roblox SecurityService posture).

## Files

```
server.js            entry: HTTP + WS + session routing
src/store.js         JSON file store / Supabase Postgres (pg)
src/accounts.js      guest accounts, UID, coin cap, stats
src/matchmaking.js   queues (solo/duo/squad) + rooms
src/match.js         one match: auction -> team battle -> rewards -> rematch
src/social.js        Phase 3: chat channels, voice relay, friends/invites
src/teams.js         Team Update: Team-Code parties (codes, invites, party queue)
src/sociallobby.js   Team Update: social lobby presence, seats, table matches
src/meta.js          Phase 4: spin / dress shop / quests / achievements
src/auth.js          Phase 4: Google device-code linking (JWKS verify)
src/supabase-store.js Phase 4: same store interface over PostgREST (schema hac)
src/battle-logic.js  BattleLogic port (numbers identical to the game)
data/game-data.json  roster + balance, generated from the Roblox Lua
                     source by ../tools/gen_server_data.py -- do not edit
sql/schema.sql       accounts + match_history for Supabase (pg mode)
sql/supabase-hac-schema.sql  schema `hac` for the REST store (run once)
tests/online_test.js protocol-level end-to-end test (spawns the server)
tests/social_test.js Phase 3 test: chat isolation, voice relay, friends
tests/meta_test.js   Phase 4 test: spin/shop/quests/achievements/leaderboard
tests/spectate_test.js Phase 4 test: read-only spectate + 10-cap
tests/auth_test.js   Phase 4 test: Google link flow (HAC_AUTH_TEST=1)
tests/supabase_store_test.js Phase 4 test: REST store vs mock PostgREST
tests/room_reward_test.js Phase 4 test: room x0.25 + match hooks + cap
tests/team_test.js   Team Update test: team codes, party matchmaking, invites, expiry
tests/social_lobby_test.js Team Update test: presence, seats, table matches, sharding
```
