/**
 * Card definition used by the simulator. Independent of the card DB: one conversion function
 * (fromCardItem) connects them, so the engine can also run with made-up cards in tests.
 * Phase 2: creatures whose ability lines are all in the ability table (src/sim/abilities.ts).
 */
import { parseAbilities, type Ability } from "./abilities.js";

export type Civ = "光" | "水" | "闇" | "火" | "自然";
export const CIVS: Civ[] = ["光", "水", "闇", "火", "自然"];

export interface SimCard {
  id: string; // stable id (DB card id, or a test id)
  name: string;
  civs: Civ[]; // empty = 無色 (no civ needed to pay)
  cost: number;
  power: number;
  type: "creature" | "spell"; // spells have power 0
  abilities: Ability[];
  /** the printed ability lines (for records) */
  text?: string[];
}

export const isCiv = (c: string): c is Civ => (CIVS as string[]).includes(c);

/** Minimal shape of a search result / card DB item needed here. */
export interface CardItemLike {
  id: number;
  name: string;
  civs: string[];
  minCost: number | null;
  faces: { type: string; power: number | null; abilities: string[] }[];
}

export class UnsupportedCardError extends Error {}

/**
 * DB card → SimCard. Throws UnsupportedCardError for cards the simulator cannot play: non-creatures,
 * evolution / multi-face cards, and cards with an ability line the ability table does not know
 * (unless `ignoreAbilities`, which keeps the known abilities and drops the rest).
 */
export function fromCardItem(c: CardItemLike, opts: { ignoreAbilities?: boolean } = {}): SimCard {
  const f = c.faces[0];
  if (!f || c.faces.length !== 1 || !/クリーチャー/.test(f.type) || /進化/.test(f.type))
    throw new UnsupportedCardError(`《${c.name}》は使えません（通常のクリーチャーのみ）`);
  const parsed = parseAbilities(f.abilities);
  if (parsed.unsupported.length > 0 && !opts.ignoreAbilities)
    throw new UnsupportedCardError(`《${c.name}》は未対応の能力を持ちます: ${parsed.unsupported.join(" / ")}`);
  if (c.minCost === null || f.power === null) throw new UnsupportedCardError(`《${c.name}》はコストかパワーが不明です`);
  return {
    id: String(c.id),
    name: c.name,
    civs: c.civs.filter(isCiv),
    cost: c.minCost,
    power: f.power,
    type: "creature",
    abilities: parsed.abilities,
    text: f.abilities,
  };
}
