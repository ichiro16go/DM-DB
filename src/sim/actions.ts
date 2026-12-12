import { battlePower, cannotAttackAny, cannotAttackPlayer, has } from "./abilities.js";
import type { SimCard } from "./cards.js";
import { cardOf, other, type Creature, type GameState, type ManaSlot, type PlayerId } from "./state.js";

/** Everything a player can decide. `target` "player" = attack the opponent directly. */
export type Action =
  | { type: "charge"; iid: number }
  | { type: "skipCharge" }
  | { type: "summon"; iid: number; mana?: number[] }
  | { type: "cast"; iid: number; mana?: number[] }
  | { type: "endMain" }
  | { type: "attack"; attacker: number; target: "player" | number }
  | { type: "endAttack" }
  | { type: "block"; blocker: number }
  | { type: "noBlock" }
  | { type: "breakShield"; index: number }
  | { type: "save"; iid: number } // シールド・セイバー: destroy it instead of the shield
  | { type: "noSave" }
  | { type: "useTrigger"; iid: number }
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
export function planPayment(s: GameState, mana: ManaSlot[], card: SimCard): number[] | null {
  const free = mana.filter((m) => !m.tapped).map((m) => ({ iid: m.iid, civs: cardOf(s, m.iid).civs as string[] }));
  if (free.length < card.cost) return null;
  const need = [...new Set(card.civs)];
  const used = new Set<number>();
  // Prefer mana cards with fewer civilizations for requirements (keep flexible ones).
  const byFlex = [...free].sort((a, b) => a.civs.length - b.civs.length);
  const assign = (i: number): boolean => {
    if (i === need.length) return true;
    for (const m of byFlex) {
      if (used.has(m.iid) || !m.civs.includes(need[i]!)) continue;
      used.add(m.iid);
      if (assign(i + 1)) return true;
      used.delete(m.iid);
    }
    return false;
  };
  if (need.length > card.cost || !assign(0)) return null;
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

/** Is `mana` (explicit iids) a valid payment for `card`? */
export function validPayment(s: GameState, slots: ManaSlot[], card: SimCard, mana: number[]): boolean {
  if (new Set(mana).size !== mana.length || mana.length !== card.cost) return false;
  const chosen = mana.map((iid) => slots.find((m) => m.iid === iid));
  if (chosen.some((m) => !m || m.tapped)) return false;
  return planPayment(s, chosen as ManaSlot[], card) !== null;
}

/** Current battle power: printed power, its abilities, and temporary modifiers (「このターン、+N」). */
export function currentPower(s: GameState, iid: number, attacking: boolean): number {
  let p = battlePower(cardOf(s, iid), attacking);
  for (const m of s.modifiers) if (m.iid === iid && m.kind === "power") p += m.plus ?? 0;
  return p;
}

const hasMod = (s: GameState, iid: number, kind: "cannotAttack" | "cannotBlock") => s.modifiers.some((m) => m.iid === iid && m.kind === kind);

/** Entered the battle zone this turn (summoning sickness). */
export const isSick = (s: GameState, c: Creature) => c.enteredTurn >= s.turn;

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
  const card = cardOf(s, c.iid);
  if (c.tapped || cannotAttackAny(card) || hasMod(s, c.iid, "cannotAttack")) return [];
  const sick = isSick(s, c);
  const speed = has(card, "speedAttacker");
  const mach = has(card, "machFighter") && sick;
  if (sick && !speed && !mach) return [];
  const out: ("player" | number)[] = [];
  if ((!sick || speed) && !cannotAttackPlayer(card)) out.push("player");
  const untappedOk = mach || (has(card, "canAttackUntapped") && !sick);
  for (const t of s.players[other(s.active)].battle) {
    if (isProtected(s, t) || has(cardOf(s, t.iid), "cannotBeAttacked")) continue;
    if (t.tapped || untappedOk) out.push(t.iid);
  }
  return out;
}

/** Creatures of `defender` that may block the attack (blocker: any attack; guardman: attacks on its other creatures). */
export function blockersFor(s: GameState, defender: PlayerId, attacker: number, target: "player" | number): number[] {
  if (has(cardOf(s, attacker), "unblockable")) return [];
  return s.players[defender].battle
    .filter((c) => !c.tapped && c.iid !== target && !hasMod(s, c.iid, "cannotBlock"))
    .filter((c) => has(cardOf(s, c.iid), "blocker") || (target !== "player" && has(cardOf(s, c.iid), "guardman")))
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
    case "main":
      return [
        ...sameCardOnce(me.hand)
          .filter((iid) => planPayment(s, me.mana, cardOf(s, iid)) !== null)
          .map((iid): Action => (cardOf(s, iid).type === "spell" ? { type: "cast", iid } : { type: "summon", iid })),
        { type: "endMain" },
      ];
    case "attack": {
      const out: Action[] = [];
      for (const c of me.battle) for (const target of attackTargets(s, c)) out.push({ type: "attack", attacker: c.iid, target });
      if (!mustStillAttack(s)) out.push({ type: "endAttack" });
      return out;
    }
    case "block": {
      const pa = s.pendingAttack!;
      return [...blockersFor(s, s.decider, pa.attacker, pa.target).map((blocker): Action => ({ type: "block", blocker })), { type: "noBlock" }];
    }
    case "breakShield":
      return opp.shields.map((_, index): Action => ({ type: "breakShield", index }));
    case "save":
      return [...shieldSavers(s, s.decider).map((iid): Action => ({ type: "save", iid })), { type: "noSave" }];
    case "trigger":
      return [...s.pendingTriggers.map((iid): Action => ({ type: "useTrigger", iid })), { type: "doneTriggers" }];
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
