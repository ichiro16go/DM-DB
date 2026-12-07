/**
 * Which cards a selector matches, from the point of view of the ability's controller.
 * Battle-zone creatures protected by ジャストダイバー cannot be chosen by the opponent of their owner.
 */
import { currentPower, isProtected } from "../actions.js";
import { other, type GameState, type PlayerId } from "../state.js";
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
    case "shield":
      return [...pl.shields];
    case "deck":
      return [...pl.deck];
  }
}

export function candidates(s: GameState, sel: Selector, controller: PlayerId, chooser: PlayerId, source: number): number[] {
  const owners: PlayerId[] = sel.owner === "self" ? [controller] : sel.owner === "opponent" ? [other(controller)] : [controller, other(controller)];
  const f = sel.filter ?? {};
  const out: number[] = [];
  for (const p of owners) {
    for (const iid of zoneCards(s, p, sel.zone)) {
      const card = s.instances[iid]!.card;
      if (f.notSelf && iid === source) continue;
      if (f.type && card.type !== f.type) continue;
      if (f.maxCost !== undefined && card.cost > f.maxCost) continue;
      if (f.minCost !== undefined && card.cost < f.minCost) continue;
      if (f.civs && !card.civs.some((c) => f.civs!.includes(c))) continue;
      if (sel.zone === "battle") {
        const c = s.players[p].battle.find((x) => x.iid === iid)!;
        if (f.tapped !== undefined && c.tapped !== f.tapped) continue;
        const power = currentPower(s, iid, false);
        if (f.maxPower !== undefined && power > f.maxPower) continue;
        if (f.minPower !== undefined && power < f.minPower) continue;
        if (p !== chooser && isProtected(s, c)) continue; // 相手に選ばれない
      } else {
        if (f.maxPower !== undefined && card.power > f.maxPower) continue;
        if (f.minPower !== undefined && card.power < f.minPower) continue;
      }
      out.push(iid);
    }
  }
  return out;
}
