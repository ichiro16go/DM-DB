/**
 * Board evaluation function (Phase 2 of docs/sim-ai-plan.md).
 *
 * Extracts domain-meaningful board features from a GameState and maps the weighted difference
 * between `perspective` and opponent through a sigmoid into an estimated win probability [0, 1].
 * Weights can be fitted directly from simulated games via `src/sim/tune-eval.ts`.
 */
import { breaks, has } from "./abilities.js";
import { currentPower, isSick } from "./actions.js";
import { cardOf, other, type GameState, type PlayerId } from "./state.js";

export const FEATURE_NAMES = [
  "shields",
  "lowShieldDanger",
  "battleCount",
  "battlePower",
  "readyBreakers",
  "blockers",
  "exLife",
  "hand",
  "manaCapped",
  "deckLow",
  "isActive",
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];
export type EvalWeights = Record<FeatureName, number>;

/** Default weights (fitted from 200 simulated games via `npm run sim:tune-eval`, with non-negative hand floor). */
export const DEFAULT_EVAL_WEIGHTS: EvalWeights = {
  shields: 0.532,
  lowShieldDanger: -0.759,
  battleCount: 0.054,
  battlePower: 0.061,
  readyBreakers: 0.163,
  blockers: 0.293,
  exLife: 0.463,
  hand: 0.05,
  manaCapped: 0.298,
  deckLow: -1.292,
  isActive: 0.485,
};

function sideFeatures(s: GameState, p: PlayerId) {
  const pl = s.players[p];
  const oppShields = s.players[other(p)].shields.length;
  let battlePower = 0;
  let readyBreakers = 0;
  let blockers = 0;
  let exLife = 0;

  for (const c of pl.battle) {
    const card = cardOf(s, c.iid);
    battlePower += currentPower(s, c.iid, false) / 1000;
    if (c.exShield !== undefined) exLife += 1;
    if (!c.tapped && has(card, "blocker")) blockers += 1;
    const canSwing = !c.tapped && (!isSick(s, c) || has(card, "speedAttacker"));
    if (canSwing && !has(card, "cannotAttack")) {
      readyBreakers += Math.max(1, breaks(card, Math.max(1, oppShields)));
    }
  }

  const shields = pl.shields.length;
  // Extra urgency when down to 0-1 shields (direct attack / lethal range)
  const lowShieldDanger = shields === 0 ? 2 : shields === 1 ? 1 : 0;
  const deckLow = pl.deck.length <= 4 ? 5 - pl.deck.length : 0;

  return {
    shields,
    lowShieldDanger,
    battleCount: pl.battle.length,
    battlePower,
    readyBreakers,
    blockers,
    exLife,
    hand: pl.hand.length,
    manaCapped: Math.min(pl.mana.length, 8),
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
    a.blockers - b.blockers,
    a.exLife - b.exLife,
    a.hand - b.hand,
    a.manaCapped - b.manaCapped,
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
export function evaluateState(s: GameState, me: PlayerId, weights: EvalWeights = DEFAULT_EVAL_WEIGHTS): number {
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
  return sigmoid(z);
}
