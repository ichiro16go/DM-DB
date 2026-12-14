/**
 * Rule-based ("定石") agent. Each decision is a short rule list; the thresholds are parameters
 * (GreedyParams) so the play style can be tuned without changing code.
 * Phase 2: reads blockers, breakers, power attackers and slayers; decides blocks and S・トリガー.
 */
import { battlePower, breaks, has } from "../abilities.js";
import type { Action } from "../actions.js";
import { spellFaceOf, type SimCard } from "../cards.js";
import { cardScore, effectScore } from "../deckgen.js";
import type { Effect } from "../effects/types.js";
import type { PlayerView, SeenCard, SeenCreature } from "../view.js";
import type { Agent } from "./agent.js";

export interface GreedyParams {
  /** keep charging every turn until this many mana cards */
  chargeUntil: number;
  /** above chargeUntil, still charge when the hand has at least this many cards */
  chargeIfHandAtLeast: number;
  /** attack into a creature for a trade (both destroyed) only if the target scores at least this much more */
  tradeScoreMargin: number;
  /** attack the player even when the attacker may be blocked or destroyed, if the opponent has at most this many shields */
  aggressiveAtShields: number;
  /** block for a trade (both destroyed) only if the attacker scores at least this much more */
  blockTradeMargin: number;
  /** block an attack on me even if the blocker dies (chump block) when I have at most this many shields and the attacker breaks 2+ */
  chumpBlockAtShields: number;
  /** use S・トリガー creatures when shields are broken */
  useTriggers: boolean;
  /** decline optional card draws when my deck has this many cards or fewer (avoid decking out) */
  stopDrawingAtDeck: number;
  /** シールド・セイバー: always save when I have this many shields or fewer … */
  saveAtShields: number;
  /** … otherwise only with a saver scoring at most this */
  saveIfScoreAtMost: number;
  /** play a card that mills my own deck only if my deck holds more than (milled cards × this) */
  millSafety: number;
}

export const DEFAULT_GREEDY: GreedyParams = {
  chargeUntil: 6,
  chargeIfHandAtLeast: 4,
  tradeScoreMargin: 1,
  aggressiveAtShields: 2,
  blockTradeMargin: 1,
  chumpBlockAtShields: 2,
  useTriggers: true,
  stopDrawingAtDeck: 5,
  saveAtShields: 2,
  saveIfScoreAtMost: 3,
  millSafety: 2,
};

const spellEffect = (c: SimCard): Effect | null => {
  const sf = spellFaceOf(c);
  const a = sf?.abilities.find((x) => x.kind === "spell");
  return a && a.kind === "spell" ? a.effect : null;
};

/** Does the effect need opponent creatures to do anything (removal), and are there none? Then casting is a waste. */
function pointless(view: PlayerView, e: Effect): boolean {
  const steps = Array.isArray(e) ? e : e.modes.flat();
  const needsOpp =
    steps.length > 0 &&
    steps.every((st) => st.op !== "select" || (st.from.owner === "opponent" && st.from.zone === "battle")) &&
    steps.some((st) => st.op === "select");
  return needsOpp && view.opponent.battle.length === 0;
}

const civsIn = (cards: SimCard[]) => new Set(cards.flatMap((c) => c.civs));
const atk = (c: SimCard) => battlePower(c, true);
const def = (c: SimCard) => battlePower(c, false);

/** Which hand card to put into mana: one whose civ the mana lacks, else the least castable soon / least valuable. */
function chooseCharge(view: PlayerView, candidates: SeenCard[]): SeenCard {
  const manaCivs = civsIn(view.self.mana.map((m) => m.card));
  const manaSize = view.self.mana.length + 1;
  const missing = candidates.filter((c) => c.card.civs.some((x) => !manaCivs.has(x)));
  if (missing.length > 0 && view.self.mana.length < 3) return missing.sort((a, b) => b.card.cost - a.card.cost)[0]!;
  return [...candidates].sort((a, b) => b.card.cost - manaSize - (a.card.cost - manaSize) || cardScore(a.card) - cardScore(b.card) || a.iid - b.iid)[0]!;
}

/** Opponent creatures that could block `attacker` (attacking the player, or a creature `target`). */
function blockersAgainst(view: PlayerView, attacker: SimCard, target: "player" | number): SeenCreature[] {
  if (has(attacker, "unblockable")) return [];
  return view.opponent.battle.filter((c) => !c.tapped && c.iid !== target && (has(c.card, "blocker") || (target !== "player" && has(c.card, "guardman"))));
}

/** Would `attacker` survive being blocked by its worst possible blocker? */
const survivesBlocks = (view: PlayerView, attacker: SimCard, target: "player" | number) =>
  blockersAgainst(view, attacker, target).every((b) => atk(attacker) > def(b.card) && !has(b.card, "slayer"));

export function greedyAgent(params: Partial<GreedyParams> = {}): Agent {
  const p = { ...DEFAULT_GREEDY, ...params };
  return {
    name: "greedy",
    choose(view, legal) {
      const first = (t: Action["type"]) => legal.find((a) => a.type === t);
      switch (view.phase) {
        case "charge": {
          const charges = legal.filter((a): a is Extract<Action, { type: "charge" }> => a.type === "charge");
          if (charges.length === 0) return first("skipCharge")!;
          const manaLen = view.self.mana.length;
          // If we only have 1 card in hand and can already cast/summon it this turn, don't charge it away.
          if (view.hand.length === 1) {
            const c = view.hand[0]!.card;
            const minPlayCost = Math.min(c.cost, spellFaceOf(c)?.cost ?? Infinity);
            if (minPlayCost <= manaLen) return first("skipCharge")!;
          }
          // Detect discard pressure from opponent's public zones (Darkness / discard cards).
          const oppDark =
            view.opponent.mana.filter((m) => m.card.civs.includes("闇")).length +
            view.opponent.battle.filter((c) => c.card.civs.includes("闇")).length +
            view.opponent.graveyard.filter((c) => c.card.civs.includes("闇")).length;
          const targetMana = oppDark >= 2 ? p.chargeUntil + 1 : p.chargeUntil;
          const want = manaLen < targetMana || view.hand.length >= p.chargeIfHandAtLeast;
          if (!want) return first("skipCharge")!;
          const cands = view.hand.filter((h) => charges.some((c) => c.iid === h.iid));
          return { type: "charge", iid: chooseCharge(view, cands).iid };
        }

        case "main": {
          const card = (iid: number) => view.hand.find((h) => h.iid === iid)!.card;
          // useful spells first (removal while there are targets), most valuable first
          const casts = legal
            .filter((a): a is Extract<Action, { type: "cast" }> => a.type === "cast")
            .filter((a) => {
              const e = spellEffect(card(a.iid));
              return !e || !pointless(view, e);
            })
            .sort((a, b) => cardScore(card(b.iid)) - cardScore(card(a.iid)));
          if (casts.length > 0) return casts[0]!;
          // never play a card whose own-deck milling could deck me out (「攻撃する時、自分の山札の上から13枚を墓地に置く」)
          const selfMill = (c: SimCard) =>
            c.abilities.reduce(
              (sum, ab) =>
                sum +
                (ab.kind === "triggered" || ab.kind === "spell"
                  ? (Array.isArray(ab.effect) ? ab.effect : ab.effect.modes.flat()).reduce(
                      (t, st) => t + (st.op === "mill" && st.player !== "opponent" ? st.n : 0),
                      0,
                    )
                  : 0),
              0,
            );
          const summons = legal
            .filter((a): a is Extract<Action, { type: "summon" }> => a.type === "summon")
            .filter((a) => selfMill(card(a.iid)) * p.millSafety < view.self.deckCount);
          if (summons.length === 0) return first("endMain")!;
          // the most expensive castable creature (prefer evolving for NEO/G-NEO to skip sickness & gain G-NEO armor)
          return summons.sort(
            (a, b) =>
              card(b.iid).cost - card(a.iid).cost ||
              cardScore(card(b.iid)) - cardScore(card(a.iid)) ||
              Number(b.on !== undefined) - Number(a.on !== undefined),
          )[0]!;
        }

        case "attack": {
          const attacks = legal.filter((a): a is Extract<Action, { type: "attack" }> => a.type === "attack");
          // 「可能なら毎ターン攻撃する」 may leave no way to end the attack step: then attack with it
          const orAttack = () => first("endAttack") ?? attacks.sort((a, b) => atk(mine(b.attacker)) - atk(mine(a.attacker)))[0]!;
          if (attacks.length === 0) return first("endAttack")!;
          const mine = (iid: number) => view.self.battle.find((c) => c.iid === iid)!.card;
          const theirs = (iid: number) => view.opponent.battle.find((c) => c.iid === iid)!.card;
          const face = attacks.filter((a) => a.target === "player");

          // 1. finish the game: shields are gone. Unblockable / unstoppable attackers first.
          if (view.opponent.shieldCount === 0 && face.length > 0)
            return face.sort((a, b) => Number(survivesBlocks(view, mine(b.attacker), "player")) - Number(survivesBlocks(view, mine(a.attacker), "player")))[0]!;

          // 2. destroy a creature we beat (most valuable target first; the cheapest attacker that wins)
          const onCreatures = attacks.filter((a): a is typeof a & { target: number } => a.target !== "player");
          const wins = onCreatures.filter((a) => atk(mine(a.attacker)) > def(theirs(a.target)) && !has(theirs(a.target), "slayer"));
          if (wins.length > 0) {
            wins.sort((a, b) => cardScore(theirs(b.target)) - cardScore(theirs(a.target)) || cardScore(mine(a.attacker)) - cardScore(mine(b.attacker)));
            return wins[0]!;
          }

          // 3. trade into a clearly better creature (equal power, or our slayer)
          const trade = onCreatures.find((a) => {
            const m = mine(a.attacker);
            const t = theirs(a.target);
            const both = atk(m) === def(t) || has(m, "slayer") || has(t, "slayer");
            return both && cardScore(t) - cardScore(m) >= p.tradeScoreMargin;
          });
          if (trade) return trade;

          // 4. break shields: with attackers that survive any block and any counter-attack,
          //    when we have lethal on board this turn, or when opponent is low on shields.
          const oppBlockers = view.opponent.battle.filter((b) => !b.tapped && has(b.card, "blocker")).length;
          const totalFaceBreaks = face.reduce((sum, a) => sum + Math.max(1, breaks(mine(a.attacker), Math.max(1, view.opponent.shieldCount))), 0);
          const hasLethal = totalFaceBreaks - oppBlockers >= view.opponent.shieldCount + 1 && face.length >= oppBlockers + 1;
          const racing = hasLethal || view.opponent.shieldCount <= p.aggressiveAtShields;
          const safeFromCounter = (c: SimCard) => view.opponent.battle.every((t) => has(t.card, "cannotAttack") || atk(t.card) <= def(c));
          const goodFace = face
            .filter((a) => racing || (survivesBlocks(view, mine(a.attacker), "player") && safeFromCounter(mine(a.attacker))))
            .sort((a, b) => breaks(mine(b.attacker), 5) - breaks(mine(a.attacker), 5) || atk(mine(b.attacker)) - atk(mine(a.attacker)));
          if (goodFace.length > 0) return goodFace[0]!;
          return orAttack();
        }

        case "ddd": {
          const ddds = legal.filter((a): a is Extract<Action, { type: "useDdd" }> => a.type === "useDdd");
          if (ddds.length === 0) return first("doneDdd")!;
          const card = (iid: number) => view.hand.find((h) => h.iid === iid)!.card;
          const attackingIid = view.attack?.attacker.iid;
          // Prefer evolving onto the attacking creature (or any evolution base), then highest score
          ddds.sort(
            (a, b) =>
              Number(b.on === attackingIid) - Number(a.on === attackingIid) ||
              Number(b.on !== undefined) - Number(a.on !== undefined) ||
              cardScore(card(b.iid)) - cardScore(card(a.iid)),
          );
          return ddds[0]!;
        }

        case "counter": {
          const counters = legal.filter((a): a is Extract<Action, { type: "useCounter" }> => a.type === "useCounter");
          if (counters.length === 0 || view.self.deckCount <= 5) return first("doneCounter")!;
          // Always use 鬼エンド counter when defending; when attacking, use it if we have enough deck left
          if (!view.myTurn || view.self.deckCount >= 9) return counters[0]!;
          return first("doneCounter")!;
        }

        case "sBack": {
          const sbacks = legal.filter((a): a is Extract<Action, { type: "useSBack" }> => a.type === "useSBack");
          if (sbacks.length === 0) return first("noSBack")!;
          const card = (iid: number) => view.hand.find((h) => h.iid === iid)?.card;
          sbacks.sort((a, b) => (card(b.iid) ? cardScore(card(b.iid)!) : 0) - (card(a.iid) ? cardScore(card(a.iid)!) : 0));
          return sbacks[0]!;
        }

        case "leaveSave": {
          const saves = legal.filter((a): a is Extract<Action, { type: "leaveSave" }> => a.type === "leaveSave");
          if (saves.length === 0) return first("noLeaveSave")!;
          const card = (iid: number) => view.self.battle.find((c) => c.iid === iid)!.card;
          const cheapest = saves.sort((a, b) => cardScore(card(a.sacrifice)) - cardScore(card(b.sacrifice)))[0]!;
          // Sacrifice the cheapest other creature if it is worth less than a typical 5-cost body (score ~9+) or we're at 0 shields
          if (cardScore(card(cheapest.sacrifice)) <= 8 || view.self.shieldCount === 0) return cheapest;
          return first("noLeaveSave")!;
        }

        case "block": {
          const blocks = legal.filter((a): a is Extract<Action, { type: "block" }> => a.type === "block");
          const at = view.attack;
          if (!at || blocks.length === 0) return first("noBlock")!;
          const A = at.attacker.card;
          const B = (iid: number) => view.self.battle.find((c) => c.iid === iid)!.card;
          const cheapest = () => blocks.sort((a, b) => cardScore(B(a.blocker)) - cardScore(B(b.blocker)))[0]!;
          const survivors = blocks.filter((b) => def(B(b.blocker)) > atk(A) && !has(A, "slayer"));
          // a. the attack would win the game: always block (a survivor if possible)
          if (at.target === "player" && view.self.shieldCount === 0) return survivors[0] ?? cheapest();
          // b. our blocker survives: block with the least valuable survivor
          if (survivors.length > 0) return survivors.sort((a, b) => cardScore(B(a.blocker)) - cardScore(B(b.blocker)))[0]!;
          // c. a good trade
          const trade = blocks.find((b) => {
            const both = def(B(b.blocker)) === atk(A) || has(A, "slayer") || has(B(b.blocker), "slayer");
            return both && cardScore(A) - cardScore(B(b.blocker)) >= p.blockTradeMargin;
          });
          if (trade) return trade;
          // d. protect a more valuable creature (ガードマン etc.)
          if (at.target !== "player" && atk(A) >= def(at.target.card)) {
            const saved = cardScore(at.target.card);
            const cheap = cheapest();
            if (cardScore(B(cheap.blocker)) < saved) return cheap;
          }
          // e. chump-block a breaker when shields are low
          if (at.target === "player" && breaks(A, view.self.shieldCount) >= 2 && view.self.shieldCount <= p.chumpBlockAtShields) return cheapest();
          return first("noBlock")!;
        }

        case "save": {
          // シールド・セイバー: give up a cheap creature for a shield when shields are low or it is worth little
          const saves = legal.filter((x): x is Extract<Action, { type: "save" }> => x.type === "save");
          const card = (iid: number) => view.self.battle.find((c) => c.iid === iid)!.card;
          const cheapest = saves.sort((a, b) => cardScore(card(a.iid)) - cardScore(card(b.iid)))[0];
          if (cheapest && (view.self.shieldCount <= p.saveAtShields || cardScore(card(cheapest.iid)) <= p.saveIfScoreAtMost)) return cheapest;
          return first("noSave")!;
        }

        case "trigger":
          return (p.useTriggers && first("useTrigger")) || first("doneTriggers")!;

        case "effect": {
          const pr = view.prompt;
          if (!pr) return legal[0]!;
          switch (pr.type) {
            case "order":
              return legal[0]!;
            case "optional":
              if (pr.what === "draw" && view.self.deckCount <= p.stopDrawingAtDeck) return first("no")!;
              return first("yes")!;
            case "mode": {
              // the best remaining mode by its score
              const a = pr.source.card.abilities.find((x) => (x.kind === "spell" || x.kind === "triggered") && !Array.isArray(x.effect));
              const e = a && (a.kind === "spell" || a.kind === "triggered") ? a.effect : null;
              const modes = legal.filter((x): x is Extract<Action, { type: "mode" }> => x.type === "mode");
              if (!e || Array.isArray(e)) return modes[0]!;
              return modes.sort((x, y) => effectScore(e.modes[y.index]!) - effectScore(e.modes[x.index]!))[0]!;
            }
            case "pick": {
              const picks = legal.filter((x): x is Extract<Action, { type: "pick" }> => x.type === "pick");
              const isBeneficialOwn = (zone: string) =>
                zone === "deck" || zone === "graveyard" || zone === "mana" || (zone === "hand" && !pr.as.startsWith("__discard"));
              const value = (iid: number) => {
                const c = pr.candidates.find((x) => x.iid === iid)!;
                const v = c.card ? cardScore(c.card) : 0;
                if (c.owner === view.me) return isBeneficialOwn(c.zone) ? v : -v;
                return v; // take/strip the opponent's best card
              };
              const best = picks.sort((x, y) => value(y.iid) - value(x.iid))[0];
              const done = first("donePicking");
              if (!best) return done!;
              const bestCand = pr.candidates.find((c) => c.iid === best.iid)!;
              // beyond the minimum, stop only if picking would hurt our own board/hand
              if (done && pr.picked.length >= pr.min && bestCand.owner === view.me && !isBeneficialOwn(bestCand.zone)) return done;
              return best;
            }
          }
          return legal[0]!;
        }

        case "breakShield":
        default:
          return legal[0]!;
      }
    },
  };
}
