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
| `ping` | | → `pong`. |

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
readyUids} • `match_closed` • `error` {message}.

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
src/battle-logic.js  BattleLogic port (numbers identical to the game)
data/game-data.json  roster + balance, generated from the Roblox Lua
                     source by ../tools/gen_server_data.py -- do not edit
sql/schema.sql       accounts + match_history for Supabase
tests/online_test.js protocol-level end-to-end test (spawns the server)
```
