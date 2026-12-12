import type { SimCard } from "./cards.js";
import type { Effect, Step, Until } from "./effects/types.js";
import type { SimConfig } from "./config.js";

export type PlayerId = 0 | 1;
export const other = (p: PlayerId): PlayerId => (p === 0 ? 1 : 0);

/** One physical card in this game (four copies of a card are four instances). */
export interface Instance {
  iid: number;
  card: SimCard;
  owner: PlayerId;
}

export interface ManaSlot {
  iid: number;
  tapped: boolean;
}

export interface Creature {
  iid: number;
  tapped: boolean;
  /** game turn it entered the battle zone (summoning sickness while it equals the current turn) */
  enteredTurn: number;
  /** ジャストダイバー: cannot be attacked while the game turn is below this */
  protectedUntilTurn?: number;
  /** EXライフ: the shield that leaves instead of this creature */
  exShield?: number;
}

export interface PlayerState {
  deck: number[]; // iids, index 0 = top
  hand: number[];
  mana: ManaSlot[];
  battle: Creature[];
  shields: number[]; // face down; index = position
  graveyard: number[];
  /** a spell being cast (until it finishes resolving) */
  resolving: number[];
  chargesThisTurn: number;
}

/** An ability waiting to be resolved (triggered ability or spell). */
export interface PendingAbility {
  id: number;
  controller: PlayerId;
  source: number; // iid of the card
  spell: boolean; // a spell: goes to the graveyard after resolving
  optional: boolean;
  effect: Effect;
}

/** The ability being resolved now. */
export interface ExecFrame {
  ability: PendingAbility;
  steps: Step[] | null; // null until modes are chosen
  modes: number[]; // chosen mode indexes (modal effects)
  pc: number;
  vars: Record<string, number[]>;
  /** answer to the pending optional question for the current step / ability */
  answered: boolean;
  started: boolean; // optional ability accepted (or not optional)
}

/** A question to a player in the middle of resolving effects (phase "effect"). */
export type Prompt =
  | { type: "order"; player: PlayerId; options: number[] } // which of my pending abilities resolves next
  | { type: "optional"; player: PlayerId; what: string } // 「〜してもよい」
  | { type: "mode"; player: PlayerId; options: number; left: number; repeat: boolean }
  | { type: "pick"; player: PlayerId; as: string; candidates: number[]; picked: number[]; min: number; max: number };

/** What to do after the pending abilities are resolved (data only, so the state stays cloneable). */
export type Continuation =
  | { k: "phase"; phase: "charge" | "main" | "attack" | "breakShield"; decider: PlayerId }
  | { k: "drawStep" }
  | { k: "afterAttack" }
  | { k: "blockedBattle"; blocker: number }
  | { k: "triggerStep" }
  | { k: "nextTurn" };

/** A temporary change (「このターン、パワー+N」「攻撃できない」). Removed when it expires or the creature leaves. */
export interface Modifier {
  iid: number;
  kind: "power" | "cannotAttack" | "cannotBlock";
  plus?: number;
  /** expires at the end of `turn` (endOfTurn) or at the start of `turn` (nextOwnTurn) */
  expires: { turn: number; at: "end" | "start" };
}
export type { Until };

/**
 * charge / main / attack / breakShield: the active player decides.
 * block / save / trigger: the attacked player decides (state.decider).
 * effect: whoever the current prompt asks (resolving spells and triggered abilities).
 */
export type Phase = "charge" | "main" | "attack" | "block" | "breakShield" | "save" | "trigger" | "effect" | "over";
export type EndReason = "directAttack" | "deckOut" | "turnLimit" | "loopLimit";

export interface GameState {
  config: SimConfig;
  instances: Instance[]; // by iid
  players: [PlayerState, PlayerState];
  first: PlayerId;
  turn: number; // 1 = first player's first turn
  active: PlayerId;
  /** the player who must choose now (the active player, or the defender in block / trigger) */
  decider: PlayerId;
  phase: Phase;
  /** the attack being resolved (from declaration until its battle or breaks are done) */
  pendingAttack: { attacker: number; target: "player" | number } | null;
  /** set while the attacking player chooses which shield(s) to break; `broken` = shields broken by this attack so far */
  pendingBreak: { attacker: number; remaining: number; broken: number[]; saving?: number } | null;
  /** S・トリガー cards (in the defender's hand) that may still be used */
  pendingTriggers: number[];
  /** abilities waiting to resolve, in trigger order */
  queue: PendingAbility[];
  exec: ExecFrame | null;
  prompt: Prompt | null;
  continuations: Continuation[];
  modifiers: Modifier[];
  /** abilities resolved since the last player action (loop guard) */
  chain: number;
  nextAbilityId: number;
  winner: PlayerId | null; // null with phase "over" = draw
  endReason: EndReason | null;
}

export const cardOf = (s: GameState, iid: number): SimCard => s.instances[iid]!.card;
export const activePlayer = (s: GameState) => s.players[s.active];

export const cloneState = (s: GameState): GameState => structuredClone(s);

/** Total cards a player owns across all zones (invariant: always the deck size). */
export const cardCount = (p: PlayerState) =>
  p.deck.length + p.hand.length + p.mana.length + p.battle.length + p.shields.length + p.graveyard.length + p.resolving.length;
