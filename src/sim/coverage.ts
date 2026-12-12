/**
 * How many cards the simulator can play, and which sentences block the rest (most common first).
 * Use it to pick what to add to the grammar next.
 *
 *   npm run sim:coverage [-- --top=40] [--format=original|advance]
 */
import { argv } from "node:process";
import { DEFAULT_DB_PATH } from "../lib/raw.js";
import { openDb, SearchEngine } from "../search/engine.js";
import { normalizeLine } from "./abilities.js";
import { fromCardItem, UnsupportedCardError } from "./cards.js";
import { parseCardText } from "./effects/grammar.js";

const arg = (n: string) =>
  argv
    .find((a) => a.startsWith(`--${n}=`))
    ?.split("=")
    .slice(1)
    .join("=");

export interface Coverage {
  creatures: { total: number; supported: number };
  spells: { total: number; supported: number; shieldTriggers: number; shieldTriggersSupported: number };
  /** sentence (numbers → N) → number of cards it blocks; `only` = cards blocked by this sentence alone */
  blockers: { sentence: string; cards: number; only: number; example: string }[];
}

export function coverage(engine: SearchEngine, format: "original" | "advance" = "original"): Coverage {
  const out: Coverage = {
    creatures: { total: 0, supported: 0 },
    spells: { total: 0, supported: 0, shieldTriggers: 0, shieldTriggersSupported: 0 },
    blockers: [],
  };
  const blockers = new Map<string, { cards: number; only: number; example: string }>();
  for (const q of [`is:creature f:${format}`, `is:spell f:${format}`]) {
    for (let page = 1; ; page++) {
      const r = engine.search(q, { pageSize: 500, page, unique: "cards" });
      for (const c of r.items) {
        const f = c.faces[0];
        if (!f || c.faces.length !== 1) continue;
        const isSpell = f.type === "呪文";
        if (!isSpell && (!/クリーチャー/.test(f.type) || /進化/.test(f.type))) continue;
        const bucket = isSpell ? out.spells : out.creatures;
        bucket.total++;
        const st = isSpell && f.abilities.some((l) => /S・トリガー/.test(normalizeLine(l)));
        if (st) out.spells.shieldTriggers++;
        try {
          fromCardItem(c);
          bucket.supported++;
          if (st) out.spells.shieldTriggersSupported++;
        } catch (e) {
          if (!(e instanceof UnsupportedCardError)) throw e;
          const lines = parseCardText(f.abilities, isSpell).unsupported;
          const keys = [
            ...new Set(
              lines
                .flatMap((l) => normalizeLine(l).split(/(?<=。)/))
                .map((x) => x.trim().replace(/\d+/g, "N"))
                .filter(Boolean),
            ),
          ];
          for (const k of keys) {
            const b = blockers.get(k) ?? { cards: 0, only: 0, example: c.name };
            b.cards++;
            if (keys.length === 1) b.only++;
            blockers.set(k, b);
          }
        }
      }
      if (page * 500 >= r.total) break;
    }
  }
  out.blockers = [...blockers].map(([sentence, b]) => ({ sentence, ...b })).sort((a, b) => b.only - a.only || b.cards - a.cards);
  return out;
}

if (/[\\/]sim[\\/]coverage\.(ts|js)$/.test(argv[1] ?? "")) {
  const top = Number(arg("top") ?? 40);
  const fmt = arg("format") === "advance" ? "advance" : "original";
  const c = coverage(new SearchEngine(openDb(arg("db") ?? DEFAULT_DB_PATH)), fmt);
  const pct = (a: number, b: number) => `${a}/${b}（${((a / Math.max(1, b)) * 100).toFixed(1)}%）`;
  console.log(`クリーチャー: ${pct(c.creatures.supported, c.creatures.total)}`);
  console.log(`呪文: ${pct(c.spells.supported, c.spells.total)}  うちS・トリガー: ${pct(c.spells.shieldTriggersSupported, c.spells.shieldTriggers)}`);
  console.log(`\n対応すれば使えるカードが増える文（「単独」= その文だけが原因で使えないカード数）:`);
  for (const b of c.blockers.slice(0, top))
    console.log(`  単独${String(b.only).padStart(4)} / 計${String(b.cards).padStart(4)}  ${b.sentence.slice(0, 70)}  例《${b.example}》`);
}
