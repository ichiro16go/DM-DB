/**
 * Effect DSL: what spells and triggered abilities do, as small composable steps.
 * See docs/sim-phase3-design.md. Selected objects are kept in named variables (`as`) that later
 * steps refer to; "self" always means the source creature.
 */
import type { Civ } from "../cards.js";

export type Trigger =
  | "enter"
  | "oppEnter"
  | "attack"
  | "attackEnd"
  | "block"
  | "destroyed"
  | "shieldAdded"
  | "oppGraveAdded"
  | "turnStart"
  | "turnEnd"
  | "oppTurnStart"
  | "oppTurnEnd";

/** Condition evaluated when a triggered ability would trigger. */
export type Condition = "oppNoTappedCreatures" | "moreShieldsThanOpp" | "noAttackThisTurn" | "oniEnd" | "hasOtherRace";

/** A sequence of steps, or "choose N of these modes" (modes may repeat when `repeat`). */
export type Effect = Step[] | { chooseModes: number; repeat?: boolean; modes: Step[][] };

export type Zone = "battle" | "hand" | "mana" | "graveyard" | "shield" | "deck";

export interface Selector {
  zone: Zone;
  owner: "self" | "opponent" | "any";
  filter?: {
    type?: "creature" | "spell";
    maxPower?: number;
    minPower?: number;
    maxCost?: number;
    minCost?: number;
    tapped?: boolean;
    civs?: Civ[]; // any of these
    race?: string; // substring match on card.races (e.g. "ジャイアント")
    notSelf?: boolean;
    /** Match the cost of a previously selected card variable (「その捨てたカードと同じコストの…」). */
    sameCostAs?: Ref;
    /** Only cards whose cost is strictly greater than their owner's mana count. */
    costOverOwnerMana?: boolean;
    /** Only cards whose cost is strictly less than their owner's mana count. */
    costUnderOwnerMana?: boolean;
    /** Keep only battle-zone creatures tied for the lowest current power among matches. */
    lowestPower?: boolean;
  };
}

/** Variable holding selected cards, or the source creature. */
export type Ref = string;

export type Step = (
  | {
      op: "select";
      as: Ref;
      from: Selector;
      count: number | "all";
      /** who chooses (relative to the ability's controller) */
      chooser?: "self" | "opponent";
      /** may choose fewer (「N体まで」「選んでもよい」) */
      upTo?: boolean;
      /** chosen at random (「見ないで選び」) */
      random?: boolean;
      /** chooser may see the candidate cards even in normally hidden zones (「相手の手札を見て」) */
      reveal?: boolean;
    }
  | {
      op: "lookTop";
      as: Ref;
      n: number;
      filter?: Selector["filter"];
      count: number;
      upTo?: boolean;
      to: "battle" | "hand";
      rest: "deckBottom" | "graveyard" | "mana";
      /** Mill all `n` cards to graveyard first, then put selected card(s) from them into `to` (e.g. 百鬼の邪王門). */
      millFirst?: boolean;
    }
  | { op: "mekraid"; as: Ref; race: string; maxCost: number }
  | { op: "toBattle"; target: Ref; tapped?: boolean }
  | { op: "toMana"; target: Ref; tapped?: boolean }
  | { op: "destroy" | "toHand" | "tap" | "untap" | "toGraveyard" | "toDeckBottom" | "toShield"; target: Ref }
  | { op: "draw" | "shieldFromDeck"; n: number }
  | { op: "manaFromDeck"; n: number; tapped?: boolean }
  | { op: "drawEqualHand" }
  | { op: "manaEqualMana" }
  | { op: "castSelfSpell" }
  | { op: "mill"; n: number; player?: "self" | "opponent" }
  | { op: "discard"; player: "self" | "opponent"; n: number; random: boolean }
  | { op: "battle"; target: Ref; fighter?: Ref }
  | { op: "power"; target: Ref; plus: number; until: Until }
  | { op: "speedAttacker"; target: Ref; until: Until }
  | { op: "cannotAttack"; target: Ref; until: Until; alsoBlock?: boolean }
  | { op: "skipUntap"; target: Ref; until: Until }
  | { op: "lockSpells"; player: "opponent" | "self"; until: Until }
  | { op: "costDiscount"; amount: number; civs?: Civ[]; until: Until; once: true }
) & {
  /** ask the controller first (「〜してもよい」) */
  optional?: boolean;
  /** if the controller declines this optional step, abort the rest of the effect (「〜してもよい。そうしたら、…」) */
  abortOnDecline?: boolean;
};

/** endOfTurn: until the end of this turn; nextOwnTurn: until the start of the controller's next turn */
export type Until = "endOfTurn" | "nextOwnTurn";

export type StepOp = Step["op"];
