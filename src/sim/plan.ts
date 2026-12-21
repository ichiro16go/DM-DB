/**
 * Deck-level strategic plan ("大局観 / ゲームメイク方針") for AI agents.
 *
 * Kept declarative and JSON-serializable so plans can be authored by hand, tuned,
 * or generated automatically from a decklist by an LLM.
 *
 * A DeckPlan provides soft guidance — never hard bans — to:
 *   - `greedy.ts` (rollout policy: mana charging, early plays, holding reactive/key cards)
 *   - `eval.ts`   (leaf board evaluation: deck-specific win-condition progress & key-card hold value)
 *   - `ismcts.ts` (PUCT priors: avoid starving "hold / endMain" lines when meta blocks a play)
 *
 * Because it is soft, lookahead search (ISMCTS) can still override the guideline whenever
 * concrete tactics demand an exception (e.g. charging a second copy for mana fixing, or
 * forcing a play through meta to find lethal).
 */
import type { Civ, SimCard } from "./cards.js";
import { activeCard, type GameState, type PlayerId } from "./state.js";
import type { PlayerView } from "./view.js";

export type CardRole =
  | "early"          // Turn 1-3 setup/engine card (prioritize playing early)
  | "key_keep"       // Key combo/counter card to keep in hand rather than charge to mana
  | "reactive_meta"  // Situational meta or counter creature (avoid premature bare play)
  | "cheat_engine"   // Non-summon/cost-cheating payoff (hold when opponent has cheat-hate meta)
  | "lock_finisher"  // Trigger/spell/cheat lock piece used to safely close out vs counter decks
  | "finisher"       // Primary win-condition threat
  | "counter_hold";  // Free counter used from hand on the opponent's turn (逆転撃 / ニンジャ・ストライク / ガイアッシュ): keep `keepInHand` copies, do not play them in the main phase

export interface CardPlanRule {
  /** Exact or substring match against card.name */
  name: string;
  roles: CardRole[];
  /** Minimum copies to try to keep in hand (strongly discourages charging below this count) */
  keepInHand?: number;
  /** Extra leaf-eval bonus per kept copy in hand (up to keepInHand or 2) */
  handBonus?: number;
  /** Soft minimum turn before playing this reactive card proactively without a trigger/target */
  holdUntilTurn?: number;
  /** Prioritize playing this card up to this turn */
  preferEarlyUntilTurn?: number;
  /** counter_hold: hold only while the opponent shows non-summon / cost-free plays (ガイアッシュ・カイザー's trigger condition) */
  holdOnlyVsFreePlay?: boolean;
}

export interface OniGoalConfig {
  /** Bonus when total shields (self + opp) <= 6 (鬼タイム active) */
  oniTimeBonus: number;
  /** Incremental progress bonus as total shields approach 6 (from 9 down to 7) */
  oniApproachWeight: number;
  /** Bonus when self shields == 0 and holding a playable 鬼エンド counter (e.g. 百鬼の邪王門) */
  oniEndWithCounterBonus: number;
  /** Fraction [0..1] by which to soften own lowShieldDanger & shield-loss penalty when aiming for 鬼タイム/鬼エンド */
  selfShieldPenaltyRelief: number;
}

export interface DeckPlan {
  id: string;
  name: string;
  /** Target mana count before stopping routine mana charges */
  targetMana: number;
  /** Above targetMana, still charge when hand size >= this */
  chargeIfHandAtLeast?: number;
  /** Core civilizations to establish early in mana */
  requiredCivs?: Civ[];
  /** High-level deck posture */
  style: "oni_aggro" | "tempo_beat" | "balanced" | "control";
  /** Eval bonus per own face-up G城 still in the shield zone (control decks that keep ハッスル・キャッスル) */
  faceUpShieldBonus?: number;
  /** Shield threshold at which to race aggressively */
  aggressiveAtShields?: number;
  /**
   * When facing a counter/鬼エンド deck (detected from public zones), hold shield attacks
   * until we have lethal or an active lock piece (e.g. 単騎マグナム / 呪文ロック).
   */
  holdAttackVsCounter?: boolean;
  /** Bonus in eval for having a lock piece active on board vs a counter deck */
  lockBoardBonus?: number;
  /** Optional 鬼タイム / 鬼エンド progress objectives */
  oniGoal?: OniGoalConfig;
  /** Card-specific role rules */
  cards: CardPlanRule[];
}

/** Find matching CardPlanRule for a card (exact match preferred, then substring). */
export function findCardRule(plan: DeckPlan | undefined, card: Pick<SimCard, "name">): CardPlanRule | undefined {
  if (!plan) return undefined;
  return plan.cards.find((r) => r.name === card.name) ?? plan.cards.find((r) => card.name.includes(r.name));
}

export function hasCardRole(plan: DeckPlan | undefined, card: Pick<SimCard, "name">, role: CardRole): boolean {
  return findCardRule(plan, card)?.roles.includes(role) ?? false;
}

/**
 * Check whether the opponent currently has a cheat-hate meta creature on board
 * that actually punishes deploying creatures up to `maxDeployCost` (default 3, e.g. キユリのASMラジオ)
 * from outside hand / via non-summon.
 *
 * Important rule detail: `costOverMana` meta (キャディ・ビートル, ミクセル, PP-「P」) only triggers
 * when the deployed creature's cost exceeds our mana count. At 3+ mana, ASMラジオ (cost <= 3)
 * bypasses `costOverMana` meta cleanly, whereas `nonSummonOnly` / `fromNonHandOnly` meta
 * (単騎連射 マグナム, ゲドウ大権現, コットン) still punishes it.
 */
export function hasOpponentCheatMeta(view: PlayerView, maxDeployCost = 3): boolean {
  const myMana = view.self.mana.length;
  for (const oc of view.opponent.battle) {
    for (const ab of oc.card.abilities) {
      if (ab.kind === "enterReplace") {
        if (ab.nonSummonOnly || ab.fromNonHandOnly) return true;
        if (ab.costOverMana && myMana < maxDeployCost) return true;
      }
      if (ab.kind === "triggered" && ab.when === "oppEnter") {
        if (ab.nonSummonOnly) return true;
        if (ab.costOverMana && myMana < maxDeployCost) return true;
      }
    }
  }
  return false;
}

/**
 * Check whether the opponent's public zones suggest a deck that relies on non-summon cheating
 * (so reactive cheat-hate meta creatures like ゲドウ大権現 / キャディ are high value on board).
 */
export function opponentShowsCheatThreat(view: PlayerView): boolean {
  const seen = [
    ...view.opponent.battle.map((c) => c.card),
    ...view.opponent.mana.map((m) => m.card),
    ...view.opponent.graveyard.map((g) => g.card),
  ];
  for (const c of seen) {
    for (const ab of c.abilities) {
      if (ab.kind === "ddd" || ab.kind === "oniEndCast" || ab.kind === "sBack" || ab.kind === "revChange") return true;
      if (ab.kind === "spell" || ab.kind === "triggered") {
        const steps = Array.isArray(ab.effect) ? ab.effect : ab.effect.modes.flat();
        if (steps.some((st) => st.op === "toBattle" || (st.op === "lookTop" && st.to === "battle") || st.op === "mekraid")) return true;
      }
    }
    if (c.spellFace) {
      for (const ab of c.spellFace.abilities) {
        if (ab.kind === "spell") {
          const steps = Array.isArray(ab.effect) ? ab.effect : ab.effect.modes.flat();
          if (steps.some((st) => st.op === "toBattle" || (st.op === "lookTop" && st.to === "battle") || st.op === "mekraid")) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Check whether the opponent's public zones indicate a counter / 鬼エンド / S・バック deck
 * where chip-damaging shields without a lock or lethal is dangerous.
 */
export function opponentShowsCounterThreat(view: PlayerView): boolean {
  const seen = [
    ...view.opponent.battle.map((c) => c.card),
    ...view.opponent.mana.map((m) => m.card),
    ...view.opponent.graveyard.map((g) => g.card),
  ];
  for (const c of seen) {
    for (const ab of c.abilities) {
      if (ab.kind === "oniEndCast" || ab.kind === "oniEndStatic" || ab.kind === "oniTime" || ab.kind === "sBack") {
        return true;
      }
    }
  }
  return false;
}

/** Check whether `me` currently has an active lock piece on board (cheat-lock or spell-lock). */
export function hasActiveLockOnBoard(view: PlayerView): boolean {
  for (const c of view.self.battle) {
    for (const ab of c.card.abilities) {
      if (ab.kind === "lockOppSpells") return true;
      if (ab.kind === "enterReplace" && ab.nonSummonOnly) return true;
      if (ab.kind === "lockShieldTrigger") return true;
    }
  }
  return false;
}

/** State-based version of `opponentShowsCounterThreat` using public zones only. */
function stateOpponentShowsCounterThreat(s: GameState, opp: PlayerId): boolean {
  const oppPl = s.players[opp];
  const check = (iid: number) =>
    s.instances[iid]!.card.abilities.some(
      (ab) => ab.kind === "oniEndCast" || ab.kind === "oniEndStatic" || ab.kind === "oniTime" || ab.kind === "sBack",
    );
  for (const m of oppPl.mana) if (check(m.iid)) return true;
  for (const c of oppPl.battle) if (check(c.iid)) return true;
  for (const iid of oppPl.graveyard) if (check(iid)) return true;
  return false;
}

/**
 * Compute deck-plan-specific additive logit adjustment for `me` in `evaluateState`.
 * Uses ONLY `me`'s own hand and public zones (never peeks at opponent hidden zones).
 */
export function evaluatePlanBonus(s: GameState, me: PlayerId, plan: DeckPlan): number {
  const pl = s.players[me];
  const opp = me === 0 ? 1 : 0;
  const oppPl = s.players[opp];
  let bonus = 0;

  // 0. Face-up G城 kept in the shield zone (meta piece / control)
  if (plan.faceUpShieldBonus) bonus += pl.faceUpShields.length * plan.faceUpShieldBonus;

  // 1. Key-card hand retention bonus (capped per rule)
  const handCounts = new Map<string, number>();
  for (const iid of pl.hand) {
    const c = s.instances[iid]!.card;
    const rule = findCardRule(plan, c);
    if (!rule || !rule.handBonus) continue;
    const prev = handCounts.get(rule.name) ?? 0;
    const cap = rule.keepInHand ?? 2;
    if (prev < cap) {
      bonus += rule.handBonus;
      handCounts.set(rule.name, prev + 1);
    }
  }

  // 2. Lock-board bonus & anti-鬼タイム awareness when facing a counter/鬼エンド opponent
  if (plan.holdAttackVsCounter && stateOpponentShowsCounterThreat(s, opp)) {
    const hasLock = pl.battle.some((c) => {
      const card = activeCard(s, c.iid);
      return card.abilities.some(
        (ab) => ab.kind === "lockOppSpells" || (ab.kind === "enterReplace" && ab.nonSummonOnly) || ab.kind === "lockShieldTrigger",
      );
    });
    if (hasLock) {
      bonus += plan.lockBoardBonus ?? 0.55;
    } else if (oppPl.shields.length === 0) {
      // Leaving a 鬼エンド opponent alive at 0 shields without a lock is very dangerous
      bonus -= 0.45;
    }
  }

  // 2. 鬼タイム / 鬼エンド progress objective
  if (plan.oniGoal) {
    const g = plan.oniGoal;
    const totalShields = pl.shields.length + oppPl.shields.length;
    if (totalShields <= 6) {
      bonus += g.oniTimeBonus;
    } else if (totalShields <= 9) {
      bonus += (10 - totalShields) * g.oniApproachWeight;
    }

    // Check if we have a playable 鬼エンド counter (e.g. 百鬼の邪王門) in hand with required mana civs
    const manaCivs = new Set(pl.mana.flatMap((m) => s.instances[m.iid]!.card.civs));
    const hasLiveOniEnd = pl.hand.some((iid) =>
      s.instances[iid]!.card.abilities.some(
        (ab) => ab.kind === "oniEndCast" && ab.requiredManaCivs.every((civ) => manaCivs.has(civ)),
      ),
    );
    if (hasLiveOniEnd && (pl.shields.length === 0 || oppPl.shields.length === 0)) {
      bonus += g.oniEndWithCounterBonus;
    }

    // Soften generic lowShieldDanger / own-shield loss penalty when pursuing 鬼タイム/鬼エンド
    const missingOwnShields = Math.max(0, 5 - pl.shields.length);
    const lowDangerRelief = pl.shields.length === 0 ? (hasLiveOniEnd ? 1.4 : 0.5) : pl.shields.length === 1 ? 0.5 : 0;
    bonus += (missingOwnShields * 0.25 + lowDangerRelief) * g.selfShieldPenaltyRelief;
  }

  return bonus;
}

// ---------------------------------------------------------------------------
// Built-in DeckPlans for initial meta decks (赤黒邪王門 / リースバイク)
// ---------------------------------------------------------------------------

export const PLAN_AKAKURO_JAOUMON: DeckPlan = {
  id: "akakuro-jaoumon",
  name: "赤黒邪王門",
  targetMana: 4,
  chargeIfHandAtLeast: 5,
  requiredCivs: ["火", "闇"],
  style: "oni_aggro",
  aggressiveAtShields: 4,
  oniGoal: {
    oniTimeBonus: 0.65,
    oniApproachWeight: 0.12,
    oniEndWithCounterBonus: 0.75,
    selfShieldPenaltyRelief: 0.55,
  },
  cards: [
    { name: "カンゴク入道", roles: ["early"], preferEarlyUntilTurn: 3 },
    { name: "ルピア&ガ:ナテハ", roles: ["early"], preferEarlyUntilTurn: 3 },
    { name: "鬼寄せの術", roles: ["early", "key_keep"], keepInHand: 1, handBonus: 0.18, preferEarlyUntilTurn: 4 },
    { name: "百鬼の邪王門", roles: ["key_keep"], keepInHand: 2, handBonus: 0.42 },
    { name: "「涅槃」の鬼 ゲドウ大権現", roles: ["key_keep", "reactive_meta"], keepInHand: 1, handBonus: 0.28, holdUntilTurn: 3 },
    { name: "鬼ヶ伝双 VSジャオウガ", roles: ["key_keep", "finisher"], keepInHand: 1, handBonus: 0.25 },
    { name: "轟く邪道 レッドゾーン", roles: ["key_keep", "finisher"], keepInHand: 1, handBonus: 0.22 },
    { name: "単騎連射 マグナム", roles: ["reactive_meta"], holdUntilTurn: 4 },
    { name: "ギガボルバ", roles: ["reactive_meta"], holdUntilTurn: 4 },
  ],
};

export const PLAN_LEASE_BIKE: DeckPlan = {
  id: "lease-bike",
  name: "リースバイク",
  targetMana: 6,
  chargeIfHandAtLeast: 5,
  requiredCivs: ["光", "火", "自然"],
  style: "tempo_beat",
  aggressiveAtShields: 3,
  holdAttackVsCounter: true,
  lockBoardBonus: 0.65,
  cards: [
    { name: "カンゴク入道", roles: ["early"], preferEarlyUntilTurn: 3 },
    { name: "キャディ・ビートル", roles: ["early"], preferEarlyUntilTurn: 3 },
    { name: "奇石 ミクセル / ジャミング・チャフ", roles: ["early", "lock_finisher"], preferEarlyUntilTurn: 3 },
    { name: "ハンプティ・ルピア", roles: ["early"], preferEarlyUntilTurn: 4 },
    { name: "PP-「P」", roles: ["early"], preferEarlyUntilTurn: 4 },
    { name: "キユリのASMラジオ", roles: ["key_keep", "cheat_engine"], keepInHand: 1 },
    { name: "ピザスターのアンティハムト", roles: ["cheat_engine"] },
    { name: "轟く邪道 レッドゾーン", roles: ["key_keep", "finisher"], keepInHand: 1, handBonus: 0.12 },
    { name: "轟腕のR ダグラジャパニカン", roles: ["finisher"] },
    { name: "世界のY チャクラ・デル・フィン", roles: ["finisher", "lock_finisher"] },
    { name: "単騎連射 マグナム", roles: ["lock_finisher"] },
  ],
};

/**
 * アナカラー生徒会 (利用者の大局観, 2026-12-21):
 * ハッスル・キャッスルを盾に残すコントロール。蒼斬丸・逆転撃・G・ストライクで攻撃をいなし、
 * ガイアッシュ・カイザー（相手のタダ出しに反応）→ ドギラゴン逆のカウンターで決める。
 * 自分からはジャヴェール／ギャイ（マッハファイター）→ ドギラゴン逆・オーパーツ銃の革命チェンジで動く。
 * ドギラゴン逆はギャイでマナから回収できるので手札に固定しない（光の色にもなる）。
 */
export const PLAN_ANACOLOR_SEITOKAI: DeckPlan = {
  id: "anacolor-seitokai",
  name: "アナカラー生徒会",
  targetMana: 7,
  chargeIfHandAtLeast: 5,
  requiredCivs: ["水", "闇", "自然", "光"],
  style: "control",
  aggressiveAtShields: 2,
  faceUpShieldBonus: 0.12,
  cards: [
    { name: "我竜塔第七層 ハッスル・キャッスル", roles: ["early"], preferEarlyUntilTurn: 5 },
    { name: "邪幽 ジャヴェール / 「ヤベーのを見たいか？」", roles: ["early"], preferEarlyUntilTurn: 2 },
    { name: "流星アーシュ＜私が主役⁉＞", roles: ["early"], preferEarlyUntilTurn: 4 },
    { name: "熊田すず＜わらわは天才！＞", roles: ["early"], preferEarlyUntilTurn: 5 },
    { name: "深淵の逆転撃", roles: ["counter_hold", "key_keep"], keepInHand: 2, handBonus: 0.25 },
    { name: "切札混成 光隼 蒼斬丸", roles: ["counter_hold", "key_keep"], keepInHand: 1, handBonus: 0.25 },
    { name: "流星のガイアッシュ・カイザー", roles: ["counter_hold"], keepInHand: 1, holdOnlyVsFreePlay: true, handBonus: 0.15 },
    { name: "烈しき切札 ドギラゴン逆", roles: ["finisher"] },
    { name: "完璧団長 オーパーツ銃", roles: ["finisher"] },
  ],
};

export const BUILTIN_DECK_PLANS: Record<string, DeckPlan> = {
  "anacolor-seitokai": PLAN_ANACOLOR_SEITOKAI,
  アナカラー生徒会: PLAN_ANACOLOR_SEITOKAI,
  "akakuro-jaoumon": PLAN_AKAKURO_JAOUMON,
  "赤黒邪王門": PLAN_AKAKURO_JAOUMON,
  "lease-bike": PLAN_LEASE_BIKE,
  "リースバイク": PLAN_LEASE_BIKE,
};

/** Resolve a built-in DeckPlan by deck archetype, name, or id (or auto-detect from card names). */
export function resolveDeckPlan(hint?: string, cardNames?: string[]): DeckPlan | undefined {
  if (hint) {
    if (BUILTIN_DECK_PLANS[hint]) return BUILTIN_DECK_PLANS[hint];
    for (const [k, v] of Object.entries(BUILTIN_DECK_PLANS)) {
      if (hint.includes(k)) return v;
    }
  }
  if (cardNames) {
    if (cardNames.some((n) => n.includes("百鬼の邪王門"))) return PLAN_AKAKURO_JAOUMON;
    if (cardNames.some((n) => n.includes("地封院ギャイ")) && cardNames.some((n) => n.includes("流星アーシュ"))) return PLAN_ANACOLOR_SEITOKAI;
    if (cardNames.some((n) => n.includes("キユリのASMラジオ")) && cardNames.some((n) => n.includes("轟く邪道 レッドゾーン"))) {
      return PLAN_LEASE_BIKE;
    }
  }
  return undefined;
}
