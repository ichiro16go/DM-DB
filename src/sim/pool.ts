/**
 * The simulator's card pool: creatures and spells legal in a format whose every ability the
 * simulator supports (see fromCardItem; `converted` adds Claude's conversions, src/sim/llm/store.ts). Shared by the sim CLI and the synergy graph CLI.
 */
import type { SearchEngine } from "../search/engine.js";
import { fromCardItem, type ConvertedEffects, type SimCard } from "./cards.js";

export function loadSimPool(engine: SearchEngine, format: "original" | "advance" = "original", converted?: ConvertedEffects): SimCard[] {
  const pool: SimCard[] = [];
  for (const q of [`is:creature f:${format}`, `is:spell f:${format}`])
    for (let page = 1; ; page++) {
      const r = engine.search(q, { pageSize: 500, page, unique: "cards" });
      for (const c of r.items) {
        try {
          pool.push(fromCardItem(c, { converted }));
        } catch {
          // unsupported card (evolution, a sentence the grammar does not read …): see npm run sim:coverage
        }
      }
      if (page * 500 >= r.total) break;
    }
  return pool;
}
