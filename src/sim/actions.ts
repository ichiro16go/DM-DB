import { battlePower, breaks, cannotAttackAny, cannotAttackPlayer, has, type GrantedKeyword } from "./abilities.js";
import { creaturePayment, spellFaceOf, type FacePayment, type SimCard } from "./cards.js";
import { activeCard, cardOf, other, type Creature, type GameState, type ManaSlot, type PlayerId } from "./state.js";

/** Everything a player can decide. `target` "player" = attack the opponent directly. */
export type Action =
  | { type: "charge"; iid: number }
  | { type: "skipCharge" }
  | { type: "summon"; iid: number; mana?: number[]; on?: number }
  | { type: "cast"; iid: number; mana?: number[] }
  | { type: "endMain" }
  | { type: "attack"; attacker: number; target: "player" | number }
  | { type: "endAttack" }
  | { type: "useDdd"; iid: number; mana?: number[]; on?: number }
  | { type: "doneDdd" }
  | { type: "useCounter"; iid: number }
  | { type: "doneCounter" }
  | { type: "block"; blocker: number }
  | { type: "noBlock" }
  | { type: "breakShield"; index: number }
  | { type: "save"; iid: number } // シールド・セイバー: destroy it instead of the shield
  | { type: "noSave" }
  | { type: "useSBack"; iid: number; discard: number }
  | { type: "noSBack" }
  | { type: "leaveSave"; sacrifice: number }
  | { type: "noLeaveSave" }
  | { type: "useTrigger"; iid: number; as?: "creature" | "spell" }
  | { type: "doneTriggers" }
  // while resolving effects (phase "effect")
  | { type: "resolve"; id: number }
  | { type: "yes" }
  | { type: "no" }
  | { type: "mode"; index: number }
  | { type: "pick"; iid: number }
  | { type: "donePicking" };

/**
 * Choose untapped mana to pay for `card`: `cost` cards, with at least one card of each of the
 * card's civilizations. Returns the mana iids, or null if it cannot be paid.
 * Civ requirements are matched with backtracking (a multi-colored mana card covers one civ);
 * the rest is filled with the cards least useful for paying other civs later.
 */
export function planPayment(s: GameState, mana: ManaSlot[], card: FacePayment): number[] | null {
  if (card.cost <= 0) return [];
  const free = mana.filter((m) => !m.tapped).map((m) => ({ iid: m.iid, civs: cardOf(s, m.iid).civs as string[] }));
  if (free.length < card.cost) return null;
  const need = [...new Set(card.civs)];
  const needCount = Math.min(need.length, card.cost);
  const used = new Set<number>();
  // Prefer mana cards with fewer civilizations for requirements (keep flexible ones).
  const byFlex = [...free].sort((a, b) => a.civs.length - b.civs.length);
  const assign = (i: number, matched: number): boolean => {
    if (matched === needCount) return true;
    if (need.length - i < needCount - matched) return false;
    // Try assigning need[i] to an unused mana card
    for (const m of byFlex) {
      if (used.has(m.iid) || !m.civs.includes(need[i]!)) continue;
      used.add(m.iid);
      if (assign(i + 1, matched + 1)) return true;
      used.delete(m.iid);
    }
    // If cost < need.length (cost-reduced multicolor), allow skipping need[i] as long as enough civs remain
    if (needCount < need.length && assign(i + 1, matched)) return true;
    return false;
  };
  if (!assign(0, 0)) return null;
  // Fill the remaining cost: tap the civs we have most of first.
  const civCount = new Map<string, number>();
  for (const m of free) for (const c of m.civs) civCount.set(c, (civCount.get(c) ?? 0) + 1);
  const score = (civs: string[]) => (civs.length === 0 ? Infinity : Math.min(...civs.map((c) => civCount.get(c) ?? 0)));
  const rest = free.filter((m) => !used.has(m.iid)).sort((a, b) => score(b.civs) - score(a.civs) || a.iid - b.iid);
  for (const m of rest) {
    if (used.size >= card.cost) break;
    used.add(m.iid);
  }
  return used.size === card.cost ? [...used] : null;
}

/** Summon payment for `card` by `p` after active cost discounts (minimum cost 1 when discounted). */
export function effectiveCreaturePayment(s: GameState, p: PlayerId, card: SimCard): FacePayment {
  const base = creaturePayment(card);
  let discount = 0;
  for (const d of s.costDiscounts) {
    if (d.player !== p) continue;
    if (d.civs && !d.civs.some((c) => base.civs.includes(c))) continue;
    discount += d.amount;
  }
  if (discount <= 0) return base;
  return { cost: Math.max(1, base.cost - discount), civs: base.civs };
}

export const isOniTime = (s: GameState) => s.players[0].shields.length + s.players[1].shields.length <= 6;
export const isOniEnd = (s: GameState) => s.players[0].shields.length === 0 || s.players[1].shields.length === 0;

/** Effective keyword presence for a battle-zone creature `iid` (including 鬼タイム / 鬼エンド static buffs). */
export function effectiveHas(s: GameState, iid: number, kw: GrantedKeyword): boolean {
  const card = activeCard(s, iid);
  if (kw !== "wBreaker" && has(card, kw)) return true;
  if (kw === "wBreaker" && card.abilities.some((a) => a.kind === "breaker" && (a.shields === "all" || a.shields >= 2))) return true;
  const owner = s.instances[iid]!.owner;
  if (isOniTime(s)) {
    for (const a of card.abilities) {
      if (a.kind === "oniTime" && a.scope === "self" && a.grants?.includes(kw)) return true;
    }
    for (const c of s.players[owner].battle) {
      for (const a of activeCard(s, c.iid).abilities) {
        if (
          a.kind === "oniTime" &&
          a.scope === "ownCivs" &&
          a.grants?.includes(kw) &&
          (!a.civs || card.civs.some((civ) => a.civs!.includes(civ)))
        ) {
          return true;
        }
      }
    }
  }
  if (isOniEnd(s)) {
    for (const a of card.abilities) {
      if (a.kind === "oniEndStatic" && a.grants.includes(kw)) return true;
    }
  }
  return false;
}

/** Effective shield break count for a battle-zone creature `iid` (including 鬼タイム W・ブレイカー). */
export function effectiveBreaks(s: GameState, iid: number, shieldsLeft: number, power?: number): number {
  let n = breaks(activeCard(s, iid), shieldsLeft, power);
  if (effectiveHas(s, iid, "wBreaker")) n = Math.max(n, Math.min(2, shieldsLeft));
  return n;
}

/** True when any creature on either board blocks S・トリガー for `card`'s civilizations (e.g. ギガボルバ). */
export function shieldTriggerLocked(s: GameState, card: SimCard): boolean {
  for (const p of [0, 1] as PlayerId[]) {
    for (const c of s.players[p].battle) {
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind === "lockShieldTrigger" && card.civs.some((civ) => a.civs.includes(civ))) return true;
      }
    }
  }
  return false;
}

/** True when `p` can cast `iid` from hand as a 鬼エンド attack counter (e.g. 百鬼の邪王門). */
export function canUseOniEndCast(s: GameState, p: PlayerId, iid: number): boolean {
  if (!isOniEnd(s)) return false;
  const card = cardOf(s, iid);
  const sf = spellFaceOf(card);
  if (!sf || spellsLocked(s, p, sf.cost)) return false;
  const ab = sf.abilities.find((a) => a.kind === "oniEndCast");
  if (!ab || ab.kind !== "oniEndCast") return false;
  const mana = s.players[p].mana;
  return ab.requiredManaCivs.every((civ) => mana.some((m) => cardOf(s, m.iid).civs.includes(civ)));
}

/** Cards in `p`'s hand that can S・バック by discarding `shieldIid` (deduplicated by card id). */
export function sBackCandidates(s: GameState, p: PlayerId, shieldIid: number): number[] {
  const shieldCivs = cardOf(s, shieldIid).civs;
  const seen = new Set<string>();
  const out: number[] = [];
  for (const iid of s.players[p].hand) {
    if (iid === shieldIid) continue;
    const c = cardOf(s, iid);
    if (seen.has(c.id)) continue;
    const sb = c.abilities.find((a) => a.kind === "sBack");
    if (!sb || sb.kind !== "sBack") continue;
    if (!shieldCivs.some((civ) => sb.civs.includes(civ))) continue;
    if (c.type === "spell" && spellsLocked(s, p, c.cost)) continue;
    seen.add(c.id);
    out.push(iid);
  }
  return out;
}

/** Is `mana` (explicit iids) a valid payment for `card`? */
export function validPayment(s: GameState, slots: ManaSlot[], card: FacePayment, mana: number[]): boolean {
  if (new Set(mana).size !== mana.length || mana.length !== card.cost) return false;
  const chosen = mana.map((iid) => slots.find((m) => m.iid === iid));
  if (chosen.some((m) => !m || m.tapped)) return false;
  return planPayment(s, chosen as ManaSlot[], card) !== null;
}

/** Current battle power: printed power, its abilities, and temporary modifiers (「このターン、+N」). */
export function currentPower(s: GameState, iid: number, attacking: boolean): number {
  const card = activeCard(s, iid);
  let p = battlePower(card, attacking);
  if (isOniTime(s)) {
    for (const a of card.abilities) if (a.kind === "oniTime" && a.scope === "self" && a.power) p += a.power;
  }
  for (const m of s.modifiers) if (m.iid === iid && m.kind === "power") p += m.plus ?? 0;
  return p;
}

const hasMod = (s: GameState, iid: number, kind: "cannotAttack" | "cannotBlock" | "speedAttacker") =>
  s.modifiers.some((m) => m.iid === iid && m.kind === kind);

export function spellsLocked(s: GameState, p: PlayerId, spellCost?: number): boolean {
  if (s.playerLocks.some((l) => l.player === p && l.kind === "cannotCastSpells")) return true;
  const opp = other(p);
  for (const c of s.players[opp].battle) {
    for (const a of activeCard(s, c.iid).abilities) {
      if (a.kind === "lockOppSpells" && (a.maxCost === undefined || spellCost === undefined || spellCost <= a.maxCost)) {
        return true;
      }
    }
  }
  return false;
}

/** Entered the battle zone this turn (summoning sickness; evolution creatures with cards underneath are never sick). */
export const isSick = (s: GameState, c: Creature) => !(c.under && c.under.length > 0) && c.enteredTurn >= s.turn;

/** Eligible evolution bases on `p`'s board for a NEO / G-NEO evolution card. */
export function evoTargets(s: GameState, p: PlayerId, card: { abilities: import("./abilities.js").Ability[] }): number[] {
  const evo = card.abilities.find((a) => a.kind === "neoEvo");
  if (!evo || evo.kind !== "neoEvo") return [];
  return s.players[p].battle
    .filter((c) => cardOf(s, c.iid).civs.some((civ) => evo.civs.includes(civ)))
    .map((c) => c.iid);
}

/** D・D・D payment spec of a card, or null. */
export function dddPayment(card: { abilities: import("./abilities.js").Ability[] }): FacePayment | null {
  const d = card.abilities.find((a) => a.kind === "ddd");
  return d && d.kind === "ddd" ? { cost: d.cost, civs: d.civs } : null;
}

/** ジャストダイバー protection still active (cannot be attacked). */
export const isProtected = (s: GameState, c: Creature) => (c.protectedUntilTurn ?? 0) > s.turn;

/**
 * What `c` (the active player's creature) may attack now:
 *   - untapped, and not sick unless スピードアタッカー (or マッハファイター against creatures)
 *   - the opponent (unless it cannot attack players), or a tapped opponent creature;
 *     マッハファイター on the turn it entered: untapped creatures too
 *   - never a creature protected by ジャストダイバー; nothing at all with 攻撃できない
 */
export function attackTargets(s: GameState, c: Creature): ("player" | number)[] {
  const card = activeCard(s, c.iid);
  const ignoreLock = s.players[s.active].battle.some((b) => has(activeCard(s, b.iid), "ignoreCannotAttack"));
  if (c.tapped || cannotAttackAny(card) || (!ignoreLock && hasMod(s, c.iid, "cannotAttack"))) return [];
  const sick = isSick(s, c);
  const condSa = has(card, "conditionalSa") && s.players[other(s.active)].shields.length === 0;
  const speed = effectiveHas(s, c.iid, "speedAttacker") || condSa || hasMod(s, c.iid, "speedAttacker");
  const mach = has(card, "machFighter") && sick;
  if (sick && !speed && !mach) return [];
  const out: ("player" | number)[] = [];
  if ((!sick || speed) && !cannotAttackPlayer(card)) out.push("player");
  const untappedOk = mach || (has(card, "canAttackUntapped") && !sick);
  for (const t of s.players[other(s.active)].battle) {
    if (isProtected(s, t) || has(activeCard(s, t.iid), "cannotBeAttacked")) continue;
    if (t.tapped || untappedOk) out.push(t.iid);
  }
  return out;
}

/** Creatures of `defender` that may block the attack (blocker: any attack; guardman: attacks on its other creatures). */
export function blockersFor(s: GameState, defender: PlayerId, attacker: number, target: "player" | number): number[] {
  if (has(activeCard(s, attacker), "unblockable")) return [];
  return s.players[defender].battle
    .filter((c) => !c.tapped && c.iid !== target && !hasMod(s, c.iid, "cannotBlock"))
    .filter((c) => effectiveHas(s, c.iid, "blocker") || (target !== "player" && has(activeCard(s, c.iid), "guardman")))
    .map((c) => c.iid);
}

/** 「可能なら毎ターン攻撃する」: one of these can still attack, so the attack step cannot end yet. */
export const mustStillAttack = (s: GameState) => s.players[s.active].battle.some((c) => has(cardOf(s, c.iid), "mustAttack") && attackTargets(s, c).length > 0);

/** シールド・セイバー creatures of `p` (any may be destroyed instead of a shield). */
export const shieldSavers = (s: GameState, p: PlayerId) => s.players[p].battle.filter((c) => has(cardOf(s, c.iid), "shieldSaver")).map((c) => c.iid);

/**
 * Legal actions for the player who decides now (state.decider). Never empty while the game is running (every phase has a
 * way to move on). Identical cards in hand are listed once (same card id → same outcome).
 */
export function legalActions(s: GameState): Action[] {
  const me = s.players[s.active];
  const opp = s.players[other(s.active)];
  const sameCardOnce = (iids: number[]) => {
    const seen = new Set<string>();
    return iids.filter((iid) => {
      const id = cardOf(s, iid).id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };
  switch (s.phase) {
    case "charge":
      return [...sameCardOnce(me.hand).map((iid): Action => ({ type: "charge", iid })), { type: "skipCharge" }];
    case "main": {
      const out: Action[] = [];
      for (const iid of sameCardOnce(me.hand)) {
        const c = cardOf(s, iid);
        if (c.type === "creature" && planPayment(s, me.mana, effectiveCreaturePayment(s, s.active, c)) !== null) {
          out.push({ type: "summon", iid });
          for (const on of evoTargets(s, s.active, c)) out.push({ type: "summon", iid, on });
        }
        const sf = spellFaceOf(c);
        if (sf && !spellsLocked(s, s.active, sf.cost) && planPayment(s, me.mana, sf) !== null) {
          out.push({ type: "cast", iid });
        }
      }
      out.push({ type: "endMain" });
      return out;
    }
    case "attack": {
      const out: Action[] = [];
      for (const c of me.battle) for (const target of attackTargets(s, c)) out.push({ type: "attack", attacker: c.iid, target });
      if (!mustStillAttack(s)) out.push({ type: "endAttack" });
      return out;
    }
    case "ddd": {
      const out: Action[] = [];
      for (const iid of sameCardOnce(me.hand)) {
        const c = cardOf(s, iid);
        const pay = dddPayment(c);
        if (!pay || planPayment(s, me.mana, pay) === null) continue;
        if (c.type === "creature") {
          out.push({ type: "useDdd", iid });
          for (const on of evoTargets(s, s.active, c)) out.push({ type: "useDdd", iid, on });
        }
      }
      out.push({ type: "doneDdd" });
      return out;
    }
    case "counter": {
      const dec = s.players[s.decider];
      const out: Action[] = [];
      for (const iid of sameCardOnce(dec.hand)) {
        if (canUseOniEndCast(s, s.decider, iid)) out.push({ type: "useCounter", iid });
      }
      out.push({ type: "doneCounter" });
      return out;
    }
    case "sBack": {
      const pending = s.pendingSBacks[0];
      if (!pending) return [{ type: "noSBack" }];
      const cands = sBackCandidates(s, pending.player, pending.shield);
      return [...cands.map((iid): Action => ({ type: "useSBack", iid, discard: pending.shield })), { type: "noSBack" }];
    }
    case "leaveSave": {
      const pending = s.pendingLeaveSaves[0];
      if (!pending) return [{ type: "noLeaveSave" }];
      const others = s.players[pending.player].battle.filter((c) => c.iid !== pending.iid).map((c) => c.iid);
      return [...others.map((sacrifice): Action => ({ type: "leaveSave", sacrifice })), { type: "noLeaveSave" }];
    }
    case "block": {
      const pa = s.pendingAttack!;
      return [...blockersFor(s, s.decider, pa.attacker, pa.target).map((blocker): Action => ({ type: "block", blocker })), { type: "noBlock" }];
    }
    case "breakShield":
      return opp.shields.map((_, index): Action => ({ type: "breakShield", index }));
    case "save":
      return [...shieldSavers(s, s.decider).map((iid): Action => ({ type: "save", iid })), { type: "noSave" }];
    case "trigger": {
      const out: Action[] = [];
      for (const iid of s.pendingTriggers) {
        const c = cardOf(s, iid);
        const stLocked = shieldTriggerLocked(s, c);
        if (c.spellFace) {
          const cSt = !stLocked && c.abilities.some((a) => a.kind === "shieldTrigger");
          const sSt = !stLocked && !spellsLocked(s, s.decider, c.spellFace.cost) && c.spellFace.abilities.some((a) => a.kind === "shieldTrigger");
          const hasGs =
            c.abilities.some((a) => a.kind === "gStrike") || c.spellFace.abilities.some((a) => a.kind === "gStrike");
          if (cSt && sSt) {
            out.push({ type: "useTrigger", iid, as: "creature" }, { type: "useTrigger", iid, as: "spell" });
          } else if (sSt) {
            out.push({ type: "useTrigger", iid, as: "spell" });
          } else if (cSt || hasGs) {
            out.push({ type: "useTrigger", iid });
          }
        } else {
          const hasSt = !stLocked && c.abilities.some((a) => a.kind === "shieldTrigger") && (c.type !== "spell" || !spellsLocked(s, s.decider, c.cost));
          const hasGs = c.abilities.some((a) => a.kind === "gStrike");
          if (hasSt || hasGs) out.push({ type: "useTrigger", iid });
        }
      }
      out.push({ type: "doneTriggers" });
      return out;
    }
    case "effect": {
      const pr = s.prompt!;
      switch (pr.type) {
        case "order":
          return pr.options.map((id): Action => ({ type: "resolve", id }));
        case "optional":
          return [{ type: "yes" }, { type: "no" }];
        case "mode":
          return Array.from({ length: pr.options }, (_, index): Action => ({ type: "mode", index }));
        case "pick": {
          const left = pr.candidates.filter((iid) => !pr.picked.includes(iid));
          const out: Action[] = pr.picked.length < pr.max ? left.map((iid): Action => ({ type: "pick", iid })) : [];
          if (pr.picked.length >= pr.min || left.length === 0) out.push({ type: "donePicking" });
          return out;
        }
      }
      break;
    }
    case "over":
      return [];
  }
}

export const sameAction = (a: Action, b: Action) => JSON.stringify(a) === JSON.stringify(b);
