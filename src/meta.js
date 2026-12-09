'use strict';
/**
 * Phase 4 meta systems -- faithful ports of the Roblox services:
 *  - Daily Spin      (SpinConfig + SpinService)
 *  - Dress Shop      (ShopItems + ShopService)
 *  - Quests          (QuestConfig + QuestService daily part)
 *  - Achievements    (QuestConfig + QuestService achievement part)
 *  - Leaderboard     (LeaderboardService: Top Wins + Top Coins EARNED)
 * Every number below was copied from the Roblox Lua sources
 * (~/workspace/roblox-hero-auction-clash). The server is authoritative:
 * the spin result is rolled here, shop purchases spend here, quest
 * progress is recorded here from match events -- clients only display.
 */
const accounts = require('./accounts');

// ---------------------------------------------------------------- spin
// SpinConfig.lua, verbatim (Coins, Weight, Color RGB).
const SPIN_COOLDOWN_SECONDS = 86400; // 24 ghante
const SPIN_REWARDS = [
  { coins: 10, weight: 30, color: [120, 200, 255] },
  { coins: 25, weight: 25, color: [90, 220, 140] },
  { coins: 50, weight: 20, color: [255, 210, 80] },
  { coins: 75, weight: 12, color: [255, 150, 60] },
  { coins: 100, weight: 8, color: [230, 90, 220] },
  { coins: 200, weight: 4, color: [150, 90, 255] },
  { coins: 500, weight: 1, color: [255, 60, 60] },
];
// SpinConfig.RollIndex(roll 1..100): cumulative weights.
function rollIndex(roll) {
  let acc = 0;
  for (let i = 0; i < SPIN_REWARDS.length; i++) {
    acc += SPIN_REWARDS[i].weight;
    if (roll <= acc) return i + 1; // 1-based, like the Lua
  }
  return SPIN_REWARDS.length;
}

// ---------------------------------------------------------------- shop
// ShopItems.lua, verbatim (Id, Name, Price, Kind, Color, Desc, Locked).
const SHOP_ITEMS = [
  { id: 'RedCap', name: 'Red Cap', price: 50, kind: 'Hat', color: [220, 50, 50], desc: 'Classic laal cap -- style ki shuruaat.' },
  { id: 'BlueCap', name: 'Blue Cap', price: 80, kind: 'Hat', color: [50, 90, 220], desc: 'Thandi neeli cap, har outfit ke saath match.' },
  { id: 'NeonShoes', name: 'Neon Shoes', price: 200, kind: 'GlowShoes', color: [0, 255, 200], desc: 'Chamakte neon jutay -- andhere me bhi dikhoge.' },
  { id: 'ShadowCape', name: 'Shadow Cape', price: 300, kind: 'Cape', color: [40, 40, 55], desc: 'Kaala cape -- silent hunter wali feel.' },
  { id: 'FireCape', name: 'Fire Cape', price: 450, kind: 'Cape', color: [255, 110, 30], desc: 'Aag jaisa cape -- peeche aag, aage jeet.' },
  { id: 'StarAura', name: 'Star Aura', price: 600, kind: 'Aura', color: [255, 220, 80], desc: 'Sunehri taaron ki chamak tumhare chaaron taraf.' },
  { id: 'RainbowAura', name: 'Rainbow Aura', price: 900, kind: 'Aura', color: [255, 120, 220], desc: 'Rang-birangi aura -- lobby me sabse alag.' },
  { id: 'GoldenCrown', name: 'Golden Crown', price: 1000, kind: 'Crown', color: [255, 200, 40], desc: 'Asli champion ka sunehra taaj.' },
  { id: 'ImpossibleCrown', name: 'Impossible Crown', price: 0, kind: 'Crown', color: [170, 60, 255], desc: 'IMPOSSIBLE AI ko harane walon ke liye khaas crown.', locked: 'ImpossibleSlayer' },
];
const SHOP_BY_ID = {};
for (const it of SHOP_ITEMS) SHOP_BY_ID[it.id] = it;

// -------------------------------------------------------------- quests
// QuestConfig.lua, verbatim (Id, Text, Target, Reward, Event).
const QUEST_POOL = [
  { id: 'Win1', text: '1 match jeeto', target: 1, reward: 80, event: 'MatchWon' },
  { id: 'Play3', text: '3 match khelo', target: 3, reward: 60, event: 'MatchPlayed' },
  { id: 'Buy5', text: '5 characters kharido', target: 5, reward: 50, event: 'CharBought' },
  { id: 'BuyS', text: 'Ek S-tier ya GOATED character kharido', target: 1, reward: 70, event: 'STierBought' },
  { id: 'Super3', text: '3 Super moves lagao', target: 3, reward: 60, event: 'SuperUsed' },
  { id: 'Play1', text: '1 match khelo', target: 1, reward: 30, event: 'MatchPlayed' },
  { id: 'Buy3', text: '3 characters kharido', target: 3, reward: 40, event: 'CharBought' },
  { id: 'WinAI1', text: 'AI ke khilaf 1 match khelo', target: 1, reward: 50, event: 'AIMatchPlayed' },
];
const QUEST_BY_ID = {};
for (const q of QUEST_POOL) QUEST_BY_ID[q.id] = q;
const DAILY_QUEST_COUNT = 3;

// QuestConfig.lua Achievements, verbatim (Id, Text, Reward).
const ACHIEVEMENTS = [
  { id: 'FirstWin', text: 'First Win -- pehla match jeeto', reward: 50 },
  { id: 'Wins10', text: '10 Wins', reward: 150 },
  { id: 'Wins50', text: '50 Wins', reward: 500 },
  { id: 'Streak5', text: '5 Win Streak', reward: 250 },
  { id: 'BuyGojo', text: 'Gojo Satoru kharido', reward: 200 },
  { id: 'FullTeam7', text: 'Ek match me 7 characters lo', reward: 200 },
  { id: 'Spend100', text: 'Ek match me poora $100 kharch karo', reward: 150 },
  { id: 'ImpossibleSlayer', text: 'IMPOSSIBLE AI ko harao', reward: 1000, title: 'Impossible Slayer' },
];
const ACH_BY_ID = {};
for (const a of ACHIEVEMENTS) ACH_BY_ID[a.id] = a;

function todayKey(nowSec) {
  // QuestService: UTC day string YYYY-MM-DD (os.date("!*t")).
  const d = new Date((nowSec || Math.floor(Date.now() / 1000)) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

class Meta {
  constructor(store) {
    this.store = store;
    // SpinService: per-account spin lock + pending award (memory only,
    // exactly like the Roblox service's module-level tables).
    this.spinLocks = new Set(); // uid
    this.spinPending = new Map(); // uid -> { coins, timer }
  }

  // ---------------------------------------------------------- quests
  /** QuestService.EnsureDaily: naye din par 3 random quests assign. */
  ensureDaily(acc) {
    accounts.ensureShape(acc);
    const today = todayKey();
    if (acc.quests.day === today && acc.quests.assigned.length > 0) return false;
    // Fisher-Yates shuffle of the pool, first 3 (QuestConfig.DailyQuests)
    const pool = QUEST_POOL.slice();
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    acc.quests = {
      day: today,
      assigned: pool.slice(0, DAILY_QUEST_COUNT).map((q) => q.id),
      progress: {},
      claimed: {},
    };
    return true;
  }

  /** QuestService.AddProgress: returns toast texts for completed quests. */
  addProgress(acc, event, amount = 1) {
    accounts.ensureShape(acc);
    this.ensureDaily(acc);
    const toasts = [];
    for (const qid of acc.quests.assigned) {
      const q = QUEST_BY_ID[qid];
      if (!q || q.event !== event) continue;
      const before = acc.quests.progress[qid] || 0;
      if (before >= q.target) continue;
      const after = Math.min(q.target, before + amount);
      acc.quests.progress[qid] = after;
      if (after >= q.target && before < q.target) {
        toasts.push(`✅ Quest pura: ${q.text} — Profile me +${q.reward} 🪙 claim karo!`);
      }
    }
    return toasts;
  }

  /** QuestService.UnlockAchievement: ek baar hi unlock hota hai. */
  unlock(acc, id) {
    accounts.ensureShape(acc);
    const def = ACH_BY_ID[id];
    if (!def) return null;
    if (acc.achievements.unlocked[id]) return null;
    acc.achievements.unlocked[id] = true;
    return def.title
      ? `🏆 ACHIEVEMENT: ${def.text} — Title mila: "${def.title}"! +${def.reward} 🪙 claim karo!`
      : `🏆 ACHIEVEMENT: ${def.text} — +${def.reward} 🪙 claim karo!`;
  }

  /**
   * QuestService.RecordMatch -- match end par (walkover/abort par NAHI;
   * caller is responsible, exactly like the Roblox Main).
   * recordMatchResult (stats) must run BEFORE this (achievement checks
   * read the fresh stats), same order as Roblox handleMatchRewards.
   * Online matches are never VsAI; AIMatchPlayed only fires for the
   * (future) server AI mode -- kept for parity.
   */
  recordMatch(acc, info) {
    const toasts = [];
    toasts.push(...this.addProgress(acc, 'MatchPlayed', 1));
    if (info && info.won) toasts.push(...this.addProgress(acc, 'MatchWon', 1));
    if (info && info.won) {
      const t = this.unlock(acc, 'FirstWin'); if (t) toasts.push(t);
      if (acc.wins >= 10) { const t2 = this.unlock(acc, 'Wins10'); if (t2) toasts.push(t2); }
      if (acc.wins >= 50) { const t3 = this.unlock(acc, 'Wins50'); if (t3) toasts.push(t3); }
      if (acc.stats.bestStreak >= 5) { const t4 = this.unlock(acc, 'Streak5'); if (t4) toasts.push(t4); }
    }
    return toasts;
  }

  /**
   * QuestService.RecordPurchase + DataService.RecordPurchase stats.
   * Called on EVERY auction sale for the buyer (human players only).
   */
  recordPurchase(acc, charName, tier, teamSize, matchSpend) {
    accounts.ensureShape(acc);
    acc.stats.charBuyCounts[charName] = (acc.stats.charBuyCounts[charName] || 0) + 1;
    acc.stats.totalCharsBought += 1;
    let fav = '', best = -1;
    for (const [name, n] of Object.entries(acc.stats.charBuyCounts)) {
      if (n > best) { best = n; fav = name; }
    }
    acc.stats.favCharacter = fav;
    const toasts = [];
    toasts.push(...this.addProgress(acc, 'CharBought', 1));
    if (tier === 'S' || tier === 'GOATED') toasts.push(...this.addProgress(acc, 'STierBought', 1));
    if (charName === 'Gojo Satoru') { const t = this.unlock(acc, 'BuyGojo'); if (t) toasts.push(t); }
    if (teamSize >= 7) { const t = this.unlock(acc, 'FullTeam7'); if (t) toasts.push(t); }
    if (matchSpend >= 100) { const t = this.unlock(acc, 'Spend100'); if (t) toasts.push(t); }
    return toasts;
  }

  /** QuestService.RecordSuper. */
  recordSuper(acc) {
    return this.addProgress(acc, 'SuperUsed', 1);
  }

  /** Offline Impossible Challenge clear (client-reported; see report). */
  markImpossibleCleared(acc) {
    const t = this.unlock(acc, 'ImpossibleSlayer');
    return t ? [t] : [];
  }

  // ------------------------------------------------------------ shop
  /** ShopService state for one account (client payload). */
  shopState(acc) {
    accounts.ensureShape(acc);
    return SHOP_ITEMS.map((it) => {
      const locked = !!it.locked && !acc.achievements.unlocked[it.locked];
      const owned = it.id === 'ImpossibleCrown'
        ? !!acc.achievements.unlocked.ImpossibleSlayer
        : !!acc.owned[it.id];
      return {
        id: it.id, name: it.name, price: it.price, kind: it.kind,
        color: it.color, desc: it.desc, locked,
        owned, equipped: acc.equipped === it.id,
      };
    });
  }

  /** ShopService "Buy": TrySpend pehle (kabhi negative nahi), phir Owned. */
  buy(acc, itemId) {
    accounts.ensureShape(acc);
    const it = SHOP_BY_ID[itemId];
    if (!it) return { ok: false, msg: 'Item nahi mila' };
    if (it.locked) return { ok: false, msg: 'Ye item locked hai — pehle Impossible Challenge jeeto!' };
    if (acc.owned[it.id]) return { ok: false, msg: 'Ye item pehle se tumhare paas hai' };
    if (!accounts.trySpend(acc, it.price)) return { ok: false, msg: 'Coins kam hain!' };
    acc.owned[it.id] = true;
    return { ok: true, msg: `${it.name} kharid liya! 🎉` };
  }

  /** ShopService "Equip": ek hi slot; locked bina unlock ke reject. */
  equip(acc, itemId) {
    accounts.ensureShape(acc);
    const it = SHOP_BY_ID[itemId];
    if (!it) return { ok: false, msg: 'Item nahi mila' };
    if (it.locked && !acc.achievements.unlocked[it.locked]) {
      return { ok: false, msg: 'Locked — pehle Impossible Challenge jeeto!' };
    }
    const owned = it.id === 'ImpossibleCrown'
      ? !!acc.achievements.unlocked.ImpossibleSlayer
      : !!acc.owned[it.id];
    if (!owned) return { ok: false, msg: 'Pehle ye item kharido' };
    acc.equipped = it.id;
    return { ok: true, msg: `${it.name} pehen liya! ✨` };
  }

  unequip(acc) {
    accounts.ensureShape(acc);
    acc.equipped = null;
    return { ok: true, msg: 'Cosmetic hata diya' };
  }

  // ---------------------------------------------------------- claims
  /** QuestService "ClaimQuest": pura + claim-once guard. */
  claimQuest(acc, questId) {
    accounts.ensureShape(acc);
    this.ensureDaily(acc);
    const q = QUEST_BY_ID[questId];
    if (!q || !acc.quests.assigned.includes(questId)) return { ok: false, msg: 'Quest nahi mila' };
    if ((acc.quests.progress[questId] || 0) < q.target) return { ok: false, msg: 'Quest abhi pura nahi hua' };
    if (acc.quests.claimed[questId]) return { ok: false, msg: 'Reward pehle hi le liya' };
    acc.quests.claimed[questId] = true;
    accounts.addCoins(acc, q.reward);
    return { ok: true, msg: `+${q.reward} 🪙 Quest reward mila!` };
  }

  /** QuestService "ClaimAchievement": unlock ke baad hi, ek baar. */
  claimAchievement(acc, achId) {
    accounts.ensureShape(acc);
    const def = ACH_BY_ID[achId];
    if (!def) return { ok: false, msg: 'Achievement nahi mila' };
    if (!acc.achievements.unlocked[achId]) return { ok: false, msg: 'Abhi unlock nahi hua' };
    if (acc.achievements.claimed[achId]) return { ok: false, msg: 'Reward pehle hi le liya' };
    acc.achievements.claimed[achId] = true;
    accounts.addCoins(acc, def.reward);
    return { ok: true, msg: `+${def.reward} 🪙 Achievement reward mila!` };
  }

  // ------------------------------------------------------------ spin
  spinInfo(acc) {
    accounts.ensureShape(acc);
    const now = Math.floor(Date.now() / 1000);
    const nextSpinAt = (acc.lastSpin || 0) + SPIN_COOLDOWN_SECONDS;
    return { canSpin: now >= nextSpinAt && !this.spinLocks.has(acc.uid), nextSpinAt };
  }

  /**
   * SpinService "Spin" -- port: cooldown check -> lock -> LastSpin ABHI
   * set (spin ke beech quit karne par bhi cooldown lagta hai) -> roll.
   * Coins yahin decide hote hain; award spin_done par ya 8s timeout par
   * (jo pehle), exactly once. Returns {ok, coins, segmentIndex} or
   * {ok:false, msg, nextSpinAt}.
   */
  trySpin(session) {
    const acc = session.account;
    accounts.ensureShape(acc);
    const now = Math.floor(Date.now() / 1000);
    if (this.spinLocks.has(acc.uid)) return { ok: false, msg: 'Spin chal raha hai…' };
    if (now < (acc.lastSpin || 0) + SPIN_COOLDOWN_SECONDS) {
      return { ok: false, msg: 'Spin cooldown me hai', nextSpinAt: (acc.lastSpin || 0) + SPIN_COOLDOWN_SECONDS };
    }
    this.spinLocks.add(acc.uid);
    acc.lastSpin = now; // lock + save BEFORE the result (SpinService)
    const roll = 1 + Math.floor(Math.random() * 100);
    const idx = rollIndex(roll);
    const coins = SPIN_REWARDS[idx - 1].coins;
    const pending = { coins, done: false, timer: null };
    this.spinPending.set(acc.uid, pending);
    this.store.save(acc).catch(() => {});
    pending.timer = setTimeout(() => { this._awardSpin(session); }, 8000);
    if (pending.timer.unref) pending.timer.unref();
    return { ok: true, coins, segmentIndex: idx, nextSpinAt: now + SPIN_COOLDOWN_SECONDS };
  }

  /** Client ne wheel animation khatam ki -> turant award. */
  spinDone(session) {
    this._awardSpin(session);
  }

  _awardSpin(session) {
    const acc = session.account;
    if (!acc) return;
    const pending = this.spinPending.get(acc.uid);
    if (!pending || pending.done) return;
    pending.done = true;
    if (pending.timer) clearTimeout(pending.timer);
    this.spinPending.delete(acc.uid);
    this.spinLocks.delete(acc.uid);
    accounts.addCoins(acc, pending.coins); // SpinService: earned = true
    this.store.save(acc).catch(() => {});
    session.send({ t: 'profile', profile: accounts.publicProfile(acc) });
    session.send({ t: 'spin_awarded', coins: pending.coins });
    this.pushState(session);
  }

  /** Disconnect par pending spin ka lock saaf (award kho jata hai --
   *  Roblox par bhi client chala jaye to Done kabhi nahi aata). */
  onDisconnect(session) {
    const acc = session.account;
    if (!acc) return;
    const pending = this.spinPending.get(acc.uid);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      this.spinPending.delete(acc.uid);
    }
    this.spinLocks.delete(acc.uid);
  }

  // ------------------------------------------------------- payload
  /** Full meta state for the client panels (shop/quests/profile/spin). */
  state(acc) {
    accounts.ensureShape(acc);
    this.ensureDaily(acc);
    const info = this.spinInfo(acc);
    return {
      spin: { canSpin: info.canSpin, nextSpinAt: info.nextSpinAt, segments: SPIN_REWARDS },
      shop: { items: this.shopState(acc) },
      quests: acc.quests.assigned.map((qid) => {
        const q = QUEST_BY_ID[qid];
        return {
          id: qid, text: q.text, target: q.target, reward: q.reward,
          progress: Math.min(q.target, acc.quests.progress[qid] || 0),
          claimed: !!acc.quests.claimed[qid],
        };
      }),
      achievements: ACHIEVEMENTS.map((a) => ({
        id: a.id, text: a.text, reward: a.reward, title: a.title || null,
        unlocked: !!acc.achievements.unlocked[a.id],
        claimed: !!acc.achievements.claimed[a.id],
      })),
      stats: {
        wins: acc.wins, losses: acc.losses, matchesPlayed: acc.matchesPlayed,
        coins: acc.coins, totalEarned: acc.totalEarned,
        currentStreak: acc.stats.currentStreak, bestStreak: acc.stats.bestStreak,
        totalCharsBought: acc.stats.totalCharsBought, favCharacter: acc.stats.favCharacter,
        equipped: acc.equipped,
      },
    };
  }

  pushState(session) {
    if (!session || !session.account) return;
    session.send({ t: 'meta_state', meta: this.state(session.account) });
  }
}

module.exports = {
  Meta, SPIN_REWARDS, SPIN_COOLDOWN_SECONDS, rollIndex,
  SHOP_ITEMS, SHOP_BY_ID, QUEST_POOL, QUEST_BY_ID, ACHIEVEMENTS, ACH_BY_ID,
  todayKey,
};
