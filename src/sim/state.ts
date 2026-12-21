import type { Civ, SimCard } from "./cards.js";
import type { Effect, Step, Until, Zone } from "./effects/types.js";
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
  /** Cards stacked underneath this creature / field (evolution / NEO進化 / G-NEO進化 / 新世壊 / 無月の門) */
  under?: number[];
  /** Face-down seal cards placed on top of this creature (封印) */
  seals?: number[];
  /** Hyper mode (Zラッシュ) active while `state.turn < hyperUntilTurn` */
  hyperUntilTurn?: number;
}

export interface PlayerState {
  deck: number[]; // iids, index 0 = top
  hand: number[];
  mana: ManaSlot[];
  battle: Creature[];
  shields: number[]; // index = position (face-down unless listed in faceUpShields)
  faceUpShields: number[]; // G城等、表向きでシールドゾーンにあるカード
  graveyard: number[];
  /** 超次元ゾーン (パンドラ・シフト等で置かれたカード) */
  hyperspatial: number[];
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
  /** Once-per-game marker (e.g. 終極宣言 / 無月の門99). */
  oncePerGame?: "finalDeclaration" | "mugetsu99" | "finalRevolution" | "finalRevolutionTurn";
  /** After resolving a spell, put it on the bottom of its owner's deck instead of the graveyard. */
  toDeckBottom?: boolean;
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
  | { type: "choosePlayer"; player: PlayerId; what: string } // mode 0 = self, mode 1 = opponent
  | { type: "chooseNumber"; player: PlayerId; options: number[]; what: string }
  | {
      type: "pick";
      player: PlayerId;
      as: string;
      candidates: number[];
      picked: number[];
      min: number;
      max: number;
      reveal?: boolean;
      lookTop?: { looked: number[]; to: "battle" | "hand" | "mekraid"; rest: "deckBottom" | "graveyard" | "mana" };
      /** 「コストの合計がN以下になるように」 */
      totalCostMax?: number;
    };

/** What to do after the pending abilities are resolved (data only, so the state stays cloneable). */
export type Continuation =
  | { k: "phase"; phase: "charge" | "main" | "attack" | "breakShield"; decider: PlayerId }
  | { k: "drawStep" }
  | { k: "counterStep"; player: PlayerId }
  | { k: "afterAttack" }
  | { k: "blockedBattle"; blocker: number }
  | { k: "triggerStep" }
  | { k: "mugetsuCheck"; player: PlayerId; trigger: "madoguPlay" | "eachTurnEnd" }
  | { k: "nextTurn" };

/** A temporary change (「このターン、パワー+N」「攻撃できない」). Removed when it expires or the creature leaves. */
export interface Modifier {
  iid: number;
  kind:
    "power" | "cannotAttack" | "cannotBlock" | "speedAttacker" | "skipUntap" | "untargetableByOppSpell" | "destroyAtEndOfTurn" | "gBreaker" | "ignoreAbilities"
    /** ニンジャ・ストライク: put on the bottom of its owner's deck at the end of the turn */
    | "deckBottomAtEndOfTurn";
  plus?: number;
  /** expires at the end of `turn` (endOfTurn) or at the start of `turn` (nextOwnTurn) */
  expires: { turn: number; at: "end" | "start" };
}
/** A temporary player-level restriction (e.g. ジャミング・チャフ / すべて見えているぞ！ / ライバック). */
export interface PlayerLock {
  player: PlayerId;
  kind: "cannotCastSpells" | "attackBlockLimit" | "cannotLose" | "creatureLimit" | "cannotAttack" | "creaturesStay" | "cannotPlayCost";
  max?: number;
  /** cannotPlayCost: the forbidden cost */
  cost?: number;
  /** waits for `player`'s next turn to start (「次の相手のターン中」); `expires` is set then */
  pending?: boolean;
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
/** A pending battle redirect choice (e.g. 銀河竜 ゴルファンタジスタ). */
export interface PendingBattle {
  attacker: number;
  defender: number;
  attacking: boolean;
  redirectOwner: PlayerId;
  candidates: number[];
}
/** A pending evolution base choice when a NEO / G-NEO / regular evolution creature enters via an effect. */
export interface PendingEvo {
  player: PlayerId;
  iid: number;
  summoned: boolean;
  tapped?: boolean;
  fromZone: Zone;
  emitSummon?: boolean;
  triggerBonus?: Step[] | null;
}
/** A pending 無月の門 (夢幻無月の門 / 無月の門・絶) summon window. */
export interface PendingMugetsu {
  player: PlayerId;
  trigger: "madoguPlay" | "eachTurnEnd";
  used: number[];
}
/** A pending choice after casting a 魔導具 spell: tuck it under a 卍 新世壊 卍 (+1 draw) or send it to graveyard. */
export interface PendingFieldUnder {
  player: PlayerId;
  spellIid: number;
  fields: number[];
}
export type { Until };

/**
 * charge / main / attack / breakShield: the active player decides.
 * block / save / trigger / counter / sBack / leaveSave / revChange / battleRedirect / evoBase / mugetsu: `state.decider` decides.
 * effect: whoever the current prompt asks (resolving spells and triggered abilities).
 */
export type Phase =
  | "charge"
  | "main"
  | "attack"
  | "revChange"
  | "invasion"
  | "ddd"
  | "counter"
  | "block"
  | "battleRedirect"
  | "breakShield"
  | "save"
  | "sBack"
  | "leaveSave"
  | "evoBase"
  | "fieldUnder"
  | "mugetsu"
  | "trigger"
  | "effect"
  | "over";
export type EndReason = "directAttack" | "deckOut" | "specialWin" | "turnLimit" | "loopLimit" | "unpaid";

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
  pendingAttack: {
    attacker: number;
    target: "player" | number;
    /** cards in each player's hand at the moment this attack was declared (only these may use 革命チェンジ / D・D・D / 鬼エンド詠唱) */
    handAtDeclare: [number[], number[]];
    /** whether 鬼エンド (a player at 0 shields) was already met at attack declaration */
    oniEndAtDeclare: boolean;
    /** attack-declaration hand steps that run immediately on declaration before attack triggers resolve */
    declareSteps: ("revChange" | "invasion" | "ddd")[];
    /** card iids already invaded during this attack */
    invasionUsed?: number[];
    /** バルチュリス iids in attacker's hand at 2nd attack declaration */
    balchurisHand?: number[];
    /** 攻撃を中止する (蒼斬丸): the attack ends without blocks, battles or breaks */
    cancelled?: boolean;
    /** 「その攻撃中に『逆転撃』/『ニンジャ・ストライク』を使っていなければ」 */
    gyakutenUsed?: boolean;
    ninjaUsed?: boolean;
  } | null;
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
  /** 逆転撃: costs `player` must pay at the start of their next turn, or lose the game */
  delayedPayments: { player: PlayerId; cost: number; civs: Civ[] }[];
  pendingSBacks: PendingSBack[];
  pendingLeaveSaves: PendingLeaveSave[];
  pendingBattle: PendingBattle | null;
  pendingEvos: PendingEvo[];
  pendingFieldUnder: PendingFieldUnder[];
  pendingMugetsu: PendingMugetsu | null;
  /** Queued extra turns (FIFO: next extra turn's active player) */
  extraTurnQueue: PlayerId[];
  /** True while the current turn is an extra turn */
  inExtraTurn: boolean;
  /** whether each player's graveyard has already received/lost a card this turn */
  graveAddedThisTurn: [boolean, boolean];
  graveLeftThisTurn: [boolean, boolean];
  /** shields broken for each player this turn (for c0br4 etc.) */
  shieldsBrokenThisTurn: [number, number];
  /** iids whose oncePerTurn trigger has already fired this turn */
  oncePerTurnTriggered: number[];
  /** whether each player has put 龍装者 バルチュリス onto the battlefield this turn */
  balchurisEnteredThisTurn: [boolean, boolean];
  /** per-turn counts for 「各ターンN回まで」 limits (一音の妖精 / クリン・ラビィ / すべて見えているぞ！ / バルチュリス等) */
  spellsCastThisTurn: [number, number];
  creaturesEnteredThisTurn: [number, number];
  attacksThisTurn: [number, number];
  blocksThisTurn: [number, number];
  /** iids of `manaSummonOnce` creatures whose once-per-turn mana summon has been used this turn */
  manaSummonUsedThisTurn: number[];
  /** whether each player has used once-per-game abilities */
  finalDeclarationUsed: [boolean, boolean];
  /** ファイナル革命: used this game / the turn number it was last used (-1: never) */
  finalRevolutionUsed: [boolean, boolean];
  finalRevolutionTurn: [number, number];
  /** 流星のガイアッシュ・カイザー: put out a creature or cast a spell without tapping mana this turn */
  freePlayThisTurn: [boolean, boolean];
  mugetsu99Used: [boolean, boolean];
  /** abilities resolved since the last player action (loop guard) */
  chain: number;
  /** whether any creature attacked during the current turn */
  attackedThisTurn: boolean;
  nextAbilityId: number;
  winner: PlayerId | null; // null with phase "over" = draw
  endReason: EndReason | null;
}

export const cardOf = (s: GameState, iid: number): SimCard => s.instances[iid]!.card;

export const isSealed = (c: Creature): boolean => !!(c.seals && c.seals.length > 0);
export const isCreatureOnBoard = (s: GameState, c: Creature): boolean => cardOf(s, c.iid).type === "creature" && !isSealed(c);
export const isElementActive = (c: Creature): boolean => !isSealed(c);

/** True when battle-zone creature `c` currently has its hyper mode unlocked (Zラッシュ etc.). */
export const isHyper = (s: GameState, c: Creature): boolean =>
  c.hyperUntilTurn !== undefined && c.hyperUntilTurn > s.turn && cardOf(s, c.iid).hyperFace !== undefined;

/**
 * Effective card view for a battle-zone creature: swaps in `hyperFace` power and abilities
 * while hyper mode is active, otherwise returns the base card.
 */
export function activeCard(s: GameState, iid: number): SimCard {
  const base = cardOf(s, iid);
  const ignored = s.modifiers.some((m) => m.iid === iid && m.kind === "ignoreAbilities");
  if (ignored) return { ...base, abilities: [] };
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
    battle: p.battle.map((c) => ({
      ...c,
      ...(c.under ? { under: c.under.slice() } : {}),
      ...(c.seals ? { seals: c.seals.slice() } : {}),
    })),
    shields: p.shields.slice(),
    faceUpShields: p.faceUpShields.slice(),
    graveyard: p.graveyard.slice(),
    hyperspatial: p.hyperspatial.slice(),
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
    case "choosePlayer":
      return { type: "choosePlayer", player: pr.player, what: pr.what };
    case "chooseNumber":
      return { type: "chooseNumber", player: pr.player, options: pr.options.slice(), what: pr.what };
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
        ...(pr.totalCostMax !== undefined ? { totalCostMax: pr.totalCostMax } : {}),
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
  pendingAttack: s.pendingAttack
    ? {
        attacker: s.pendingAttack.attacker,
        target: s.pendingAttack.target,
        handAtDeclare: [s.pendingAttack.handAtDeclare[0].slice(), s.pendingAttack.handAtDeclare[1].slice()],
        oniEndAtDeclare: s.pendingAttack.oniEndAtDeclare,
        declareSteps: s.pendingAttack.declareSteps.slice(),
        ...(s.pendingAttack.invasionUsed ? { invasionUsed: s.pendingAttack.invasionUsed.slice() } : {}),
        ...(s.pendingAttack.balchurisHand ? { balchurisHand: s.pendingAttack.balchurisHand.slice() } : {}),
        ...(s.pendingAttack.cancelled ? { cancelled: true } : {}),
        ...(s.pendingAttack.gyakutenUsed ? { gyakutenUsed: true } : {}),
        ...(s.pendingAttack.ninjaUsed ? { ninjaUsed: true } : {}),
      }
    : null,
  pendingBreak: s.pendingBreak ? { ...s.pendingBreak, broken: s.pendingBreak.broken.slice() } : null,
  pendingTriggers: s.pendingTriggers.slice(),
  queue: s.queue.map((q) => ({ ...q })),
  exec: s.exec ? cloneExec(s.exec) : null,
  prompt: s.prompt ? clonePrompt(s.prompt) : null,
  continuations: s.continuations.map((c) => ({ ...c })),
  modifiers: s.modifiers.map((m) => ({ ...m, expires: { ...m.expires } })),
  playerLocks: s.playerLocks.map((l) => ({ ...l, expires: { ...l.expires } })),
  costDiscounts: s.costDiscounts.map((d) => ({ ...d, expires: { ...d.expires }, ...(d.civs ? { civs: d.civs.slice() } : {}) })),
  delayedPayments: s.delayedPayments.map((d) => ({ ...d, civs: d.civs.slice() })),
  pendingSBacks: s.pendingSBacks.map((b) => ({ ...b })),
  pendingLeaveSaves: s.pendingLeaveSaves.map((ls) => ({ ...ls })),
  pendingBattle: s.pendingBattle ? { ...s.pendingBattle, candidates: s.pendingBattle.candidates.slice() } : null,
  pendingEvos: s.pendingEvos.map((pe) => ({ ...pe })),
  pendingFieldUnder: s.pendingFieldUnder.map((pf) => ({ ...pf, fields: pf.fields.slice() })),
  pendingMugetsu: s.pendingMugetsu ? { ...s.pendingMugetsu, used: s.pendingMugetsu.used.slice() } : null,
  extraTurnQueue: s.extraTurnQueue.slice(),
  inExtraTurn: s.inExtraTurn,
  graveAddedThisTurn: [s.graveAddedThisTurn[0], s.graveAddedThisTurn[1]],
  graveLeftThisTurn: [s.graveLeftThisTurn[0], s.graveLeftThisTurn[1]],
  shieldsBrokenThisTurn: [s.shieldsBrokenThisTurn[0], s.shieldsBrokenThisTurn[1]],
  oncePerTurnTriggered: s.oncePerTurnTriggered.slice(),
  balchurisEnteredThisTurn: [s.balchurisEnteredThisTurn[0], s.balchurisEnteredThisTurn[1]],
  spellsCastThisTurn: [s.spellsCastThisTurn[0], s.spellsCastThisTurn[1]],
  creaturesEnteredThisTurn: [s.creaturesEnteredThisTurn[0], s.creaturesEnteredThisTurn[1]],
  attacksThisTurn: [s.attacksThisTurn[0], s.attacksThisTurn[1]],
  blocksThisTurn: [s.blocksThisTurn[0], s.blocksThisTurn[1]],
  manaSummonUsedThisTurn: s.manaSummonUsedThisTurn.slice(),
  finalDeclarationUsed: [s.finalDeclarationUsed[0], s.finalDeclarationUsed[1]],
  finalRevolutionUsed: [s.finalRevolutionUsed[0], s.finalRevolutionUsed[1]],
  finalRevolutionTurn: [s.finalRevolutionTurn[0], s.finalRevolutionTurn[1]],
  freePlayThisTurn: [s.freePlayThisTurn[0], s.freePlayThisTurn[1]],
  mugetsu99Used: [s.mugetsu99Used[0], s.mugetsu99Used[1]],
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
  p.battle.reduce((sum, c) => sum + 1 + (c.under?.length ?? 0) + (c.seals?.length ?? 0), 0) +
  p.shields.length +
  p.graveyard.length +
  p.hyperspatial.length +
  p.resolving.length;
