import type { Civ, SimCard } from "./cards.js";
import type { Effect, Step, Until } from "./effects/types.js";
import type { SimConfig } from "./config.js";

export type MoveTo = "hand" | "mana" | "graveyard" | "deckBottom" | "shield" | "battle";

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
  /** Cards stacked underneath this creature (evolution / NEO進化 / G-NEO進化) */
  under?: number[];
  /** Hyper mode (Zラッシュ) active while `state.turn < hyperUntilTurn` */
  hyperUntilTurn?: number;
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
  /** The card that caused an external trigger (e.g. oppEnter creature iid). */
  triggerTarget?: number;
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
  | {
      type: "pick";
      player: PlayerId;
      as: string;
      candidates: number[];
      picked: number[];
      min: number;
      max: number;
      reveal?: boolean;
      lookTop?: { looked: number[]; to: "battle" | "hand"; rest: "deckBottom" | "graveyard" };
    };

/** What to do after the pending abilities are resolved (data only, so the state stays cloneable). */
export type Continuation =
  | { k: "phase"; phase: "charge" | "main" | "attack" | "breakShield"; decider: PlayerId }
  | { k: "drawStep" }
  | { k: "dddStep" }
  | { k: "counterStep"; player: PlayerId }
  | { k: "afterAttack" }
  | { k: "blockedBattle"; blocker: number }
  | { k: "triggerStep" }
  | { k: "nextTurn" };

/** A temporary change (「このターン、パワー+N」「攻撃できない」). Removed when it expires or the creature leaves. */
export interface Modifier {
  iid: number;
  kind: "power" | "cannotAttack" | "cannotBlock" | "speedAttacker" | "skipUntap";
  plus?: number;
  /** expires at the end of `turn` (endOfTurn) or at the start of `turn` (nextOwnTurn) */
  expires: { turn: number; at: "end" | "start" };
}
/** A temporary player-level restriction (e.g. ジャミング・チャフ: cannot cast spells). */
export interface PlayerLock {
  player: PlayerId;
  kind: "cannotCastSpells";
  expires: { turn: number; at: "end" | "start" };
}
/** A temporary summon cost discount (e.g. 鬼寄せの術: next Darkness/Fire creature costs 4 less). */
export interface CostDiscount {
  player: PlayerId;
  amount: number;
  civs?: Civ[];
  expires: { turn: number; at: "end" };
  once: boolean;
}
/** A pending S・バック opportunity when a shield card enters a player's hand. */
export interface PendingSBack {
  player: PlayerId;
  shield: number;
}
/** A pending leave-replacement sacrifice choice (e.g. アーテル・ゴルギーニ). */
export interface PendingLeaveSave {
  player: PlayerId;
  iid: number;
  to: MoveTo;
  reason: "destroy" | "effect";
}
export type { Until };

/**
 * charge / main / attack / breakShield: the active player decides.
 * block / save / trigger / counter / sBack / leaveSave: `state.decider` decides.
 * effect: whoever the current prompt asks (resolving spells and triggered abilities).
 */
export type Phase =
  | "charge"
  | "main"
  | "attack"
  | "ddd"
  | "counter"
  | "block"
  | "breakShield"
  | "save"
  | "sBack"
  | "leaveSave"
  | "trigger"
  | "effect"
  | "over";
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
  playerLocks: PlayerLock[];
  costDiscounts: CostDiscount[];
  pendingSBacks: PendingSBack[];
  pendingLeaveSaves: PendingLeaveSave[];
  /** whether each player's graveyard has already received a card this turn (for 「各ターンはじめて、相手の墓地に置かれた時」) */
  graveAddedThisTurn: [boolean, boolean];
  /** abilities resolved since the last player action (loop guard) */
  chain: number;
  /** whether any creature attacked during the current turn */
  attackedThisTurn: boolean;
  nextAbilityId: number;
  winner: PlayerId | null; // null with phase "over" = draw
  endReason: EndReason | null;
}

export const cardOf = (s: GameState, iid: number): SimCard => s.instances[iid]!.card;

/** True when battle-zone creature `c` currently has its hyper mode unlocked (Zラッシュ etc.). */
export const isHyper = (s: GameState, c: Creature): boolean =>
  c.hyperUntilTurn !== undefined && c.hyperUntilTurn > s.turn && cardOf(s, c.iid).hyperFace !== undefined;

/**
 * Effective card view for a battle-zone creature: swaps in `hyperFace` power and abilities
 * while hyper mode is active, otherwise returns the base card.
 */
export function activeCard(s: GameState, iid: number): SimCard {
  const base = cardOf(s, iid);
  if (!base.hyperFace) return base;
  const owner = s.instances[iid]!.owner;
  const c = s.players[owner].battle.find((x) => x.iid === iid);
  if (c && isHyper(s, c)) {
    return { ...base, power: base.hyperFace.power, abilities: base.hyperFace.abilities };
  }
  return base;
}

export const activePlayer = (s: GameState) => s.players[s.active];

function clonePlayer(p: PlayerState): PlayerState {
  return {
    deck: p.deck.slice(),
    hand: p.hand.slice(),
    mana: p.mana.map((m) => ({ iid: m.iid, tapped: m.tapped })),
    battle: p.battle.map((c) => ({ ...c, ...(c.under ? { under: c.under.slice() } : {}) })),
    shields: p.shields.slice(),
    graveyard: p.graveyard.slice(),
    resolving: p.resolving.slice(),
    chargesThisTurn: p.chargesThisTurn,
  };
}

function cloneExec(e: ExecFrame): ExecFrame {
  const vars: Record<string, number[]> = {};
  for (const k in e.vars) vars[k] = e.vars[k]!.slice();
  return {
    ability: { ...e.ability },
    steps: e.steps,
    modes: e.modes.slice(),
    pc: e.pc,
    vars,
    answered: e.answered,
    started: e.started,
  };
}

function clonePrompt(pr: Prompt): Prompt {
  switch (pr.type) {
    case "order":
      return { type: "order", player: pr.player, options: pr.options.slice() };
    case "optional":
      return { type: "optional", player: pr.player, what: pr.what };
    case "mode":
      return { type: "mode", player: pr.player, options: pr.options, left: pr.left, repeat: pr.repeat };
    case "pick":
      return {
        type: "pick",
        player: pr.player,
        as: pr.as,
        candidates: pr.candidates.slice(),
        picked: pr.picked.slice(),
        min: pr.min,
        max: pr.max,
        ...(pr.reveal ? { reveal: true } : {}),
        ...(pr.lookTop ? { lookTop: { ...pr.lookTop, looked: pr.lookTop.looked.slice() } } : {}),
      };
  }
}

/**
 * Fast structural clone of GameState that shares immutable definitions (SimCard, Effect, SimConfig).
 * Orders of magnitude faster than `structuredClone` during MCTS/ISMCTS search.
 */
export const cloneState = (s: GameState): GameState => ({
  config: s.config,
  instances: s.instances.map((x) => ({ iid: x.iid, card: x.card, owner: x.owner })),
  players: [clonePlayer(s.players[0]), clonePlayer(s.players[1])],
  first: s.first,
  turn: s.turn,
  active: s.active,
  decider: s.decider,
  phase: s.phase,
  pendingAttack: s.pendingAttack ? { ...s.pendingAttack } : null,
  pendingBreak: s.pendingBreak ? { ...s.pendingBreak, broken: s.pendingBreak.broken.slice() } : null,
  pendingTriggers: s.pendingTriggers.slice(),
  queue: s.queue.map((q) => ({ ...q })),
  exec: s.exec ? cloneExec(s.exec) : null,
  prompt: s.prompt ? clonePrompt(s.prompt) : null,
  continuations: s.continuations.map((c) => ({ ...c })),
  modifiers: s.modifiers.map((m) => ({ ...m, expires: { ...m.expires } })),
  playerLocks: s.playerLocks.map((l) => ({ ...l, expires: { ...l.expires } })),
  costDiscounts: s.costDiscounts.map((d) => ({ ...d, expires: { ...d.expires }, ...(d.civs ? { civs: d.civs.slice() } : {}) })),
  pendingSBacks: s.pendingSBacks.map((b) => ({ ...b })),
  pendingLeaveSaves: s.pendingLeaveSaves.map((ls) => ({ ...ls })),
  graveAddedThisTurn: [s.graveAddedThisTurn[0], s.graveAddedThisTurn[1]],
  chain: s.chain,
  attackedThisTurn: s.attackedThisTurn,
  nextAbilityId: s.nextAbilityId,
  winner: s.winner,
  endReason: s.endReason,
});

/** Total cards a player owns across all zones (invariant: always the deck size). */
export const cardCount = (p: PlayerState) =>
  p.deck.length +
  p.hand.length +
  p.mana.length +
  p.battle.reduce((sum, c) => sum + 1 + (c.under?.length ?? 0), 0) +
  p.shields.length +
  p.graveyard.length +
  p.resolving.length;
