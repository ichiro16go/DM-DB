/**
 * Effect DSL: what spells and triggered abilities do, as small composable steps.
 * See docs/sim-phase3-design.md. Selected objects are kept in named variables (`as`) that later
 * steps refer to; "self" always means the source creature.
 */
import type { Civ } from "../cards.js";

export type Trigger = "enter" | "attack" | "block" | "destroyed" | "turnStart" | "turnEnd";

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
    notSelf?: boolean;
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
    }
  | { op: "destroy" | "toHand" | "tap" | "untap" | "toMana" | "toGraveyard" | "toDeckBottom" | "toShield"; target: Ref }
  | { op: "draw" | "mill" | "manaFromDeck" | "shieldFromDeck"; n: number }
  | { op: "discard"; player: "self" | "opponent"; n: number; random: boolean }
  | { op: "battle"; target: Ref }
  | { op: "power"; target: Ref; plus: number; until: Until }
  | { op: "cannotAttack"; target: Ref; until: Until; alsoBlock?: boolean }
) & {
  /** ask the controller first (「〜してもよい」) */
  optional?: boolean;
};

/** endOfTurn: until the end of this turn; nextOwnTurn: until the start of the controller's next turn */
export type Until = "endOfTurn" | "nextOwnTurn";

export type StepOp = Step["op"];
