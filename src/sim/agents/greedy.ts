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
import {
  findCardRule,
  hasActiveLockOnBoard,
  hasCardRole,
  hasOpponentCheatMeta,
  opponentShowsCheatThreat,
  opponentShowsCounterThreat,
  type DeckPlan,
} from "../plan.js";
import type { PlayerView, SeenCard, SeenCreature } from "../view.js";
import { chooseBreak, type Agent } from "./agent.js";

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
  /** optional deck-level strategic plan ("大局観") */
  plan?: DeckPlan;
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

/** Does the effect need cards in a zone that currently has no matching candidates? Then using it is a waste. */
function pointless(view: PlayerView, e: Effect): boolean {
  const steps = Array.isArray(e) ? e : e.modes.flat();
  const needsOpp =
    steps.length > 0 &&
    steps.every((st) => st.op !== "select" || (st.from.owner === "opponent" && st.from.zone === "battle")) &&
    steps.some((st) => st.op === "select");
  if (needsOpp && view.opponent.battle.length === 0) return true;
  // Reanimate / graveyard recovery mode when no matching card exists in own graveyard
  const graveSel = steps.find((st) => st.op === "select" && st.from.owner === "self" && st.from.zone === "graveyard");
  if (graveSel && graveSel.op === "select" && steps.every((st) => st.op === "select" || st.op === "toBattle" || st.op === "toHand")) {
    const f = graveSel.from.filter ?? {};
    const hasMatch = view.self.graveyard.some((g) => {
      if (f.type && g.card.type !== f.type) return false;
      if (f.maxCost !== undefined && g.card.cost > f.maxCost) return false;
      if (f.civs && !g.card.civs.some((c) => f.civs!.includes(c))) return false;
      return true;
    });
    if (!hasMatch) return true;
  }
  return false;
}

const civsIn = (cards: SimCard[]) => new Set(cards.flatMap((c) => c.civs));
const atk = (c: SimCard) => battlePower(c, true);
const def = (c: SimCard) => battlePower(c, false);

/** Count how many copies of a card with the same name are currently in hand. */
function handCopies(view: PlayerView, name: string): number {
  let n = 0;
  for (const h of view.hand) if (h.card.name === name) n++;
  return n;
}

/** Whether a card should be protected from routine mana charging under `plan`. */
function isProtectedKeep(view: PlayerView, card: SimCard, plan?: DeckPlan): boolean {
  const rule = findCardRule(plan, card);
  if (!rule) return false;
  if (rule.roles.includes("lock_finisher") && opponentShowsCounterThreat(view)) {
    return handCopies(view, card.name) <= 1;
  }
  if (!rule.roles.includes("key_keep") && !rule.roles.includes("counter_hold")) return false;
  const keep = rule.keepInHand ?? 1;
  return handCopies(view, card.name) <= keep;
}

/** counter_hold: keep this card in hand for its free use on the opponent's turn rather than playing it now. */
function shouldHoldCounter(view: PlayerView, card: SimCard, plan?: DeckPlan): boolean {
  const rule = findCardRule(plan, card);
  if (!rule || !rule.roles.includes("counter_hold")) return false;
  if (rule.holdOnlyVsFreePlay && !opponentShowsCheatThreat(view)) return false;
  return handCopies(view, card.name) <= (rule.keepInHand ?? 1);
}

/** The strongest 革命チェンジ card in hand that `attacker` could change into (by power), or null. */
function revChangeFor(view: PlayerView, attacker: SimCard): SimCard | null {
  let best: SimCard | null = null;
  for (const h of view.hand) {
    const rc = h.card.abilities.find((a) => a.kind === "revChange");
    if (!rc || rc.kind !== "revChange") continue;
    if (rc.minCost !== undefined && attacker.cost < rc.minCost) continue;
    if (rc.race && !(attacker.races ?? []).some((r) => r.includes(rc.race!))) continue;
    if (rc.civs && !rc.civs.some((c) => attacker.civs.includes(c))) continue;
    if (rc.minPower !== undefined && attacker.power < rc.minPower) continue;
    if (!best || h.card.power > best.power) best = h.card;
  }
  return best;
}

/** ファイナル革命 (オーパーツ銃): how many opponent elements one declared cost would destroy at best. */
function finalRevolutionHits(view: PlayerView, card: SimCard): number {
  const fr = card.abilities.some(
    (a) => a.kind === "triggered" && a.when === "revChangeEnter" && Array.isArray(a.effect) && a.effect.some((st) => st.op === "declareCostDestroyLock"),
  );
  if (!fr) return 0;
  const counts = new Map<number, number>();
  for (const c of view.opponent.battle) counts.set(c.card.cost, (counts.get(c.card.cost) ?? 0) + 1);
  return Math.max(0, ...counts.values());
}

/** Whether a reactive meta creature should be held in hand rather than played prematurely. */
function shouldHoldReactiveMeta(view: PlayerView, card: SimCard, plan?: DeckPlan): boolean {
  const rule = findCardRule(plan, card);
  if (!rule || !rule.roles.includes("reactive_meta")) return false;
  // If opponent is low on shields or already threatening lethal, commit to board
  if (view.opponent.shieldCount <= 2) return false;
  // S・バック creatures (e.g. ゲドウ大権現) are much stronger held in hand while we still have shields
  const hasSBack = card.abilities.some((a) => a.kind === "sBack");
  if (hasSBack && view.self.shieldCount >= 1 && handCopies(view, card.name) <= 1 && !opponentShowsCheatThreat(view)) {
    return true;
  }
  const minTurn = rule.holdUntilTurn ?? 3;
  if (view.turn < minTurn && !opponentShowsCheatThreat(view)) {
    return true;
  }
  return false;
}

/** Which hand card to put into mana: one whose civ the mana lacks, else the least castable soon / least valuable. */
function chooseCharge(view: PlayerView, candidates: SeenCard[], plan?: DeckPlan): SeenCard {
  const manaCivs = civsIn(view.self.mana.map((m) => m.card));
  const manaSize = view.self.mana.length + 1;
  const wantCivs = plan?.requiredCivs ? new Set(plan.requiredCivs) : null;

  const chargeScore = (sc: SeenCard): number => {
    let score = (sc.card.cost - manaSize) * 2 - cardScore(sc.card) * 0.25;
    // Strongly avoid charging protected key_keep cards (e.g. 百鬼の邪王門) unless no other option
    if (isProtectedKeep(view, sc.card, plan)) {
      score -= 100;
    }
    // Prefer fixing missing required civilizations in early turns
    const addsMissingCiv = sc.card.civs.some((x) => !manaCivs.has(x) && (!wantCivs || wantCivs.has(x)));
    if (addsMissingCiv && view.self.mana.length < 3) {
      score += 30;
    }
    // Avoid charging early setup cards we can play right now on turns 1-2
    const rule = findCardRule(plan, sc.card);
    if (rule?.roles.includes("early") && view.turn <= (rule.preferEarlyUntilTurn ?? 2) && sc.card.cost <= manaSize) {
      score -= 20;
    }
    return score;
  };

  return [...candidates].sort((a, b) => chargeScore(b) - chargeScore(a) || a.iid - b.iid)[0]!;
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
  const plan = p.plan;
  return {
    name: plan ? `greedy(${plan.id})` : "greedy",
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
          const baseTarget = plan?.targetMana ?? p.chargeUntil;
          const handLimit = plan?.chargeIfHandAtLeast ?? p.chargeIfHandAtLeast;
          const targetMana = oppDark >= 2 ? baseTarget + 1 : baseTarget;
          const want = manaLen < targetMana || view.hand.length >= handLimit;
          if (!want) return first("skipCharge")!;
          const cands = view.hand.filter((h) => charges.some((c) => c.iid === h.iid));
          // If every remaining candidate is a protected key card and we already have core mana + colors, skip charging.
          if (plan && manaLen >= Math.max(3, baseTarget - 1) && cands.every((c) => isProtectedKeep(view, c.card, plan))) {
            const manaCivs = civsIn(view.self.mana.map((m) => m.card));
            const civsReady = !plan.requiredCivs || plan.requiredCivs.every((civ) => manaCivs.has(civ));
            if (civsReady) return first("skipCharge")!;
          }
          return { type: "charge", iid: chooseCharge(view, cands, plan).iid };
        }

        case "main": {
          const card = (iid: number) => view.hand.find((h) => h.iid === iid)?.card ?? view.self.mana.find((m) => m.iid === iid)?.card;
          const oppCheatMeta = plan ? hasOpponentCheatMeta(view) : false;
          // Play G城 (e.g. ハッスル・キャッスル) or fields/tamaseeds (e.g. 卍 新世壊 卍, アアルカイトの電影) first
          const castles = legal.filter((a): a is Extract<Action, { type: "playCastle" }> => a.type === "playCastle");
          if (castles.length > 0) return castles[0]!;
          const elements = legal.filter((a): a is Extract<Action, { type: "playElement" }> => a.type === "playElement");
          if (elements.length > 0) {
            return elements.sort((a, b) => (card(b.iid) ? cardScore(card(b.iid)!) : 0) - (card(a.iid) ? cardScore(card(a.iid)!) : 0))[0]!;
          }
          // useful spells first (removal while there are targets), most valuable first
          const casts = legal
            .filter((a): a is Extract<Action, { type: "cast" }> => a.type === "cast")
            .filter((a) => {
              const c = card(a.iid);
              if (!c) return true;
              const e = spellEffect(c);
              if (e && pointless(view, e)) return false;
              // Hold cheat-deployment spells (e.g. キユリのASMラジオ) when opponent has cheat-hate meta on board
              if (oppCheatMeta && hasCardRole(plan, c, "cheat_engine")) return false;
              // Keep free counters (逆転撃) for the opponent's turn
              if (shouldHoldCounter(view, c, plan)) return false;
              return true;
            })
            .sort((a, b) => {
              const ca = card(a.iid);
              const cb = card(b.iid);
              const earlyA = ca && hasCardRole(plan, ca, "early") && view.turn <= (findCardRule(plan, ca)?.preferEarlyUntilTurn ?? 3) ? 1 : 0;
              const earlyB = cb && hasCardRole(plan, cb, "early") && view.turn <= (findCardRule(plan, cb)?.preferEarlyUntilTurn ?? 3) ? 1 : 0;
              return earlyB - earlyA || (cb ? cardScore(cb) : 0) - (ca ? cardScore(ca) : 0);
            });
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
            .filter(
              (a): a is Extract<Action, { type: "summon" | "summonFromMana" | "summonFromHyperspatial" | "abyssRush" }> =>
                a.type === "summon" || a.type === "summonFromMana" || a.type === "summonFromHyperspatial" || a.type === "abyssRush",
            )
            .filter((a) => {
              const c = card(a.iid);
              return c ? selfMill(c) * p.millSafety < view.self.deckCount : true;
            })
            .filter((a) => {
              if (!plan) return true;
              const c = card(a.iid);
              if (!c) return true;
              // Hold reactive meta creatures prematurely when no threat is visible
              if (shouldHoldReactiveMeta(view, c, plan)) return false;
              // Keep free counters (ニンジャ・ストライク / ガイアッシュ) for the opponent's turn
              if (shouldHoldCounter(view, c, plan)) return false;
              // Hold non-summon cheat-engine creatures (e.g. ピザスター) under opponent cheat-hate meta unless board is empty
              if (oppCheatMeta && hasCardRole(plan, c, "cheat_engine") && view.self.battle.length > 0) return false;
              return true;
            });
          if (summons.length === 0) {
            const pShifts = legal.filter((a): a is Extract<Action, { type: "pandoraShift" }> => a.type === "pandoraShift");
            if (pShifts.length > 0) return pShifts[0]!;
            return first("endMain")!;
          }
          // Prioritize early setup cards in early turns, lock_finisher vs counter decks, otherwise highest cost / score / evolution
          const counterThreat = plan ? opponentShowsCounterThreat(view) : false;
          return summons.sort((a, b) => {
            const ca = card(a.iid);
            const cb = card(b.iid);
            const lockA = ca && counterThreat && hasCardRole(plan, ca, "lock_finisher") ? 1 : 0;
            const lockB = cb && counterThreat && hasCardRole(plan, cb, "lock_finisher") ? 1 : 0;
            const earlyA = ca && hasCardRole(plan, ca, "early") && view.turn <= (findCardRule(plan, ca)?.preferEarlyUntilTurn ?? 3) ? 1 : 0;
            const earlyB = cb && hasCardRole(plan, cb, "early") && view.turn <= (findCardRule(plan, cb)?.preferEarlyUntilTurn ?? 3) ? 1 : 0;
            const sacA = a.type === "summon" ? (a.sacrifices?.length ?? 0) + (a.bad ? 1 : 0) : 0;
            const sacB = b.type === "summon" ? (b.sacrifices?.length ?? 0) + (b.bad ? 1 : 0) : 0;
            return (
              lockB - lockA ||
              earlyB - earlyA ||
              (cb?.cost ?? 0) - (ca?.cost ?? 0) ||
              (cb ? cardScore(cb) : 0) - (ca ? cardScore(ca) : 0) ||
              sacA - sacB ||
              Number("on" in b && b.on !== undefined) - Number("on" in a && a.on !== undefined)
            );
          })[0]!;
        }

        case "attack": {
          // A direct attack on a player with no shields who cannot lose achieves nothing (and with an untapping
          // attacker such as CRY-S-MAX ジャオウガ it would never end): leave those out.
          const pointlessFace = view.opponent.shieldCount === 0 && !!view.opponent.cannotLose;
          const attacks = legal.filter((a): a is Extract<Action, { type: "attack" }> => a.type === "attack" && !(pointlessFace && a.target === "player"));
          // 「可能なら毎ターン攻撃する」 may leave no way to end the attack step: then attack with it
          const orAttack = () => first("endAttack") ?? attacks.sort((a, b) => atk(mine(b.attacker)) - atk(mine(a.attacker)))[0]!;
          if (attacks.length === 0) return first("endAttack") ?? legal.find((a) => a.type === "attack")!;
          const mine0 = (iid: number) => view.self.battle.find((c) => c.iid === iid)!.card;
          // 革命チェンジ: judge an attack by the creature it would change into (ジャヴェール／ギャイ → ドギラゴン逆)
          const mine = (iid: number) => {
            const m = mine0(iid);
            const rc = revChangeFor(view, m);
            return rc && atk(rc) > atk(m) ? rc : m;
          };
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
          // Vs counter/鬼エンド decks, hold shield attacks until we have lethal or an active lock piece on board
          if (plan?.holdAttackVsCounter && opponentShowsCounterThreat(view) && !hasActiveLockOnBoard(view)) {
            if (!hasLethal) return orAttack();
          }
          const aggressiveAt = plan?.aggressiveAtShields ?? p.aggressiveAtShields;
          const totalShields = view.self.shieldCount + view.opponent.shieldCount;
          const oniPush =
            plan?.style === "oni_aggro" &&
            (totalShields <= 7 || (view.self.shieldCount === 0 && view.hand.some((h) => h.card.abilities.some((ab) => ab.kind === "oniEndCast"))));
          const racing = hasLethal || view.opponent.shieldCount <= aggressiveAt || oniPush;
          const safeFromCounter = (c: SimCard) => view.opponent.battle.every((t) => has(t.card, "cannotAttack") || atk(t.card) <= def(c));
          const goodFace = face
            .filter((a) => racing || (survivesBlocks(view, mine(a.attacker), "player") && safeFromCounter(mine(a.attacker))))
            .sort((a, b) => breaks(mine(b.attacker), 5) - breaks(mine(a.attacker), 5) || atk(mine(b.attacker)) - atk(mine(a.attacker)));
          if (goodFace.length > 0) return goodFace[0]!;
          return orAttack();
        }

        case "revChange": {
          const rcs = legal.filter((a): a is Extract<Action, { type: "revChange" }> => a.type === "revChange");
          if (rcs.length === 0) return first("noRevChange")!;
          const card = (iid: number) => view.hand.find((h) => h.iid === iid)!.card;
          const atkCard = view.attack?.attacker.card;
          // ファイナル革命 that destroys 2+ opponent elements first, then the most expensive / valuable
          const frBonus = (iid: number) => (finalRevolutionHits(view, card(iid)) >= 2 ? 1 : 0);
          rcs.sort(
            (a, b) => frBonus(b.iid) - frBonus(a.iid) || card(b.iid).cost - card(a.iid).cost || cardScore(card(b.iid)) - cardScore(card(a.iid)),
          );
          const best = rcs[0]!;
          if (!atkCard || card(best.iid).cost >= atkCard.cost || cardScore(card(best.iid)) >= cardScore(atkCard)) return best;
          return first("noRevChange")!;
        }

        case "invasion": {
          const invs = legal.filter((a): a is Extract<Action, { type: "invade" }> => a.type === "invade");
          if (invs.length === 0) return first("doneInvasion")!;
          return invs[0]!;
        }

        case "mugetsu": {
          const mgs = legal.filter((a): a is Extract<Action, { type: "useMugetsu" }> => a.type === "useMugetsu");
          if (mgs.length === 0) return first("doneMugetsu")!;
          return mgs[0]!;
        }

        case "battleRedirect": {
          const reds = legal.filter((a): a is Extract<Action, { type: "redirectBattle" }> => a.type === "redirectBattle");
          if (reds.length === 0) return first("noRedirectBattle")!;
          const card = (iid: number) => view.self.battle.find((c) => c.iid === iid)!.card;
          reds.sort((a, b) => def(card(b.iid)) - def(card(a.iid)));
          return reds[0]!;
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
          const handCardOf = (iid: number) => view.hand.find((h) => h.iid === iid)?.card;
          const gyakutenOf = (iid: number) => {
            const c = handCardOf(iid);
            const ab = (c?.spellFace ?? c)?.abilities.find((x) => x.kind === "gyakutenCast");
            return ab && ab.kind === "gyakutenCast" ? ab : null;
          };
          const counters = legal
            .filter((a): a is Extract<Action, { type: "useCounter" }> => a.type === "useCounter")
            // 逆転撃: only when the cost, with costs already owed, can be paid at the start of the next own turn (all mana untaps then)
            .filter((a) => {
              const g = gyakutenOf(a.iid);
              if (!g) return true;
              const mana = view.self.mana;
              const owed = view.self.delayedPayments ?? [];
              const total = g.cost + owed.reduce((t, d) => t + d.cost, 0);
              // each payment needs its own card of each civilization
              const need = new Map<string, number>();
              for (const civ of [...g.civs, ...owed.flatMap((d) => d.civs)]) need.set(civ, (need.get(civ) ?? 0) + 1);
              return mana.length >= total && [...need].every(([civ, n]) => mana.filter((m) => m.card.civs.includes(civ as never)).length >= n);
            })
            // ニンジャ・ストライク (a free blocker) before 逆転撃
            .sort((a, b) => Number(gyakutenOf(a.iid) !== null) - Number(gyakutenOf(b.iid) !== null));
          if (counters.length === 0 || view.self.deckCount <= 5) return first("doneCounter")!;
          // Always use 鬼エンド counter when defending; when attacking, use aggressively under oni_aggro plan
          const minAttackDeck = plan?.style === "oni_aggro" ? 6 : 9;
          if (!view.myTurn || view.self.deckCount >= minAttackDeck) return counters[0]!;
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

        case "evoBase": {
          const bases = legal.filter((a): a is Extract<Action, { type: "pickEvoBase" }> => a.type === "pickEvoBase");
          if (bases.length === 0) return first("noEvoBase")!;
          const bOf = (iid: number) => view.self.battle.find((c) => c.iid === iid)!;
          // Prefer evolving onto a hyperSoulX base, otherwise the cheapest/tapped creature
          bases.sort(
            (a, b) =>
              Number(has(bOf(b.on).card, "hyperSoulX")) - Number(has(bOf(a.on).card, "hyperSoulX")) ||
              Number(bOf(b.on).tapped) - Number(bOf(a.on).tapped) ||
              cardScore(bOf(a.on).card) - cardScore(bOf(b.on).card),
          );
          return bases[0]!;
        }

        case "fieldUnder": {
          const puts = legal.filter((a): a is Extract<Action, { type: "fieldUnder" }> => a.type === "fieldUnder");
          const noPut = first("noFieldUnder");
          if (puts.length === 0 || (noPut && view.self.deckCount <= p.stopDrawingAtDeck)) return noPut ?? legal[0]!;
          const underOf = (fid: number) => view.self.battle.find((c) => c.iid === fid)?.underCount ?? 0;
          // Prioritize the field with <4 cards under it that is closest to 4 (unlocks 無月の門99 fastest)
          const notFull = puts.filter((a) => underOf(a.field) < 4);
          if (notFull.length > 0) return notFull.sort((a, b) => underOf(b.field) - underOf(a.field))[0]!;
          return puts.sort((a, b) => underOf(a.field) - underOf(b.field))[0]!;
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
              if (pr.what === "drawEqualHand" && view.self.deckCount <= view.hand.length + 3) return first("no")!;
              if (pr.what === "manaEqualMana" && view.self.deckCount <= view.self.mana.length + 3) return first("no")!;
              if (pr.what === "finalDeclaration" && view.self.deckCount <= Math.min(view.hand.length, view.self.mana.length) + 4) return first("no")!;
              return first("yes")!;
            case "mode": {
              // the best remaining useful mode by its score (skip modes that do nothing on current board/graveyard)
              const a = pr.source.card.abilities.find((x) => (x.kind === "spell" || x.kind === "triggered") && !Array.isArray(x.effect));
              const e = a && (a.kind === "spell" || a.kind === "triggered") ? a.effect : null;
              const modes = legal.filter((x): x is Extract<Action, { type: "mode" }> => x.type === "mode");
              if (!e || Array.isArray(e)) return modes[0]!;
              const scoreMode = (idx: number) => {
                const steps = e.modes[idx]!;
                if (pointless(view, steps)) return -100;
                return effectScore(steps);
              };
              return modes.sort((x, y) => scoreMode(y.index) - scoreMode(x.index))[0]!;
            }
            case "chooseNumber": {
              const choices = legal.filter((x): x is Extract<Action, { type: "chooseNumber" }> => x.type === "chooseNumber");
              const counts = new Map<number, number>();
              for (const c of view.opponent.battle) {
                counts.set(c.card.cost, (counts.get(c.card.cost) ?? 0) + 1);
              }
              const bestHit = choices
                .map((a) => ({ a, hits: counts.get(a.n) ?? 0 }))
                .filter((x) => x.hits > 0)
                .sort((x, y) => y.hits - x.hits || y.a.n - x.a.n)[0];
              if (bestHit) return bestHit.a;
              const targetCost = Math.max(2, Math.min(view.opponent.mana.length + 1, 10));
              return choices.find((a) => a.n === targetCost) ?? choices[0]!;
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
          return chooseBreak(legal, view.opponent.faceUpShieldIndexes ?? []);
        default:
          return legal[0]!;
      }
    },
  };
}
