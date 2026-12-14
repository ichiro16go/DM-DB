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
  currentPower,
  dddPayment,
  effectiveBreaks,
  effectiveCreaturePayment,
  effectiveHas,
  evoTargets,
  isOniEnd,
  mustStillAttack,
  planPayment,
  sBackCandidates,
  shieldSavers,
  shieldTriggerLocked,
  spellsLocked,
  validPayment,
  type Action,
} from "./actions.js";
import { spellFaceOf, type Civ, type FacePayment, type SimCard } from "./cards.js";
import { DEFAULT_CONFIG, type SimConfig } from "./config.js";
import { candidates, matchesFilter } from "./effects/select.js";
import type { Condition, Step, Trigger, Until } from "./effects/types.js";
import { Rng } from "./rng.js";
import {
  activeCard,
  cardOf,
  cloneState,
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
  | { t: "summon"; player: PlayerId; iid: number; mana: number[]; on?: number; ddd?: boolean }
  | { t: "cast"; player: PlayerId; iid: number; mana: number[]; free: boolean; reason?: "trigger" | "oniEnd" }
  | { t: "attack"; player: PlayerId; attacker: number; target: "player" | number }
  | { t: "block"; player: PlayerId; blocker: number; attacker: number }
  | { t: "battle"; attacker: number; defender: number; attackerPower: number; defenderPower: number; destroyed: number[]; slain: number[] }
  | { t: "break"; player: PlayerId; iid: number; index: number; shieldsLeft: number }
  | { t: "trigger"; player: PlayerId; iid: number; kind?: "gStrike" }
  | { t: "sBack"; player: PlayerId; iid: number; discard: number }
  | { t: "exLife"; iid: number; shield: number; added: boolean } // added: shield made on entering; else it left instead of the creature
  | { t: "gNeoSave"; iid: number; under: number[]; to: MoveTo } // G-NEO進化: under-cards left instead of the creature
  | { t: "leaveSave"; player: PlayerId; iid: number; sacrifice: number } // アーテル等: sacrifice another creature instead of leaving
  | { t: "save"; player: PlayerId; iid: number } // シールド・セイバー destroyed instead of a shield
  | { t: "ability"; player: PlayerId; source: number; spell: boolean; skipped?: boolean }
  | { t: "move"; iid: number; to: MoveTo; reason: "destroy" | "effect" }
  | { t: "tap"; iid: number; tapped: boolean }
  | { t: "discard"; player: PlayerId; iid: number; random: boolean }
  | { t: "modifier"; iid: number; kind: "power" | "cannotAttack" | "cannotBlock" | "speedAttacker" | "skipUntap"; plus?: number }
  | { t: "hyper"; iid: number }
  | { t: "lock"; player: PlayerId; kind: "cannotCastSpells" }
  | { t: "costDiscount"; player: PlayerId; amount: number; civs?: Civ[] }
  | { t: "pass"; player: PlayerId; phase: "charge" | "main" | "attack" }
  | { t: "end"; winner: PlayerId | null; reason: EndReason };

export class IllegalActionError extends Error {}

/** G・ストライク: 相手のクリーチャーを1体選んでもよい。このターン、そのクリーチャーは攻撃できない。 */
const G_STRIKE: Step[] = [
  { op: "select", as: "g", from: { zone: "battle", owner: "opponent" }, count: 1, upTo: true },
  { op: "cannotAttack", target: "g", until: "endOfTurn" },
];

export interface NewGameOptions {
  decks: [SimCard[], SimCard[]];
  seed: number;
  config?: Partial<SimConfig>;
  /** force who goes first (default: random from the seed) */
  first?: PlayerId;
}

const emptyPlayer = (): PlayerState => ({ deck: [], hand: [], mana: [], battle: [], shields: [], graveyard: [], resolving: [], chargesThisTurn: 0 });

type Where = { player: PlayerId; zone: "deck" | "hand" | "mana" | "battle" | "shields" | "graveyard" | "resolving" };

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
      pendingSBacks: [],
      pendingLeaveSaves: [],
      graveAddedThisTurn: [false, false],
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

  /** Deck-out: a player whose deck is empty loses (checked after anything that shrinks a deck). */
  private checkDeckOut(p: PlayerId) {
    if (this.state.config.deckOutLoses && this.state.players[p].deck.length === 0) this.finish(other(p), "deckOut");
  }

  // ---------------------------------------------------------------- zones

  private locate(iid: number): Where | null {
    for (const p of [0, 1] as PlayerId[]) {
      const pl = this.state.players[p];
      if (pl.battle.some((c) => c.iid === iid)) return { player: p, zone: "battle" };
      if (pl.mana.some((m) => m.iid === iid)) return { player: p, zone: "mana" };
      for (const zone of ["hand", "shields", "graveyard", "deck", "resolving"] as const) if (pl[zone].includes(iid)) return { player: p, zone };
    }
    return null;
  }

  private removeFrom(w: Where, iid: number) {
    const pl = this.state.players[w.player];
    if (w.zone === "battle") {
      pl.battle = pl.battle.filter((c) => c.iid !== iid);
      this.state.modifiers = this.state.modifiers.filter((m) => m.iid !== iid); // leaving the battle zone ends its modifiers
    } else if (w.zone === "mana") pl.mana = pl.mana.filter((m) => m.iid !== iid);
    else pl[w.zone] = pl[w.zone].filter((x) => x !== iid);
  }

  private manaEntersTapped(card: SimCard, owner: PlayerId) {
    if ((this.state.config.multicolorManaTapped && card.civs.length > 1) || has(card, "manaTapped")) return true;
    const opp = other(owner);
    return this.state.players[opp].battle.some((c) =>
      activeCard(this.state, c.iid).abilities.some((a) => a.kind === "oppEntersTapped" && a.mana),
    );
  }

  /** Trigger 「各ターンはじめて、カードがどこからでも相手の墓地に置かれた時」 when a card enters `owner`'s graveyard. */
  private onGraveAdded(owner: PlayerId) {
    const s = this.state;
    if (s.graveAddedThisTurn[owner]) return;
    s.graveAddedThisTurn[owner] = true;
    const opp = other(owner);
    for (const c of s.players[opp].battle) {
      this.queueTriggers(c.iid, "oppGraveAdded");
    }
  }

  /** State-based rule: any battle-zone creature whose current power is <= 0 is destroyed. */
  private checkZeroPower() {
    const s = this.state;
    for (const p of [0, 1] as PlayerId[]) {
      const dead = s.players[p].battle.filter((c) => currentPower(s, c.iid, false) <= 0).map((c) => c.iid);
      for (const iid of dead) this.destroy(iid);
    }
  }

  /** Zラッシュ: whenever any shield leaves, unlock hyper mode on all Zラッシュ creatures until their owner's next turn start. */
  private onShieldLeft() {
    const s = this.state;
    for (const p of [0, 1] as PlayerId[]) {
      const until = s.turn + (s.active === p ? 2 : 1);
      for (const c of s.players[p].battle) {
        if (has(cardOf(s, c.iid), "zRush") && (c.hyperUntilTurn ?? 0) < until) {
          c.hyperUntilTurn = until;
          this.emit({ t: "hyper", iid: c.iid });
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
    return s.players[opp].battle.some((c) =>
      cardOf(s, c.iid).abilities.some((a) => a.kind === "noOppShieldAdd" && (a.turn === "any" || s.active === owner)),
    );
  }

  /**
   * Check whether an opponent's replacement effect (キャディ・ビートル / 単騎連射 マグナム / PP-「P」)
   * replaces `owner` putting creature `iid` into the battle zone.
   */
  private enterReplacement(owner: PlayerId, iid: number): "mana" | "graveyard" | null {
    const s = this.state;
    const opp = other(owner);
    const cost = cardOf(s, iid).cost;
    const ownerMana = s.players[owner].mana.length;
    for (const c of s.players[opp].battle) {
      for (const a of cardOf(s, c.iid).abilities) {
        if (a.kind !== "enterReplace") continue;
        // `a.turn` is relative to `opp` (the controller of the replacement creature)
        if (a.turn === "ownTurn" && s.active !== opp) continue;
        if (a.turn === "oppTurn" && s.active !== owner) continue;
        if (a.costOverMana && cost <= ownerMana) continue;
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
  private enter(owner: PlayerId, iid: number, on?: number, opts?: { summoned?: boolean; tapped?: boolean }): boolean {
    const s = this.state;
    const repl = this.enterReplacement(owner, iid);
    if (repl) {
      const pl = s.players[owner];
      if (repl === "mana") pl.mana.push({ iid, tapped: this.manaEntersTapped(cardOf(s, iid), owner) });
      else {
        pl.graveyard.push(iid);
        this.onGraveAdded(owner);
      }
      this.emit({ t: "move", iid, to: repl, reason: "effect" });
      return false;
    }
    const opp = other(owner);
    const oppBattleTap = s.players[opp].battle.some((c) =>
      activeCard(s, c.iid).abilities.some((a) => a.kind === "oppEntersTapped" && a.battle),
    );
    const enterTapped = !!opts?.tapped || oppBattleTap;
    // ジャストダイバー: protected until the start of its owner's next turn
    const protectedUntilTurn = has(cardOf(s, iid), "justDiver") ? s.turn + (s.active === owner ? 2 : 1) : undefined;
    let creature: GameState["players"][0]["battle"][0];
    if (on !== undefined) {
      const idx = s.players[owner].battle.findIndex((c) => c.iid === on);
      const base = idx >= 0 ? s.players[owner].battle[idx]! : null;
      if (base) {
        const under = [base.iid, ...(base.under ?? [])];
        creature = {
          iid,
          tapped: base.tapped || enterTapped,
          enteredTurn: s.turn,
          under,
          ...(protectedUntilTurn ? { protectedUntilTurn } : {}),
        };
        s.players[owner].battle[idx] = creature;
        if (s.pendingAttack?.attacker === base.iid) s.pendingAttack.attacker = iid;
      } else {
        creature = { iid, tapped: enterTapped, enteredTurn: s.turn, ...(protectedUntilTurn ? { protectedUntilTurn } : {}) };
        s.players[owner].battle.push(creature);
      }
    } else {
      creature = { iid, tapped: enterTapped, enteredTurn: s.turn, ...(protectedUntilTurn ? { protectedUntilTurn } : {}) };
      s.players[owner].battle.push(creature);
    }
    // EXライフ: the top card of the deck becomes a shield linked to this creature (unless shield adding is blocked)
    if (has(cardOf(s, iid), "exLife") && !this.shieldAddBlocked(owner)) {
      const top = s.players[owner].deck.shift();
      if (top !== undefined) {
        s.players[owner].shields.push(top);
        creature.exShield = top;
        this.emit({ t: "exLife", iid, shield: top, added: true });
        this.onShieldAdded(owner);
        this.checkDeckOut(owner);
      }
    }
    this.queueTriggers(iid, "enter");
    // Queue opponent's 「相手のクリーチャーが出た時」 triggers (e.g. ミクセル / コットン / ゲドウ大権現)
    const enteredCost = cardOf(s, iid).cost;
    const ownerMana = s.players[owner].mana.length;
    const summoned = opts?.summoned ?? false;
    for (const oc of s.players[opp].battle) {
      for (const a of activeCard(s, oc.iid).abilities) {
        if (a.kind === "triggered" && a.when === "oppEnter") {
          if (a.costOverMana && enteredCost <= ownerMana) continue;
          if (a.oppTurnOnly && s.active !== owner) continue;
          if (a.nonSummonOnly && summoned) continue;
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
  private move(iid: number, to: MoveTo, reason: "destroy" | "effect" = "effect", opts?: { skipLeaveSave?: boolean; tapped?: boolean }): boolean {
    const s = this.state;
    const w = this.locate(iid);
    if (!w) return false;
    const owner = s.instances[iid]!.owner;
    const card = cardOf(s, iid);
    if (to === "battle" && card.type !== "creature") return false;
    if (to === "shield" && this.shieldAddBlocked(owner)) return false;
    const leavingCard = w.zone === "battle" ? activeCard(s, iid) : card;
    const leavingUnder = w.zone === "battle" ? (s.players[w.player].battle.find((x) => x.iid === iid)?.under ?? []) : [];
    if (w.zone === "battle") {
      const c = s.players[w.player].battle.find((x) => x.iid === iid)!;
      // G-NEO進化: when leaving while cards are underneath, all under-cards leave to `to` instead
      const evo = card.abilities.find((a) => a.kind === "neoEvo");
      if (evo && evo.kind === "neoEvo" && evo.gNeo && c.under && c.under.length > 0) {
        const under = c.under;
        c.under = undefined;
        for (const u of under) this.putIntoZone(s.instances[u]!.owner, u, to);
        this.emit({ t: "gNeoSave", iid, under, to });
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
          this.onGraveAdded(w.player);
          this.onShieldLeft();
          return false;
        }
      }
      // 離れる時、かわりに自分の他のクリーチャーを1体破壊してもよい (アーテル・ゴルギーニ)
      if (
        !opts?.skipLeaveSave &&
        has(leavingCard, "leaveReplaceSacrifice") &&
        currentPower(s, iid, false) > 0 &&
        s.players[w.player].battle.some((x) => x.iid !== iid)
      ) {
        s.pendingLeaveSaves.push({ player: w.player, iid, to, reason });
        return false;
      }
    }
    this.removeFrom(w, iid);
    const pl = s.players[owner];
    switch (to) {
      case "hand":
        pl.hand.push(iid);
        break;
      case "mana":
        pl.mana.push({ iid, tapped: this.manaEntersTapped(card, owner) });
        break;
      case "graveyard":
        pl.graveyard.push(iid);
        this.onGraveAdded(owner);
        break;
      case "deckBottom":
        pl.deck.push(iid);
        break;
      case "shield":
        pl.shields.push(iid);
        this.onShieldAdded(owner);
        break;
      case "battle": {
        const entered = this.enter(owner, iid, undefined, { summoned: false, tapped: opts?.tapped });
        if (!entered) {
          if (w.zone === "deck") this.checkDeckOut(w.player);
          return true;
        }
        break;
      }
    }
    for (const u of leavingUnder) this.putIntoZone(s.instances[u]!.owner, u, to === "battle" ? "graveyard" : to);
    if (w.zone !== "resolving") this.emit({ t: "move", iid, to, reason });
    if (w.zone === "shields") {
      this.onShieldLeft();
      if (to === "hand" && sBackCandidates(s, owner, iid).length > 0) {
        s.pendingSBacks.push({ player: owner, shield: iid });
      }
    }
    if (reason === "destroy" && w.zone === "battle") this.queueTriggers(iid, "destroyed", leavingCard, leavingUnder);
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
        this.onGraveAdded(owner);
        break;
      case "deckBottom":
        pl.deck.push(iid);
        break;
      case "shield":
        if (!this.shieldAddBlocked(owner)) pl.shields.push(iid);
        else {
          pl.graveyard.push(iid);
          this.onGraveAdded(owner);
        }
        break;
      case "battle":
        pl.graveyard.push(iid);
        this.onGraveAdded(owner);
        break;
    }
  }

  private destroy(iid: number) {
    if (this.locate(iid)?.zone !== "battle") return;
    // 「破壊される時、墓地に置くかわりに…」
    const repl = cardOf(this.state, iid).abilities.find((a) => a.kind === "destroyedTo");
    this.move(iid, repl && repl.kind === "destroyedTo" ? repl.zone : "graveyard", "destroy");
  }

  private draw(p: PlayerId) {
    const pl = this.state.players[p];
    const iid = pl.deck.shift();
    if (iid === undefined) return;
    pl.hand.push(iid);
    this.emit({ t: "draw", player: p, iid });
    this.checkDeckOut(p);
  }

  /** Battle: compare battle powers; lower is destroyed, equal destroys both; then スレイヤー. */
  private battle(attacker: number, defender: number, attacking: boolean) {
    const s = this.state;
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

  private checkCondition(cond: Condition, controller: PlayerId): boolean {
    const s = this.state;
    const opp = other(controller);
    switch (cond) {
      case "oppNoTappedCreatures":
        return !s.players[opp].battle.some((c) => c.tapped);
      case "moreShieldsThanOpp":
        return s.players[controller].shields.length > s.players[opp].shields.length;
      case "noAttackThisTurn":
        return !s.attackedThisTurn;
      case "oniEnd":
        return isOniEnd(s);
    }
  }

  private queueTriggers(iid: number, when: Trigger, cardOverride?: SimCard, underOverride?: number[]) {
    const s = this.state;
    const owner = s.instances[iid]!.owner;
    const battleC = s.players[owner].battle.find((c) => c.iid === iid);
    const under = underOverride ?? battleC?.under ?? [];
    const allAbilities = [
      ...(cardOverride ?? activeCard(s, iid)).abilities,
      ...under.flatMap((u) => hyperSoulAbilities(cardOf(s, u))),
    ];
    for (const a of allAbilities)
      if (a.kind === "triggered" && a.when === when) {
        if (a.condition && !this.checkCondition(a.condition, owner)) continue;
        s.queue.push({ id: s.nextAbilityId++, controller: owner, source: iid, spell: false, optional: a.optional, effect: a.effect });
      }
  }

  private queueSpell(controller: PlayerId, iid: number, bonus: Step[] | null = null) {
    const s = this.state;
    const sf = spellFaceOf(cardOf(s, iid));
    const a = sf?.abilities.find((x) => x.kind === "spell");
    const effect = a && a.kind === "spell" ? a.effect : [];
    // スーパーボーナス is part of the same spell: appended to its steps (a modal spell gets it as its own ability)
    const merged = bonus && Array.isArray(effect) ? [...effect, ...bonus] : effect;
    s.queue.push({ id: s.nextAbilityId++, controller, source: iid, spell: true, optional: false, effect: merged });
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
      // Pending leave-replacement choices (e.g. アーテル・ゴルギーニ)
      while (s.pendingLeaveSaves.length > 0) {
        const ls = s.pendingLeaveSaves[0]!;
        if (this.locate(ls.iid)?.zone !== "battle") {
          s.pendingLeaveSaves.shift();
          continue;
        }
        const hasOther = s.players[ls.player].battle.some((c) => c.iid !== ls.iid);
        if (!hasOther || currentPower(s, ls.iid, false) <= 0) {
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
        if (!s.players[sb.player].hand.includes(sb.shield) || sBackCandidates(s, sb.player, sb.shield).length === 0) {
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
      if (s.queue.length > 0) {
        this.startNext();
        continue;
      }
      const c = s.continuations.pop();
      if (!c) return;
      this.runContinuation(c);
      if (s.phase === "ddd" || s.phase === "counter") return;
    }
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
    // a cast spell is put into the graveyard after resolving (チャージャー: into the mana zone)
    if (f.ability.spell) {
      const sf = spellFaceOf(cardOf(s, f.ability.source));
      const isCharger = sf ? sf.abilities.some((x) => x.kind === "charger") : false;
      this.move(f.ability.source, isCharger ? "mana" : "graveyard");
    }
  }

  private runExec() {
    const s = this.state;
    const f = s.exec!;
    const ctl = f.ability.controller;
    if (!f.started) {
      s.prompt = { type: "optional", player: ctl, what: "ability" };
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
          if (candidates(s, st.from, ctl, chooser, f.ability.source, f.vars).length === 0) {
            if (st.abortOnDecline) {
              this.endExec();
              return;
            }
            f.pc += 1;
            f.answered = false;
            continue;
          }
        }
        if (st.op === "toBattle" && st.target === "self" && this.locate(f.ability.source)?.zone !== "graveyard") {
          f.pc += 1;
          f.answered = false;
          continue;
        }
        s.prompt = { type: "optional", player: ctl, what: st.op };
        return;
      }
      const r = this.execStep(f, st);
      if (r === "wait") return;
      if (r === "again") continue;
      f.pc += 1;
      f.answered = false;
      if (s.pendingLeaveSaves.length > 0 || s.pendingSBacks.length > 0) return;
    }
    if (!this.over) this.endExec();
  }

  private refs(f: ExecFrame, ref: string): number[] {
    if (ref === "self") return [f.ability.source];
    return f.vars[ref] ?? [];
  }

  private expiry(controller: PlayerId, until: Until) {
    const s = this.state;
    return until === "endOfTurn" ? { turn: s.turn, at: "end" as const } : { turn: s.turn + (s.active === controller ? 2 : 1), at: "start" as const };
  }

  /** Execute one step. "wait": a player must decide; "again": the step list changed, run the same index. */
  private execStep(f: ExecFrame, st: Step): "done" | "wait" | "again" {
    const s = this.state;
    const ctl = f.ability.controller;
    const src = f.ability.source;
    switch (st.op) {
      case "select": {
        const chooser = st.chooser === "opponent" ? other(ctl) : ctl;
        const cands = candidates(s, st.from, ctl, chooser, src, f.vars);
        if (cands.length === 0) {
          f.vars[st.as] = [];
          return "done";
        }
        const n = st.count === "all" ? cands.length : Math.min(st.count, cands.length);
        if (st.random) {
          const pool = [...cands];
          f.vars[st.as] = Array.from({ length: n }, () => pool.splice(this.rng.int(pool.length), 1)[0]!);
          return "done";
        }
        if (st.count === "all" || (!st.upTo && cands.length <= n)) {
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
      case "destroy":
        for (const iid of this.refs(f, st.target)) this.destroy(iid);
        return "done";
      case "toBattle": {
        for (const iid of this.refs(f, st.target)) {
          if (st.target === "self" && this.locate(iid)?.zone !== "graveyard") continue;
          this.move(iid, "battle", "effect", { tapped: st.tapped });
        }
        return "done";
      }
      case "toHand":
      case "toMana":
      case "toGraveyard":
      case "toDeckBottom":
      case "toShield": {
        const to = (
          {
            toHand: "hand",
            toMana: "mana",
            toGraveyard: "graveyard",
            toDeckBottom: "deckBottom",
            toShield: "shield",
          } as const
        )[st.op];
        for (const iid of this.refs(f, st.target)) this.move(iid, to);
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
      case "mill": {
        const targetP = st.player === "opponent" ? other(ctl) : ctl;
        for (let i = 0; i < st.n && !this.over; i++) {
          const top = s.players[targetP].deck[0];
          if (top === undefined) break;
          this.move(top, "graveyard");
        }
        return "done";
      }
      case "manaFromDeck":
      case "shieldFromDeck": {
        const to = ({ manaFromDeck: "mana", shieldFromDeck: "shield" } as const)[st.op];
        for (let i = 0; i < st.n && !this.over; i++) {
          const top = s.players[ctl].deck[0];
          if (top === undefined) break;
          this.move(top, to);
        }
        return "done";
      }
      case "discard": {
        const p = st.player === "opponent" ? other(ctl) : ctl;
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
          { op: "select", as, from: { zone: "hand", owner: st.player }, count: st.n, chooser: st.player === "opponent" ? "opponent" : "self" },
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
    const pl = s.players[p];
    pl.chargesThisTurn = 0;
    s.attackedThisTurn = false;
    s.graveAddedThisTurn = [false, false];
    this.emit({ t: "turn", turn: s.turn, player: p });
    for (const m of pl.mana) m.tapped = false;
    for (const c of pl.battle) {
      if (!s.modifiers.some((m) => m.iid === c.iid && m.kind === "skipUntap")) c.tapped = false;
    }
    for (const c of pl.battle) this.queueTriggers(c.iid, "turnStart");
    for (const c of s.players[other(p)].battle) this.queueTriggers(c.iid, "oppTurnStart");
    s.continuations.push({ k: "drawStep" });
  }

  private backToAttack() {
    const s = this.state;
    const endedAttacker = s.pendingAttack?.attacker;
    s.pendingAttack = null;
    s.pendingBreak = null;
    s.pendingTriggers = [];
    if (endedAttacker !== undefined && this.locate(endedAttacker)?.zone === "battle") {
      this.queueTriggers(endedAttacker, "attackEnd");
      if (s.queue.length > 0) {
        s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
        return;
      }
    }
    s.phase = "attack";
    s.decider = s.active;
  }

  private runContinuation(c: Continuation) {
    const s = this.state;
    switch (c.k) {
      case "phase":
        if (c.phase === "attack") return this.backToAttack();
        if (c.phase === "breakShield" && !s.pendingBreak) return this.backToAttack();
        if (c.phase === "breakShield" && s.players[other(s.active)].shields.length === 0) return this.afterBreakDone();
        s.phase = c.phase;
        s.decider = c.decider;
        return;
      case "drawStep": {
        const skipDraw = s.config.firstPlayerSkipsFirstDraw && s.turn === 1;
        if (!skipDraw) this.draw(s.active);
        if (this.over) return;
        s.phase = s.players[s.active].hand.length === 0 ? "main" : "charge"; // nothing to charge
        s.decider = s.active;
        return;
      }
      case "dddStep": {
        const me = s.players[s.active];
        const canDdd = me.hand.some((iid) => {
          const pay = dddPayment(cardOf(s, iid));
          return pay !== null && planPayment(s, me.mana, pay) !== null;
        });
        if (!canDdd) return;
        s.phase = "ddd";
        s.decider = s.active;
        return;
      }
      case "counterStep": {
        const dec = s.players[c.player];
        const canCounter = dec.hand.some((iid) => canUseOniEndCast(s, c.player, iid));
        if (!canCounter) return;
        s.phase = "counter";
        s.decider = c.player;
        return;
      }
      case "afterAttack": {
        const pa = s.pendingAttack!;
        const attackerHere = s.players[s.active].battle.some((c) => c.iid === pa.attacker);
        const targetHere = pa.target === "player" || s.players[other(s.active)].battle.some((c) => c.iid === pa.target);
        if (!attackerHere || !targetHere) return this.backToAttack(); // removed by an 「攻撃する時」 ability
        if (blockersFor(s, other(s.active), pa.attacker, pa.target).length > 0) {
          s.phase = "block";
          s.decider = other(s.active);
          return;
        }
        return this.resolveAttack(null);
      }
      case "blockedBattle": {
        const pa = s.pendingAttack!;
        if (this.locate(pa.attacker)?.zone === "battle" && this.locate(c.blocker)?.zone === "battle") this.battle(pa.attacker, c.blocker, true);
        s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
        return;
      }
      case "triggerStep": {
        const defender = other(s.active);
        s.pendingTriggers = s.pendingTriggers.filter((x) => s.players[defender].hand.includes(x));
        if (s.pendingTriggers.length === 0) return this.backToAttack();
        s.phase = "trigger";
        s.decider = defender;
        return;
      }
      case "nextTurn":
        s.modifiers = s.modifiers.filter((m) => !(m.expires.at === "end" && m.expires.turn <= s.turn)); // 「このターン」 ends
        s.playerLocks = s.playerLocks.filter((l) => !(l.expires.at === "end" && l.expires.turn <= s.turn));
        s.costDiscounts = s.costDiscounts.filter((d) => !(d.expires.at === "end" && d.expires.turn <= s.turn));
        return this.beginTurn(other(s.active));
    }
  }

  /** Shields ran out while more breaks were pending (e.g. a シールド・セイバー resolved): finish the break. */
  private afterBreakDone() {
    this.state.pendingBreak!.remaining = 0;
    this.afterBreak();
  }

  /** Break one shield (into its owner's hand). */
  private breakOne(index: number) {
    const s = this.state;
    const oppId = other(s.active);
    const opp = s.players[oppId];
    const [iid] = opp.shields.splice(index, 1);
    opp.hand.push(iid!);
    const pb = s.pendingBreak!;
    pb.broken.push(iid!);
    pb.remaining -= 1;
    this.emit({ t: "break", player: s.active, iid: iid!, index, shieldsLeft: opp.shields.length });
    this.onShieldLeft();
    if (sBackCandidates(s, oppId, iid!).length > 0) {
      s.pendingSBacks.push({ player: oppId, shield: iid! });
    }
    this.afterBreak();
  }

  /** More shields to break, or (all broken) the owner may now use S・トリガー / G・ストライク. */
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
    const opp = s.players[other(s.active)];
    if (blocker !== null || target !== "player") {
      this.battle(attacker, blocker ?? (target as number), true);
      s.continuations.push({ k: "phase", phase: "attack", decider: s.active });
      return;
    }
    if (opp.shields.length === 0) return this.finish(s.active, "directAttack");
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
        if (a.type === "summon" && card.type !== "creature") bad("not a creature");
        if (a.type === "summon" && a.on !== undefined && !evoTargets(s, p, card).includes(a.on)) bad("invalid evolution target");
        if (a.type === "cast" && !sf) bad("not a spell");
        if (a.type === "cast" && spellsLocked(s, p, sf!.cost)) bad("cannot cast spells");
        const payment = a.type === "summon" ? effectiveCreaturePayment(s, p, card) : sf!;
        const mana = this.pay(p, payment, a.type === "cast" ? sf!.name : card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        if (a.type === "summon") {
          // Consume matching one-shot cost discounts (e.g. 鬼寄せの術)
          s.costDiscounts = s.costDiscounts.filter(
            (d) => !(d.once && d.player === p && (!d.civs || d.civs.some((c) => payment.civs.includes(c)))),
          );
          const entered = this.enter(p, a.iid, a.on, { summoned: true });
          if (entered) this.emit({ t: "summon", player: p, iid: a.iid, mana, ...(a.on !== undefined ? { on: a.on } : {}) });
        } else {
          me.resolving.push(a.iid);
          this.emit({ t: "cast", player: p, iid: a.iid, mana, free: false });
          this.queueSpell(p, a.iid);
        }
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
        this.emit({ t: "attack", player: p, attacker: a.attacker, target: a.target });
        s.pendingAttack = { attacker: a.attacker, target: a.target };
        this.queueTriggers(a.attacker, "attack");
        s.continuations.push({ k: "afterAttack" });
        s.continuations.push({ k: "counterStep", player: other(p) });
        s.continuations.push({ k: "counterStep", player: p });
        s.continuations.push({ k: "dddStep" });
        return this.pump();
      }
      case "useDdd": {
        if (s.phase !== "ddd") bad("not in D・D・D step");
        if (!me.hand.includes(a.iid)) bad("card not in hand");
        const card = cardOf(s, a.iid);
        const pay = dddPayment(card);
        if (!pay) bad("card has no D・D・D");
        if (a.on !== undefined && !evoTargets(s, p, card).includes(a.on)) bad("invalid evolution target");
        const mana = this.pay(p, pay!, card.name, a.mana, bad);
        me.hand = me.hand.filter((x) => x !== a.iid);
        const entered = this.enter(p, a.iid, a.on, { summoned: true });
        if (entered) this.emit({ t: "summon", player: p, iid: a.iid, mana, ...(a.on !== undefined ? { on: a.on } : {}), ddd: true });
        s.continuations.push({ k: "dddStep" });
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
        if (!decPl.hand.includes(a.iid) || !canUseOniEndCast(s, dec, a.iid)) bad("cannot use counter spell");
        decPl.hand = decPl.hand.filter((x) => x !== a.iid);
        decPl.resolving.push(a.iid);
        this.emit({ t: "cast", player: dec, iid: a.iid, mana: [], free: true, reason: "oniEnd" });
        this.queueSpell(dec, a.iid);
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
          this.enter(dec, a.iid, undefined, { summoned: true });
        } else {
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
        if (!pending || a.sacrifice === pending.iid || !s.players[pending.player].battle.some((c) => c.iid === a.sacrifice)) {
          return bad("invalid leaveSave sacrifice");
        }
        s.pendingLeaveSaves.shift();
        this.emit({ t: "leaveSave", player: pending.player, iid: pending.iid, sacrifice: a.sacrifice });
        this.destroy(a.sacrifice);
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
      case "block": {
        if (s.phase !== "block") bad("not in block step");
        const pa = s.pendingAttack!;
        if (!blockersFor(s, s.decider, pa.attacker, pa.target).includes(a.blocker)) bad("that creature cannot block");
        opp.battle.find((c) => c.iid === a.blocker)!.tapped = true;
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
        s.continuations.push({ k: "nextTurn" });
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
        this.destroy(a.iid);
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
        const cSt = !stLocked && card.type === "creature" && has(card, "shieldTrigger");
        const sSt = !stLocked && sf !== null && sf.abilities.some((x) => x.kind === "shieldTrigger");
        const defender = other(p);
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
            if (spellsLocked(s, defender, sf?.cost)) bad("cannot cast spells");
            // S・トリガー spell: cast for free
            opp.resolving.push(a.iid);
            this.emit({ t: "cast", player: defender, iid: a.iid, mana: [], free: true, reason: "trigger" });
            this.queueSpell(defender, a.iid, bonus);
          } else {
            this.enter(defender, a.iid, undefined, { summoned: true });
            if (bonus) s.queue.push({ id: s.nextAbilityId++, controller: defender, source: a.iid, spell: false, optional: false, effect: bonus });
          }
        }
        s.continuations.push({ k: "triggerStep" });
        return this.pump();
      }
      case "doneTriggers":
        if (s.phase !== "trigger") bad("no S・トリガー to resolve");
        return this.backToAttack();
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
        if (pr.type !== "mode" || !f) bad("no mode to choose now");
        if (!Number.isInteger(a.index) || a.index < 0 || a.index >= pr.options || (!pr.repeat && f!.modes.includes(a.index))) bad("no such mode");
        f!.modes.push(a.index);
        s.prompt = null;
        return;
      }
      case "pick": {
        if (pr.type !== "pick" || !pr.candidates.includes(a.iid) || pr.picked.includes(a.iid) || pr.picked.length >= pr.max) bad("cannot pick that");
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
    f.vars[pr.as] = [...pr.picked];
    const lt = pr.lookTop;
    s.prompt = null;
    if (lt) {
      const pickedSet = new Set(pr.picked);
      for (const iid of pr.picked) this.move(iid, lt.to);
      for (const iid of lt.looked) if (!pickedSet.has(iid)) this.move(iid, lt.rest);
    }
    f.pc += 1;
    f.answered = false;
  }
}

/**
 * Create a fair, determinized clone of `state` from `viewer`'s perspective:
 * shuffles card identities among zones hidden from `viewer` (own deck+shields, opponent deck+shields+hand)
 * while preserving all instance IDs, zone references, and any currently revealed pick candidates.
 */
export function determinizeState(state: GameState, viewer: PlayerId, rng: Rng): GameState {
  const s = cloneState(state);
  const revealed = new Set<number>();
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
