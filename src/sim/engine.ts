/**
 * Duel Masters rules engine.
 *   Phase 1: vanilla rules. Phase 2: keyword abilities (abilities.ts).
 *   Phase 3: spells and triggered abilities, resolved by the effect interpreter below (effects/types.ts).
 * Pure: no I/O, no clock, randomness only from the seeded Rng. A game = new Game() then
 * step(action) until phase "over"; every change is reported as an Event (the game record).
 *
 * Turn: untap → 「ターンのはじめ」 → draw → charge → main (summon / cast) → attack → 「ターンの終わり」 → end.
 * Attack: declare → 「攻撃する時」 → (defender may block → 「ブロックした時」) → battle, or break shields
 *         → (defender may use S・トリガー).
 *
 * How effects fit in: anything that moves a card goes through one function that also collects the
 * abilities it triggers into `state.queue`. Player actions push a "continuation" (what normally
 * happens next) and call pump(), which first resolves the queued abilities (asking players through
 * `state.prompt` when a choice is needed, phase "effect") and then runs the continuation.
 * Internal helpers only push; only the constructor and step() call pump().
 */
import { has, hyperSoulAbilities } from "./abilities.js";
import {
  attackTargets,
  blockersFor,
  canUseOniEndCast,
  counterKind,
  costLocked,
  creatureLimitReached,
  dreamDuplicate,
  currentPower,
  dddCandidates,
  dddPayment,
  effectiveBreaks,
  effectiveCastlePayment,
  effectiveCreaturePayment,
  effectiveHas,
  effectiveSpellPayment,
  deckToGraveyardActive,
  evoTargets,
  isEvolutionCard,
  isOniTime,
  pickFitsBudget,
  invasionCandidates,
  isOniEnd,
  leaveSaveCandidates,
  mugetsuCandidates,
  mustEvolve,
  mustStillAttack,
  pandoraShiftPayment,
  planPayment,
  revChangeCandidates,
  sasageruValue,
  sBackCandidates,
  shieldSavers,
  shieldTriggerLocked,
  spellsLocked,
  validPayment,
  type Action,
} from "./actions.js";
import { hasRace, spellFaceOf, type Civ, type FacePayment, type SimCard } from "./cards.js";
import { DEFAULT_CONFIG, type SimConfig } from "./config.js";
import { candidates, matchesFilter } from "./effects/select.js";
import type { Condition, Step, Trigger, Until, Zone } from "./effects/types.js";
import { Rng } from "./rng.js";
import {
  activeCard,
  cardOf,
  cloneState,
  isCreatureOnBoard,
  isElementActive,
  isSealed,
  other,
  type Continuation,
  type EndReason,
  type ExecFrame,
  type GameState,
  type Instance,
  type MoveTo,
  type PendingAbility,
  type PlayerId,
  type PlayerState,
} from "./state.js";

export type { MoveTo };

export type Event =
  | { t: "start"; first: PlayerId }
  | { t: "turn"; turn: number; player: PlayerId }
  | { t: "draw"; player: PlayerId; iid: number }
  | { t: "charge"; player: PlayerId; iid: number; tapped: boolean }
  | {
      t: "summon";
      player: PlayerId;
      iid: number;
      mana: number[];
      on?: number;
      ddd?: boolean;
      fromMana?: boolean;
      fromHyperspatial?: boolean;
      mugetsu?: boolean;
      invasion?: boolean;
      ninja?: boolean;
      abyssRush?: boolean;
    }
  | { t: "pandoraShift"; player: PlayerId; iid: number; mana: number[] }
  | { t: "seal"; iid: number; count: number; unseal?: boolean }
  | { t: "skipTurn"; player: PlayerId }
  | { t: "cast"; player: PlayerId; iid: number; mana: number[]; free: boolean; reason?: "trigger" | "oniEnd" | "mlb" | "mekraid" | "effect" | "gyakuten" | "smash" }
  | { t: "playCastle"; player: PlayerId; iid: number; mana: number[] }
  | { t: "playElement"; player: PlayerId; iid: number; mana: number[] }
  | { t: "revChange"; player: PlayerId; from: number; to: number }
  | { t: "battleRedirect"; player: PlayerId; from: number; to: number }
  | { t: "attack"; player: PlayerId; attacker: number; target: "player" | number }
  | { t: "block"; player: PlayerId; blocker: number; attacker: number }
  | { t: "battle"; attacker: number; defender: number; attackerPower: number; defenderPower: number; destroyed: number[]; slain: number[] }
  | { t: "break"; player: PlayerId; iid: number; index: number; shieldsLeft: number }
  | { t: "trigger"; player: PlayerId; iid: number; kind?: "gStrike" }
  | { t: "sBack"; player: PlayerId; iid: number; discard: number }
  | { t: "exLife"; iid: number; shield: number; added: boolean } // added: shield made on entering; else it left instead of the creature
  | { t: "gNeoSave"; iid: number; under: number[]; to: MoveTo } // G-NEO進化: under-cards left instead of the creature
  | { t: "lossReplaced"; player: PlayerId; by: number; iid: number } // 「自分がゲームに負ける時、かわりに」 (三眼槍の封)
  | { t: "cryMax"; iid: number; shield?: number; destroyed: number[] } // CRY-S-MAX進化's replacement
  | { t: "leaveSave"; player: PlayerId; iid: number; sacrifice: number } // アーテル等: sacrifice another creature instead of leaving
  | { t: "save"; player: PlayerId; iid: number } // シールド・セイバー destroyed instead of a shield
  | { t: "ability"; player: PlayerId; source: number; spell: boolean; skipped?: boolean }
  | { t: "mode"; player: PlayerId; source: number; index: number }
  | { t: "move"; iid: number; to: MoveTo; reason: "destroy" | "effect"; on?: number }
  | { t: "fieldUnder"; player: PlayerId; spell: number; field: number }
  | { t: "tap"; iid: number; tapped: boolean }
  | { t: "discard"; player: PlayerId; iid: number; random: boolean }
  | {
      t: "modifier";
      iid: number;
      kind:
        | "power"
        | "cannotAttack"
        | "cannotBlock"
        | "speedAttacker"
        | "skipUntap"
        | "untargetableByOppSpell"
        | "gBreaker"
        | "ignoreAbilities"
        | "destroyAtEndOfTurn";
      plus?: number;
    }
  | { t: "hyper"; iid: number }
  | { t: "lock"; player: PlayerId; kind: "cannotCastSpells" | "attackBlockLimit" | "cannotLose" | "cannotAttack" | "attackCancelled" | "creaturesStay" | "cannotPlayCost" }
  | { t: "delayedPayment"; player: PlayerId; mana: number[] }
  | { t: "declareNumber"; player: PlayerId; n: number }
  | { t: "extraTurn"; player: PlayerId }
  | { t: "costDiscount"; player: PlayerId; amount: number; civs?: Civ[] }
  | { t: "pass"; player: PlayerId; phase: "charge" | "main" | "attack" }
  | { t: "end"; winner: PlayerId | null; reason: EndReason };

export class IllegalActionError extends Error {}

/** G・ストライク: 相手のクリーチャーを1体選んでもよい。このターン、そのクリーチャーは攻撃できない。 */
const G_STRIKE: Step[] = [
  { op: "select", as: "g", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1, upTo: true },
  { op: "cannotAttack", target: "g", until: "endOfTurn" },
];

export interface NewGameOptions {
  decks: [SimCard[], SimCard[]];
  seed: number;
  config?: Partial<SimConfig>;
  /** force who goes first (default: random from the seed) */
  first?: PlayerId;
}

const emptyPlayer = (): PlayerState => ({
  deck: [],
  hand: [],
  mana: [],
  battle: [],
  shields: [],
  faceUpShields: [],
  graveyard: [],
  hyperspatial: [],
  resolving: [],
  chargesThisTurn: 0,
});

type Where = {
  player: PlayerId;
  zone: "deck" | "hand" | "mana" | "battle" | "battleUnder" | "shields" | "graveyard" | "hyperspatial" | "resolving";
  hostIid?: number;
};

export class Game {
  readonly state: GameState;
  readonly events: Event[] = [];
  readonly rng: Rng;
  private readonly recordEvents: boolean;

  constructor(opts: NewGameOptions) {
    this.recordEvents = true;
    const config = { ...DEFAULT_CONFIG, ...opts.config };
    for (const [i, d] of opts.decks.entries()) if (d.length !== config.deckSize) throw new Error(`deck ${i} has ${d.length} cards (needs ${config.deckSize})`);
    this.rng = new Rng(opts.seed);
    const instances: Instance[] = [];
    const players: [PlayerState, PlayerState] = [emptyPlayer(), emptyPlayer()];
    opts.decks.forEach((deck, p) => {
      for (const card of deck) {
        instances.push({ iid: instances.length, card, owner: p as PlayerId });
        players[p]!.deck.push(instances.length - 1);
      }
      this.rng.shuffle(players[p]!.deck);
    });
    // Always draw this number, even when `first` is given (replays pass it): later random effects must see the same sequence.
    const coin = this.rng.int(2) as PlayerId;
    const first: PlayerId = opts.first ?? coin;
    this.state = {
      config,
      instances,
      players,
      first,
      turn: 0,
      active: first,
      decider: first,
      phase: "charge",
      pendingAttack: null,
      pendingBreak: null,
      pendingTriggers: [],
      queue: [],
      exec: null,
      prompt: null,
      continuations: [],
      modifiers: [],
      playerLocks: [],
      costDiscounts: [],
      delayedPayments: [],
      pendingSBacks: [],
      pendingLeaveSaves: [],
      pendingBattle: null,
      pendingEvos: [],
      pendingFieldUnder: [],
      pendingMugetsu: null,
      extraTurnQueue: [],
      inExtraTurn: false,
      graveAddedThisTurn: [false, false],
      graveLeftThisTurn: [false, false],
      shieldsBrokenThisTurn: [0, 0],
      oncePerTurnTriggered: [],
      balchurisEnteredThisTurn: [false, false],
      spellsCastThisTurn: [0, 0],
      creaturesEnteredThisTurn: [0, 0],
      attacksThisTurn: [0, 0],
      blocksThisTurn: [0, 0],
      manaSummonUsedThisTurn: [],
      finalDeclarationUsed: [false, false],
      finalRevolutionUsed: [false, false],
      finalRevolutionTurn: [-1, -1],
      freePlayThisTurn: [false, false],
      mugetsu99Used: [false, false],
      chain: 0,
      attackedThisTurn: false,
      nextAbilityId: 1,
      winner: null,
      endReason: null,
    };
    for (const p of [0, 1] as PlayerId[]) {
      const pl = players[p];
      pl.shields = pl.deck.splice(0, config.shields);
      pl.hand = pl.deck.splice(0, config.initialHand);
    }
    this.emit({ t: "start", first });
    this.beginTurn(first);
    this.pump();
  }

  /** Resume a game directly from a cloned GameState (used by search rollouts). */
  static fromState(state: GameState, seed: number, recordEvents = false): Game {
    const g = Object.create(Game.prototype) as {
      state: GameState;
      events: Event[];
      rng: Rng;
      recordEvents: boolean;
    };
    g.state = state;
    g.events = [];
    g.rng = new Rng(seed);
    g.recordEvents = recordEvents;
    return g as unknown as Game;
  }

  get over() {
    return this.state.phase === "over";
  }

  private emit(e: Event) {
    // 流星のガイアッシュ・カイザー: a spell cast without paying (tapping mana)
    if (e.t === "cast" && e.free) this.state.freePlayThisTurn[e.player] = true;
    if (this.recordEvents) this.events.push(e);
  }

  private finish(winner: PlayerId | null, reason: EndReason) {
    if (this.over) return;
    const s = this.state;
    s.phase = "over";
    s.winner = winner;
    s.endReason = reason;
    s.prompt = null;
    this.emit({ t: "end", winner, reason });
  }

  /** Deck-out: a player whose deck is empty loses (or wins with シャコガイル's winOnDeckOut). */
  private checkDeckOut(p: PlayerId) {
    if (!this.state.config.deckOutLoses || this.state.players[p].deck.length > 0) return;
    const specialWin = this.state.players[p].battle.some((c) => isCreatureOnBoard(this.state, c) && has(activeCard(this.state, c.iid), "winOnDeckOut"));
    if (specialWin) {
      this.finish(p, "specialWin");
      return;
    }
    if (this.state.playerLocks.some((l) => l.player === p && l.kind === "cannotLose")) return;
    if (this.avoidLoss(p)) return;
    this.finish(other(p), "deckOut");
  }

  /**
   * 「自分がゲームに負ける時、かわりに…」: CRY-S-MAX ジャオウガ (destroy 3 own face-up cards or put 1 shield into the graveyard)
   * or 一王二命三眼槍の封 (put a デモニオ from hand onto it). The AI always uses them. Returns true when the loss was replaced.
   */
  private avoidLoss(p: PlayerId): boolean {
    const s = this.state;
    for (const c of s.players[p].battle) {
      if (isElementActive(c) && has(activeCard(s, c.iid), "cryMax") && this.payCryMax(p, c.iid)) return true;
    }
    for (const c of s.players[p].battle) {
      if (!isElementActive(c)) continue;
      const ab = activeCard(s, c.iid).abilities.find((a) => a.kind === "lossReplaceEvolve");
      if (!ab || ab.kind !== "lossReplaceEvolve") continue;
      const pick = s.players[p].hand
        .filter((iid) => {
          const hc = cardOf(s, iid);
          return hc.type === "creature" && hc.cost <= ab.maxCost && hasRace(hc.races, ab.race) && evoTargets(s, p, hc).includes(c.iid);
        })
        .sort((a, b) => cardOf(s, b).cost - cardOf(s, a).cost)[0];
      if (pick === undefined) continue;
      s.players[p].hand = s.players[p].hand.filter((x) => x !== pick);
      this.emit({ t: "lossReplaced", player: p, by: c.iid, iid: pick });
      this.enter(p, pick, c.iid, { summoned: false, fromZone: "hand" });
      return true;
    }
    return false;
  }

  /**
   * CRY-S-MAX進化's replacement: put 1 own shield into the graveyard, or destroy 3 own face-up cards other than `iid`
   * (cheapest first). AI policy: the shield when there is one. Returns false when neither is possible.
   */
  private payCryMax(p: PlayerId, iid: number): boolean {
    const s = this.state;
    const pl = s.players[p];
    if (pl.shields.length > 0) {
      const sid = pl.shields[pl.shields.length - 1]!;
      this.move(sid, "graveyard", "effect", { fromReplacement: true });
      this.emit({ t: "cryMax", iid, shield: sid, destroyed: [] });
      return true;
    }
    const others = pl.battle
      .filter((c) => c.iid !== iid)
      .map((c) => c.iid)
      .sort((a, b) => cardOf(s, a).cost - cardOf(s, b).cost);
    if (others.length < 3) return false;
    const victims = others.slice(0, 3);
    this.emit({ t: "cryMax", iid, destroyed: victims });
    for (const v of victims) this.destroy(v, { fromReplacement: true });
    return true;
  }

  /** Put cards under battle-zone creature `iid` and fire 「このクリーチャーに含まれるカードがN枚になった時」. */
  private addUnder(iid: number, cards: number[]) {
    const s = this.state;
    const owner = s.instances[iid]!.owner;
    const c = s.players[owner].battle.find((x) => x.iid === iid);
    if (!c || cards.length === 0) return;
    const before = 1 + (c.under?.length ?? 0);
    c.under = [...(c.under ?? []), ...cards];
    const after = before + cards.length;
    for (const a of activeCard(s, iid).abilities) {
      if (a.kind === "triggered" && a.when === "stackReached" && a.conditionCount !== undefined && before < a.conditionCount && after >= a.conditionCount) {
        s.queue.push({ id: s.nextAbilityId++, controller: owner, source: iid, spell: false, optional: a.optional, effect: a.effect });
      }
    }
  }

  /** Take the top card of `p`'s deck for a zone other than the hand: under カレイコの黒像 it goes to the graveyard instead (returns undefined then). */
  private takeDeckTop(p: PlayerId): number | undefined {
    const s = this.state;
    const top = s.players[p].deck.shift();
    if (top === undefined) return undefined;
    if (deckToGraveyardActive(s)) {
      s.players[p].graveyard.push(top);
      this.emit({ t: "move", iid: top, to: "graveyard", reason: "effect" });
      this.onGraveAdded(p, top);
      this.checkDeckOut(p);
      return undefined;
    }
    return top;
  }

  // ---------------------------------------------------------------- zones

  private locate(iid: number): Where | null {
    for (const p of [0, 1] as PlayerId[]) {
      const pl = this.state.players[p];
      if (pl.battle.some((c) => c.iid === iid)) return { player: p, zone: "battle" };
      const host = pl.battle.find((c) => c.under?.includes(iid));
      if (host) return { player: p, zone: "battleUnder", hostIid: host.iid };
      if (pl.mana.some((m) => m.iid === iid)) return { player: p, zone: "mana" };
      for (const zone of ["hand", "shields", "graveyard", "hyperspatial", "deck", "resolving"] as const) if (pl[zone].includes(iid)) return { player: p, zone };
    }
    return null;
  }

  private removeFrom(w: Where, iid: number) {
    const pl = this.state.players[w.player];
    if (w.zone === "battle") {
      pl.battle = pl.battle.filter((c) => c.iid !== iid);
      this.state.modifiers = this.state.modifiers.filter((m) => m.iid !== iid); // leaving the battle zone ends its modifiers
    } else if (w.zone === "battleUnder") {
      const host = pl.battle.find((c) => c.iid === w.hostIid);
      if (host?.under) {
        host.under = host.under.filter((x) => x !== iid);
        if (host.under.length === 0) host.under = undefined;
      }
    } else if (w.zone === "mana") pl.mana = pl.mana.filter((m) => m.iid !== iid);
    else {
      pl[w.zone] = pl[w.zone].filter((x) => x !== iid);
      if (w.zone === "graveyard") this.onGraveLeft(w.player);
    }
  }

  private onGraveLeft(owner: PlayerId) {
    const s = this.state;
    if (s.graveLeftThisTurn[owner]) return;
    s.graveLeftThisTurn[owner] = true;
    for (const c of s.players[owner].battle) {
      this.queueTriggers(c.iid, "ownGraveLeft");
    }
  }

  /** Place `n` face-down seal cards from `iid`'s owner's deck onto battle-zone creature `iid`. */
  private sealCreature(iid: number, n: number) {
    const s = this.state;
    const owner = s.instances[iid]!.owner;
    const pl = s.players[owner];
    const c = pl.battle.find((x) => x.iid === iid);
    if (!c) return;
    let placed = 0;
    for (let i = 0; i < n; i++) {
      if (pl.deck.length === 0) break;
      const top = this.takeDeckTop(owner);
      if (top === undefined) continue;
      c.seals = [...(c.seals ?? []), top];
      placed++;
      this.checkDeckOut(owner);
      if (this.over) break;
    }
    if (placed > 0) this.emit({ t: "seal", iid, count: placed });
  }

  /** When a コマンド enters `owner`'s board, remove 1 seal from a matching-civ sealed creature of `owner`. */
  private unsealOnCommand(owner: PlayerId, card: SimCard) {
    if (!hasRace(card.races, "コマンド")) return;
    const s = this.state;
    const pl = s.players[owner];
    const sealed = pl.battle
      .filter((c) => isSealed(c) && cardOf(s, c.iid).civs.some((civ) => card.civs.includes(civ)))
      .sort((a, b) => (a.seals?.length ?? 0) - (b.seals?.length ?? 0))[0];
    if (!sealed || !sealed.seals?.length) return;
    const sealIid = sealed.seals.pop()!;
    if (sealed.seals.length === 0) sealed.seals = undefined;
    pl.graveyard.push(sealIid);
    this.emit({ t: "seal", iid: sealed.iid, count: 1, unseal: true });
    this.onGraveAdded(owner, sealIid);
  }

  private manaEntersTapped(card: SimCard, owner: PlayerId) {
    if ((this.state.config.multicolorManaTapped && card.civs.length > 1) || has(card, "manaTapped")) return true;
    const opp = other(owner);
    return this.state.players[opp].battle.some((c) => activeCard(this.state, c.iid).abilities.some((a) => a.kind === "oppEntersTapped" && a.mana));
  }

  /** Trigger 「相手の墓地に置かれた時」 and card's own 「どこからでも墓地に置かれた時」 when a card enters `owner`'s graveyard. */
  private onGraveAdded(owner: PlayerId, addedIid?: number) {
    const s = this.state;
    const firstThisTurn = !s.graveAddedThisTurn[owner];
    s.graveAddedThisTurn[owner] = true;
    if (addedIid !== undefined) {
      this.queueTriggers(addedIid, "toGraveyard");
    }
    const opp = other(owner);
    for (const c of s.players[opp].battle) {
      if (isSealed(c)) continue;
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind !== "triggered" || a.when !== "oppGraveAdded") continue;
        if (a.oncePerTurn && !firstThisTurn) continue;
        if (a.condition && !this.checkCondition(a.condition, opp, c.iid, a.conditionRace, a.conditionCiv, a.conditionCount)) continue;
        s.queue.push({
          id: s.nextAbilityId++,
          controller: opp,
          source: c.iid,
          spell: false,
          optional: a.optional,
          effect: a.effect,
        });
      }
    }
  }

  /**
   * State-based rule: any battle-zone creature whose current power is <= 0 is destroyed. Checked again until none is
   * left: a creature that stayed by a replacement (G-NEO進化, EXライフ…) still has power <= 0 and is destroyed again.
   * Each replacement uses something up, so this ends; the cap only guards against an endless loop.
   */
  private checkZeroPower() {
    const s = this.state;
    for (let round = 0; round < 100 && !this.over; round++) {
      const dead = ([0, 1] as PlayerId[]).flatMap((p) =>
        s.players[p].battle.filter((c) => isCreatureOnBoard(s, c) && currentPower(s, c.iid, false) <= 0).map((c) => c.iid),
      );
      if (dead.length === 0) return;
      for (const iid of dead) this.destroy(iid);
    }
  }

  /** Zラッシュ & EXライフ離脱時 (スコラッシュ“覇嵐”): whenever any shield leaves. */
  private onShieldLeft(leftShieldIid?: number) {
    const s = this.state;
    for (const p of [0, 1] as PlayerId[]) {
      const until = s.turn + (s.active === p ? 2 : 1);
      for (const c of s.players[p].battle) {
        if (has(cardOf(s, c.iid), "zRush") && (c.hyperUntilTurn ?? 0) < until) {
          c.hyperUntilTurn = until;
          this.emit({ t: "hyper", iid: c.iid });
        }
        if (leftShieldIid !== undefined && c.exShield === leftShieldIid) {
          c.exShield = undefined;
          this.queueTriggers(c.iid, "exLifeLeft");
        }
      }
    }
  }

  /** Trigger 「カードが自分のシールドゾーンに置かれた時」 abilities on `owner`'s board. */
  private onShieldAdded(owner: PlayerId) {
    for (const c of this.state.players[owner].battle) this.queueTriggers(c.iid, "shieldAdded");
  }

  /** True when the opponent has an active 「相手はシールドゾーンにカードを置けない」 effect blocking `owner`. */
  private shieldAddBlocked(owner: PlayerId): boolean {
    const s = this.state;
    const opp = other(owner);
    return s.players[opp].battle.some((c) => cardOf(s, c.iid).abilities.some((a) => a.kind === "noOppShieldAdd" && (a.turn === "any" || s.active === owner)));
  }

  /**
   * Check whether an opponent's replacement effect (キャディ・ビートル / 単騎連射 マグナム / PP-「P」 / とこしえの超人 / ハッスル・キャッスル)
   * replaces `owner` putting creature `iid` into the battle zone.
   */
  private enterReplacement(owner: PlayerId, iid: number, opts?: { summoned?: boolean; fromZone?: Zone }): "mana" | "graveyard" | null {
    const s = this.state;
    const opp = other(owner);
    const cost = cardOf(s, iid).cost;
    const ownerMana = s.players[owner].mana.length;
    const summoned = opts?.summoned ?? false;
    const fromZone = opts?.fromZone ?? "hand";
    const sources: [number, SimCard][] = [
      ...s.players[opp].battle.map((c): [number, SimCard] => [c.iid, activeCard(s, c.iid)]),
      ...s.players[opp].shields.filter((x) => s.players[opp].faceUpShields.includes(x)).map((x): [number, SimCard] => [x, cardOf(s, x)]),
    ];
    for (const [srcIid, sc] of sources) {
      for (const a of sc.abilities) {
        if (a.kind !== "enterReplace") continue;
        // `a.turn` is relative to `opp` (the controller of the replacement card)
        if (a.turn === "ownTurn" && s.active !== opp) continue;
        if (a.turn === "oppTurn" && s.active !== owner) continue;
        if (a.costOverMana && cost <= ownerMana) continue;
        if (a.nonSummonOnly && summoned) continue;
        if (a.fromNonHandOnly && fromZone === "hand") continue;
        if (a.ownHandAtMost !== undefined && s.players[opp].hand.length > a.ownHandAtMost) continue;
        if (a.oncePerTurn) {
          // the negated iid keeps it apart from the card's once-per-turn triggered abilities
          if (s.oncePerTurnTriggered.includes(-srcIid - 1)) continue;
          s.oncePerTurnTriggered.push(-srcIid - 1);
        }
        return a.to;
      }
    }
    return null;
  }

  /**
   * Put a creature into the battle zone (summon, S・トリガー, effects) and collect its 「出た時」
   * and opponent's 「相手のクリーチャーが出た時」 abilities.
   * Returns false if a replacement effect redirected it to mana or graveyard instead.
   */
  private enter(
    owner: PlayerId,
    iid: number,
    on?: number,
    opts?: { summoned?: boolean; tapped?: boolean; fromZone?: Zone; under?: number[]; paid?: boolean },
  ): boolean {
    const s = this.state;
    const card = cardOf(s, iid);
    const isCreature = card.type === "creature";
    const repl = isCreature ? this.enterReplacement(owner, iid, opts) : null;
    if (repl) {
      const pl = s.players[owner];
      if (repl === "mana") pl.mana.push({ iid, tapped: this.manaEntersTapped(card, owner) });
      else {
        pl.graveyard.push(iid);
        this.onGraveAdded(owner, iid);
      }
      this.emit({ t: "move", iid, to: repl, reason: "effect" });
      return false;
    }
    const opp = other(owner);
    // 流星のガイアッシュ・カイザー: put out without tapping mana
    if (isCreature && !opts?.paid) s.freePlayThisTurn[owner] = true;
    const oppBattleTap = s.players[opp].battle.some(
      (c) => isElementActive(c) && activeCard(s, c.iid).abilities.some((a) => a.kind === "oppEntersTapped" && a.battle && (!a.oniTime || isOniTime(s))),
    );
    const enterTapped = isCreature && (!!opts?.tapped || oppBattleTap);
    // ジャストダイバー: protected until the start of its owner's next turn
    const protectedUntilTurn = has(card, "justDiver") ? s.turn + (s.active === owner ? 2 : 1) : undefined;
    let creature: GameState["players"][0]["battle"][0];
    if (on !== undefined) {
      const idx = s.players[owner].battle.findIndex((c) => c.iid === on);
      const base = idx >= 0 ? s.players[owner].battle[idx]! : null;
      if (base) {
        const under = [base.iid, ...(base.under ?? []), ...(opts?.under ?? [])];
        const inheritedProtectedUntil = Math.max(protectedUntilTurn ?? 0, base.protectedUntilTurn ?? 0) || undefined;
        creature = {
          iid,
          tapped: base.tapped || enterTapped,
          enteredTurn: s.turn,
          under,
          ...(inheritedProtectedUntil ? { protectedUntilTurn: inheritedProtectedUntil } : {}),
          ...(base.exShield !== undefined ? { exShield: base.exShield } : {}),
          ...(base.seals?.length ? { seals: base.seals.slice() } : {}),
        };
        s.players[owner].battle[idx] = creature;
        // 進化元に与えられていた継続的効果（パワー修正・攻撃不可・SA付与など）は進化クリーチャーに引き継ぐ
        for (const m of s.modifiers) {
          if (m.iid === base.iid) m.iid = iid;
        }
        if (s.pendingAttack?.attacker === base.iid) s.pendingAttack.attacker = iid;
      } else {
        creature = {
          iid,
          tapped: enterTapped,
          enteredTurn: s.turn,
          ...(opts?.under?.length ? { under: opts.under.slice() } : {}),
          ...(protectedUntilTurn ? { protectedUntilTurn } : {}),
        };
        s.players[owner].battle.push(creature);
      }
    } else {
      creature = {
        iid,
        tapped: enterTapped,
        enteredTurn: s.turn,
        ...(opts?.under?.length ? { under: opts.under.slice() } : {}),
        ...(protectedUntilTurn ? { protectedUntilTurn } : {}),
      };
      s.players[owner].battle.push(creature);
    }
    if (isCreature) s.creaturesEnteredThisTurn[owner] += 1;
    // S-MAX進化: a player keeps only one S-MAX evolution creature (the new one; the rest go back to the hand)
    if (card.abilities.some((a) => a.kind === "evo" && a.sMax)) {
      for (const oc of s.players[owner].battle.slice()) {
        if (oc.iid !== iid && activeCard(s, oc.iid).abilities.some((a) => a.kind === "evo" && a.sMax))
          this.move(oc.iid, "hand", "effect", { fromReplacement: true });
      }
    }
    // EXライフ: the top card of the deck becomes a shield linked to this creature (unless shield adding is blocked)
    if (has(card, "exLife") && !this.shieldAddBlocked(owner)) {
      const top = this.takeDeckTop(owner);
      if (top !== undefined) {
        s.players[owner].shields.push(top);
        creature.exShield = top;
        this.emit({ t: "exLife", iid, shield: top, added: true });
        this.onShieldAdded(owner);
        this.checkDeckOut(owner);
      }
    }
    const summoned = opts?.summoned ?? false;
    const fromZone = opts?.fromZone ?? "hand";
    if (card.name === "龍装者 バルチュリス") s.balchurisEnteredThisTurn[owner] = true;
    // コマンド登場による封印解除
    if (isCreature) this.unsealOnCommand(owner, card);
    this.queueTriggers(iid, "enter", undefined, undefined, summoned);
    if (summoned && isCreature) this.onCardPlayed(owner);
    this.queueOwnEnter(owner, iid);
    // 夢幻無月の門: own 魔導具 creature entered
    if (isCreature && hasRace(card.races, "魔導具")) {
      s.continuations.push({ k: "mugetsuCheck", player: owner, trigger: "madoguPlay" });
    }
    // Queue opponent's 「相手のクリーチャー/エレメントが出た時」 triggers (e.g. ミクセル / コットン / ゲドウ大権現 / 銀河竜 / ザ・ドック)
    const enteredCost = card.cost;
    const ownerMana = s.players[owner].mana.length;
    for (const oc of s.players[opp].battle) {
      if (isSealed(oc)) continue;
      const ocUnder = oc.under ?? [];
      const ocAbils = [...activeCard(s, oc.iid).abilities, ...ocUnder.flatMap((u) => hyperSoulAbilities(cardOf(s, u)))];
      for (const a of ocAbils) {
        if (a.kind === "triggered" && a.when === "oppEnter") {
          if (!isCreature && !a.includeNonCreature) continue;
          if (a.costOverMana && enteredCost <= ownerMana) continue;
          if (a.oppTurnOnly && s.active !== owner) continue;
          if (a.nonSummonOnly && summoned) continue;
          if (a.fromNonHandOnly && fromZone === "hand") continue;
          s.queue.push({
            id: s.nextAbilityId++,
            controller: opp,
            source: oc.iid,
            spell: false,
            optional: a.optional,
            effect: a.effect,
            triggerTarget: iid,
          });
        }
      }
    }
    return true;
  }

  /**
   * Move a card to a zone of its owner. Every effect-driven move goes through here.
   * Returns false when the card is not where it can be moved from (e.g. already gone) or deferred by a replacement.
   */
  private move(
    iid: number,
    to: MoveTo,
    reason: "destroy" | "effect" = "effect",
    opts?: { skipLeaveSave?: boolean; fromReplacement?: boolean; tapped?: boolean; asSummon?: boolean },
  ): boolean {
    const s = this.state;
    const w = this.locate(iid);
    if (!w) return false;
    const owner = s.instances[iid]!.owner;
    const card = cardOf(s, iid);
    if (to === "battle" && (card.type === "creature" ? creatureLimitReached(s, owner) || dreamDuplicate(s, owner, card) : card.type !== "tamaseed")) return false;
    if (to === "shield" && this.shieldAddBlocked(owner)) return false;
    // G城: when leaving the shield zone while face-up, goes to graveyard instead
    let actualTo: MoveTo = to;
    let wasFaceUpShield = false;
    if (w.zone === "shields" && s.players[w.player].faceUpShields.includes(iid)) {
      wasFaceUpShield = true;
      s.players[w.player].faceUpShields = s.players[w.player].faceUpShields.filter((x) => x !== iid);
      actualTo = "graveyard";
    }
    // カレイコの黒像: from a deck to any zone but the hand (or back into the deck) → graveyard
    if (w.zone === "deck" && actualTo !== "hand" && actualTo !== "deckBottom" && deckToGraveyardActive(s)) actualTo = "graveyard";
    const leavingCard = w.zone === "battle" ? activeCard(s, iid) : card;
    const leavingUnder = w.zone === "battle" ? (s.players[w.player].battle.find((x) => x.iid === iid)?.under ?? []) : [];
    const leavingSeals = w.zone === "battle" ? (s.players[w.player].battle.find((x) => x.iid === iid)?.seals ?? []) : [];
    // DM CR 905.1c: replacement effects cannot chain onto an event caused by another replacement effect
    if (w.zone === "battle" && !opts?.fromReplacement) {
      const c = s.players[w.player].battle.find((x) => x.iid === iid)!;
      // G-NEO進化: when leaving while cards are underneath, all under-cards leave to `to` instead
      const evo = card.abilities.find((a) => a.kind === "neoEvo");
      if (evo && evo.kind === "neoEvo" && evo.gNeo && c.under && c.under.length > 0) {
        const under = c.under;
        c.under = undefined;
        for (const u of under) this.putIntoZone(s.instances[u]!.owner, u, actualTo);
        this.emit({ t: "gNeoSave", iid, under, to: actualTo });
        return false;
      }
      // EXライフ: when it would leave, its shield goes to the graveyard instead
      const shield = c.exShield;
      if (shield !== undefined) {
        c.exShield = undefined;
        if (s.players[w.player].shields.includes(shield)) {
          s.players[w.player].shields = s.players[w.player].shields.filter((x) => x !== shield);
          s.players[w.player].graveyard.push(shield);
          this.emit({ t: "exLife", iid, shield, added: false });
          this.onGraveAdded(w.player, shield);
          this.queueTriggers(iid, "exLifeLeft");
          this.onShieldLeft(shield);
          return false;
        }
      }
      // CRY-S-MAX進化 / ゴウケン齋: 「このクリーチャーが離れる時、かわりに…」 (the AI always uses them)
      if (!opts?.skipLeaveSave && has(leavingCard, "cryMax") && this.payCryMax(w.player, iid)) return false;
      if (!opts?.skipLeaveSave && has(leavingCard, "leaveReplaceDiscard") && s.players[w.player].hand.length > 0) {
        const hand = s.players[w.player].hand;
        const discard = hand.slice().sort((a, b) => cardOf(s, a).cost - cardOf(s, b).cost)[0]!;
        this.move(discard, "graveyard", "effect", { fromReplacement: true });
        this.emit({ t: "discard", player: w.player, iid: discard, random: false });
        return false;
      }
      // 離れる時身代わり置換 (アーテル・ゴルギーニ / ウルトラ・セイバー)
      if (!opts?.skipLeaveSave && card.type === "creature" && currentPower(s, iid, false) > 0 && leaveSaveCandidates(s, w.player, iid).length > 0) {
        s.pendingLeaveSaves.push({ player: w.player, iid, to: actualTo, reason });
        return false;
      }
    }
    // スター進化: when it leaves, only the top card leaves (the card under it stays as the new top)
    if (w.zone === "battle" && leavingUnder.length > 0 && leavingCard.abilities.some((a) => a.kind === "evo" && a.star)) {
      const pl0 = s.players[w.player];
      const idx = pl0.battle.findIndex((x) => x.iid === iid);
      const c = pl0.battle[idx]!;
      const restUnder = leavingUnder.slice(1);
      pl0.battle[idx] = {
        iid: leavingUnder[0]!,
        tapped: has(leavingCard, "untapUnderOnLeave") ? false : c.tapped,
        enteredTurn: c.enteredTurn,
        ...(restUnder.length > 0 ? { under: restUnder } : {}),
        ...(c.seals?.length ? { seals: c.seals } : {}),
      };
      s.modifiers = s.modifiers.filter((m) => m.iid !== iid);
      if (s.pendingAttack?.attacker === iid) s.pendingAttack.attacker = leavingUnder[0]!;
      this.putIntoZone(owner, iid, actualTo);
      this.emit({ t: "move", iid, to: actualTo, reason });
      if (reason === "destroy") this.queueTriggers(iid, "destroyed", leavingCard, []);
      return true;
    }
    this.removeFrom(w, iid);
    const pl = s.players[owner];
    switch (actualTo) {
      case "hand":
        pl.hand.push(iid);
        break;
      case "mana":
        pl.mana.push({ iid, tapped: !!opts?.tapped || this.manaEntersTapped(card, owner) });
        break;
      case "graveyard":
        pl.graveyard.push(iid);
        this.onGraveAdded(owner, iid);
        break;
      case "deckBottom":
        pl.deck.push(iid);
        break;
      case "shield":
        pl.shields.push(iid);
        this.onShieldAdded(owner);
        break;
      case "battle": {
        const fromZone: Zone =
          w.zone === "shields"
            ? "shield"
            : w.zone === "resolving"
              ? "hand"
              : w.zone === "hyperspatial"
                ? "graveyard"
                : w.zone === "battleUnder"
                  ? "battle"
                  : w.zone;
        const asSummon = !!opts?.asSummon;
        const bases = evoTargets(s, owner, card);
        if (bases.length > 0 && !this.enterReplacement(owner, iid, { summoned: asSummon, fromZone })) {
          pl.resolving.push(iid);
          s.pendingEvos.push({ player: owner, iid, summoned: asSummon, tapped: opts?.tapped, fromZone });
          if (w.zone === "deck") this.checkDeckOut(w.player);
          return true;
        }
        if (mustEvolve(card) && bases.length === 0) {
          // Regular evolution cannot enter without a base; return to original zone
          this.putIntoZone(owner, iid, fromZone === "deck" ? "deckBottom" : fromZone);
          return false;
        }
        const entered = this.enter(owner, iid, undefined, { summoned: asSummon, tapped: opts?.tapped, fromZone });
        if (!entered) {
          if (w.zone === "deck") this.checkDeckOut(w.player);
          return true;
        }
        break;
      }
    }
    // フィールド（卍 新世壊 卍等）がバトルゾーンを離れた時、移動先にかかわらず下にあったカードはすべて墓地に置かれる
    const underTo: MoveTo = leavingCard.type === "field" || actualTo === "battle" ? "graveyard" : actualTo;
    for (const u of leavingUnder) this.putIntoZone(s.instances[u]!.owner, u, underTo);
    for (const sl of leavingSeals) this.putIntoZone(s.instances[sl]!.owner, sl, "graveyard");
    if (w.zone !== "resolving") this.emit({ t: "move", iid, to: actualTo, reason });
    if (w.zone === "shields") {
      this.onShieldLeft(iid);
      if (!wasFaceUpShield && actualTo === "hand" && sBackCandidates(s, owner, iid).length > 0) {
        s.pendingSBacks.push({ player: owner, shield: iid });
      }
      if (!wasFaceUpShield && actualTo === "hand" && pl.shields.length === 0 && has(card, "rev0FreeSummon") && !creatureLimitReached(s, owner)) {
        s.queue.push({
          id: s.nextAbilityId++,
          controller: owner,
          source: iid,
          spell: false,
          optional: true,
          effect: [{ op: "toBattle", target: "self", asSummon: true }],
        });
      }
    }
    if (reason === "destroy" && w.zone === "battle") this.queueTriggers(iid, "destroyed", leavingCard, leavingUnder);
    if (w.zone === "battle" && actualTo !== "battle") this.queueOwnLeave(owner, iid, leavingCard);
    // メガ・ラスト・バースト: leaving battle zone to hand/mana/graveyard → may cast spell face for free
    if (
      w.zone === "battle" &&
      (actualTo === "hand" || actualTo === "mana" || actualTo === "graveyard") &&
      has(leavingCard, "megaLastBurst") &&
      leavingCard.spellFace &&
      !spellsLocked(s, owner, leavingCard.spellFace)
    ) {
      s.queue.push({
        id: s.nextAbilityId++,
        controller: owner,
        source: iid,
        spell: false,
        optional: true,
        effect: [{ op: "castSelfSpell" }],
      });
    }
    if (w.zone === "deck") this.checkDeckOut(w.player);
    return true;
  }

  private putIntoZone(owner: PlayerId, iid: number, to: MoveTo) {
    const pl = this.state.players[owner];
    const card = cardOf(this.state, iid);
    switch (to) {
      case "hand":
        pl.hand.push(iid);
        break;
      case "mana":
        pl.mana.push({ iid, tapped: this.manaEntersTapped(card, owner) });
        break;
      case "graveyard":
        pl.graveyard.push(iid);
        this.onGraveAdded(owner, iid);
        break;
      case "deckBottom":
        pl.deck.push(iid);
        break;
      case "shield":
        if (!this.shieldAddBlocked(owner)) pl.shields.push(iid);
        else {
          pl.graveyard.push(iid);
          this.onGraveAdded(owner, iid);
        }
        break;
      case "battle":
        pl.graveyard.push(iid);
        this.onGraveAdded(owner, iid);
        break;
    }
  }

  private destroy(iid: number, opts?: { fromReplacement?: boolean }) {
    if (this.locate(iid)?.zone !== "battle") return;
    // 「破壊される時、墓地に置くかわりに…」 (not applied when destroyed by another replacement effect)
    const repl = opts?.fromReplacement ? undefined : cardOf(this.state, iid).abilities.find((a) => a.kind === "destroyedTo");
    this.move(iid, repl && repl.kind === "destroyedTo" ? repl.zone : "graveyard", "destroy", {
      fromReplacement: opts?.fromReplacement,
    });
  }

  private draw(p: PlayerId) {
    const pl = this.state.players[p];
    const iid = pl.deck.shift();
    if (iid === undefined) {
      // still no cards after a replaced loss (CRY-S-MAX / 三眼槍): the loss is checked again
      this.checkDeckOut(p);
      return;
    }
    pl.hand.push(iid);
    this.emit({ t: "draw", player: p, iid });
    this.checkDeckOut(p);
  }

  /** Battle: compare battle powers; lower is destroyed, equal destroys both; then スレイヤー. */
  private battle(attacker: number, defender: number, attacking: boolean, skipRedirect = false) {
    const s = this.state;
    if (!skipRedirect) {
      // バトル肩代わり (銀河竜 ゴルファンタジスタ): check defender side first, then attacker side
      for (const fighter of [defender, attacker]) {
        const fOwner = s.instances[fighter]!.owner;
        const fCard = activeCard(s, fighter);
        const redirectors = s.players[fOwner].battle
          .filter((c) => c.iid !== fighter && activeCard(s, c.iid).abilities.some((a) => a.kind === "battleRedirect" && hasRace(fCard.races, a.race)))
          .map((c) => c.iid);
        if (redirectors.length > 0) {
          s.pendingBattle = { attacker, defender, attacking, redirectOwner: fOwner, candidates: redirectors };
          return;
        }
      }
    }
    const ap = currentPower(s, attacker, attacking);
    const dp = currentPower(s, defender, false);
    const aSlayer = effectiveHas(s, attacker, "slayer");
    const dSlayer = effectiveHas(s, defender, "slayer");
    const destroyed = ap > dp ? [defender] : ap < dp ? [attacker] : [attacker, defender];
    // スレイヤー: after the battle, destroy the creature it battled (win or lose, even if it survived via EXライフ)
    const slain: number[] = [];
    if (aSlayer && !destroyed.includes(defender)) slain.push(defender);
    if (dSlayer && !destroyed.includes(attacker)) slain.push(attacker);
    this.emit({ t: "battle", attacker, defender, attackerPower: ap, defenderPower: dp, destroyed, slain });
    for (const iid of destroyed) this.destroy(iid);
    // After battle destruction resolves (including EXライフ replacement), apply スレイヤー to any surviving opponent.
    if (aSlayer && this.locate(defender)?.zone === "battle") this.destroy(defender);
    if (dSlayer && this.locate(attacker)?.zone === "battle") this.destroy(attacker);
  }

  // ---------------------------------------------------------------- abilities

  private checkCondition(cond: Condition, controller: PlayerId, source?: number, conditionRace?: string, conditionCiv?: Civ, conditionCount?: number): boolean {
    const s = this.state;
    const opp = other(controller);
    switch (cond) {
      case "oppNoTappedCreatures":
        return !s.players[opp].battle.some((c) => isCreatureOnBoard(s, c) && c.tapped);
      case "moreShieldsThanOpp":
        return s.players[controller].shields.length > s.players[opp].shields.length;
      case "noAttackThisTurn":
        return !s.attackedThisTurn;
      case "oniEnd":
        return isOniEnd(s);
      case "hasOtherRace":
        return s.players[controller].battle.some(
          (c) => c.iid !== source && isElementActive(c) && conditionRace !== undefined && hasRace(activeCard(s, c.iid).races, conditionRace),
        );
      case "fieldUnderAtLeast4": {
        const fc = s.players[controller].battle.find((c) => c.iid === source);
        return !!fc && (fc.under?.length ?? 0) >= 4;
      }
      case "manaCivCount":
        return (
          conditionCiv !== undefined && s.players[controller].mana.filter((m) => cardOf(s, m.iid).civs.includes(conditionCiv)).length >= (conditionCount ?? 0)
        );
      case "ownShieldsBrokenLessThan2":
        return s.shieldsBrokenThisTurn[controller] < 2;
      case "selfTappedAndNotExtraTurn": {
        const sc = s.players[controller].battle.find((c) => c.iid === source);
        return !!sc && sc.tapped && !s.inExtraTurn;
      }
      case "selfUntapped": {
        const sc = s.players[controller].battle.find((c) => c.iid === source);
        return !!sc && !sc.tapped;
      }
      case "civElementCount":
        return (
          conditionCiv !== undefined &&
          s.players[controller].battle.filter((c) => {
            if (!isElementActive(c)) return false;
            const ac = activeCard(s, c.iid);
            return (ac.type === "creature" || ac.type === "tamaseed") && ac.civs.includes(conditionCiv);
          }).length >= (conditionCount ?? 0)
        );
    }
  }

  private queueTriggers(iid: number, when: Trigger, cardOverride?: SimCard, underOverride?: number[], summoned = false) {
    const s = this.state;
    const owner = s.instances[iid]!.owner;
    const battleC = s.players[owner].battle.find((c) => c.iid === iid);
    if (battleC && isSealed(battleC) && when !== "destroyed" && when !== "toGraveyard") return;
    const under = underOverride ?? battleC?.under ?? [];
    const allAbilities = [...(cardOverride ?? activeCard(s, iid)).abilities, ...under.flatMap((u) => hyperSoulAbilities(cardOf(s, u)))];
    for (const a of allAbilities)
      if (a.kind === "triggered" && a.when === when) {
        if (a.summonOnly && !summoned) continue;
        if (a.oppTurnOnly && s.active === owner) continue;
        if (a.oncePerTurn && s.oncePerTurnTriggered.includes(iid)) continue;
        if (a.oncePerGame === "finalDeclaration" && s.finalDeclarationUsed[owner]) continue;
        if (a.oncePerGame === "mugetsu99" && s.mugetsu99Used[owner]) continue;
        // 極限ファイナル革命: 「このゲーム中に自分が他の『ファイナル革命』を使っていなければ」 (used when it triggers)
        if (a.oncePerGame === "finalRevolution") {
          if (s.finalRevolutionUsed[owner]) continue;
          s.finalRevolutionUsed[owner] = true;
          s.finalRevolutionTurn[owner] = s.turn;
        }
        // ファイナル革命: 「そのターンに他の『ファイナル革命』を使っていなければ」
        if (a.oncePerGame === "finalRevolutionTurn") {
          if (s.finalRevolutionTurn[owner] === s.turn) continue;
          s.finalRevolutionUsed[owner] = true;
          s.finalRevolutionTurn[owner] = s.turn;
        }
        if (a.condition && !this.checkCondition(a.condition, owner, iid, a.conditionRace, a.conditionCiv, a.conditionCount)) continue;
        if (a.oncePerTurn) s.oncePerTurnTriggered.push(iid);
        s.queue.push({
          id: s.nextAbilityId++,
          controller: owner,
          source: iid,
          spell: false,
          optional: a.optional,
          effect: a.effect,
          ...(a.oncePerGame ? { oncePerGame: a.oncePerGame } : {}),
        });
      }
  }

  /**
   * 流星のガイアッシュ・カイザー: at the end of the opponent's turn, when they put out a creature or cast a spell without tapping
   * mana and `p` has no creature of that name, `p` may summon one from hand for free.
   */
  private queueOppFreePlaySummon(p: PlayerId) {
    const s = this.state;
    if (!s.freePlayThisTurn[other(p)]) return;
    const seen = new Set<string>();
    for (const iid of s.players[p].hand) {
      const c = cardOf(s, iid);
      const ab = c.abilities.find((a) => a.kind === "oppFreePlaySummon");
      if (!ab || ab.kind !== "oppFreePlaySummon" || seen.has(ab.name)) continue;
      seen.add(ab.name);
      if (s.players[p].battle.some((b) => cardOf(s, b.iid).name === ab.name)) continue;
      s.queue.push({ id: s.nextAbilityId++, controller: p, source: iid, spell: false, optional: true, effect: [{ op: "toBattle", target: "self", asSummon: true }] });
    }
  }

  /** 自分の「自分の<種族>が出た時」トリガー (クリン・ラビィ / 流星アーシュ等) for `iid` that just entered `owner`'s battle zone. */
  private queueOwnEnter(owner: PlayerId, iid: number) {
    const s = this.state;
    const card = cardOf(s, iid);
    for (const mc of s.players[owner].battle) {
      if (isSealed(mc)) continue;
      for (const a of activeCard(s, mc.iid).abilities) {
        if (a.kind === "triggered" && a.when === "ownEnter") {
          if (a.triggerRace && !hasRace(card.races, a.triggerRace)) continue;
          if (a.otherOnly && mc.iid === iid) continue;
          if (a.oncePerTurn && s.oncePerTurnTriggered.includes(mc.iid)) continue;
          if (a.oncePerTurn) s.oncePerTurnTriggered.push(mc.iid);
          s.queue.push({
            id: s.nextAbilityId++,
            controller: owner,
            source: mc.iid,
            spell: false,
            optional: a.optional,
            effect: a.effect,
            triggerTarget: iid,
          });
        }
      }
    }
  }

  /** 「各ターンに1度、自分の<種族>が離れた時」 (邪幽 ジャヴェール): the leaving creature's own ability triggers too. */
  private queueOwnLeave(owner: PlayerId, leftIid: number, leftCard: SimCard) {
    const s = this.state;
    const sources: [number, SimCard][] = [
      ...s.players[owner].battle.filter((c) => !isSealed(c)).map((c): [number, SimCard] => [c.iid, activeCard(s, c.iid)]),
      [leftIid, leftCard],
    ];
    for (const [src, card] of sources) {
      for (const a of card.abilities) {
        if (a.kind !== "triggered" || a.when !== "ownLeave") continue;
        if (a.triggerRace && !hasRace(leftCard.races, a.triggerRace)) continue;
        if (a.oncePerTurn && s.oncePerTurnTriggered.includes(src)) continue;
        if (a.oncePerTurn) s.oncePerTurnTriggered.push(src);
        s.queue.push({ id: s.nextAbilityId++, controller: owner, source: src, spell: false, optional: a.optional, effect: a.effect });
      }
    }
  }

  /** `p` used (実行) a card — summoned, cast, or played a G城 / field / tamaseed: the opponent's 「相手がカードを実行した時」 (ミラクルステラ). */
  private onCardPlayed(p: PlayerId) {
    for (const c of this.state.players[other(p)].battle) this.queueTriggers(c.iid, "oppCardPlayed");
  }

  /** 「自分の他の<文明>のクリーチャーが攻撃する時」 on `p`'s other creatures (悪名き侵略 レッドアウト). */
  private queueOwnOtherAttack(p: PlayerId, attacker: number) {
    const s = this.state;
    const atk = activeCard(s, attacker);
    for (const c of s.players[p].battle) {
      if (c.iid === attacker || isSealed(c)) continue;
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind !== "triggered" || a.when !== "ownOtherAttack") continue;
        if (a.triggerCiv && !atk.civs.includes(a.triggerCiv)) continue;
        s.queue.push({ id: s.nextAbilityId++, controller: p, source: c.iid, spell: false, optional: a.optional, effect: a.effect });
      }
    }
  }

  private queueSpell(controller: PlayerId, iid: number, bonus: Step[] | null = null, toDeckBottom = false) {
    const s = this.state;
    const sf = spellFaceOf(cardOf(s, iid));
    const a = sf?.abilities.find((x) => x.kind === "spell");
    const effect = a && a.kind === "spell" ? a.effect : [];
    // スーパーボーナス is part of the same spell: appended to its steps (a modal spell gets it as its own ability)
    const merged = bonus && Array.isArray(effect) ? [...effect, ...bonus] : effect;
    s.queue.push({
      id: s.nextAbilityId++,
      controller,
      source: iid,
      spell: true,
      optional: false,
      effect: merged,
      ...(toDeckBottom ? { toDeckBottom: true } : {}),
    });
    if (bonus && !Array.isArray(effect)) s.queue.push({ id: s.nextAbilityId++, controller, source: iid, spell: false, optional: false, effect: bonus });
  }

  /** The xB effect of a スーパー・S・トリガー card, if it applies now (its owner has no shields left). */
  private superBonus(owner: PlayerId, iid: number, asSpell = false): Step[] | null {
    if (this.state.players[owner].shields.length > 0) return null;
    const card = cardOf(this.state, iid);
    const abils = asSpell ? (spellFaceOf(card)?.abilities ?? []) : card.abilities;
    const b = abils.find((x) => x.kind === "superBonus");
    return b && b.kind === "superBonus" && Array.isArray(b.effect) ? b.effect : null;
  }

  /** Resolve queued abilities and run continuations until a player has to decide something. */
  private pump() {
    const s = this.state;
    while (!this.over) {
      // Pending evolution base choice for effect-driven creature entry (NEO / G-NEO / 進化)
      while (s.pendingEvos.length > 0) {
        const pe = s.pendingEvos[0]!;
        const card = cardOf(s, pe.iid);
        const bases = evoTargets(s, pe.player, card);
        if (bases.length === 0) {
          s.pendingEvos.shift();
          s.players[pe.player].resolving = s.players[pe.player].resolving.filter((x) => x !== pe.iid);
          if (!mustEvolve(card)) {
            const entered = this.enter(pe.player, pe.iid, undefined, { summoned: pe.summoned, tapped: pe.tapped, fromZone: pe.fromZone });
            if (entered) {
              if (pe.emitSummon) this.emit({ t: "summon", player: pe.player, iid: pe.iid, mana: [] });
              else this.emit({ t: "move", iid: pe.iid, to: "battle", reason: "effect" });
            }
            if (pe.triggerBonus) {
              s.queue.push({ id: s.nextAbilityId++, controller: pe.player, source: pe.iid, spell: false, optional: false, effect: pe.triggerBonus });
            }
          } else {
            this.putIntoZone(pe.player, pe.iid, pe.fromZone === "deck" ? "deckBottom" : pe.fromZone === "handOrGrave" ? "graveyard" : pe.fromZone === "handOrMana" ? "mana" : pe.fromZone);
          }
          continue;
        }
        s.phase = "evoBase";
        s.decider = pe.player;
        return;
      }
      // Pending 卍 新世壊 卍 choice after resolving a 魔導具 spell
      while (s.pendingFieldUnder.length > 0) {
        const pf = s.pendingFieldUnder[0]!;
        const alive = pf.fields.filter((fid) => s.players[pf.player].battle.some((c) => c.iid === fid));
        if (alive.length === 0 || this.locate(pf.spellIid)?.zone !== "resolving") {
          s.pendingFieldUnder.shift();
          if (this.locate(pf.spellIid)?.zone === "resolving") {
            const sf = spellFaceOf(cardOf(s, pf.spellIid));
            const isCharger = sf ? sf.abilities.some((x) => x.kind === "charger") : false;
            this.move(pf.spellIid, isCharger ? "mana" : "graveyard");
          }
          this.afterSpellResolved(pf.player, pf.spellIid);
          continue;
        }
        pf.fields = alive;
        s.phase = "fieldUnder";
        s.decider = pf.player;
        return;
      }
      // Pending battle redirect choices (e.g. 銀河竜 ゴルファンタジスタ)
      if (s.pendingBattle) {
        s.phase = "battleRedirect";
        s.decider = s.pendingBattle.redirectOwner;
        return;
      }
      // Pending leave-replacement choices (e.g. アーテル・ゴルギーニ / ウルトラ・セイバー)
      while (s.pendingLeaveSaves.length > 0) {
        const ls = s.pendingLeaveSaves[0]!;
        if (this.locate(ls.iid)?.zone !== "battle") {
          s.pendingLeaveSaves.shift();
          continue;
        }
        const cands = leaveSaveCandidates(s, ls.player, ls.iid);
        if (cands.length === 0 || currentPower(s, ls.iid, false) <= 0) {
          s.pendingLeaveSaves.shift();
          this.move(ls.iid, ls.to, ls.reason, { skipLeaveSave: true });
          continue;
        }
        s.phase = "leaveSave";
        s.decider = ls.player;
        return;
      }
      // Pending S・バック choices (e.g. ゲドウ大権現)
      while (s.pendingSBacks.length > 0) {
        const sb = s.pendingSBacks[0]!;
        const limitCreatures = creatureLimitReached(s, sb.player);
        const validSB = sBackCandidates(s, sb.player, sb.shield).filter((iid) => !limitCreatures || cardOf(s, iid).type !== "creature");
        if (!s.players[sb.player].hand.includes(sb.shield) || validSB.length === 0) {
          s.pendingSBacks.shift();
          continue;
        }
        s.phase = "sBack";
        s.decider = sb.player;
        return;
      }
      if (s.prompt) {
        s.phase = "effect";
        s.decider = s.prompt.player;
        return;
      }
      if (s.exec) {
        this.runExec();
        continue;
      }
      // Attack-declaration hand triggers (革命チェンジ / 侵略 / D・D・D) run immediately at attack declaration before attack triggers resolve
      while (s.pendingAttack && s.pendingAttack.declareSteps.length > 0) {
        const decl = s.pendingAttack.declareSteps.shift()!;
        if (decl === "revChange") {
          if (revChangeCandidates(s, s.active, s.pendingAttack.attacker).length > 0) {
            s.phase = "revChange";
            s.decider = s.active;
            return;
          }
        } else if (decl === "invasion") {
          if (invasionCandidates(s, s.active, s.pendingAttack.attacker).length > 0) {
            s.phase = "invasion";
            s.decider = s.active;
            return;
          }
        } else if (decl === "ddd") {
          if (dddCandidates(s, s.active).length > 0) {
            s.phase = "ddd";
            s.decider = s.active;
            return;
          }
        }
      }
      if (s.queue.length > 0) {
        this.startNext();
        continue;
      }
      const c = this.nextContinuation();
      if (!c) return;
      if (this.runContinuation(c)) return;
    }
  }

  /**
   * The next continuation: the last one pushed, except that a 夢幻無月の門 check goes first. `enter` pushes that check
   * before its caller pushes where to resume (main phase, S・トリガー step…); in plain stack order the resume would run
   * first and the 無月の門 step would then have nothing to return to.
   */
  private nextContinuation(): Continuation | undefined {
    const conts = this.state.continuations;
    for (let i = conts.length - 1; i >= 0; i--) {
      const c = conts[i]!;
      if (c.k === "mugetsuCheck" && c.trigger === "madoguPlay") return conts.splice(i, 1)[0];
    }
    return conts.pop();
  }

  /** Next ability: the turn player's first (config), each player choosing the order of their own. */
  private startNext() {
    const s = this.state;
    const firstP = s.config.turnPlayerFirst ? s.active : other(s.active);
    const mine = s.queue.filter((a) => a.controller === firstP);
    const group = mine.length > 0 ? mine : s.queue;
    if (group.length > 1) {
      s.prompt = { type: "order", player: group[0]!.controller, options: group.map((a) => a.id) };
      return;
    }
    this.startAbility(group[0]!);
  }

  private startAbility(a: PendingAbility) {
    const s = this.state;
    s.queue = s.queue.filter((x) => x.id !== a.id);
    s.chain += 1;
    if (s.chain > s.config.maxChainedAbilities) return this.finish(null, "loopLimit");
    s.exec = {
      ability: a,
      steps: Array.isArray(a.effect) ? [...a.effect] : null,
      modes: [],
      pc: 0,
      vars: a.triggerTarget !== undefined ? { __event: [a.triggerTarget] } : {},
      answered: false,
      started: !a.optional,
    };
    if (!a.optional) this.emit({ t: "ability", player: a.controller, source: a.source, spell: a.spell });
  }

  private endExec(skipped = false) {
    const s = this.state;
    const f = s.exec!;
    s.exec = null;
    if (skipped) this.emit({ t: "ability", player: f.ability.controller, source: f.ability.source, spell: f.ability.spell, skipped: true });
    // a cast spell is put into the graveyard after resolving (チャージャー: mana / 卍 新世壊 卍: optional under field + 1 draw / toDeckBottom: deck bottom)
    if (f.ability.spell) {
      const ctl = f.ability.controller;
      const sf = spellFaceOf(cardOf(s, f.ability.source));
      if (f.ability.toDeckBottom) {
        this.move(f.ability.source, "deckBottom");
        this.afterSpellResolved(ctl, f.ability.source);
      } else {
        // 卍 新世壊 卍: may put own 魔導具 spell under field instead of graveyard and draw 1
        const underFields = sf?.races?.length
          ? s.players[ctl].battle.filter(
              (c) => isElementActive(c) && activeCard(s, c.iid).abilities.some((a) => a.kind === "fieldUnderOnCast" && hasRace(sf.races, a.race)),
            )
          : [];
        if (underFields.length > 0 && this.locate(f.ability.source)?.zone === "resolving") {
          s.pendingFieldUnder.push({ player: ctl, spellIid: f.ability.source, fields: underFields.map((c) => c.iid) });
          return;
        }
        const isCharger = sf ? sf.abilities.some((x) => x.kind === "charger") : false;
        this.move(f.ability.source, isCharger ? "mana" : "graveyard");
        this.afterSpellResolved(ctl, f.ability.source);
      }
    }
  }

  private afterSpellResolved(ctl: PlayerId, spellIid: number) {
    const s = this.state;
    const sf = spellFaceOf(cardOf(s, spellIid));
    // 自分が呪文を唱えた時 (クロカミ等)
    for (const c of s.players[ctl].battle) this.queueTriggers(c.iid, "ownSpellCast");
    this.onCardPlayed(ctl);
    // 夢幻無月の門: own 魔導具 spell cast
    if (sf && hasRace(sf.races, "魔導具")) {
      s.continuations.push({ k: "mugetsuCheck", player: ctl, trigger: "madoguPlay" });
    }
  }

  private runExec() {
    const s = this.state;
    const f = s.exec!;
    const ctl = f.ability.controller;
    if (!f.started) {
      if (f.ability.oncePerGame === "finalDeclaration" && s.finalDeclarationUsed[ctl]) {
        this.endExec(true);
        return;
      }
      if (f.ability.oncePerGame === "mugetsu99" && s.mugetsu99Used[ctl]) {
        this.endExec(true);
        return;
      }
      s.prompt = {
        type: "optional",
        player: ctl,
        what: f.ability.oncePerGame === "finalDeclaration" ? "finalDeclaration" : f.ability.oncePerGame === "mugetsu99" ? "mugetsu99" : "ability",
      };
      return;
    }
    if (f.steps === null) {
      const e = f.ability.effect as Exclude<typeof f.ability.effect, Step[]>;
      const want = Math.min(e.chooseModes, e.repeat ? e.chooseModes : e.modes.length);
      if (f.modes.length < want) {
        s.prompt = { type: "mode", player: ctl, options: e.modes.length, left: want - f.modes.length, repeat: !!e.repeat };
        return;
      }
      f.steps = f.modes.flatMap((i) => e.modes[i]!);
    }
    while (f.pc < f.steps.length && !this.over) {
      const st = f.steps[f.pc]!;
      if (st.optional && !f.answered) {
        // Skip pointless optional prompts when no valid target exists (e.g. 0 shields, or self no longer in graveyard)
        if (st.op === "select") {
          const chooser = st.chooser === "opponent" ? other(ctl) : ctl;
          if (candidates(s, st.from, ctl, chooser, f.ability.source, f.vars, st.count !== "all", f.ability.spell).length === 0) {
            if (st.abortOnDecline) {
              this.endExec();
              return;
            }
            f.pc += 1;
            f.answered = false;
            continue;
          }
        }
        if (
          st.op === "toBattle" &&
          st.target === "self" &&
          this.locate(f.ability.source)?.zone !== "graveyard" &&
          this.locate(f.ability.source)?.zone !== "hand"
        ) {
          f.pc += 1;
          f.answered = false;
          continue;
        }
        if (st.op === "castIfSpell") {
          const valid = this.refs(f, st.target).some((iid) => {
            const sf = spellFaceOf(cardOf(s, iid));
            return !!sf && !spellsLocked(s, ctl, sf) && this.locate(iid)?.zone === "graveyard";
          });
          if (!valid) {
            f.pc += 1;
            f.answered = false;
            continue;
          }
        }
        if (st.op === "copyCipIfRace") {
          const valid = this.refs(f, st.target).some((iid) => {
            const c = cardOf(s, iid);
            return c.type === "creature" && st.races.some((r) => hasRace(c.races, r)) && c.abilities.some((a) => a.kind === "triggered" && a.when === "enter");
          });
          if (!valid) {
            f.pc += 1;
            f.answered = false;
            continue;
          }
        }
        s.prompt = { type: "optional", player: ctl, what: st.op };
        return;
      }
      const r = this.execStep(f, st);
      if (r === "wait") return;
      if (r === "again") continue;
      f.pc += 1;
      f.answered = false;
      if (s.pendingEvos.length > 0 || s.pendingBattle || s.pendingLeaveSaves.length > 0 || s.pendingSBacks.length > 0) return;
    }
    if (!this.over) this.endExec();
  }

  private refs(f: ExecFrame, ref: string): number[] {
    if (ref === "self") return [f.ability.source];
    return f.vars[ref] ?? [];
  }

  /** 極限ファイナル革命: 「相手のカードの効果によって、自分のクリーチャーは離れない」 — `iid` is protected from an effect of `ctl`. */
  private staysByLock(ctl: PlayerId, iid: number): boolean {
    const s = this.state;
    const w = this.locate(iid);
    if (w?.zone !== "battle" || w.player === ctl) return false;
    return s.playerLocks.some((l) => l.player === w.player && l.kind === "creaturesStay");
  }

  private expiry(controller: PlayerId, until: Until) {
    const s = this.state;
    if (until === "endOfTurn") return { turn: s.turn, at: "end" as const };
    if (until === "nextOppTurn") {
      const opp = other(controller);
      return { turn: s.turn + (s.active === opp ? 2 : 1), at: "start" as const };
    }
    return { turn: s.turn + (s.active === controller ? 2 : 1), at: "start" as const };
  }

  /** Execute one step. "wait": a player must decide; "again": the step list changed, run the same index. */
  private execStep(f: ExecFrame, st: Step): "done" | "wait" | "again" {
    const s = this.state;
    const ctl = f.ability.controller;
    const src = f.ability.source;
    switch (st.op) {
      case "select": {
        const chooser = st.chooser === "opponent" ? other(ctl) : ctl;
        const cands = candidates(s, st.from, ctl, chooser, src, f.vars, st.count !== "all", f.ability.spell);
        if (cands.length === 0) {
          f.vars[st.as] = [];
          if (st.abortIfEmpty) {
            this.endExec();
            return "wait";
          }
          return "done";
        }
        const per = st.count === "all" ? cands.length : st.count;
        const n = Math.min(st.countOf !== undefined ? per * this.refs(f, st.countOf).length : per, cands.length);
        if (n === 0) {
          f.vars[st.as] = [];
          return "done";
        }
        if (st.random) {
          const pool = [...cands];
          f.vars[st.as] = Array.from({ length: n }, () => pool.splice(this.rng.int(pool.length), 1)[0]!);
          return "done";
        }
        if ((st.count === "all" && !st.upTo) || (!st.upTo && cands.length <= n)) {
          f.vars[st.as] = cands.slice(0, n);
          return "done";
        }
        s.prompt = {
          type: "pick",
          player: chooser,
          as: st.as,
          candidates: cands,
          picked: [],
          min: st.upTo ? 0 : n,
          max: n,
          ...(st.reveal ? { reveal: true } : {}),
          ...(st.totalCostMax !== undefined ? { totalCostMax: st.totalCostMax } : {}),
        };
        return "wait";
      }
      case "lookTop": {
        if (st.millFirst) {
          const milled: number[] = [];
          for (let i = 0; i < st.n && !this.over; i++) {
            const top = s.players[ctl].deck[0];
            if (top === undefined) break;
            milled.push(top);
            this.move(top, "graveyard");
          }
          if (this.over) return "done";
          const cands = milled.filter(
            (iid) => s.players[ctl].graveyard.includes(iid) && matchesFilter(s, iid, ctl, "graveyard", st.filter ?? {}, ctl, src, f.vars),
          );
          const max = Math.min(st.count, cands.length);
          if (max === 0) {
            f.vars[st.as] = [];
            return "done";
          }
          if (!st.upTo && cands.length <= max) {
            f.vars[st.as] = cands.slice(0, max);
            for (const iid of f.vars[st.as]!) this.move(iid, st.to);
            return "done";
          }
          s.prompt = {
            type: "pick",
            player: ctl,
            as: st.as,
            candidates: cands,
            picked: [],
            min: st.upTo ? 0 : max,
            max,
            reveal: true,
            lookTop: { looked: [], to: st.to, rest: st.rest },
          };
          return "wait";
        }
        const looked = s.players[ctl].deck.slice(0, st.n);
        const cands = looked.filter((iid) => matchesFilter(s, iid, ctl, "deck", st.filter ?? {}, ctl, src, f.vars));
        const max = Math.min(st.count, cands.length);
        if (max === 0) {
          f.vars[st.as] = [];
          for (const iid of looked) this.move(iid, st.rest);
          return "done";
        }
        s.prompt = {
          type: "pick",
          player: ctl,
          as: st.as,
          candidates: cands,
          picked: [],
          min: st.upTo ? 0 : max,
          max,
          reveal: true,
          lookTop: { looked, to: st.to, rest: st.rest },
        };
        return "wait";
      }
      case "mekraid": {
        const looked = s.players[ctl].deck.slice(0, 3);
        const limitCreatures = creatureLimitReached(s, ctl);
        const cands = looked.filter((iid) => {
          const c = cardOf(s, iid);
          if (c.type === "creature") {
            const cOk = !limitCreatures && hasRace(c.races, st.race) && c.cost <= st.maxCost && (!mustEvolve(c) || evoTargets(s, ctl, c).length > 0);
            const sf = c.spellFace;
            const sOk = !!sf && !spellsLocked(s, ctl, sf) && hasRace(sf.races, st.race) && sf.cost <= st.maxCost;
            return cOk || sOk;
          }
          if (c.type === "spell") {
            return !spellsLocked(s, ctl, spellFaceOf(c)!) && hasRace(c.races, st.race) && c.cost <= st.maxCost;
          }
          return false;
        });
        if (cands.length === 0) {
          f.vars[st.as] = [];
          for (const iid of looked) this.move(iid, "deckBottom");
          return "done";
        }
        s.prompt = {
          type: "pick",
          player: ctl,
          as: st.as,
          candidates: cands,
          picked: [],
          min: 0,
          max: 1,
          reveal: true,
          lookTop: { looked, to: "mekraid", rest: "deckBottom" },
        };
        return "wait";
      }
      case "destroy":
        for (const iid of this.refs(f, st.target)) if (!this.staysByLock(ctl, iid)) this.destroy(iid);
        return "done";
      case "toBattle": {
        for (const iid of this.refs(f, st.target)) {
          const loc = this.locate(iid)?.zone;
          if (st.target === "self" && loc !== "graveyard" && loc !== "hand") continue;
          this.move(iid, "battle", "effect", { tapped: st.tapped, asSummon: st.asSummon });
        }
        return "done";
      }
      case "castFree": {
        for (const iid of this.refs(f, st.target)) {
          const sf = spellFaceOf(cardOf(s, iid));
          if (!sf || spellsLocked(s, ctl, sf)) continue;
          const w = this.locate(iid);
          if (!w || (w.zone !== "hand" && w.zone !== "graveyard")) continue;
          this.removeFrom(w, iid);
          s.spellsCastThisTurn[ctl] += 1;
          s.players[ctl].resolving.push(iid);
          this.emit({ t: "cast", player: ctl, iid, mana: [], free: true, reason: "effect" });
          this.queueSpell(ctl, iid, null, !!st.toDeckBottom);
        }
        return "done";
      }
      case "castIfSpell": {
        for (const iid of this.refs(f, st.target)) {
          const sf = spellFaceOf(cardOf(s, iid));
          if (!sf || spellsLocked(s, ctl, sf)) continue;
          const w = this.locate(iid);
          if (!w || w.zone !== "graveyard") continue;
          this.removeFrom(w, iid);
          s.spellsCastThisTurn[ctl] += 1;
          s.players[ctl].resolving.push(iid);
          this.emit({ t: "cast", player: ctl, iid, mana: [], free: true, reason: "effect" });
          this.queueSpell(ctl, iid);
        }
        return "done";
      }
      case "skipTurn": {
        this.emit({ t: "skipTurn", player: s.active });
        s.queue = [];
        s.exec = null;
        s.prompt = null;
        s.pendingAttack = null;
        s.pendingBreak = null;
        s.pendingTriggers = [];
        s.pendingSBacks = [];
        s.pendingLeaveSaves = [];
        s.pendingBattle = null;
        s.pendingEvos = [];
        s.pendingFieldUnder = [];
        s.pendingMugetsu = null;
        s.continuations = [{ k: "nextTurn" }];
        return "wait";
      }
      case "seal": {
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          this.sealCreature(iid, st.n);
        }
        return "done";
      }
      case "destroyTop": {
        for (const iid of this.refs(f, st.target)) {
          const owner = s.instances[iid]!.owner;
          const idx = s.players[owner].battle.findIndex((c) => c.iid === iid);
          if (idx < 0) continue;
          const c = s.players[owner].battle[idx]!;
          if (c.under && c.under.length > 0) {
            const newTop = c.under[0]!;
            const restUnder = c.under.slice(1);
            s.players[owner].battle[idx] = {
              iid: newTop,
              tapped: c.tapped,
              enteredTurn: c.enteredTurn,
              ...(restUnder.length > 0 ? { under: restUnder } : {}),
              ...(c.seals?.length ? { seals: c.seals } : {}),
            };
            s.modifiers = s.modifiers.filter((m) => m.iid !== iid);
            s.players[owner].graveyard.push(iid);
            this.emit({ t: "move", iid, to: "graveyard", reason: "destroy" });
            this.onGraveAdded(owner, iid);
            this.queueTriggers(iid, "destroyed", cardOf(s, iid), []);
          } else {
            this.destroy(iid);
          }
        }
        return "done";
      }
      case "oppSacrificeOrBreak": {
        const oppId = other(ctl);
        const oppElems = s.players[oppId].battle.filter((c) => isElementActive(c));
        if (oppElems.length > 0) {
          const as = `__xensac${f.pc}`;
          f.steps = [...f.steps!];
          f.steps.splice(
            f.pc,
            1,
            { op: "select", as, from: { zone: "battle", owner: "opponent" }, count: 1, chooser: "opponent" },
            { op: "destroy", target: as },
          );
          return "again";
        }
        // No opponent elements: break `st.shields` opponent shields
        const oppPl = s.players[oppId];
        for (let i = 0; i < st.shields && oppPl.shields.length > 0; i++) {
          const sid = oppPl.shields.shift()!;
          if (oppPl.faceUpShields.includes(sid)) {
            oppPl.faceUpShields = oppPl.faceUpShields.filter((x) => x !== sid);
            oppPl.graveyard.push(sid);
            this.emit({ t: "break", player: ctl, iid: sid, index: 0, shieldsLeft: oppPl.shields.length });
            this.onGraveAdded(oppId, sid);
            this.onShieldLeft();
          } else {
            oppPl.hand.push(sid);
            s.shieldsBrokenThisTurn[oppId] += 1;
            this.emit({ t: "break", player: ctl, iid: sid, index: 0, shieldsLeft: oppPl.shields.length });
            this.onShieldLeft();
            if (sBackCandidates(s, oppId, sid).length > 0) s.pendingSBacks.push({ player: oppId, shield: sid });
          }
        }
        return "done";
      }
      case "shuffleGraveToDeck": {
        if (st.player === "choose") {
          s.prompt = { type: "choosePlayer", player: ctl, what: "shuffleGraveToDeck" };
          return "wait";
        }
        const tp = st.player === "self" ? ctl : other(ctl);
        const tpl = s.players[tp];
        if (tpl.graveyard.length > 0) {
          tpl.deck.push(...tpl.graveyard);
          tpl.graveyard = [];
          this.rng.shuffle(tpl.deck);
        }
        return "done";
      }
      case "extraTurn": {
        s.extraTurnQueue.push(ctl);
        this.emit({ t: "extraTurn", player: ctl });
        return "done";
      }
      case "toMana": {
        for (const iid of this.refs(f, st.target)) if (!this.staysByLock(ctl, iid)) this.move(iid, "mana", "effect", { tapped: st.tapped });
        return "done";
      }
      case "toHand":
      case "toGraveyard":
      case "toDeckBottom":
      case "toShield": {
        const to = (
          {
            toHand: "hand",
            toGraveyard: "graveyard",
            toDeckBottom: "deckBottom",
            toShield: "shield",
          } as const
        )[st.op];
        for (const iid of this.refs(f, st.target)) if (!this.staysByLock(ctl, iid)) this.move(iid, to);
        return "done";
      }
      case "tap":
      case "untap":
        for (const iid of this.refs(f, st.target)) {
          const w = this.locate(iid);
          const slot =
            w?.zone === "battle"
              ? s.players[w.player].battle.find((c) => c.iid === iid)
              : w?.zone === "mana"
                ? s.players[w.player].mana.find((m) => m.iid === iid)
                : null;
          if (!slot) continue;
          slot.tapped = st.op === "tap";
          this.emit({ t: "tap", iid, tapped: slot.tapped });
        }
        return "done";
      case "draw":
        for (let i = 0; i < st.n && !this.over; i++) this.draw(ctl);
        return "done";
      case "drawEqualHand": {
        const n = s.players[ctl].hand.length;
        for (let i = 0; i < n && !this.over; i++) this.draw(ctl);
        return "done";
      }
      case "manaEqualMana": {
        const n = s.players[ctl].mana.length;
        for (let i = 0; i < n && !this.over; i++) {
          const top = s.players[ctl].deck[0];
          if (top === undefined) break;
          this.move(top, "mana");
        }
        return "done";
      }
      case "castSelfSpell": {
        const sf = spellFaceOf(cardOf(s, src));
        if (!sf || spellsLocked(s, ctl, sf)) return "done";
        const spAb = sf.abilities.find((x) => x.kind === "spell");
        const spEff = spAb && spAb.kind === "spell" ? spAb.effect : [];
        s.spellsCastThisTurn[ctl] += 1;
        this.emit({ t: "cast", player: ctl, iid: src, mana: [], free: true, reason: st.reason ?? "mlb" });
        if (Array.isArray(spEff)) {
          f.steps!.splice(f.pc, 1, ...spEff);
          return "again";
        }
        s.queue.push({ id: s.nextAbilityId++, controller: ctl, source: src, spell: false, optional: false, effect: spEff });
        return "done";
      }
      case "mill": {
        const targetP = st.player === "opponent" ? other(ctl) : ctl;
        for (let i = 0; i < st.n && !this.over; i++) {
          const top = s.players[targetP].deck[0];
          if (top === undefined) break;
          this.move(top, "graveyard");
        }
        return "done";
      }
      case "manaFromDeck": {
        for (let i = 0; i < st.n && !this.over; i++) {
          const top = s.players[ctl].deck[0];
          if (top === undefined) break;
          this.move(top, "mana", "effect", { tapped: st.tapped });
        }
        return "done";
      }
      case "shieldFromDeck": {
        for (let i = 0; i < st.n && !this.over; i++) {
          const top = s.players[ctl].deck[0];
          if (top === undefined) break;
          this.move(top, "shield");
        }
        return "done";
      }
      case "discard": {
        const p = st.player === "opponent" ? other(ctl) : ctl;
        if (st.orDestroySelf && s.players[p].hand.length < st.n) {
          // 「それができなければ、このクリーチャーを破壊する」
          if (this.locate(src)?.zone === "battle") this.destroy(src);
          return "done";
        }
        if (st.random) {
          for (let i = 0; i < st.n && s.players[p].hand.length > 0; i++) {
            const hand = s.players[p].hand;
            const iid = hand[this.rng.int(hand.length)]!;
            this.move(iid, "graveyard");
            this.emit({ t: "discard", player: p, iid, random: true });
          }
          return "done";
        }
        // the discarding player chooses: expand into select + toGraveyard
        const as = `__discard${f.pc}`;
        f.steps!.splice(
          f.pc,
          1,
          {
            op: "select",
            as,
            from: { zone: "hand", owner: st.player },
            count: st.n,
            chooser: st.player === "opponent" ? "opponent" : "self",
            ...(st.abortOnDecline ? { abortIfEmpty: true } : {}),
          },
          { op: "toGraveyard", target: as },
        );
        return "again";
      }
      case "battle": {
        const fighter = st.fighter ? this.refs(f, st.fighter)[0] : src;
        const target = this.refs(f, st.target)[0];
        if (fighter === undefined || target === undefined || this.locate(fighter)?.zone !== "battle" || this.locate(target)?.zone !== "battle") {
          return "done";
        }
        this.battle(fighter, target, false);
        return "done";
      }
      case "power":
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          s.modifiers.push({ iid, kind: "power", plus: st.plus, expires: this.expiry(ctl, st.until) });
          this.emit({ t: "modifier", iid, kind: "power", plus: st.plus });
        }
        if (st.plus < 0) this.checkZeroPower();
        return "done";
      case "cancelAttack": {
        if (s.pendingAttack) {
          s.pendingAttack.cancelled = true;
          this.emit({ t: "lock", player: s.active, kind: "attackCancelled" });
        }
        return "done";
      }
      case "declareCostDestroyLock": {
        const opp = other(ctl);
        const optionSet = new Set<number>([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        for (const c of s.players[opp].battle) {
          if (!isElementActive(c)) continue;
          optionSet.add(cardOf(s, c.iid).cost);
        }
        const options = [...optionSet].sort((a, b) => a - b);
        s.prompt = { type: "chooseNumber", player: ctl, options, what: "declareCostDestroyLock" };
        return "wait";
      }
      case "ifManaAllRace": {
        const mana = s.players[ctl].mana;
        const ok = mana.length > 0 && mana.every((m) => {
          const c = cardOf(s, m.iid);
          return hasRace(c.races, st.race) || hasRace(c.spellFace?.races, st.race);
        });
        if (!ok) {
          this.endExec();
          return "wait";
        }
        return "done";
      }
      case "protectCreatures": {
        s.playerLocks.push({ player: ctl, kind: "creaturesStay", expires: this.expiry(ctl, st.until) });
        this.emit({ t: "lock", player: ctl, kind: "creaturesStay" });
        return "done";
      }
      case "lockAttack": {
        const targetPlayer = st.player === "opponent" ? other(ctl) : ctl;
        s.playerLocks.push({ player: targetPlayer, kind: "cannotAttack", expires: this.expiry(ctl, st.until) });
        this.emit({ t: "lock", player: targetPlayer, kind: "cannotAttack" });
        return "done";
      }
      case "costDiscount": {
        s.costDiscounts.push({
          player: ctl,
          amount: st.amount,
          ...(st.civs ? { civs: st.civs } : {}),
          expires: { turn: s.turn, at: "end" },
          once: st.once,
        });
        this.emit({ t: "costDiscount", player: ctl, amount: st.amount, ...(st.civs ? { civs: st.civs } : {}) });
        return "done";
      }
      case "speedAttacker":
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          s.modifiers.push({ iid, kind: "speedAttacker", expires: this.expiry(ctl, st.until) });
          this.emit({ t: "modifier", iid, kind: "speedAttacker" });
        }
        return "done";
      case "cannotAttack":
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          const expires = this.expiry(ctl, st.until);
          s.modifiers.push({ iid, kind: "cannotAttack", expires });
          this.emit({ t: "modifier", iid, kind: "cannotAttack" });
          if (st.alsoBlock) {
            s.modifiers.push({ iid, kind: "cannotBlock", expires });
            this.emit({ t: "modifier", iid, kind: "cannotBlock" });
          }
        }
        return "done";
      case "skipUntap":
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          const expires = this.expiry(ctl, st.until);
          s.modifiers.push({ iid, kind: "skipUntap", expires });
          this.emit({ t: "modifier", iid, kind: "skipUntap" });
        }
        return "done";
      case "lockSpells": {
        const targetPlayer = st.player === "opponent" ? other(ctl) : ctl;
        s.playerLocks.push({ player: targetPlayer, kind: "cannotCastSpells", expires: this.expiry(ctl, st.until) });
        this.emit({ t: "lock", player: targetPlayer, kind: "cannotCastSpells" });
        return "done";
      }
      case "lockAttackBlock": {
        const targetPlayer = st.player === "opponent" ? other(ctl) : ctl;
        s.playerLocks.push({ player: targetPlayer, kind: "attackBlockLimit", max: st.max, expires: this.expiry(ctl, st.until) });
        this.emit({ t: "lock", player: targetPlayer, kind: "attackBlockLimit" });
        return "done";
      }
      case "untargetableByOppSpell": {
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          s.modifiers.push({ iid, kind: "untargetableByOppSpell", expires: this.expiry(ctl, st.until) });
          this.emit({ t: "modifier", iid, kind: "untargetableByOppSpell" });
        }
        return "done";
      }
      case "destroyAtEndOfTurn": {
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          s.modifiers.push({ iid, kind: "destroyAtEndOfTurn", expires: { turn: s.turn, at: "end" } });
        }
        return "done";
      }
      case "copyCipIfRace": {
        for (const iid of this.refs(f, st.target)) {
          const c = cardOf(s, iid);
          if (c.type !== "creature" || !st.races.some((r) => hasRace(c.races, r))) continue;
          const cip = c.abilities.find((a) => a.kind === "triggered" && a.when === "enter");
          if (cip && cip.kind === "triggered") {
            s.queue.push({
              id: s.nextAbilityId++,
              controller: ctl,
              source: src,
              spell: false,
              optional: cip.optional,
              effect: cip.effect,
            });
          }
        }
        return "done";
      }
      case "gBreaker": {
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          s.modifiers.push({ iid, kind: "gBreaker", expires: this.expiry(ctl, st.until) });
          this.emit({ t: "modifier", iid, kind: "gBreaker" });
        }
        return "done";
      }
      case "ignoreAbilities": {
        for (const iid of this.refs(f, st.target)) {
          if (this.locate(iid)?.zone !== "battle") continue;
          s.modifiers.push({ iid, kind: "ignoreAbilities", expires: this.expiry(ctl, st.until) });
          this.emit({ t: "modifier", iid, kind: "ignoreAbilities" });
        }
        return "done";
      }
      case "ifRef": {
        const ok = this.refs(f, st.ref).some((iid) => {
          const w = this.locate(iid);
          return !!w && matchesFilter(s, iid, w.player, w.zone === "battle" ? "battle" : "graveyard", st.filter, ctl, src, f.vars, false);
        });
        if (!ok) {
          this.endExec();
          return "wait";
        }
        return "done";
      }
      case "revealUntilUnder": {
        // 禁断スター進化: reveal until a non-evolution card of the race; it goes under the source, the rest stay in the deck
        const deck = s.players[ctl].deck;
        const idx = deck.findIndex((iid) => {
          const c = cardOf(s, iid);
          return hasRace(c.races, st.race) && !isEvolutionCard(c);
        });
        if (idx >= 0 && this.locate(src)?.zone === "battle") {
          const [found] = deck.splice(idx, 1);
          if (deckToGraveyardActive(s)) {
            s.players[ctl].graveyard.push(found!);
            this.onGraveAdded(ctl, found!);
          } else this.addUnder(src, [found!]);
          this.emit({ t: "move", iid: found!, to: deckToGraveyardActive(s) ? "graveyard" : "battle", reason: "effect" });
          this.checkDeckOut(ctl);
        }
        return "done";
      }
      case "deckTopUnder": {
        if (this.locate(src)?.zone !== "battle" || s.players[ctl].deck.length === 0) return "done";
        const top = this.takeDeckTop(ctl);
        if (top !== undefined) {
          this.addUnder(src, [top]);
          this.emit({ t: "move", iid: top, to: "battle", reason: "effect" });
          this.checkDeckOut(ctl);
        }
        return "done";
      }
      case "shuffleDeck":
        this.rng.shuffle(s.players[ctl].deck);
        return "done";
      case "limitOppCreatures":
        s.playerLocks.push({ player: other(ctl), kind: "creatureLimit", max: st.max, pending: true, expires: { turn: Number.MAX_SAFE_INTEGER, at: "end" } });
        return "done";
      case "ifCiv": {
        const ok = this.refs(f, st.ref).some((iid) => cardOf(s, iid).civs.some((c) => st.civs.includes(c)));
        if (!ok) {
          this.endExec();
          return "wait";
        }
        return "done";
      }
      case "cannotLose": {
        s.playerLocks.push({ player: ctl, kind: "cannotLose", expires: this.expiry(ctl, st.until) });
        this.emit({ t: "lock", player: ctl, kind: "cannotLose" });
        return "done";
      }
    }
  }

  // ---------------------------------------------------------------- turn flow

  private beginTurn(p: PlayerId) {
    const s = this.state;
    s.turn += 1;
    if (s.turn > s.config.maxTurns) return this.finish(null, "turnLimit");
    s.active = p;
    s.decider = p;
    s.phase = "charge";
    s.pendingAttack = null;
    s.pendingBreak = null;
    s.pendingTriggers = [];
    // 「次の自分のターンのはじめまで」 ends now
    s.modifiers = s.modifiers.filter((m) => !(m.expires.at === "start" && m.expires.turn <= s.turn));
    s.playerLocks = s.playerLocks.filter((l) => !(l.expires.at === "start" && l.expires.turn <= s.turn));
    // 「次の相手のターン中」 locks start now and end with this turn
    for (const l of s.playerLocks) {
      if (l.pending && l.player === p) {
        l.pending = false;
        l.expires = { turn: s.turn, at: "end" };
      }
    }
    const pl = s.players[p];
    pl.chargesThisTurn = 0;
    s.attackedThisTurn = false;
    s.graveAddedThisTurn = [false, false];
    s.graveLeftThisTurn = [false, false];
    s.shieldsBrokenThisTurn = [0, 0];
    s.oncePerTurnTriggered = [];
    s.balchurisEnteredThisTurn = [false, false];
    s.spellsCastThisTurn = [0, 0];
    s.creaturesEnteredThisTurn = [0, 0];
    s.attacksThisTurn = [0, 0];
    s.blocksThisTurn = [0, 0];
    s.manaSummonUsedThisTurn = [];
    s.freePlayThisTurn = [false, false];
    this.emit({ t: "turn", turn: s.turn, player: p });
    // ガ・リュザーク: oppManaUntapLimit limits how many mana cards can untap at turn start
    let untapLimit = Infinity;
    for (const oc of s.players[other(p)].battle) {
      if (isSealed(oc)) continue;
      for (const a of activeCard(s, oc.iid).abilities) {
        if (a.kind === "oppManaUntapLimit") untapLimit = Math.min(untapLimit, a.max);
      }
    }
    const tappedMana = pl.mana.filter((m) => m.tapped);
    if (tappedMana.length <= untapLimit) {
      for (const m of tappedMana) m.tapped = false;
    } else {
      // Untap up to `untapLimit` cards, preferring diverse civilizations
      const seenCivs = new Set<string>();
      const chosen = new Set<number>();
      for (const m of tappedMana) {
        if (chosen.size >= untapLimit) break;
        const civs = cardOf(s, m.iid).civs;
        if (civs.some((c) => !seenCivs.has(c))) {
          chosen.add(m.iid);
          for (const c of civs) seenCivs.add(c);
        }
      }
      for (const m of tappedMana) {
        if (chosen.size >= untapLimit) break;
        chosen.add(m.iid);
      }
      for (const m of tappedMana) if (chosen.has(m.iid)) m.tapped = false;
    }
    for (const c of pl.battle) {
      if (s.modifiers.some((m) => m.iid === c.iid && m.kind === "skipUntap") || has(activeCard(s, c.iid), "noUntap")) continue;
      c.tapped = false;
    }
    // 逆転撃: 「次の自分のターンのはじめに[コスト]を支払う。支払えなければ、自分はゲームに負ける。」
    const dues = s.delayedPayments.filter((d) => d.player === p);
    s.delayedPayments = s.delayedPayments.filter((d) => d.player !== p);
    for (const d of dues) {
      const paid = planPayment(s, pl.mana, { cost: d.cost, civs: d.civs });
      if (paid) {
        for (const m of pl.mana) if (paid.includes(m.iid)) m.tapped = true;
        this.emit({ t: "delayedPayment", player: p, mana: paid });
      } else if (!s.playerLocks.some((l) => l.player === p && l.kind === "cannotLose") && !this.avoidLoss(p)) {
        return this.finish(other(p), "unpaid");
      }
    }
    for (const c of pl.battle) this.queueTriggers(c.iid, "turnStart");
    for (const c of s.players[other(p)].battle) this.queueTriggers(c.iid, "oppTurnStart");
    s.continuations.push({ k: "drawStep" });
  }

  private backToAttack() {
    const s = this.state;
    const endedAttacker = s.pendingAttack?.attacker;
    const balchurisHand = s.pendingAttack?.balchurisHand ?? [];
    // G・ブレイカー: after attacking, break all of the attacker's own shields
    const gBreakSelf =
      endedAttacker !== undefined &&
      this.locate(endedAttacker)?.zone === "battle" &&
      (has(activeCard(s, endedAttacker), "gBreaker") || s.modifiers.some((m) => m.iid === endedAttacker && m.kind === "gBreaker"));
    s.pendingAttack = null;
    s.pendingBreak = null;
    s.pendingTriggers = [];
    if (gBreakSelf) {
      const me = s.players[s.active];
      while (me.shields.length > 0) {
        const sid = me.shields.shift()!;
        if (me.faceUpShields.includes(sid)) {
          me.faceUpShields = me.faceUpShields.filter((x) => x !== sid);
          me.graveyard.push(sid);
          this.onGraveAdded(s.active, sid);
          this.onShieldLeft(sid);
        } else {
          me.hand.push(sid);
          s.shieldsBrokenThisTurn[s.active] += 1;
          this.onShieldLeft(sid);
          if (sBackCandidates(s, s.active, sid).length > 0) s.pendingSBacks.push({ player: s.active, shield: sid });
          if (me.shields.length === 0 && has(cardOf(s, sid), "rev0FreeSummon") && !creatureLimitReached(s, s.active)) {
            s.queue.push({
              id: s.nextAbilityId++,
              controller: s.active,
              source: sid,
              spell: false,
              optional: true,
              effect: [{ op: "toBattle", target: "self", asSummon: true }],
            });
          }
        }
      }
    }
    if (endedAttacker !== undefined && this.locate(endedAttacker)?.zone === "battle") {
      this.queueTriggers(endedAttacker, "attackEnd");
    }
    // 龍装者 バルチュリス: after 2nd attack, may put from hand if not yet entered this turn
    if (balchurisHand.length > 0 && !s.balchurisEnteredThisTurn[s.active] && !creatureLimitReached(s, s.active)) {
      const bIid = balchurisHand.find((id) => s.players[s.active].hand.includes(id));
      if (bIid !== undefined) {
        s.queue.push({
          id: s.nextAbilityId++,
          controller: s.active,
          source: bIid,
          spell: false,
          optional: true,
          effect: [{ op: "toBattle", target: "self" }],
        });
      }
    }
    if (s.queue.length > 0) {
      s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
      return;
    }
    s.phase = "attack";
    s.decider = s.active;
  }

  /** Run one continuation. Returns true when it pauses on a decision step that still has continuations underneath. */
  private runContinuation(c: Continuation): boolean {
    const s = this.state;
    switch (c.k) {
      case "phase":
        if (c.phase === "attack") {
          this.backToAttack();
          return false;
        }
        if (c.phase === "breakShield" && !s.pendingBreak) {
          this.backToAttack();
          return false;
        }
        if (c.phase === "breakShield" && s.players[other(s.active)].shields.length === 0) {
          this.afterBreakDone();
          return false;
        }
        s.phase = c.phase;
        s.decider = c.decider;
        return false;
      case "drawStep": {
        const skipDraw = s.config.firstPlayerSkipsFirstDraw && s.turn === 1;
        if (!skipDraw) this.draw(s.active);
        if (this.over) return false;
        const next = s.players[s.active].hand.length === 0 ? "main" : "charge"; // nothing to charge
        if (s.queue.length > 0) {
          // abilities from the draw (e.g. a replaced deck-out loss put a creature out): resolve them first
          s.continuations.push({ k: "phase", phase: next, decider: s.active });
          return false;
        }
        s.phase = next;
        s.decider = s.active;
        return false;
      }
      case "counterStep": {
        const dec = s.players[c.player];
        const canCounter = dec.hand.some((iid) => counterKind(s, c.player, iid) !== null);
        if (!canCounter) return false;
        s.phase = "counter";
        s.decider = c.player;
        return true;
      }
      case "afterAttack": {
        const pa = s.pendingAttack!;
        const attackerHere = s.players[s.active].battle.some((c) => c.iid === pa.attacker);
        const targetHere = pa.target === "player" || s.players[other(s.active)].battle.some((c) => c.iid === pa.target);
        if (!attackerHere || !targetHere || pa.cancelled) {
          this.backToAttack(); // removed by an 「攻撃する時」 ability
          return false;
        }
        if (blockersFor(s, other(s.active), pa.attacker, pa.target).length > 0) {
          s.phase = "block";
          s.decider = other(s.active);
          return false;
        }
        this.resolveAttack(null);
        return false;
      }
      case "blockedBattle": {
        const pa = s.pendingAttack!;
        if (this.locate(pa.attacker)?.zone === "battle" && this.locate(c.blocker)?.zone === "battle") this.battle(pa.attacker, c.blocker, true);
        s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
        return false;
      }
      case "triggerStep": {
        const defender = other(s.active);
        s.pendingTriggers = s.pendingTriggers.filter((x) => s.players[defender].hand.includes(x));
        if (s.pendingTriggers.length === 0) {
          this.backToAttack();
          return false;
        }
        s.phase = "trigger";
        s.decider = defender;
        return false;
      }
      case "mugetsuCheck": {
        const cands = mugetsuCandidates(s, c.player, c.trigger);
        if (cands.length === 0) return false;
        s.pendingMugetsu = { player: c.player, trigger: c.trigger, used: [] };
        s.phase = "mugetsu";
        s.decider = c.player;
        return true;
      }
      case "nextTurn": {
        // B・A・D / 蛮触礼亞: destroy creatures marked for end-of-turn destruction
        const toDestroy = s.modifiers.filter((m) => m.kind === "destroyAtEndOfTurn" && m.expires.turn <= s.turn).map((m) => m.iid);
        const toDeckBottom = s.modifiers.filter((m) => m.kind === "deckBottomAtEndOfTurn" && m.expires.turn <= s.turn).map((m) => m.iid);
        s.modifiers = s.modifiers.filter((m) => !(m.expires.at === "end" && m.expires.turn <= s.turn)); // 「このターン」 ends
        s.playerLocks = s.playerLocks.filter((l) => !(l.expires.at === "end" && l.expires.turn <= s.turn));
        s.costDiscounts = s.costDiscounts.filter((d) => !(d.expires.at === "end" && d.expires.turn <= s.turn));
        for (const iid of toDestroy) this.destroy(iid);
        for (const iid of toDeckBottom) if (this.locate(iid)?.zone === "battle") this.move(iid, "deckBottom");
        if (this.over) return false;
        if (s.extraTurnQueue.length > 0) {
          const nextP = s.extraTurnQueue.shift()!;
          s.inExtraTurn = true;
          this.beginTurn(nextP);
        } else {
          s.inExtraTurn = false;
          this.beginTurn(other(s.active));
        }
        return false;
      }
    }
  }

  /** Shields ran out while more breaks were pending (e.g. a シールド・セイバー resolved): finish the break. */
  private afterBreakDone() {
    this.state.pendingBreak!.remaining = 0;
    this.afterBreak();
  }

  /** Break one shield (into its owner's hand, or graveyard for face-up G城). */
  private breakOne(index: number) {
    const s = this.state;
    const oppId = other(s.active);
    const opp = s.players[oppId];
    const [iid] = opp.shields.splice(index, 1);
    const pb = s.pendingBreak!;
    pb.remaining -= 1;
    if (opp.faceUpShields.includes(iid!)) {
      opp.faceUpShields = opp.faceUpShields.filter((x) => x !== iid);
      opp.graveyard.push(iid!);
      this.emit({ t: "break", player: s.active, iid: iid!, index, shieldsLeft: opp.shields.length });
      this.emit({ t: "move", iid: iid!, to: "graveyard", reason: "effect" });
      this.onGraveAdded(oppId, iid!);
      this.onShieldLeft(iid!);
      this.afterBreak();
      return;
    }
    opp.hand.push(iid!);
    pb.broken.push(iid!);
    s.shieldsBrokenThisTurn[oppId] += 1;
    this.emit({ t: "break", player: s.active, iid: iid!, index, shieldsLeft: opp.shields.length });
    this.onShieldLeft(iid!);
    if (sBackCandidates(s, oppId, iid!).length > 0) {
      s.pendingSBacks.push({ player: oppId, shield: iid! });
    }
    this.afterBreak();
  }

  /** More shields to break, or (all broken) the owner may now use S・トリガー / G・ストライク / 革命2 / 革命0. */
  private afterBreak() {
    const s = this.state;
    const opp = s.players[other(s.active)];
    const pb = s.pendingBreak!;
    if (pb.remaining > 0 && opp.shields.length > 0) {
      s.continuations.push({ k: "phase", phase: "breakShield", decider: s.active });
      return;
    }
    const hasShieldAbility = (iid: number) => {
      const c = cardOf(s, iid);
      const sf = spellFaceOf(c);
      const stLocked = shieldTriggerLocked(s, c);
      return (
        (!stLocked && has(c, "shieldTrigger")) ||
        (!stLocked && opp.shields.length <= 2 && has(c, "rev2ShieldTrigger")) ||
        (opp.shields.length === 0 && has(c, "rev0FreeSummon")) ||
        has(c, "gStrike") ||
        (sf !== null && sf.abilities.some((a) => (!stLocked && a.kind === "shieldTrigger") || a.kind === "gStrike"))
      );
    };
    const triggers = pb.broken.filter((x) => opp.hand.includes(x) && hasShieldAbility(x));
    s.pendingBreak = null;
    if (triggers.length === 0) {
      s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
      return;
    }
    s.pendingTriggers = triggers;
    s.continuations.push({ k: "triggerStep" });
  }

  /** After the block decision: battle, or (player attacked) win / break shields. */
  private resolveAttack(blocker: number | null) {
    const s = this.state;
    const { attacker, target } = s.pendingAttack!;
    const oppId = other(s.active);
    const opp = s.players[oppId];
    if (blocker !== null || target !== "player") {
      this.battle(attacker, blocker ?? (target as number), true);
      s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
      return;
    }
    if (opp.shields.length === 0) {
      if (s.playerLocks.some((l) => l.player === oppId && l.kind === "cannotLose")) {
        s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
        return;
      }
      if (this.avoidLoss(oppId)) {
        s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
        return;
      }
      return this.finish(s.active, "directAttack");
    }
    s.pendingBreak = { attacker, remaining: effectiveBreaks(s, attacker, opp.shields.length, currentPower(s, attacker, true)), broken: [] };
    s.phase = "breakShield";
    s.decider = s.active;
  }

  private pay(p: PlayerId, payment: FacePayment, cardName: string, mana: number[] | undefined, bad: (m: string) => never): number[] {
    const s = this.state;
    const me = s.players[p];
    const paid = mana ?? planPayment(s, me.mana, payment);
    if (!paid || !validPayment(s, me.mana, payment, paid)) bad(`cannot pay for ${cardName}`);
    for (const m of me.mana) if (paid!.includes(m.iid)) m.tapped = true;
    return paid!;
  }

  // ---------------------------------------------------------------- actions

  /** Apply the deciding player's action. Throws IllegalActionError for anything not allowed now. */
  step(a: Action): void {
    const s = this.state;
    if (this.over) throw new IllegalActionError("game is over");
    const p = s.active;
    const me = s.players[p];
    const opp = s.players[other(p)];
    const bad = (msg: string): never => {
      throw new IllegalActionError(`${msg} (phase ${s.phase}, action ${JSON.stringify(a)})`);
    };
    if (s.phase === "effect") {
      this.decide(a, bad);
      return this.pump();
    }
    s.chain = 0;

    switch (a.type) {
      case "charge": {
        if (s.phase !== "charge") bad("not in charge phase");
        const i = me.hand.indexOf(a.iid);
        if (i < 0) bad("card not in hand");
        me.hand.splice(i, 1);
        const tapped = this.manaEntersTapped(cardOf(s, a.iid), p);
        me.mana.push({ iid: a.iid, tapped });
        me.chargesThisTurn += 1;
        this.emit({ t: "charge", player: p, iid: a.iid, tapped });
        if (me.chargesThisTurn >= s.config.chargesPerTurn || me.hand.length === 0) s.phase = "main";
        return;
      }
      case "skipCharge":
        if (s.phase !== "charge") bad("not in charge phase");
        this.emit({ t: "pass", player: p, phase: "charge" });
        s.phase = "main";
        return;
      case "summon":
      case "cast": {
        if (s.phase !== "main") bad("not in main phase");
        if (!me.hand.includes(a.iid)) bad("card not in hand");
        const card = cardOf(s, a.iid);
        const sf = spellFaceOf(card);
        if (a.type === "summon") {
          if (card.type !== "creature") bad("not a creature");
          if (costLocked(s, p, card.cost)) bad("that cost is locked");
          if (creatureLimitReached(s, p)) bad("creature limit reached");
          if (dreamDuplicate(s, p, card)) bad("same-name ドリーム・クリーチャー already in the battle zone");
          if (mustEvolve(card) && a.on === undefined) bad("evolution creature requires a base");
          if (a.on !== undefined && !evoTargets(s, p, card).includes(a.on)) bad("invalid evolution target");
          if (a.bad && !has(card, "bad")) bad("card lacks B・A・D");
          if (a.shields) {
            const scr = card.abilities.find((x) => x.kind === "shieldCostReduce");
            if (!scr || scr.kind !== "shieldCostReduce" || a.shields > scr.max || a.shields > me.shields.length) bad("invalid shield choice");
          }
          if (a.sacrifices?.length) {
            if (!hasRace(card.races, "ディスペクター")) bad("ササゲール requires ディスペクター");
            if (new Set(a.sacrifices).size !== a.sacrifices.length) bad("duplicate ササゲール sacrifice");
            for (const sid of a.sacrifices) {
              if (!me.battle.some((c) => c.iid === sid) || sasageruValue(s, sid) <= 0) bad("invalid ササゲール sacrifice");
            }
          }
        } else {
          if (!sf) bad("not a spell");
          if (spellsLocked(s, p, sf!)) bad("cannot cast spells");
          if (a.bads && (!sf!.abilities.some((x) => x.kind === "bads") || me.hand.length < 2)) bad("cannot use B・A・D・S");
        }
        const payment =
          a.type === "summon"
            ? effectiveCreaturePayment(s, p, card, { bad: a.bad, sacrifices: a.sacrifices, shields: a.shields })
            : effectiveSpellPayment(s, p, sf!, { bads: a.bads });
        const mana = this.pay(p, payment, a.type === "cast" ? sf!.name : card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        if (a.type === "summon") {
          // Consume matching one-shot cost discounts (e.g. 鬼寄せの術)
          s.costDiscounts = s.costDiscounts.filter((d) => !(d.once && d.player === p && (!d.civs || d.civs.some((c) => payment.civs.includes(c)))));
          // ササゲール: destroy sacrificed elements
          if (a.sacrifices?.length) {
            for (const sid of a.sacrifices) this.destroy(sid);
          }
          const entered = this.enter(p, a.iid, a.on, { summoned: true, fromZone: "hand", paid: mana.length > 0 });
          if (entered) {
            this.emit({ t: "summon", player: p, iid: a.iid, mana, ...(a.on !== undefined ? { on: a.on } : {}) });
            if (a.bad) {
              s.modifiers.push({ iid: a.iid, kind: "destroyAtEndOfTurn", expires: { turn: s.turn, at: "end" } });
            }
            // グレイテスト・ジャオウガ: the chosen shields go to the hand (their S・トリガー cannot be used)
            if (a.shields) for (const sid of me.shields.slice(-a.shields)) this.move(sid, "hand");
          }
        } else {
          s.spellsCastThisTurn[p] += 1;
          me.resolving.push(a.iid);
          this.emit({ t: "cast", player: p, iid: a.iid, mana, free: false });
          if (a.bads) {
            const spellAbil = sf!.abilities.find((x) => x.kind === "spell");
            const baseEffect = spellAbil && spellAbil.kind === "spell" ? spellAbil.effect : [];
            const discardStep: Step = { op: "discard", player: "self", n: 1, random: false };
            const merged = Array.isArray(baseEffect) ? [discardStep, ...baseEffect] : baseEffect;
            s.queue.push({ id: s.nextAbilityId++, controller: p, source: a.iid, spell: true, optional: false, effect: merged });
          } else {
            this.queueSpell(p, a.iid);
          }
        }
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "playCastle": {
        if (s.phase !== "main") bad("not in main phase");
        if (!me.hand.includes(a.iid)) bad("card not in hand");
        const card = cardOf(s, a.iid);
        if (card.type !== "gCastle") bad("not a G城");
        const payment = effectiveCastlePayment(s, p, card);
        const mana = this.pay(p, payment, card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        if (!this.shieldAddBlocked(p)) {
          me.shields.push(a.iid);
          me.faceUpShields.push(a.iid);
          this.emit({ t: "playCastle", player: p, iid: a.iid, mana });
          this.onShieldAdded(p);
          this.queueTriggers(a.iid, "enter");
          this.onCardPlayed(p);
        } else {
          me.graveyard.push(a.iid);
          this.emit({ t: "move", iid: a.iid, to: "graveyard", reason: "effect" });
          this.onGraveAdded(p, a.iid);
        }
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "playElement": {
        if (s.phase !== "main") bad("not in main phase");
        if (!me.hand.includes(a.iid)) bad("card not in hand");
        const card = cardOf(s, a.iid);
        if (card.type !== "field" && card.type !== "tamaseed") bad("not a field or tamaseed");
        const payment = effectiveCastlePayment(s, p, card);
        const mana = this.pay(p, payment, card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        const entered = this.enter(p, a.iid, undefined, { summoned: false, fromZone: "hand" });
        if (entered) this.emit({ t: "playElement", player: p, iid: a.iid, mana });
        this.onCardPlayed(p);
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "summonFromMana": {
        if (s.phase !== "main") bad("not in main phase");
        if (creatureLimitReached(s, p)) bad("creature limit reached");
        const src = me.battle.find((c) => c.iid === a.source);
        const ms = src ? activeCard(s, src.iid).abilities.find((ab) => ab.kind === "manaSummonOnce") : undefined;
        if (!src || !ms || ms.kind !== "manaSummonOnce" || s.manaSummonUsedThisTurn.includes(src.iid)) {
          return bad("cannot summon from mana");
        }
        if (!me.mana.some((m) => m.iid === a.iid)) return bad("card not in mana");
        const card = cardOf(s, a.iid);
        if (card.type !== "creature" || !hasRace(card.races, ms.race)) return bad("card does not match mana summon race");
        if (mustEvolve(card) && a.on === undefined) return bad("evolution creature requires a base");
        if (a.on !== undefined && !evoTargets(s, p, card).includes(a.on)) return bad("invalid evolution target");
        const payment = effectiveCreaturePayment(s, p, card);
        // In DM rules, the creature being summoned from mana may tap itself to pay its own cost/civilization.
        const paid = a.mana ?? planPayment(s, me.mana, payment);
        if (!paid || !validPayment(s, me.mana, payment, paid)) return bad(`cannot pay for ${card.name}`);
        for (const m of me.mana) if (paid.includes(m.iid)) m.tapped = true;
        me.mana = me.mana.filter((m) => m.iid !== a.iid);
        s.manaSummonUsedThisTurn.push(src.iid);
        s.costDiscounts = s.costDiscounts.filter((d) => !(d.once && d.player === p && (!d.civs || d.civs.some((c) => payment.civs.includes(c)))));
        const entered = this.enter(p, a.iid, a.on, { summoned: true, fromZone: "mana", paid: paid.length > 0 });
        if (entered) this.emit({ t: "summon", player: p, iid: a.iid, mana: paid, ...(a.on !== undefined ? { on: a.on } : {}), fromMana: true });
        if (ms.bonusManaFromDeck) {
          for (let i = 0; i < ms.bonusManaFromDeck && !this.over; i++) {
            const top = me.deck[0];
            if (top === undefined) break;
            this.move(top, "mana");
          }
        }
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "pandoraShift": {
        if (s.phase !== "main") bad("not in main phase");
        if (!me.hand.includes(a.iid)) bad("card not in hand");
        const card = cardOf(s, a.iid);
        const payment = pandoraShiftPayment(card);
        if (!payment) return bad("card lacks パンドラ・シフト");
        const mana = this.pay(p, payment, card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        me.hyperspatial.push(a.iid);
        this.emit({ t: "pandoraShift", player: p, iid: a.iid, mana });
        this.queueTriggers(a.iid, "toHyperspatial");
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "abyssRush": {
        if (s.phase !== "main") bad("not in main phase");
        if (creatureLimitReached(s, p)) bad("creature limit reached");
        if (!me.graveyard.includes(a.iid)) bad("card not in graveyard");
        const card = cardOf(s, a.iid);
        if (card.type !== "creature" || !has(card, "abyssRush") || costLocked(s, p, card.cost)) bad("cannot アビスラッシュ");
        const payment = effectiveCreaturePayment(s, p, card);
        const mana = this.pay(p, payment, card.name, a.mana, bad);
        me.graveyard = me.graveyard.filter((x) => x !== a.iid);
        this.onGraveLeft(p);
        const entered = this.enter(p, a.iid, undefined, { summoned: true, fromZone: "graveyard", paid: mana.length > 0 });
        if (entered) {
          this.emit({ t: "summon", player: p, iid: a.iid, mana, abyssRush: true });
          // 「このターン、このクリーチャーはプレイヤーを攻撃でき、このターンの終わりに山札の下に置かれる」
          s.modifiers.push({ iid: a.iid, kind: "speedAttacker", expires: { turn: s.turn, at: "end" } });
          s.modifiers.push({ iid: a.iid, kind: "deckBottomAtEndOfTurn", expires: { turn: s.turn, at: "end" } });
        }
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "summonFromHyperspatial": {
        if (s.phase !== "main") bad("not in main phase");
        if (creatureLimitReached(s, p)) bad("creature limit reached");
        if (!me.hyperspatial.includes(a.iid)) bad("card not in hyperspatial");
        const card = cardOf(s, a.iid);
        if (card.type !== "creature" || !has(card, "summonFromHyperspatial")) bad("cannot summon from hyperspatial");
        if (mustEvolve(card) && a.on === undefined) bad("evolution creature requires a base");
        if (a.on !== undefined && !evoTargets(s, p, card).includes(a.on)) bad("invalid evolution target");
        const payment = effectiveCreaturePayment(s, p, card);
        const mana = this.pay(p, payment, card.name, a.mana, bad);
        me.hyperspatial = me.hyperspatial.filter((x) => x !== a.iid);
        s.costDiscounts = s.costDiscounts.filter((d) => !(d.once && d.player === p && (!d.civs || d.civs.some((c) => payment.civs.includes(c)))));
        const entered = this.enter(p, a.iid, a.on, { summoned: true, fromZone: "graveyard", paid: mana.length > 0 });
        if (entered) this.emit({ t: "summon", player: p, iid: a.iid, mana, ...(a.on !== undefined ? { on: a.on } : {}), fromHyperspatial: true });
        s.continuations.push({ k: "phase", phase: "main", decider: p });
        return this.pump();
      }
      case "endMain":
        if (s.phase !== "main") bad("not in main phase");
        this.emit({ t: "pass", player: p, phase: "main" });
        s.phase = "attack";
        return;
      case "attack": {
        if (s.phase !== "attack") bad("not in attack phase");
        const atk = me.battle.find((c) => c.iid === a.attacker);
        if (!atk || !attackTargets(s, atk).includes(a.target)) bad("this creature cannot attack that");
        atk!.tapped = true;
        s.attackedThisTurn = true;
        s.attacksThisTurn[p] += 1;
        this.emit({ t: "attack", player: p, attacker: a.attacker, target: a.target });
        const balchurisHand = s.attacksThisTurn[p] === 2 && !s.balchurisEnteredThisTurn[p] ? me.hand.filter((iid) => has(cardOf(s, iid), "balchuris")) : [];
        s.pendingAttack = {
          attacker: a.attacker,
          target: a.target,
          handAtDeclare: [s.players[0].hand.slice(), s.players[1].hand.slice()],
          oniEndAtDeclare: isOniEnd(s),
          declareSteps: ["revChange", "invasion", "ddd"],
          ...(balchurisHand.length > 0 ? { balchurisHand } : {}),
        };
        this.queueTriggers(a.attacker, "attack");
        this.queueOwnOtherAttack(p, a.attacker);
        // 相手のクリーチャーが攻撃する時 (蒼斬丸)
        for (const oc of opp.battle) this.queueTriggers(oc.iid, "oppAttack");
        s.continuations.push({ k: "afterAttack" });
        s.continuations.push({ k: "counterStep", player: other(p) });
        s.continuations.push({ k: "counterStep", player: p });
        return this.pump();
      }
      case "invade": {
        if (s.phase !== "invasion" || !s.pendingAttack) return bad("not in 侵略 step");
        const pa = s.pendingAttack;
        if (!invasionCandidates(s, p, pa.attacker).includes(a.iid)) return bad("invalid 侵略");
        const fromZone: Zone = me.hand.includes(a.iid) ? "hand" : me.graveyard.includes(a.iid) ? "graveyard" : "graveyard";
        if (me.hand.includes(a.iid)) me.hand = me.hand.filter((x) => x !== a.iid);
        else if (me.graveyard.includes(a.iid)) {
          me.graveyard = me.graveyard.filter((x) => x !== a.iid);
          this.onGraveLeft(p);
        } else if (me.hyperspatial.includes(a.iid)) me.hyperspatial = me.hyperspatial.filter((x) => x !== a.iid);
        pa.invasionUsed = [...(pa.invasionUsed ?? []), a.iid];
        const entered = this.enter(p, a.iid, pa.attacker, { summoned: false, fromZone });
        if (entered) this.emit({ t: "summon", player: p, iid: a.iid, mana: [], on: pa.attacker, invasion: true });
        // Allow chaining additional invasions during the same attack (e.g. レッドゾーンF → ブラックゾーン)
        if (invasionCandidates(s, p, pa.attacker).length > 0) {
          pa.declareSteps.unshift("invasion");
        }
        return this.pump();
      }
      case "doneInvasion": {
        if (s.phase !== "invasion") return bad("not in 侵略 step");
        return this.pump();
      }
      case "revChange": {
        if (s.phase !== "revChange" || !s.pendingAttack) return bad("not in 革命チェンジ step");
        const pa = s.pendingAttack;
        if (!revChangeCandidates(s, p, pa.attacker).includes(a.iid)) bad("invalid 革命チェンジ");
        const oldAttacker = pa.attacker;
        const atkIdx = me.battle.findIndex((c) => c.iid === oldAttacker);
        if (atkIdx < 0) bad("attacker no longer on board");
        const repl = this.enterReplacement(p, a.iid, { summoned: false, fromZone: "hand" });
        me.hand = me.hand.filter((x) => x !== a.iid);
        if (repl) {
          if (repl === "mana") me.mana.push({ iid: a.iid, tapped: this.manaEntersTapped(cardOf(s, a.iid), p) });
          else {
            me.graveyard.push(a.iid);
            this.onGraveAdded(p);
          }
          this.emit({ t: "move", iid: a.iid, to: repl, reason: "effect" });
          return this.pump();
        }
        const oldCreature = me.battle[atkIdx]!;
        const returnedUnder = oldCreature.under ?? [];
        me.battle.splice(atkIdx, 1);
        s.modifiers = s.modifiers.filter((m) => m.iid !== oldAttacker);
        me.hand.push(oldAttacker, ...returnedUnder);
        // Put the new creature into battle tapped as the new attacker
        const protectedUntilTurn = has(cardOf(s, a.iid), "justDiver") ? s.turn + 2 : undefined;
        const newCreature = { iid: a.iid, tapped: true, enteredTurn: s.turn, ...(protectedUntilTurn ? { protectedUntilTurn } : {}) };
        me.battle.push(newCreature);
        s.creaturesEnteredThisTurn[p] += 1;
        pa.attacker = a.iid;
        s.freePlayThisTurn[p] = true;
        this.emit({ t: "revChange", player: p, from: oldAttacker, to: a.iid });
        this.queueTriggers(a.iid, "enter");
        this.queueTriggers(a.iid, "revChangeEnter");
        this.queueOwnEnter(p, a.iid);
        // Queue opponent's oppEnter triggers (non-summon, from hand)
        const enteredCost = cardOf(s, a.iid).cost;
        const ownerMana = me.mana.length;
        for (const oc of opp.battle) {
          if (isSealed(oc)) continue;
          const ocUnder = oc.under ?? [];
          const ocAbils = [...activeCard(s, oc.iid).abilities, ...ocUnder.flatMap((u) => hyperSoulAbilities(cardOf(s, u)))];
          for (const ab of ocAbils) {
            if (ab.kind === "triggered" && ab.when === "oppEnter") {
              if (ab.costOverMana && enteredCost <= ownerMana) continue;
              if (ab.oppTurnOnly && s.active !== p) continue;
              if (ab.fromNonHandOnly) continue;
              s.queue.push({
                id: s.nextAbilityId++,
                controller: other(p),
                source: oc.iid,
                spell: false,
                optional: ab.optional,
                effect: ab.effect,
                triggerTarget: a.iid,
              });
            }
          }
        }
        return this.pump();
      }
      case "noRevChange": {
        if (s.phase !== "revChange") bad("not in 革命チェンジ step");
        return this.pump();
      }
      case "redirectBattle": {
        if (s.phase !== "battleRedirect" || !s.pendingBattle) return bad("not in battleRedirect step");
        const pb = s.pendingBattle;
        if (!pb.candidates.includes(a.iid)) return bad("invalid battle redirect");
        s.pendingBattle = null;
        const isDefOwner = s.instances[pb.defender]!.owner === pb.redirectOwner;
        const from = isDefOwner ? pb.defender : pb.attacker;
        const newAttacker = isDefOwner ? pb.attacker : a.iid;
        const newDefender = isDefOwner ? a.iid : pb.defender;
        this.emit({ t: "battleRedirect", player: pb.redirectOwner, from, to: a.iid });
        this.battle(newAttacker, newDefender, pb.attacking, true);
        return this.pump();
      }
      case "noRedirectBattle": {
        if (s.phase !== "battleRedirect" || !s.pendingBattle) return bad("not in battleRedirect step");
        const pb = s.pendingBattle;
        s.pendingBattle = null;
        this.battle(pb.attacker, pb.defender, pb.attacking, true);
        return this.pump();
      }
      case "useDdd": {
        if (s.phase !== "ddd") bad("not in D・D・D step");
        if (!me.hand.includes(a.iid) || !s.pendingAttack?.handAtDeclare[p].includes(a.iid)) bad("card not in hand at attack declaration");
        const card = cardOf(s, a.iid);
        const pay = dddPayment(card);
        if (!pay) bad("card has no D・D・D");
        if (a.on !== undefined && !evoTargets(s, p, card).includes(a.on)) bad("invalid evolution target");
        const mana = this.pay(p, pay!, card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        const entered = this.enter(p, a.iid, a.on, { summoned: true, fromZone: "hand", paid: mana.length > 0 });
        if (entered) this.emit({ t: "summon", player: p, iid: a.iid, mana, ...(a.on !== undefined ? { on: a.on } : {}), ddd: true });
        if (s.pendingAttack) s.pendingAttack.declareSteps.unshift("ddd");
        return this.pump();
      }
      case "doneDdd": {
        if (s.phase !== "ddd") bad("not in D・D・D step");
        return this.pump();
      }
      case "useCounter": {
        if (s.phase !== "counter") bad("not in counter step");
        const dec = s.decider;
        const decPl = s.players[dec];
        const kind = counterKind(s, dec, a.iid);
        if (!kind) bad("cannot use counter spell");
        decPl.hand = decPl.hand.filter((x) => x !== a.iid);
        if (kind === "ninja") {
          // ニンジャ・ストライク: summon for free; to the deck bottom at the end of the turn
          s.pendingAttack!.ninjaUsed = true;
          if (this.enter(dec, a.iid, undefined, { summoned: true, fromZone: "hand" })) {
            this.emit({ t: "summon", player: dec, iid: a.iid, mana: [], ninja: true });
            s.modifiers.push({ iid: a.iid, kind: "deckBottomAtEndOfTurn", expires: { turn: s.turn, at: "end" } });
          }
        } else if (kind === "gyakuten") {
          // 逆転撃: cast for free now, pay at the start of the next own turn
          s.pendingAttack!.gyakutenUsed = true;
          const g = spellFaceOf(cardOf(s, a.iid))!.abilities.find((x) => x.kind === "gyakutenCast");
          if (g && g.kind === "gyakutenCast") s.delayedPayments.push({ player: dec, cost: g.cost, civs: g.civs.slice() });
          decPl.resolving.push(a.iid);
          s.spellsCastThisTurn[dec] += 1;
          this.emit({ t: "cast", player: dec, iid: a.iid, mana: [], free: true, reason: "gyakuten" });
          this.queueSpell(dec, a.iid);
        } else if (cardOf(s, a.iid).type === "tamaseed") {
          // 一王二命三眼槍の封: the tamaseed is put into the battle zone
          if (this.enter(dec, a.iid, undefined, { summoned: false, fromZone: "hand" })) this.emit({ t: "playElement", player: dec, iid: a.iid, mana: [] });
        } else {
          decPl.resolving.push(a.iid);
          s.spellsCastThisTurn[dec] += 1;
          this.emit({ t: "cast", player: dec, iid: a.iid, mana: [], free: true, reason: "oniEnd" });
          this.queueSpell(dec, a.iid);
        }
        s.continuations.push({ k: "counterStep", player: dec });
        return this.pump();
      }
      case "doneCounter": {
        if (s.phase !== "counter") bad("not in counter step");
        return this.pump();
      }
      case "useSBack": {
        if (s.phase !== "sBack") bad("not in S・バック step");
        const pending = s.pendingSBacks[0];
        if (!pending || pending.shield !== a.discard || !sBackCandidates(s, pending.player, pending.shield).includes(a.iid)) {
          return bad("invalid S・バック");
        }
        s.pendingSBacks.shift();
        const dec = pending.player;
        const decPl = s.players[dec];
        // Discard the shield card instead of keeping it in hand
        decPl.hand = decPl.hand.filter((x) => x !== a.discard && x !== a.iid);
        s.pendingTriggers = s.pendingTriggers.filter((x) => x !== a.discard);
        decPl.graveyard.push(a.discard);
        this.emit({ t: "sBack", player: dec, iid: a.iid, discard: a.discard });
        this.onGraveAdded(dec);
        const card = cardOf(s, a.iid);
        if (card.type === "creature") {
          const bases = evoTargets(s, dec, card);
          if (bases.length > 0 && !this.enterReplacement(dec, a.iid, { summoned: true, fromZone: "hand" })) {
            decPl.resolving.push(a.iid);
            s.pendingEvos.push({ player: dec, iid: a.iid, summoned: true, fromZone: "hand", emitSummon: true });
          } else {
            this.enter(dec, a.iid, undefined, { summoned: true, fromZone: "hand" });
          }
        } else if (card.type === "tamaseed") {
          // バクロ法師の封: S・バック puts the tamaseed into the battle zone
          if (this.enter(dec, a.iid, undefined, { summoned: false, fromZone: "hand" })) this.emit({ t: "playElement", player: dec, iid: a.iid, mana: [] });
        } else {
          s.spellsCastThisTurn[dec] += 1;
          decPl.resolving.push(a.iid);
          this.emit({ t: "cast", player: dec, iid: a.iid, mana: [], free: true });
          this.queueSpell(dec, a.iid);
        }
        return this.pump();
      }
      case "noSBack": {
        if (s.phase !== "sBack") bad("not in S・バック step");
        s.pendingSBacks.shift();
        return this.pump();
      }
      case "leaveSave": {
        if (s.phase !== "leaveSave") bad("not in leaveSave step");
        const pending = s.pendingLeaveSaves[0];
        if (!pending || !leaveSaveCandidates(s, pending.player, pending.iid).includes(a.sacrifice)) {
          return bad("invalid leaveSave sacrifice");
        }
        s.pendingLeaveSaves.shift();
        this.emit({ t: "leaveSave", player: pending.player, iid: pending.iid, sacrifice: a.sacrifice });
        this.destroy(a.sacrifice, { fromReplacement: true });
        return this.pump();
      }
      case "noLeaveSave": {
        if (s.phase !== "leaveSave") bad("not in leaveSave step");
        const pending = s.pendingLeaveSaves.shift();
        if (pending && this.locate(pending.iid)?.zone === "battle") {
          this.move(pending.iid, pending.to, pending.reason, { skipLeaveSave: true });
        }
        return this.pump();
      }
      case "pickEvoBase":
      case "noEvoBase": {
        if (s.phase !== "evoBase" || s.pendingEvos.length === 0) return bad("not in evoBase step");
        const pe = s.pendingEvos[0]!;
        const card = cardOf(s, pe.iid);
        const bases = evoTargets(s, pe.player, card);
        if (a.type === "pickEvoBase" && !bases.includes(a.on)) return bad("invalid evolution base");
        if (a.type === "noEvoBase" && mustEvolve(card) && bases.length > 0) return bad("evolution creature requires a base");
        s.pendingEvos.shift();
        s.players[pe.player].resolving = s.players[pe.player].resolving.filter((x) => x !== pe.iid);
        const on = a.type === "pickEvoBase" ? a.on : undefined;
        const entered = this.enter(pe.player, pe.iid, on, { summoned: pe.summoned, tapped: pe.tapped, fromZone: pe.fromZone });
        if (entered) {
          if (pe.emitSummon) this.emit({ t: "summon", player: pe.player, iid: pe.iid, mana: [], ...(on !== undefined ? { on } : {}) });
          else this.emit({ t: "move", iid: pe.iid, to: "battle", reason: "effect", ...(on !== undefined ? { on } : {}) });
        }
        if (pe.triggerBonus) {
          s.queue.push({ id: s.nextAbilityId++, controller: pe.player, source: pe.iid, spell: false, optional: false, effect: pe.triggerBonus });
        }
        return this.pump();
      }
      case "fieldUnder":
      case "noFieldUnder": {
        if (s.phase !== "fieldUnder" || s.pendingFieldUnder.length === 0) return bad("not in fieldUnder step");
        const pf = s.pendingFieldUnder[0]!;
        if (a.type === "fieldUnder") {
          const target = s.players[pf.player].battle.find((c) => c.iid === a.field);
          if (!target || !pf.fields.includes(a.field)) return bad("invalid fieldUnder target");
          s.pendingFieldUnder.shift();
          const w = this.locate(pf.spellIid);
          if (w && w.zone === "resolving") {
            this.removeFrom(w, pf.spellIid);
            target.under = [...(target.under ?? []), pf.spellIid];
            this.emit({ t: "fieldUnder", player: pf.player, spell: pf.spellIid, field: a.field });
            if (s.players[pf.player].deck.length > 0) this.draw(pf.player);
          }
        } else {
          s.pendingFieldUnder.shift();
          if (this.locate(pf.spellIid)?.zone === "resolving") {
            const sf = spellFaceOf(cardOf(s, pf.spellIid));
            const isCharger = sf ? sf.abilities.some((x) => x.kind === "charger") : false;
            this.move(pf.spellIid, isCharger ? "mana" : "graveyard");
          }
        }
        this.afterSpellResolved(pf.player, pf.spellIid);
        return this.pump();
      }
      case "useMugetsu": {
        if (s.phase !== "mugetsu" || !s.pendingMugetsu) return bad("not in 無月の門 step");
        const pm = s.pendingMugetsu;
        if (!mugetsuCandidates(s, pm.player, pm.trigger, pm.used).includes(a.iid)) return bad("invalid 無月の門");
        const dec = pm.player;
        const decPl = s.players[dec];
        const card = cardOf(s, a.iid);
        const mg = card.abilities.find((ab) => ab.kind === "mugetsu" && ab.trigger === pm.trigger);
        if (!mg || mg.kind !== "mugetsu") return bad("card lacks matching 無月の門");
        const fromZone: Zone = decPl.hand.includes(a.iid) ? "hand" : "graveyard";
        if (fromZone === "hand") decPl.hand = decPl.hand.filter((x) => x !== a.iid);
        else decPl.graveyard = decPl.graveyard.filter((x) => x !== a.iid);
        // Gather `mg.count` 魔導具 cards: prefer graveyard first, then board
        const under: number[] = [];
        const graveMadogu = decPl.graveyard.filter((gid) => {
          const c = cardOf(s, gid);
          return hasRace(c.races, "魔導具") || hasRace(c.spellFace?.races, "魔導具");
        });
        for (const gid of graveMadogu) {
          if (under.length >= mg.count) break;
          decPl.graveyard = decPl.graveyard.filter((x) => x !== gid);
          under.push(gid);
        }
        if (under.length < mg.count) {
          const boardMadogu = decPl.battle.filter((c) => isElementActive(c) && hasRace(activeCard(s, c.iid).races, "魔導具"));
          for (const bc of boardMadogu) {
            if (under.length >= mg.count) break;
            decPl.battle = decPl.battle.filter((x) => x.iid !== bc.iid);
            s.modifiers = s.modifiers.filter((m) => m.iid !== bc.iid);
            under.push(bc.iid, ...(bc.under ?? []));
          }
        }
        pm.used.push(a.iid);
        const entered = this.enter(dec, a.iid, undefined, { summoned: true, fromZone, under });
        if (entered) this.emit({ t: "summon", player: dec, iid: a.iid, mana: [], mugetsu: true });
        else for (const u of under) this.putIntoZone(s.instances[u]!.owner, u, "graveyard");
        s.pendingMugetsu = null;
        if (mugetsuCandidates(s, pm.player, pm.trigger, pm.used).length > 0) {
          s.continuations.push({ k: "mugetsuCheck", player: pm.player, trigger: pm.trigger });
        }
        return this.pump();
      }
      case "doneMugetsu": {
        if (s.phase !== "mugetsu") return bad("not in 無月の門 step");
        s.pendingMugetsu = null;
        return this.pump();
      }
      case "block": {
        if (s.phase !== "block") bad("not in block step");
        const pa = s.pendingAttack!;
        if (!blockersFor(s, s.decider, pa.attacker, pa.target).includes(a.blocker)) bad("that creature cannot block");
        opp.battle.find((c) => c.iid === a.blocker)!.tapped = true;
        s.blocksThisTurn[s.decider] += 1;
        this.emit({ t: "block", player: s.decider, blocker: a.blocker, attacker: pa.attacker });
        this.queueTriggers(a.blocker, "block");
        s.continuations.push({ k: "blockedBattle", blocker: a.blocker });
        return this.pump();
      }
      case "noBlock":
        if (s.phase !== "block") bad("not in block step");
        this.resolveAttack(null);
        return this.pump();
      case "endAttack":
        if (s.phase !== "attack") bad("not in attack phase");
        if (mustStillAttack(s)) bad("a creature that must attack can still attack");
        this.emit({ t: "pass", player: p, phase: "attack" });
        for (const c of me.battle) this.queueTriggers(c.iid, "turnEnd");
        for (const c of opp.battle) this.queueTriggers(c.iid, "oppTurnEnd");
        this.queueOppFreePlaySummon(other(p));
        s.continuations.push({ k: "nextTurn" });
        s.continuations.push({ k: "mugetsuCheck", player: other(p), trigger: "eachTurnEnd" });
        s.continuations.push({ k: "mugetsuCheck", player: p, trigger: "eachTurnEnd" });
        return this.pump();
      case "breakShield": {
        if (s.phase !== "breakShield" || !s.pendingBreak) bad("no shield to break");
        if (!Number.isInteger(a.index) || a.index < 0 || a.index >= opp.shields.length) bad("no such shield");
        // シールド・セイバー: the defender may destroy one instead of this shield
        if (shieldSavers(s, other(p)).length > 0) {
          s.pendingBreak!.saving = a.index;
          s.phase = "save";
          s.decider = other(p);
          return;
        }
        this.breakOne(a.index);
        return this.pump();
      }
      case "save": {
        if (s.phase !== "save" || !shieldSavers(s, s.decider).includes(a.iid)) bad("cannot save with that");
        const pb = s.pendingBreak!;
        pb.saving = undefined;
        pb.remaining -= 1;
        this.emit({ t: "save", player: s.decider, iid: a.iid });
        this.destroy(a.iid, { fromReplacement: true });
        this.afterBreak();
        return this.pump();
      }
      case "noSave": {
        if (s.phase !== "save") bad("no shield to save");
        const index = s.pendingBreak!.saving!;
        s.pendingBreak!.saving = undefined;
        this.breakOne(index);
        return this.pump();
      }
      case "useTrigger": {
        if (s.phase !== "trigger" || !s.pendingTriggers.includes(a.iid)) bad("not a usable S・トリガー / G・ストライク");
        if (!opp.hand.includes(a.iid)) bad("card not in hand");
        const card = cardOf(s, a.iid);
        const sf = spellFaceOf(card);
        const stLocked = shieldTriggerLocked(s, card);
        const defender = other(p);
        const defShields = s.players[defender].shields.length;
        const cSt =
          card.type === "creature" &&
          ((!stLocked && (has(card, "shieldTrigger") || (defShields <= 2 && has(card, "rev2ShieldTrigger")))) ||
            (defShields === 0 && has(card, "rev0FreeSummon")));
        const sSt = !stLocked && sf !== null && sf.abilities.some((x) => x.kind === "shieldTrigger");
        s.pendingTriggers = s.pendingTriggers.filter((x) => x !== a.iid);
        if (!cSt && !sSt) {
          // G・ストライク: the card stays in the hand; choose an attacker's creature that cannot attack this turn
          if (!has(card, "gStrike") && !(sf && sf.abilities.some((x) => x.kind === "gStrike"))) {
            bad("S・トリガー is locked");
          }
          this.emit({ t: "trigger", player: defender, iid: a.iid, kind: "gStrike" });
          s.queue.push({ id: s.nextAbilityId++, controller: defender, source: a.iid, spell: false, optional: false, effect: G_STRIKE });
        } else {
          const castSpell = a.as === "spell" ? sSt : a.as === "creature" ? !cSt && sSt : !cSt && sSt;
          const bonus = this.superBonus(defender, a.iid, castSpell);
          opp.hand = opp.hand.filter((x) => x !== a.iid);
          this.emit({ t: "trigger", player: defender, iid: a.iid });
          if (castSpell) {
            if (spellsLocked(s, defender, sf ?? undefined)) bad("cannot cast spells");
            // S・トリガー spell: cast for free
            s.spellsCastThisTurn[defender] += 1;
            opp.resolving.push(a.iid);
            this.emit({ t: "cast", player: defender, iid: a.iid, mana: [], free: true, reason: "trigger" });
            this.queueSpell(defender, a.iid, bonus);
          } else {
            const bases = evoTargets(s, defender, card);
            if (bases.length > 0 && !this.enterReplacement(defender, a.iid, { summoned: true, fromZone: "hand" })) {
              opp.resolving.push(a.iid);
              s.pendingEvos.push({ player: defender, iid: a.iid, summoned: true, fromZone: "hand", emitSummon: false, triggerBonus: bonus });
            } else {
              this.enter(defender, a.iid, undefined, { summoned: true, fromZone: "hand" });
              if (bonus) s.queue.push({ id: s.nextAbilityId++, controller: defender, source: a.iid, spell: false, optional: false, effect: bonus });
            }
          }
        }
        s.continuations.push({ k: "triggerStep" });
        return this.pump();
      }
      case "doneTriggers":
        if (s.phase !== "trigger") bad("no S・トリガー to resolve");
        this.backToAttack();
        return this.pump();
      default:
        bad("not an action for this phase");
    }
  }

  /** Answers to effect prompts (phase "effect"). */
  private decide(a: Action, bad: (m: string) => never) {
    const s = this.state;
    const pr = s.prompt;
    if (!pr) return bad("nothing to decide");
    const f = s.exec;
    switch (a.type) {
      case "resolve": {
        if (pr.type !== "order" || !pr.options.includes(a.id)) bad("cannot resolve that ability now");
        s.prompt = null;
        this.startAbility(s.queue.find((x) => x.id === a.id)!);
        return;
      }
      case "yes":
      case "no": {
        if (pr.type !== "optional" || !f) bad("no yes/no question now");
        s.prompt = null;
        if (!f!.started) {
          if (a.type === "yes") {
            if (f!.ability.oncePerGame === "finalDeclaration") {
              s.finalDeclarationUsed[f!.ability.controller] = true;
            }
            if (f!.ability.oncePerGame === "mugetsu99") {
              s.mugetsu99Used[f!.ability.controller] = true;
            }
            f!.started = true;
            this.emit({ t: "ability", player: f!.ability.controller, source: f!.ability.source, spell: f!.ability.spell });
          } else this.endExec(true);
          return;
        }
        if (a.type === "yes") f!.answered = true;
        else if (f!.steps?.[f!.pc]?.abortOnDecline) {
          this.endExec();
        } else {
          f!.pc += 1;
          f!.answered = false;
        }
        return;
      }
      case "mode": {
        if (pr.type === "choosePlayer" && f) {
          if (a.index !== 0 && a.index !== 1) bad("invalid player choice");
          const tp = a.index === 0 ? f.ability.controller : other(f.ability.controller);
          const tpl = s.players[tp];
          if (tpl.graveyard.length > 0) {
            tpl.deck.push(...tpl.graveyard);
            tpl.graveyard = [];
            this.rng.shuffle(tpl.deck);
          }
          s.prompt = null;
          f.pc += 1;
          f.answered = false;
          return;
        }
        if (pr.type !== "mode" || !f) bad("no mode to choose now");
        if (!Number.isInteger(a.index) || a.index < 0 || a.index >= pr.options || (!pr.repeat && f!.modes.includes(a.index))) bad("no such mode");
        f!.modes.push(a.index);
        this.emit({ t: "mode", player: f!.ability.controller, source: f!.ability.source, index: a.index });
        s.prompt = null;
        return;
      }
      case "chooseNumber": {
        if (pr.type !== "chooseNumber" || !f || !pr.options.includes(a.n)) bad("invalid number choice");
        const st = f.steps?.[f.pc];
        if (st?.op !== "declareCostDestroyLock") bad("unexpected chooseNumber");
        const ctl = f.ability.controller;
        const opp = other(ctl);
        const n = a.n;
        this.emit({ t: "declareNumber", player: ctl, n });
        for (const c of s.players[opp].battle.slice()) {
          if (this.locate(c.iid)?.zone === "battle" && cardOf(s, c.iid).cost === n && !this.staysByLock(ctl, c.iid)) this.destroy(c.iid);
        }
        s.playerLocks.push({ player: opp, kind: "cannotPlayCost", cost: n, expires: this.expiry(ctl, st.until) });
        this.emit({ t: "lock", player: opp, kind: "cannotPlayCost" });
        s.prompt = null;
        f.pc += 1;
        f.answered = false;
        return;
      }
      case "pick": {
        if (pr.type !== "pick" || !pr.candidates.includes(a.iid) || pr.picked.includes(a.iid) || pr.picked.length >= pr.max || !pickFitsBudget(s, pr, a.iid))
          bad("cannot pick that");
        pr.picked.push(a.iid);
        if (pr.picked.length >= pr.max) this.finishPick(); // nothing more to pick
        return;
      }
      case "donePicking": {
        if (pr.type !== "pick" || (pr.picked.length < pr.min && pr.picked.length < pr.candidates.length)) bad("must pick more");
        this.finishPick();
        return;
      }
      default:
        bad("resolving effects: answer the question first");
    }
  }

  private finishPick() {
    const s = this.state;
    const pr = s.prompt as Extract<NonNullable<typeof s.prompt>, { type: "pick" }>;
    const f = s.exec!;
    const ctl = f.ability.controller;
    f.vars[pr.as] = [...pr.picked];
    const lt = pr.lookTop;
    s.prompt = null;
    if (lt) {
      const pickedSet = new Set(pr.picked);
      if (lt.to === "mekraid") {
        for (const iid of pr.picked) {
          const card = cardOf(s, iid);
          s.players[ctl].deck = s.players[ctl].deck.filter((x) => x !== iid);
          if (deckToGraveyardActive(s)) {
            // カレイコの黒像: neither summoned nor cast; the card goes to the graveyard
            s.players[ctl].graveyard.push(iid);
            this.onGraveAdded(ctl, iid);
            continue;
          }
          const sf = spellFaceOf(card);
          const canCreature = card.type === "creature" && !creatureLimitReached(s, ctl) && !dreamDuplicate(s, ctl, card) && (!mustEvolve(card) || evoTargets(s, ctl, card).length > 0);
          if (canCreature) {
            const bases = evoTargets(s, ctl, card);
            if (bases.length > 0 && !this.enterReplacement(ctl, iid, { summoned: true, fromZone: "deck" })) {
              s.players[ctl].resolving.push(iid);
              s.pendingEvos.push({ player: ctl, iid, summoned: true, fromZone: "deck", emitSummon: true });
            } else {
              const entered = this.enter(ctl, iid, undefined, { summoned: true, fromZone: "deck" });
              if (entered) this.emit({ t: "summon", player: ctl, iid, mana: [] });
            }
          } else if (sf && !spellsLocked(s, ctl, sf)) {
            s.spellsCastThisTurn[ctl] += 1;
            s.players[ctl].resolving.push(iid);
            this.emit({ t: "cast", player: ctl, iid, mana: [], free: true, reason: "mekraid" });
            this.queueSpell(ctl, iid);
          } else {
            s.players[ctl].deck.push(iid);
          }
        }
        for (const iid of lt.looked) if (!pickedSet.has(iid)) this.move(iid, lt.rest);
        this.checkDeckOut(ctl);
      } else {
        for (const iid of pr.picked) this.move(iid, lt.to);
        for (const iid of lt.looked) if (!pickedSet.has(iid)) this.move(iid, lt.rest);
      }
    }
    f.pc += 1;
    f.answered = false;
  }
}

/**
 * Create a fair, determinized clone of `state` from `viewer`'s perspective:
 * shuffles card identities among zones hidden from `viewer` (own deck+face-down shields, opponent deck+face-down shields+hand)
 * while preserving all instance IDs, zone references, face-up shields (G城), and any currently revealed pick candidates.
 */
export function determinizeState(state: GameState, viewer: PlayerId, rng: Rng): GameState {
  const s = cloneState(state);
  const revealed = new Set<number>([...s.players[0].faceUpShields, ...s.players[1].faceUpShields]);
  if (s.prompt?.type === "pick" && s.prompt.reveal && s.prompt.player === viewer) {
    for (const id of s.prompt.candidates) revealed.add(id);
    if (s.prompt.lookTop) for (const id of s.prompt.lookTop.looked) revealed.add(id);
  }
  const shuffleCards = (iids: number[]) => {
    const pool = iids.filter((id) => !revealed.has(id));
    if (pool.length <= 1) return;
    const cards = pool.map((iid) => s.instances[iid]!.card);
    rng.shuffle(cards);
    for (let i = 0; i < pool.length; i++) s.instances[pool[i]!]!.card = cards[i]!;
  };
  const me = s.players[viewer];
  shuffleCards([...me.deck, ...me.shields]);
  const opp = s.players[other(viewer)];
  shuffleCards([...opp.deck, ...opp.shields, ...opp.hand]);
  return s;
}
