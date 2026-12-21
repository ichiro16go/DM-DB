/**
 * Which cards a selector matches, from the point of view of the ability's controller.
 * Battle-zone creatures protected by ジャストダイバー cannot be chosen by the opponent of their owner.
 */
import { has } from "../abilities.js";
import { currentPower, isEvolutionCard, isProtected, lacksCards } from "../actions.js";
import { hasRace, spellFaceOf } from "../cards.js";
import { activeCard, isSealed, other, type GameState, type PlayerId } from "../state.js";
import type { Selector, Zone } from "./types.js";

export function zoneCards(s: GameState, p: PlayerId, zone: Zone): number[] {
  const pl = s.players[p];
  switch (zone) {
    case "battle":
      return pl.battle.map((c) => c.iid);
    case "hand":
      return [...pl.hand];
    case "mana":
      return pl.mana.map((m) => m.iid);
    case "graveyard":
      return [...pl.graveyard];
    case "handOrGrave":
      return [...pl.hand, ...pl.graveyard];
    case "handOrMana":
      return [...pl.hand, ...pl.mana.map((m) => m.iid)];
    case "shield":
      return [...pl.shields];
    case "deck":
      return [...pl.deck];
  }
}

function cardCosts(s: GameState, iid: number): number[] {
  const c = s.instances[iid]!.card;
  const sf = spellFaceOf(c);
  return sf && c.type === "creature" ? [c.cost, sf.cost] : [c.cost];
}

export function matchesFilter(
  s: GameState,
  iid: number,
  owner: PlayerId,
  zone: Zone,
  f: NonNullable<Selector["filter"]>,
  chooser: PlayerId,
  source: number,
  vars?: Record<string, number[]>,
  choosing = true,
  isSpellEffect = false,
): boolean {
  const card = s.instances[iid]!.card;
  if (f.notSelf && iid === source) return false;
  if (f.types && !(f.types as string[]).includes(card.type)) return false;
  if (f.evolution && !isEvolutionCard(card)) return false;
  if (f.evolutionOrTamaseed && !isEvolutionCard(card) && card.type !== "tamaseed") return false;
  if (f.costAtMostOwnMana && card.cost > s.players[owner].mana.length) return false;
  if (f.maxCostOfRef !== undefined) {
    const refIids = vars?.[f.maxCostOfRef] ?? [];
    if (refIids.length === 0 || card.cost > Math.max(...refIids.map((r) => s.instances[r]!.card.cost))) return false;
  }
  if (f.type === "spell") {
    const sf = spellFaceOf(card);
    if (!sf) return false;
    if (f.maxCost !== undefined && sf.cost > f.maxCost) return false;
    if (f.minCost !== undefined && sf.cost < f.minCost) return false;
    if (f.civs && !sf.civs.some((c) => f.civs!.includes(c))) return false;
    if (f.race && !hasRace(sf.races, f.race)) return false;
  } else {
    if (f.type && card.type !== f.type) return false;
    if (f.maxCost !== undefined && card.cost > f.maxCost) return false;
    if (f.minCost !== undefined && card.cost < f.minCost) return false;
    if (f.civs && !card.civs.some((c) => f.civs!.includes(c))) return false;
    if (f.race && !hasRace(card.races, f.race)) return false;
  }
  if (f.sameCostAs !== undefined) {
    const refIids = vars?.[f.sameCostAs] ?? [];
    if (refIids.length === 0) return false;
    const allowedCosts = new Set(refIids.flatMap((r) => cardCosts(s, r)));
    if (!cardCosts(s, iid).some((cost) => allowedCosts.has(cost))) return false;
  }
  if (f.costOverOwnerMana && card.cost <= s.players[owner].mana.length) return false;
  if (f.costUnderOwnerMana && card.cost >= s.players[owner].mana.length) return false;
  if (zone === "battle") {
    const c = s.players[owner].battle.find((x) => x.iid === iid);
    const parent = c ? null : s.players[owner].battle.find((x) => x.under?.includes(iid));
    const host = c ?? parent;
    if (!host) return false;
    if (isSealed(host)) return false;
    if (f.enteredThisTurn && host.enteredTurn !== s.turn) return false;
    if (f.tapped !== undefined && host.tapped !== f.tapped) return false;
    const power = c ? currentPower(s, iid, false) : card.power;
    if (f.maxPower !== undefined && power > f.maxPower) return false;
    if (f.minPower !== undefined && power < f.minPower) return false;
    if (choosing && owner !== chooser && isProtected(s, host)) return false; // 相手に選ばれない (選ぶ効果のみ)
    if (choosing && owner !== chooser && lacksCards(activeCard(s, host.iid), host)) return false; // モモキングダムX
    if (
      choosing &&
      owner !== chooser &&
      isSpellEffect &&
      (has(activeCard(s, host.iid), "untargetableByOppSpell") || s.modifiers.some((m) => m.iid === host.iid && m.kind === "untargetableByOppSpell"))
    ) {
      return false;
    }
  } else {
    if (f.maxPower !== undefined && card.power > f.maxPower) return false;
    if (f.minPower !== undefined && card.power < f.minPower) return false;
  }
  return true;
}

export function candidates(
  s: GameState,
  sel: Selector,
  controller: PlayerId,
  chooser: PlayerId,
  source: number,
  vars?: Record<string, number[]>,
  choosing = true,
  isSpellEffect = false,
): number[] {
  const owners: PlayerId[] = sel.owner === "self" ? [controller] : sel.owner === "opponent" ? [other(controller)] : [controller, other(controller)];
  const f = sel.filter ?? {};
  const out: number[] = [];
  for (const p of owners) {
    const pool =
      sel.zone === "battle" && sel.includeUnder
        ? s.players[p].battle.flatMap((c) => [c.iid, ...(c.under ?? [])])
        : zoneCards(s, p, sel.zone);
    for (const iid of pool) {
      if (matchesFilter(s, iid, p, sel.zone, f, chooser, source, vars, choosing, isSpellEffect)) out.push(iid);
    }
  }
  if (choosing && sel.zone === "battle" && out.length > 1) {
    // 対象誘導 (同期の妖精): when opponent chooses a creature, must choose a `mustBeChosen` creature if able (top cards only)
    const forced = out.filter((iid) => {
      const owner = s.instances[iid]!.owner;
      return owner !== chooser && s.players[owner].battle.some((c) => c.iid === iid) && has(activeCard(s, iid), "mustBeChosen");
    });
    if (forced.length > 0) return forced;
  }
  if (f.lowestPower && sel.zone === "battle" && out.length > 0) {
    let minP = Infinity;
    for (const iid of out) {
      const p = currentPower(s, iid, false);
      if (p < minP) minP = p;
    }
    return out.filter((iid) => currentPower(s, iid, false) === minP);
  }
  return out;
}
