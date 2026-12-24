/**
 * What one player can see — the same information a human player has: own hand, both battle
 * zones, both mana zones and graveyards; for hidden zones only the number of cards.
 * Agents receive only this, so their strength can be compared fairly.
 */
import type { Civ, SimCard } from "./cards.js";
import { activeCard, cardOf, other, type GameState, type Phase, type PlayerId } from "./state.js";

export interface SeenCard {
  iid: number;
  card: SimCard;
}
export interface SeenCreature extends SeenCard {
  tapped: boolean;
  sick: boolean; // entered this turn (cannot attack yet)
  protected: boolean; // ジャストダイバー: cannot be attacked now
  underCount?: number;
}
export interface SeenMana extends SeenCard {
  tapped: boolean;
}
export interface SidePublic {
  battle: SeenCreature[];
  mana: SeenMana[];
  graveyard: SeenCard[];
  handCount: number;
  deckCount: number;
  shieldCount: number;
  /** positions (シールドゾーンの index) of face-up shields such as G城 — public information */
  faceUpShieldIndexes?: number[];
  /** under 「ゲームに負けない」 (e.g. カツキング's 敗北回避) right now */
  cannotLose?: boolean;
  /** 逆転撃: costs this player must pay at the start of their next turn (public) */
  delayedPayments?: { cost: number; civs: Civ[] }[];
}
export interface PlayerView {
  me: PlayerId;
  turn: number;
  myTurn: boolean;
  phase: Phase;
  /** the attack being resolved (while blocking, breaking or using S・トリガー) */
  attack: { attacker: SeenCreature; target: "player" | SeenCreature } | null;
  /** S・トリガー cards in my hand that I may use now */
  triggers: SeenCard[];
  /** the question I must answer while effects resolve (phase "effect") */
  prompt: PromptView | null;
  hand: SeenCard[];
  self: SidePublic;
  opponent: SidePublic;
  chargesLeft: number;
}

/** A card offered in a pick prompt. `card` is null when it is hidden from me (opponent's hand, shields, decks). */
export interface PickCandidate {
  iid: number;
  owner: PlayerId;
  zone: "battle" | "hand" | "mana" | "graveyard" | "shield" | "deck";
  card: SimCard | null;
}

export type PromptView =
  | { type: "order"; abilities: { id: number; source: SeenCard }[] }
  | { type: "optional"; source: SeenCard; what: string }
  | { type: "mode"; source: SeenCard; options: number; left: number }
  | { type: "chooseNumber"; source: SeenCard; options: number[]; what: string }
  | { type: "pick"; source: SeenCard; as: string; candidates: PickCandidate[]; picked: number[]; min: number; max: number };

function promptView(s: GameState, me: PlayerId): PromptView | null {
  const pr = s.prompt;
  if (!pr || pr.player !== me) return null;
  const seen = (iid: number): SeenCard => ({ iid, card: cardOf(s, iid) });
  const src = s.exec ? seen(s.exec.ability.source) : null;
  switch (pr.type) {
    case "order":
      return { type: "order", abilities: pr.options.map((id) => ({ id, source: seen(s.queue.find((a) => a.id === id)!.source) })) };
    case "optional":
      return { type: "optional", source: src!, what: pr.what };
    case "mode":
      return { type: "mode", source: src!, options: pr.options, left: pr.left };
    case "choosePlayer":
      return { type: "mode", source: src!, options: 2, left: 1 };
    case "chooseNumber":
      return { type: "chooseNumber", source: src!, options: [...pr.options], what: pr.what };
    case "pick":
      return {
        type: "pick",
        source: src!,
        as: pr.as,
        picked: [...pr.picked],
        min: pr.min,
        max: pr.max,
        candidates: pr.candidates.map((iid) => {
          const owner = s.instances[iid]!.owner;
          const pl = s.players[owner];
          const zone = pl.battle.some((c) => c.iid === iid || c.under?.includes(iid))
            ? "battle"
            : pl.mana.some((m) => m.iid === iid)
              ? "mana"
              : pl.hand.includes(iid)
                ? "hand"
                : pl.graveyard.includes(iid)
                  ? "graveyard"
                  : pl.shields.includes(iid)
                    ? "shield"
                    : "deck";
          const hidden = !pr.reveal && (zone === "shield" || zone === "deck" || (zone === "hand" && owner !== me));
          return { iid, owner, zone, card: hidden ? null : cardOf(s, iid) };
        }),
      };
  }
}

export function observe(s: GameState, me: PlayerId): PlayerView {
  const side = (p: PlayerId): SidePublic => {
    const pl = s.players[p];
    return {
      battle: pl.battle.map((c) => ({
        iid: c.iid,
        card: activeCard(s, c.iid),
        tapped: c.tapped,
        sick: c.enteredTurn >= s.turn,
        protected: (c.protectedUntilTurn ?? 0) > s.turn,
        ...(c.under?.length ? { underCount: c.under.length } : {}),
      })),
      mana: pl.mana.map((m) => ({ iid: m.iid, card: cardOf(s, m.iid), tapped: m.tapped })),
      graveyard: pl.graveyard.map((iid) => ({ iid, card: cardOf(s, iid) })),
      handCount: pl.hand.length,
      deckCount: pl.deck.length,
      shieldCount: pl.shields.length,
      ...(pl.faceUpShields.length
        ? { faceUpShieldIndexes: pl.shields.flatMap((iid, i) => (pl.faceUpShields.includes(iid) ? [i] : [])) }
        : {}),
      ...(s.playerLocks.some((l) => l.player === p && l.kind === "cannotLose") ? { cannotLose: true } : {}),
      ...(s.delayedPayments.some((d) => d.player === p)
        ? { delayedPayments: s.delayedPayments.filter((d) => d.player === p).map((d) => ({ cost: d.cost, civs: d.civs.slice() })) }
        : {}),
    };
  };
  const all = [...side(0).battle, ...side(1).battle];
  const pa = s.pendingAttack;
  const attacker = pa ? all.find((c) => c.iid === pa.attacker) : undefined;
  const target = pa && pa.target !== "player" ? all.find((c) => c.iid === pa.target) : undefined;
  return {
    me,
    attack: pa && attacker ? { attacker, target: pa.target === "player" ? "player" : (target ?? "player") } : null,
    triggers: s.decider === me ? s.pendingTriggers.map((iid) => ({ iid, card: cardOf(s, iid) })) : [],
    prompt: promptView(s, me),
    turn: s.turn,
    myTurn: s.active === me,
    phase: s.phase,
    hand: s.players[me].hand.map((iid) => ({ iid, card: cardOf(s, iid) })),
    self: side(me),
    opponent: side(other(me)),
    chargesLeft: s.active === me ? Math.max(0, s.config.chargesPerTurn - s.players[me].chargesThisTurn) : 0,
  };
}
