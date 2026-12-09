'use strict';
/**
 * Match -- the authoritative online match, a port of the Roblox
 * Main.server.lua match flow (runAuction / runBattle / handleMatchRewards /
 * endMatch rematch) to a 2-TEAM shape:
 *
 *   Solo = 1v1, Duo = 2v2, Squad = 4v4. Every PLAYER has their own $100
 *   budget and drafts their own fighters (max 7), exactly like Roblox.
 *
 * TEAM BATTLE RULE (the exact rule implemented here):
 *   Each team's battle roster = the pooled drafted fighters of its
 *   members, ordered by GLOBAL DRAFT SEQUENCE (the order in which
 *   fighters were sold across the whole auction -- each sale gets a
 *   sequence number). Forfeited members' fighters are excluded.
 *   The battle is Roblox winner-stays: a champion fighter faces the
 *   next fighter from the OPPOSING team's queue; the winner stays with
 *   HP + stamina carried over; the loser is out. First champion = the
 *   first fighter (draft order) of the first seat's team. A team wins
 *   when the opposing queue is empty and its champion is beaten / gone.
 *
 * Rewards (Roblox handleMatchRewards): winners +50, non-forfeited
 * losers +15, private-room matches x0.25 (floor), walkover (only one
 * team drafted anyone) = 0 coins and NO stats, disconnect-win (win
 * because the other team forfeited) = win stat counts, 0 coins.
 * Auction abort (players drop below 2 / a team empties mid-auction):
 * a winner is DECLARED on screen but gets NO coins and NO stat --
 * exactly the Roblox abort branch (endMatch without handleMatchRewards).
 * All coin awards pass through the hourly cap (accounts.awardMatchCoins).
 */
const BattleLogic = require('./battle-logic');
const accounts = require('./accounts');

const FAST = process.env.HAC_FAST === '1';
const T = {
  START_BUDGET: 100,
  MAX_TEAM: 7,
  ROUND_SECONDS: 15,
  OFFER_SECONDS: 8,
  RESULT_PAUSE: FAST ? 0.2 : 2.5,
  TICK: FAST ? 0.05 : 0.5,
  REMATCH_SECONDS: FAST ? 2.5 : 10,
  ATTACK_MS: FAST ? 60 : 1500,
  SUPER_MS: FAST ? 90 : 2400,
  REST_MS: FAST ? 40 : 900,
  FIGHT_INTRO_MS: FAST ? 60 : 1200,
  KO_MS: FAST ? 60 : 900,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Match {
  /**
   * players: [{ uid, name, team: 'A'|'B', send(obj), isConnected(), account }]
   * opts: { mode, isRoom, roomCode, store, onEnd }
   */
  constructor(players, opts) {
    this.id = 'm' + Math.random().toString(36).slice(2, 9);
    this.mode = opts.mode;
    this.isRoom = !!opts.isRoom;
    this.roomCode = opts.roomCode || null;
    this.store = opts.store;
    this.meta = opts.meta || null; // Phase 4: quests/achievements hooks
    this.onEnd = opts.onEnd || (() => {});
    this.players = players;
    this.spectators = new Map(); // uid -> {uid, name, send, isConnected, session}
    this._rosterSnapshot = null; // last battle_start rosters (spectator join)
    this.phase = 'Init'; // Auction | Battle | Ending | Done
    this.round = null;
    this.lastActivity = Date.now();
    this.roundStartedAt = 0;
    this.lastBattleEventAt = 0;
    this.endingStartedAt = 0;
    this._forceRoundEnd = false;
    this._forceBattleEnd = false;
    this._ended = false;
    this.rematchReady = new Map(); // uid -> bool
    this.lastAnnounce = '';
    this._resetState(players);
  }

  _resetState(players) {
    this.players = players;
    this.data = new Map(); // uid -> { budget, team: [], spent, forfeited }
    for (const p of players) {
      this.data.set(p.uid, { budget: T.START_BUDGET, team: [], spent: 0, forfeited: false });
    }
    this.draftSeq = 0;
    this.pendingForfeitWin = false;
  }

  // ------------------------------------------------------------- plumbing
  sendTo(player, msg) {
    try { player.send(msg); } catch (e) { /* socket dying; disconnect handler cleans up */ }
  }
  broadcast(msg) {
    this.lastActivity = Date.now();
    for (const p of this.players) if (p.isConnected()) this.sendTo(p, msg);
    for (const s of this.spectators.values()) if (s.isConnected()) this.sendTo(s, msg);
  }

  // ------------------------------------------------------------ spectate
  /** Phase 4 spectate: read-only stream, max 10 per match (task spec). */
  addSpectator(spec) {
    if (this.phase === 'Done' || this.phase === 'Init') return false;
    if (this.players.some((p) => p.uid === spec.uid)) return false;
    if (this.spectators.has(spec.uid)) return true;
    if (this.spectators.size >= 10) return false;
    this.spectators.set(spec.uid, spec);
    // Catch the joiner up with the current state:
    if (this.phase === 'Auction' && this.round) this.broadcastState();
    if (this.phase === 'Battle' && this._rosterSnapshot) {
      this.sendTo(spec, { t: 'battle_start', rosters: this._rosterSnapshot });
    }
    if (this.phase === 'Ending') {
      this.sendTo(spec, { t: 'spectate_end' });
      this.spectators.delete(spec.uid);
      if (spec.session) spec.session.spectating = null;
      return false;
    }
    return true;
  }

  removeSpectator(uid, silent = false) {
    const spec = this.spectators.get(uid);
    if (!spec) return;
    this.spectators.delete(uid);
    if (spec.session && spec.session.spectating === this) spec.session.spectating = null;
    if (!silent && spec.isConnected()) this.sendTo(spec, { t: 'spectate_end' });
  }

  _clearSpectators() {
    for (const spec of [...this.spectators.values()]) this.removeSpectator(spec.uid);
  }

  /** Toast helper for meta hooks (quests/achievements) -> one player. */
  _metaNotify(player, toasts) {
    if (!toasts || !toasts.length) return;
    for (const text of toasts) this.sendTo(player, { t: 'toast', text });
    if (player.session) {
      try { this.meta.pushState(player.session); } catch (e) { /* non-fatal */ }
    }
  }
  announce(text) {
    this.lastAnnounce = text;
    this.broadcast({ t: 'announce', text });
  }
  isForfeited(uid) { const d = this.data.get(uid); return !d || d.forfeited; }
  activePlayers() { return this.players.filter((p) => !this.isForfeited(p.uid) && p.isConnected()); }

  /** A player disconnected or chose to leave: Roblox forfeit rules. */
  handleLeave(uid) {
    const d = this.data.get(uid);
    if (!d || d.forfeited) return;
    d.forfeited = true;
    if (this.phase === 'Auction' && this.round) this.round.passed.add(uid);
    if (this.phase === 'Ending') this.rematchReady.set(uid, false);
    this.broadcastState();
  }

  // -------------------------------------------------------------- actions
  /** Returns true when the action was legal and applied. */
  handleAction(uid, rawAction) {
    const action = { Accept: 'AcceptOffer', Decline: 'DeclineOffer' }[rawAction] || rawAction;
    if (this.phase !== 'Auction' || !this.round) return false;
    const d = this.data.get(uid);
    if (!d || d.forfeited) return false;
    const r = this.round;
    if (r.phase === 'Bidding') {
      if (action === 'Bid1' || action === 'Bid5') {
        const inc = action === 'Bid1' ? 1 : 5;
        if (d.team.length >= T.MAX_TEAM || r.passed.has(uid)) return false;
        if (r.highest === uid) return false;
        if (d.budget < r.price + inc) return false;
        r.price += inc;
        r.highest = uid;
        this.announce(`🎤 ${this._name(uid)} ki boli — $${r.price}!`);
        this.broadcastState();
        return true;
      }
      if (action === 'BuyNow') {
        if (d.team.length >= T.MAX_TEAM || r.passed.has(uid)) return false;
        if (d.budget < r.price) return false;
        r.buyNowWinner = uid;
        this.broadcastState();
        return true;
      }
      if (action === 'Pass') {
        if (r.passed.has(uid)) return false;
        r.passed.add(uid);
        this.broadcastState();
        return true;
      }
      return false;
    }
    if (r.phase === 'Offer') {
      if (r.offerTo !== uid) return false;
      if (action === 'AcceptOffer') { r.offerAccepted = true; this.broadcastState(); return true; }
      if (action === 'DeclineOffer') { r.offerAccepted = false; this.broadcastState(); return true; }
      return false;
    }
    return false;
  }

  handleReady(uid, ready) {
    if (this.phase !== 'Ending') return;
    if (!this.data.has(uid)) return;
    this.rematchReady.set(uid, !!ready);
    this._broadcastRematch();
  }

  _name(uid) {
    const p = this.players.find((x) => x.uid === uid);
    return p ? p.name : uid;
  }

  // -------------------------------------------------------------- auction
  _isActive(uid, r) {
    const d = this.data.get(uid);
    if (!d || d.forfeited) return false;
    if (r.passed.has(uid)) return false;
    if (d.team.length >= T.MAX_TEAM) return false;
    if (r.highest === uid) return true;
    return d.budget >= r.price;
  }

  _publicChar(c) {
    const g = this.gameData;
    return {
      Name: c.Name, Title: c.Title || null, Franchise: c.Franchise,
      BasePrice: c.BasePrice, Tier: c.Tier, HP: g.balance.TierHP[c.Tier] || 90,
      Color: c.Color,
      Moves: { Basic1: c.Moves.Basic1.Name, Basic2: c.Moves.Basic2.Name, Super: c.Moves.Super.Name },
    };
  }

  broadcastState() {
    if (this.phase !== 'Auction' || !this.round) return;
    const r = this.round;
    const hp = r.highest ? this.players.find((p) => p.uid === r.highest) : null;
    this.broadcast({
      t: 'auction_state',
      phase: r.phase,
      lot: r.lot,
      char: this._publicChar(r.char),
      price: r.price,
      highestUid: r.highest || '',
      highestName: hp ? hp.name : '',
      offerToUid: r.offerTo || '',
      timeLeft: Math.max(0, Math.round(r.timeLeft * 10) / 10),
      duration: r.phase === 'Offer' ? T.OFFER_SECONDS : T.ROUND_SECONDS,
      announce: this.lastAnnounce,
      players: this.players.map((p) => {
        const d = this.data.get(p.uid);
        return {
          uid: p.uid, name: p.name, team: p.team, budget: d.budget,
          teamCount: d.team.length, spent: d.spent,
          passed: r.passed.has(p.uid), forfeited: d.forfeited,
          connected: p.isConnected(),
          equipped: p.account ? (p.account.equipped || null) : null,
          roster: d.team.map((c) => c.Name),
        };
      }),
    });
  }

  async runAuction(gameData) {
    this.gameData = gameData;
    this.phase = 'Auction';
    const pool = [...gameData.characters];
    // Fisher-Yates shuffle
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    let index = 0;

    while (true) {
      // Abort: fewer than 2 live players, or a team has nobody left.
      const live = this.activePlayers();
      const liveA = live.filter((p) => p.team === 'A').length;
      const liveB = live.filter((p) => p.team === 'B').length;
      if (live.length < 2 || liveA === 0 || liveB === 0) {
        const winnerTeam = liveA > 0 && liveB === 0 ? 'A' : (liveB > 0 && liveA === 0 ? 'B' : null);
        return { aborted: true, winnerTeam };
      }
      // End conditions (Roblox): all live players full / pool done / nobody affords cheapest
      const eligible = live.filter((p) => this.data.get(p.uid).team.length < T.MAX_TEAM);
      if (eligible.length === 0) break;
      if (index >= pool.length) break;
      let cheapest = Infinity;
      for (let i = index; i < pool.length; i++) cheapest = Math.min(cheapest, pool[i].BasePrice);
      if (!eligible.some((p) => this.data.get(p.uid).budget >= cheapest)) break;

      const char = pool[index++];
      const r = {
        char, lot: index, price: char.BasePrice, highest: null,
        passed: new Set(), buyNowWinner: null, offerTo: null,
        offerAccepted: null, phase: 'Bidding', timeLeft: T.ROUND_SECONDS,
      };
      this.round = r;
      this.roundStartedAt = Date.now();
      this._forceRoundEnd = false;
      this.announce(`🎤 Lot #${index} — ${char.Name}! ${char.Franchise} • ${char.Tier} tier — bidding $${char.BasePrice} se shuru!`);
      this.broadcastState();

      // ---- Bidding phase
      let elapsed = 0;
      let goingOnce = false;
      let immediateWin = false;
      while (elapsed < T.ROUND_SECONDS) {
        if (r.buyNowWinner || this._forceRoundEnd) break;
        const actives = this.players.filter((p) => this._isActive(p.uid, r));
        if (r.highest) {
          const others = actives.filter((p) => p.uid !== r.highest);
          if (others.length === 0) { immediateWin = true; break; }
        } else {
          if (actives.length === 0) break;
          if (actives.length === 1) { r.offerTo = actives[0].uid; r.phase = 'Offer'; break; }
        }
        r.timeLeft = T.ROUND_SECONDS - elapsed;
        if (r.highest && !goingOnce && r.timeLeft <= 4.0) {
          goingOnce = true;
          this.announce(`🎤 Going once… going twice… $${r.price}!`);
        }
        this.broadcastState();
        await sleep(T.TICK * 1000);
        elapsed += T.TICK;
        if (this.phase !== 'Auction') return { aborted: true, winnerTeam: null }; // torn down
      }

      let winner = null;
      const winPrice = r.price;
      if (r.buyNowWinner) {
        winner = r.buyNowWinner;
      } else if (r.phase === 'Offer' && r.offerTo) {
        // ---- Offer phase (8s)
        r.timeLeft = T.OFFER_SECONDS;
        this.announce(`🎤 Sirf ek hi bache — ${this._name(r.offerTo)} ko ${char.Name} $${r.price} me offer!`);
        this.broadcastState();
        let oe = 0;
        while (oe < T.OFFER_SECONDS) {
          if (r.offerAccepted !== null || this._forceRoundEnd) break;
          r.timeLeft = T.OFFER_SECONDS - oe;
          this.broadcastState();
          await sleep(T.TICK * 1000);
          oe += T.TICK;
          if (this.phase !== 'Auction') return { aborted: true, winnerTeam: null };
        }
        if (r.offerAccepted === true) {
          const d = this.data.get(r.offerTo);
          if (d && d.budget >= r.price && d.team.length < T.MAX_TEAM) winner = r.offerTo;
        }
      } else if (r.highest) {
        winner = r.highest;
      }

      // ---- Result
      let resultText;
      if (winner && this.data.get(winner)) {
        const d = this.data.get(winner);
        d.budget = Math.max(0, d.budget - winPrice);
        d.spent += winPrice;
        d.team.push({ ...char, draftSeq: ++this.draftSeq });
        // Phase 4: QuestService.RecordPurchase hook (Roblox Main calls it
        // on every sale with the post-sale team size + cumulative spend).
        if (this.meta) {
          const buyer = this.players.find((p) => p.uid === winner);
          if (buyer && buyer.account) {
            const toasts = this.meta.recordPurchase(buyer.account, char.Name, char.Tier, d.team.length, d.spent);
            this._metaNotify(buyer, toasts);
            try { await this.store.save(buyer.account); } catch (e) { /* non-fatal */ }
          }
        }
        resultText = r.buyNowWinner
          ? `🔨 BUY NOW! ${this._name(winner)} ne ${char.Name} ko $${winPrice} me turant liya!`
          : `🔨 SOLD! ${char.Name} → ${this._name(winner)} ($${winPrice})`;
        this.announce(resultText);
      } else {
        resultText = `🎤 Koi buyer nahi — ${char.Name} skip ho gaya.`;
        this.announce(resultText);
      }
      this.broadcast({
        t: 'auction_result', text: resultText, winnerUid: winner || '',
        charName: char.Name, price: winPrice, lot: index,
      });
      this.round = null;
      await sleep(T.RESULT_PAUSE * 1000);
    }
    return { aborted: false, winnerTeam: null };
  }

  // --------------------------------------------------------------- battle
  _fighterState(f) {
    return { HP: f.hp, Stamina: f.stamina, Tier: f.char.Tier, DamageMult: f.damageMult };
  }
  _fighterPublic(f) {
    const owner = this.players.find((p) => p.uid === f.ownerUid);
    return {
      fid: f.fid, name: f.char.Name, tier: f.char.Tier, color: f.char.Color,
      ownerUid: f.ownerUid, ownerName: this._name(f.ownerUid), team: f.team,
      ownerEquipped: owner && owner.account ? (owner.account.equipped || null) : null,
      maxHp: f.maxHp, hp: f.hp, stamina: Math.round(f.stamina),
    };
  }

  /** Keep the spectator-join roster snapshot roughly current. */
  _noteFighter(pub) {
    if (!this._rosterSnapshot) return;
    for (const team of ['A', 'B']) {
      const arr = this._rosterSnapshot[team] || [];
      const i = arr.findIndex((x) => x.fid === pub.fid);
      if (i >= 0) { arr[i] = pub; return; }
    }
  }

  async runBattle(gameData) {
    this.phase = 'Battle';
    const balance = gameData.balance;
    // Build team rosters: pooled fighters of non-forfeited members,
    // ordered by global draft sequence.
    const queues = { A: [], B: [] };
    for (const team of ['A', 'B']) {
      const roster = [];
      for (const p of this.players) {
        if (p.team !== team) continue;
        const d = this.data.get(p.uid);
        if (d.forfeited) continue; // Roblox: forfeited players' queues are cleared
        for (const c of d.team) roster.push({ char: c, ownerUid: p.uid, draftSeq: c.draftSeq });
      }
      roster.sort((a, b) => a.draftSeq - b.draftSeq);
      queues[team] = roster.map((r, i) => {
        const maxHp = balance.TierHP[r.char.Tier] || 90;
        return {
          fid: `${team}${i}`, char: r.char, ownerUid: r.ownerUid, team,
          maxHp, hp: maxHp, stamina: balance.StaminaMax, alive: true, damageMult: 1.0,
        };
      });
    }
    this._rosterSnapshot = { A: queues.A.map((f) => this._fighterPublic(f)), B: queues.B.map((f) => this._fighterPublic(f)) };
    this.broadcast({
      t: 'battle_start',
      rosters: this._rosterSnapshot,
    });
    this.lastBattleEventAt = Date.now();

    const contenders = ['A', 'B'].filter((t) => queues[t].length > 0);
    if (contenders.length === 0) {
      return { winnerTeam: null, walkover: true, noContest: true };
    }
    if (contenders.length === 1) {
      // Walkover: winner declared, NO rewards and NO stats (Roblox branch).
      return { winnerTeam: contenders[0], walkover: true, noContest: false };
    }

    let champ = queues[this.players[0].team].length > 0
      ? queues[this.players[0].team].shift()
      : queues[contenders[0]].shift();
    let fightNo = 0;

    const teamAlive = (t) => queues[t].length > 0 || (champ && champ.team === t && champ.alive);

    while (true) {
      // Clear queued fighters of players who forfeited mid-battle.
      for (const t of ['A', 'B']) {
        queues[t] = queues[t].filter((f) => !this.isForfeited(f.ownerUid));
      }
      if (champ && this.isForfeited(champ.ownerUid)) {
        champ.alive = false;
        champ = null;
        this.pendingForfeitWin = true;
      }
      const alive = ['A', 'B'].filter(teamAlive);
      if (this._forceBattleEnd) {
        // Watchdog jump-to-result: more alive fighters wins, then more HP.
        const score = (t) => queues[t].reduce((s, f) => s + f.hp, 0) + (champ && champ.team === t ? champ.hp : 0);
        const winT = alive.length === 1 ? alive[0] : (score('A') >= score('B') ? 'A' : 'B');
        return { winnerTeam: alive.length ? winT : null, walkover: false, disconnectWin: this.pendingForfeitWin };
      }
      if (alive.length === 0) return { winnerTeam: null, walkover: false, noContest: true };
      if (alive.length === 1) {
        return { winnerTeam: alive[0], walkover: false, disconnectWin: this.pendingForfeitWin };
      }
      if (!champ) {
        if (queues[alive[0]].length === 0) {
          return { winnerTeam: alive[0], walkover: true, noContest: false };
        }
        champ = queues[alive[0]].shift();
      }
      const oppTeam = champ.team === 'A' ? 'B' : 'A';
      if (queues[oppTeam].length === 0) {
        return { winnerTeam: champ.team, walkover: false, disconnectWin: this.pendingForfeitWin };
      }
      const challenger = queues[oppTeam].shift();
      fightNo += 1;
      champ = await this._runFight(champ, challenger, fightNo, balance);
    }
  }

  async _runFight(champ, chall, fightNo, balance) {
    const tierPower = this.gameData.tierPower;
    this.broadcast({
      t: 'battle_event', kind: 'fight_start', fightNo,
      a: this._fighterPublic(champ), b: this._fighterPublic(chall),
    });
    this.lastBattleEventAt = Date.now();
    await sleep(T.FIGHT_INTRO_MS);

    let first = champ;
    const pa = tierPower[champ.char.Tier] || 0;
    const pb = tierPower[chall.char.Tier] || 0;
    if (pb > pa) first = chall;
    else if (pa === pb && Math.random() < 0.5) first = chall;

    let winner = null;
    let turn = 0;
    while (turn < balance.MaxTurnsPerFight) {
      turn += 1;
      const attacker = (turn % 2 === 1) ? first : (first === champ ? chall : champ);
      const defender = attacker === champ ? chall : champ;
      // Mid-fight forfeit: the other fighter wins at once.
      if (this.isForfeited(attacker.ownerUid) || this.isForfeited(defender.ownerUid)) {
        winner = this.isForfeited(attacker.ownerUid) ? defender : attacker;
        this.pendingForfeitWin = true;
        break;
      }
      if (this._forceBattleEnd) { winner = champ.hp >= chall.hp ? champ : chall; break; }
      attacker.stamina = Math.min(balance.StaminaMax, attacker.stamina + balance.TurnRegen);
      const moveKey = BattleLogic.chooseMove(this._fighterState(attacker), this._fighterState(defender), balance);
      if (moveKey === 'Rest') {
        attacker.stamina = Math.min(balance.StaminaMax, attacker.stamina + balance.RestGain);
        this.broadcast({
          t: 'battle_event', kind: 'rest', fightNo,
          attackerFid: attacker.fid, attStamina: Math.round(attacker.stamina),
        });
        this.lastBattleEventAt = Date.now();
        await sleep(T.REST_MS);
      } else {
        const res = BattleLogic.resolveAttack(this._fighterState(attacker), this._fighterState(defender), moveKey, balance);
        attacker.stamina = Math.max(0, attacker.stamina - res.AttackerStaminaCost);
        defender.hp = Math.max(0, defender.hp - res.Damage);
        defender.stamina = Math.max(0, defender.stamina - res.DefenderStaminaLoss);
        this.broadcast({
          t: 'battle_event', kind: 'attack', fightNo,
          attackerFid: attacker.fid, defenderFid: defender.fid,
          moveKey, moveName: attacker.char.Moves[moveKey].Name,
          damage: res.Damage, dodged: res.Dodged, crit: res.Crit,
          attStamina: Math.round(attacker.stamina),
          defHp: defender.hp, defStamina: Math.round(defender.stamina),
          attHp: attacker.hp,
        });
        this._noteFighter(this._fighterPublic(defender));
        this._noteFighter(this._fighterPublic(attacker));
        // Phase 4: QuestService.RecordSuper hook (Roblox Main fires it on
        // every Super attack for the attacker's owner).
        if (moveKey === 'Super' && this.meta) {
          const owner = this.players.find((p) => p.uid === attacker.ownerUid);
          if (owner && owner.account) {
            const toasts = this.meta.recordSuper(owner.account);
            if (toasts.length) {
              this._metaNotify(owner, toasts);
              try { await this.store.save(owner.account); } catch (e) { /* non-fatal */ }
            }
          }
        }
        this.lastBattleEventAt = Date.now();
        await sleep(moveKey === 'Super' ? T.SUPER_MS : T.ATTACK_MS);
      }
      if (defender.hp <= 0) { winner = attacker; break; }
    }
    if (!winner) {
      // Time-up: higher HP % wins, then higher HP, then coin flip.
      const cp = champ.hp / champ.maxHp, xp = chall.hp / chall.maxHp;
      if (cp > xp) winner = champ;
      else if (xp > cp) winner = chall;
      else if (champ.hp !== chall.hp) winner = champ.hp > chall.hp ? champ : chall;
      else winner = Math.random() < 0.5 ? champ : chall;
    }
    const loser = winner === champ ? chall : champ;
    loser.alive = false;
    loser.hp = 0;
    this._noteFighter(this._fighterPublic(loser));
    this._noteFighter(this._fighterPublic(winner));
    this.broadcast({
      t: 'battle_event', kind: 'ko', fightNo,
      winnerFid: winner.fid, loserFid: loser.fid,
      winner: this._fighterPublic(winner),
    });
    this.lastBattleEventAt = Date.now();
    await sleep(T.KO_MS);
    return winner;
  }

  // -------------------------------------------------------------- rewards
  async applyRewards(result) {
    const rewards = [];
    if (!result.winnerTeam || result.walkover) return rewards;
    const factor = this.isRoom ? 0.25 : 1;
    for (const p of this.players) {
      if (!p.isConnected()) continue; // Roblox: sirf server me maujood players
      const d = this.data.get(p.uid);
      const isWinner = p.team === result.winnerTeam;
      accounts.recordMatchResult(p.account, isWinner, true);
      let amount = 0;
      if (isWinner) amount = result.disconnectWin ? 0 : 50;
      else if (!d.forfeited) amount = 15;
      amount = Math.floor(amount * factor);
      const awarded = accounts.awardMatchCoins(p.account, amount);
      rewards.push({ uid: p.uid, coins: awarded, capped: amount > 0 && awarded === 0 });
      // Phase 4: QuestService.RecordMatch -- Roblox order is
      // RecordMatchResult (above) -> coins -> RecordMatch. Walkover and
      // aborted matches never reach applyRewards (Roblox records
      // nothing there); disconnect-wins DO record (Roblox parity).
      let toasts = [];
      if (this.meta) toasts = this.meta.recordMatch(p.account, { won: isWinner });
      try { await this.store.save(p.account); } catch (e) { console.warn('[match] save failed', e.message); }
      this.sendTo(p, { t: 'profile', profile: accounts.publicProfile(p.account) });
      this._metaNotify(p, toasts);
    }
    return rewards;
  }

  // ----------------------------------------------------------------- flow
  async run(gameData) {
    try {
      while (true) {
        const auc = await this.runAuction(gameData);
        let result;
        if (auc.aborted) {
          result = { winnerTeam: auc.winnerTeam, walkover: false, aborted: true };
          this.phase = 'Ending';
          this.broadcast({
            t: 'match_end', winnerTeam: result.winnerTeam || '',
            winnerText: result.winnerTeam
              ? `WINNER: Team ${result.winnerTeam} (baaki sab bahar ho gaye)`
              : 'Match early khatam — players kam ho gaye',
            rewards: [], aborted: true,
            rematchSeconds: T.REMATCH_SECONDS,
          });
        } else {
          result = await this.runBattle(gameData);
          const rewards = await this.applyRewards(result);
          result._rewards = rewards;
          this.phase = 'Ending';
          let winnerText;
          if (result.noContest) winnerText = 'Kisi ne koi character nahi liya — koi winner nahi';
          else if (result.walkover) winnerText = `WINNER: Team ${result.winnerTeam} (walkover — sirf usi team ke paas characters the!)`;
          else winnerText = `WINNER: Team ${result.winnerTeam}!`;
          this.broadcast({
            t: 'match_end', winnerTeam: result.winnerTeam || '', winnerText,
            rewards, walkover: !!result.walkover,
            disconnectWin: !!result.disconnectWin,
            rematchSeconds: T.REMATCH_SECONDS,
          });
        }
        await this.store.recordMatch({
          matchId: this.id, mode: this.mode, isRoom: this.isRoom,
          winnerTeam: result.winnerTeam || null,
          winnerUids: result.winnerTeam
            ? this.players.filter((p) => p.team === result.winnerTeam).map((p) => p.uid) : [],
          playerUids: this.players.map((p) => p.uid),
          rewards: Object.fromEntries((result._rewards || []).map((r) => [r.uid, r.coins])),
          walkover: !!result.walkover, disconnectWin: !!result.disconnectWin,
          finishedAt: Math.floor(Date.now() / 1000),
        });
        // ---- Rematch window (Roblox endMatch: ready check, >=2 ready)
        this.endingStartedAt = Date.now();
        this.rematchReady = new Map();
        this._broadcastRematch();
        const deadline = Date.now() + T.REMATCH_SECONDS * 1000;
        while (Date.now() < deadline) {
          const pending = this.activePlayers().filter((p) => !this.rematchReady.has(p.uid));
          if (this.activePlayers().length === 0) break;
          if (pending.length === 0) break;
          await sleep(200);
          if (this.phase !== 'Ending') break;
        }
        const readyPlayers = this.activePlayers().filter((p) => this.rematchReady.get(p.uid) === true);
        const readyA = readyPlayers.filter((p) => p.team === 'A').length;
        const readyB = readyPlayers.filter((p) => p.team === 'B').length;
        if (readyPlayers.length >= 2 && readyA >= 1 && readyB >= 1) {
          for (const p of this.players) {
            if (!readyPlayers.includes(p)) {
              if (p.session && p.session.match === this) p.session.match = null;
              if (p.isConnected()) this.sendTo(p, { t: 'match_closed', reason: 'rematch' });
            }
          }
          this._resetState(readyPlayers);
          this.broadcast({
            t: 'match_start', matchId: this.id, mode: this.mode,
            isRoom: this.isRoom, roomCode: this.roomCode,
            teams: {
              A: readyPlayers.filter((p) => p.team === 'A').map((p) => ({ uid: p.uid, name: p.name })),
              B: readyPlayers.filter((p) => p.team === 'B').map((p) => ({ uid: p.uid, name: p.name })),
            },
          });
          continue; // fresh auction with the ready subset
        }
        break;
      }
    } catch (e) {
      console.error('[match] error', e);
    } finally {
      this.phase = 'Done';
      this._clearSpectators(); // spectators got match_end; now detach them
      if (!this._ended) { this._ended = true; this.onEnd(this); }
    }
  }

  _broadcastRematch() {
    const readyCount = [...this.rematchReady.values()].filter(Boolean).length;
    this.broadcast({
      t: 'rematch_state', readyCount,
      needed: this.activePlayers().length,
      readyUids: [...this.rematchReady.entries()].filter(([, v]) => v).map(([k]) => k),
    });
  }

  // ------------------------------------------------------------- watchdog
  /** Called by the server every few seconds; forces stuck phases forward. */
  watchdog(now) {
    if (this.phase === 'Auction' && this.round && now - this.roundStartedAt > 60000) {
      this._forceRoundEnd = true;
    }
    if (this.phase === 'Battle' && now - this.lastBattleEventAt > 45000) {
      this._forceBattleEnd = true;
    }
    if (this.phase === 'Ending' && now - this.endingStartedAt > 40000) {
      // Rematch window is 10s; anything beyond 40s means a stall: close it.
      for (const p of this.activePlayers()) if (!this.rematchReady.has(p.uid)) this.rematchReady.set(p.uid, false);
    }
  }
}

module.exports = { Match, TIMING: T };
