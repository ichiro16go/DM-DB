/**
 * Board evaluation function (Phase 2+ of docs/sim-ai-plan.md).
 *
 * Extracts domain-meaningful board features from a GameState and maps the weighted difference
 * between `perspective` and opponent through a sigmoid into an estimated win probability [0, 1].
 * Adapts hand valuation based on whether the opponent's public zones show hand-destruction (ハンデス) threats.
 */
import { has } from "./abilities.js";
import { currentPower, effectiveBreaks, effectiveHas, isSick } from "./actions.js";
import { hasRace, type SimCard } from "./cards.js";
import type { Effect } from "./effects/types.js";
import { activeCard, cardOf, other, type GameState, type PlayerId } from "./state.js";
import { evaluatePlanBonus, type DeckPlan } from "./plan.js";

export const FEATURE_NAMES = [
  "shields",
  "lowShieldDanger",
  "battleCount",
  "battlePower",
  "readyBreakers",
  "lethalThreat",
  "blockers",
  "exLife",
  "handAdjusted",
  "lowHandPenalty",
  "manaCapped",
  "exposedTapped",
  "deckLow",
  "isActive",
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];
export type EvalWeights = Record<FeatureName, number>;

/** Default weights (combining 200-game greedy fit, ISMCTS self-play fit, and lethal/hand-threat priors). */
export const DEFAULT_EVAL_WEIGHTS: EvalWeights = {
  shields: 0.46,
  lowShieldDanger: -0.82,
  battleCount: 0.08,
  battlePower: 0.055,
  readyBreakers: 0.2,
  lethalThreat: 0.85,
  blockers: 0.4,
  exLife: 0.44,
  handAdjusted: 0.22,
  lowHandPenalty: -0.35,
  manaCapped: 0.26,
  exposedTapped: -0.22,
  deckLow: -1.25,
  isActive: 0.45,
};

function effectHasDiscard(e: Effect): boolean {
  const steps = Array.isArray(e) ? e : e.modes.flat();
  return steps.some((st) => st.op === "discard");
}

function cardHasDiscard(c: SimCard): boolean {
  const all = c.spellFace ? [...c.abilities, ...c.spellFace.abilities] : c.abilities;
  return all.some(
    (a) =>
      (a.kind === "spell" && effectHasDiscard(a.effect)) ||
      (a.kind === "triggered" && effectHasDiscard(a.effect)) ||
      (a.kind === "superBonus" && effectHasDiscard(a.effect)),
  );
}

/**
 * Estimate from public zones only whether `opp` is a hand-destruction (ハンデス) deck:
 *   1.0 = discard card seen in public zones
 *   0.45 = 2+ Darkness cards seen (likely carries discard)
 *   0.0 = otherwise
 */
export function publicDiscardThreat(s: GameState, opp: PlayerId): number {
  const pl = s.players[opp];
  let darkCount = 0;
  const check = (iid: number): boolean => {
    const c = cardOf(s, iid);
    if (cardHasDiscard(c)) return true;
    if (c.civs.includes("闇")) darkCount++;
    return false;
  };
  for (const m of pl.mana) if (check(m.iid)) return 1.0;
  for (const c of pl.battle) if (check(c.iid)) return 1.0;
  for (const iid of pl.graveyard) if (check(iid)) return 1.0;
  return darkCount >= 2 ? 0.45 : 0.0;
}

function sideFeatures(s: GameState, p: PlayerId) {
  const opp = other(p);
  const pl = s.players[p];
  const oppPl = s.players[opp];
  const oppShields = oppPl.shields.length;

  let oppBlockers = 0;
  let oppMaxUntappedPower = 0;
  let oppHasUntappedSlayer = false;
  for (const oc of oppPl.battle) {
    if (oc.tapped) continue;
    if (effectiveHas(s, oc.iid, "blocker")) oppBlockers++;
    const op = currentPower(s, oc.iid, true);
    if (op > oppMaxUntappedPower) oppMaxUntappedPower = op;
    if (effectiveHas(s, oc.iid, "slayer")) oppHasUntappedSlayer = true;
  }

  let battlePower = 0;
  let readyBreakers = 0;
  let readyAttackers = 0;
  let unblockableBreakers = 0;
  let blockers = 0;
  let exLife = 0;
  let exposedTapped = 0;

  for (const c of pl.battle) {
    const card = activeCard(s, c.iid);
    const pwr = currentPower(s, c.iid, false);
    battlePower += pwr / 1000;
    if (c.exShield !== undefined) exLife += 1;
    if (!c.tapped && effectiveHas(s, c.iid, "blocker")) blockers += 1;

    if (c.tapped) {
      if ((oppMaxUntappedPower >= pwr || oppHasUntappedSlayer) && c.exShield === undefined) {
        exposedTapped += 1;
      }
    } else {
      const canSwing = !isSick(s, c) || effectiveHas(s, c.iid, "speedAttacker");
      if (canSwing && !has(card, "cannotAttack")) {
        const b = Math.max(1, effectiveBreaks(s, c.iid, Math.max(1, oppShields), pwr));
        readyBreakers += b;
        readyAttackers += 1;
        const isUnblockable =
          has(card, "unblockable") ||
          pl.battle.some((b) => activeCard(s, b.iid).abilities.some((a) => a.kind === "auraUnblockable" && hasRace(card.races, a.race)));
        if (isUnblockable) unblockableBreakers += b;
      }
    }
  }

  // Lethal threat: enough total breaks & attackers to overcome opponent's shields and blockers
  const effectiveBreakers = Math.max(unblockableBreakers, readyBreakers - oppBlockers);
  const lethalThreat =
    effectiveBreakers >= oppShields + 1 && readyAttackers >= oppBlockers + 1
      ? 1.0
      : effectiveBreakers >= oppShields && readyAttackers >= Math.max(1, oppBlockers)
        ? 0.4
        : 0.0;

  const shields = pl.shields.length;
  const lowShieldDanger = shields === 0 ? 2 : shields === 1 ? 1 : 0;
  const deckLow = pl.deck.length <= 4 ? 5 - pl.deck.length : 0;

  // Hand value adapts to opponent's public discard threat:
  // vs discard decks, holding cards in hand is riskier (they get stripped), so board/mana conversion matters more.
  const discardThreat = publicDiscardThreat(s, opp);
  const handFactor = 1 - 0.55 * discardThreat;
  const handAdjusted = Math.min(pl.hand.length, 5) * handFactor;
  const rawLowHand = pl.hand.length === 0 ? 1.5 : pl.hand.length === 1 ? 0.6 : 0;
  const lowHandPenalty = rawLowHand * handFactor;

  return {
    shields,
    lowShieldDanger,
    battleCount: pl.battle.length,
    battlePower,
    readyBreakers,
    lethalThreat,
    blockers,
    exLife,
    handAdjusted,
    lowHandPenalty,
    manaCapped: Math.min(pl.mana.length, 8),
    exposedTapped,
    deckLow,
  };
}

/** Extract symmetric (me - opponent) feature vector in FEATURE_NAMES order. */
export function extractFeatures(s: GameState, me: PlayerId): number[] {
  const a = sideFeatures(s, me);
  const b = sideFeatures(s, other(me));
  return [
    a.shields - b.shields,
    a.lowShieldDanger - b.lowShieldDanger,
    a.battleCount - b.battleCount,
    a.battlePower - b.battlePower,
    a.readyBreakers - b.readyBreakers,
    a.lethalThreat - b.lethalThreat,
    a.blockers - b.blockers,
    a.exLife - b.exLife,
    a.handAdjusted - b.handAdjusted,
    a.lowHandPenalty - b.lowHandPenalty,
    a.manaCapped - b.manaCapped,
    a.exposedTapped - b.exposedTapped,
    a.deckLow - b.deckLow,
    s.active === me ? 1 : -1,
  ];
}

export function weightsToVector(w: EvalWeights): number[] {
  return FEATURE_NAMES.map((k) => w[k]);
}

export function sigmoid(z: number): number {
  if (z >= 20) return 1;
  if (z <= -20) return 0;
  return 1 / (1 + Math.exp(-z));
}

/** Estimate win probability in [0, 1] for `me` from any GameState. */
export function evaluateState(
  s: GameState,
  me: PlayerId,
  weights: EvalWeights = DEFAULT_EVAL_WEIGHTS,
  plan?: DeckPlan,
): number {
  if (s.phase === "over") {
    if (s.winner === me) return 1;
    if (s.winner === null) return 0.5;
    return 0;
  }
  const f = extractFeatures(s, me);
  let z = 0;
  for (let i = 0; i < FEATURE_NAMES.length; i++) {
    z += f[i]! * weights[FEATURE_NAMES[i]!];
  }
  if (plan) {
    z += evaluatePlanBonus(s, me, plan);
  }
  return sigmoid(z);
}
