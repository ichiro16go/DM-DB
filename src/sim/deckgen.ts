/**
 * Build a deck from a card pool (normally the DB's vanilla creatures) by civilization and cost curve.
 * Deterministic for a given seed. The resulting card list is stored with each game, so old games
 * replay even after the DB changes.
 */
import type { Ability, AbilityKind } from "./abilities.js";
import type { Effect, Step, StepOp } from "./effects/types.js";
import type { Civ, SimCard } from "./cards.js";
import { DEFAULT_CONFIG } from "./config.js";
import type { Rng } from "./rng.js";

/** cost → number of cards. Costs not in the pool spill over to the nearest cost that has cards. */
export type Curve = Record<number, number>;
export const DEFAULT_CURVE: Curve = { 2: 8, 3: 10, 4: 8, 5: 8, 6: 6 };

/** Spells at most in an auto-generated deck (the rest are creatures). */
export const DEFAULT_MAX_SPELLS = 10;

export interface DeckSpec {
  civs: Civ[];
  maxSpells?: number;
  curve?: Curve;
  size?: number;
  maxCopies?: number;
}

export class DeckGenError extends Error {}

/**
 * Bonus per ability in the card evaluation score (score = power / 1000 + bonuses).
 * Tunable: these are judgement values, not rules.
 */
export const ABILITY_SCORE: Record<AbilityKind, number | ((a: Ability) => number)> = {
  blocker: 1,
  guardman: 0.5,
  breaker: (a) => (a.kind === "breaker" ? (a.shields === "all" ? 5 : a.shields) : 0),
  speedAttacker: 1.5,
  machFighter: 1,
  justDiver: 0.5,
  powerAttacker: (a) => (a.kind === "powerAttacker" ? a.plus / 2000 : 0),
  battlePower: (a) => (a.kind === "battlePower" ? a.plus / 2000 : 0),
  slayer: 1.5,
  shieldTrigger: 2,
  cannotAttack: (a) => (a.kind === "cannotAttack" && a.target === "any" ? -3 : -1.5),
  unblockable: 1.5,
  manaTapped: -0.3,
  spell: (a) => (a.kind === "spell" ? effectScore(a.effect) : 0),
  gStrike: 1,
  cannotBeAttacked: 1,
  canAttackUntapped: 1,
  mustAttack: -0.3,
  destroyedTo: 0.8,
  exLife: 1,
  charger: 0.8,
  poweredBreaker: 1,
  shieldSaver: 0.5,
  superBonus: (a) => (a.kind === "superBonus" ? effectScore(a.effect) * 0.3 : 0),
  triggered: (a) => (a.kind === "triggered" ? effectScore(a.effect) * (a.when === "enter" ? 1 : a.when === "attack" ? 0.8 : 0.6) : 0),
  enterReplace: 2.2,
  conditionalSa: 0.8,
  noOppShieldAdd: 0.8,
  hyperSoulX: 0.5,
  neoEvo: (a) => (a.kind === "neoEvo" ? (a.gNeo ? 2.0 : 1.0) : 0),
  ddd: 2.0,
  ignoreCannotAttack: 1.0,
  zRush: 1.5,
  lockOppSpells: 2.5,
  oniTime: (a) => (a.kind === "oniTime" ? (a.power ? a.power / 3000 : 1.5) : 0),
  oniEndStatic: 1.5,
  oniEndCast: 2.5,
  sBack: 2.0,
  oppEntersTapped: (a) => (a.kind === "oppEntersTapped" ? (a.battle ? 2.5 : 1.5) : 0),
  leaveReplaceSacrifice: 1.5,
  lockShieldTrigger: 1.0,
  evo: 0.5,
  gZero: 2.0,
  costReduce: 2.0,
  revChange: 2.2,
  auraUnblockable: 2.0,
  manaSummonOnce: 2.0,
  mustBeChosen: 1.2,
  megaLastBurst: 1.8,
  ultraSaver: 1.4,
  battleRedirect: 1.5,
  oppLimit: 2.5,
  fieldUnderOnCast: 2.5,
  ignoreSpellLocks: 1.5,
  mugetsu: 2.5,
  untargetableByOppSpell: 1.2,
  winOnDeckOut: 3.0,
  oppManaUntapLimit: 2.5,
  selfCostReduce: 2.0,
  invasion: 2.5,
  blockGStrikeWhileAttacking: 1.0,
  pandoraShift: 1.8,
  summonFromHyperspatial: 1.5,
  balchuris: 2.0,
  sasageru: (a) => (a.kind === "sasageru" ? a.amount * 0.8 : 0),
  bad: 1.5,
  bads: 1.5,
  auraSpeedAttacker: 2.0,
  gBreaker: 2.5,
  oppCannotAttackEnteredTurn: 2.5,
  rev2ShieldTrigger: 2.0,
  rev0Static: 2.0,
  rev0FreeSummon: 2.5,
  noUntap: -1,
  sinkalize: 0.5,
  cryMax: 2.5,
  deckToGraveyard: 1,
  needsCards: -2,
  lossReplaceEvolve: 2,
  leaveReplaceDiscard: 1.5,
  untapUnderOnLeave: 0.5,
  shieldCostReduce: 1.5,
  grantSympathy: 1.5,
  enteredCannotAttackUnlessRace: 1,
  auraGrant: 1.5,
  rainbowManaFor: 1,
  gyakutenCast: 2,
  ninjaStrike: 2.5,
  oppFreePlaySummon: 2,
  oppCannotAttackPlayerEnteredTurn: 2,
  abyssRush: 1.5,
};

/**
 * Value of one effect step (judgement values, tunable). Steps that act on selected cards are
 * weighted by how many cards the preceding select takes ("all" counts as 2).
 */
export const EFFECT_SCORE: Partial<Record<StepOp, number>> = {
  destroy: 2.5,
  toHand: 1.5,
  toMana: 1.2,
  toGraveyard: 2.2,
  toDeckBottom: 2.2,
  toBattle: 3.0,
  lookTop: 3.0,
  speedAttacker: 1.5,
  skipUntap: 1.2,
  lockSpells: 2.5,
  toShield: 1.2,
  tap: 0.6,
  untap: 0.3,
  draw: 1,
  manaFromDeck: 1,
  shieldFromDeck: 1,
  mill: 0,
  discard: 1,
  battle: 1.5,
  power: 0.3,
  cannotAttack: 0.6,
  costDiscount: 2.5,
  mekraid: 3.0,
  drawEqualHand: 2.5,
  manaEqualMana: 2.0,
  castSelfSpell: 2.0,
};

/** Operations that hurt their controller when aimed at their own cards (their score counts negative). */
const HARMFUL_TO_OWN = new Set<StepOp>(["destroy", "toGraveyard", "toDeckBottom", "toShield", "toHand", "tap"]);

/** Self-mill per card (deck-out risk: 13 cards is most of a deck); judgement value. */
export const MILL_SCORE = -0.4;

export function effectScore(e: Effect): number {
  const steps = (xs: Step[]) => {
    let total = 0;
    const counts = new Map<string, { n: number; own: boolean }>();
    for (const st of xs) {
      if (st.op === "select") {
        counts.set(st.as, { n: st.count === "all" ? 2 : st.count, own: st.from.owner === "self" });
        continue;
      }
      const w = st.op === "mill" ? MILL_SCORE : (EFFECT_SCORE[st.op] ?? 0);
      const sel = "target" in st ? counts.get(st.target) : undefined;
      const n = "n" in st ? st.n : (sel?.n ?? 1);
      // aimed at my own cards: removal-like operations are drawbacks (「自分のクリーチャーを1体破壊する」)
      const sign = (sel?.own && HARMFUL_TO_OWN.has(st.op)) || (st.op === "discard" && st.player === "self") ? -1 : 1;
      total += sign * w * n * (st.optional && sign > 0 ? 0.9 : st.optional ? 0 : 1);
    }
    return total;
  };
  if (Array.isArray(e)) return steps(e);
  const best = e.modes.map(steps).sort((a, b) => b - a);
  return best.slice(0, e.chooseModes).reduce((a, b) => a + b, 0);
}

/** How good a card is for its cost (used to build decks and by the rule-based agent). */
export function cardScore(c: SimCard): number {
  let s = c.power / 1000;
  for (const a of c.abilities) {
    const w = ABILITY_SCORE[a.kind];
    s += typeof w === "function" ? w(a) : w;
  }
  return s;
}

export function generateDeck(pool: SimCard[], spec: DeckSpec, rng: Rng): SimCard[] {
  const size = spec.size ?? DEFAULT_CONFIG.deckSize;
  const maxCopies = spec.maxCopies ?? DEFAULT_CONFIG.maxCopies;
  const maxSpells = spec.maxSpells ?? DEFAULT_MAX_SPELLS;
  let spells = 0;
  const curve = spec.curve ?? DEFAULT_CURVE;
  // single-civ cards of the chosen civs (multi-colored only if all its civs are chosen)
  const cands = pool.filter((c) => c.civs.length > 0 && c.civs.every((x) => spec.civs.includes(x)));
  if (cands.length * maxCopies < size) throw new DeckGenError(`カードが足りません（${spec.civs.join("/")}：${cands.length}種）`);
  const byCost = new Map<number, SimCard[]>();
  for (const c of cands) byCost.set(c.cost, [...(byCost.get(c.cost) ?? []), c]);
  const costs = [...byCost.keys()].sort((a, b) => a - b);
  const copies = new Map<string, number>();
  const deck: SimCard[] = [];
  const take = (cost: number): boolean => {
    // nearest cost (ties → cheaper) that still has a card with copies left
    const order = [...costs].sort((a, b) => Math.abs(a - cost) - Math.abs(b - cost) || a - b);
    for (const k of order) {
      const avail = byCost.get(k)!.filter((c) => (copies.get(c.id) ?? 0) < maxCopies && (c.type !== "spell" || spells < maxSpells));
      if (avail.length === 0) continue;
      // prefer the best cards of that cost (evaluation score), with some variety
      avail.sort((a, b) => cardScore(b) - cardScore(a) || a.id.localeCompare(b.id));
      const top = avail.slice(0, Math.max(1, Math.ceil(avail.length / 2)));
      const card = rng.pick(top);
      copies.set(card.id, (copies.get(card.id) ?? 0) + 1);
      deck.push(card);
      if (card.type === "spell") spells++;
      return true;
    }
    return false;
  };
  const wanted = Object.entries(curve).flatMap(([cost, n]) => Array<number>(n).fill(Number(cost)));
  while (wanted.length < size) wanted.push(wanted[wanted.length - 1] ?? 3);
  for (const cost of wanted.slice(0, size)) if (!take(cost)) throw new DeckGenError("デッキを組めません");
  // group copies for readability: by cost, then name
  return deck.sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name, "ja"));
}

/** "火" / "火,自然" / "火自然" → civs */
export function parseCivs(s: string): Civ[] {
  const out: Civ[] = [];
  for (const c of ["自然", "光", "水", "闇", "火"] as Civ[]) if (s.includes(c)) out.push(c);
  if (out.length === 0) throw new DeckGenError(`文明を指定してください（光・水・闇・火・自然）: ${s}`);
  return out;
}
