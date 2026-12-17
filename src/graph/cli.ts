/**
 * Synergy graph CLI.
 *
 *   npm run graph:build [-- --db=data/dm.sqlite --out=data/graph.sqlite --decklists=meta/decklists]
 *   npm run graph -- suggest <カード名> [<カード名> …] [--format=original] [--civs=火自然] [--limit=20] [--sim]
 *   npm run graph -- profile <カード名>
 *   npm run graph -- stats
 *
 * suggest: cards that go with the given cards, with the reasons (paths in the graph).
 *   --sim  only cards the simulator can play (for automatic deck building);
 *          with --effects=verified|partial, also the cards Claude converted (src/sim/llm/store.ts)
 * profile: what the graph knows about one card (references, themes, co-occurrence, learned edges).
 */
import { join } from "node:path";
import { argv } from "node:process";
import { DEFAULT_DB_PATH, ROOT } from "../lib/raw.js";
import { openDb, SearchEngine } from "../search/engine.js";
import { convertedEffects, effectsArg } from "../sim/llm/store.js";
import { loadSimPool } from "../sim/pool.js";
import { buildGraph, readDecklists } from "./build.js";
import { DEFAULT_GRAPH_PATH } from "./paths.js";
import { renderCardLine, SynergyGraph } from "./query.js";
import Database from "better-sqlite3";

// Options that take a value accept both "--limit=20" and "--limit 20".
const VALUED = new Set(["graph", "out", "db", "decklists", "min-games", "limit", "format", "civs", "effects"]);
const args = argv.slice(2);
const arg = (n: string): string | undefined => {
  const i = args.findIndex((a) => a === `--${n}` || a.startsWith(`--${n}=`));
  if (i < 0) return undefined;
  return args[i]!.includes("=") ? args[i]!.split("=").slice(1).join("=") : args[i + 1];
};
const flag = (n: string) => args.includes(`--${n}`);
const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && VALUED.has(args[i - 1]!.replace(/^--/, ""))));

function parseCivList(s: string | undefined): string[] | undefined {
  if (!s) return undefined;
  const out = ["光", "水", "闇", "火", "自然"].filter((c) => s.includes(c));
  return out.length ? out : undefined;
}

async function main() {
  const [cmd, ...rest] = positional;
  const graphPath = arg("graph") ?? arg("out") ?? DEFAULT_GRAPH_PATH;

  if (cmd === "build") {
    const db = openDb(arg("db") ?? DEFAULT_DB_PATH);
    const lists = readDecklists(arg("decklists") ?? join(ROOT, "meta", "decklists"));
    const t = Date.now();
    const r = buildGraph(db, graphPath, { decklists: lists });
    console.log(`グラフを作成しました: ${graphPath}（${((Date.now() - t) / 1000).toFixed(1)}秒）`);
    console.log(
      `ノード: ${Object.entries(r.nodes)
        .map(([k, v]) => `${k} ${v}`)
        .join(" / ")}`,
    );
    console.log(
      `エッジ: ${Object.entries(r.edges)
        .map(([k, v]) => `${k} ${v}`)
        .join(" / ")}`,
    );
    console.log(`デッキリスト: ${r.decklists.used}/${r.decklists.files}件を使用（特定できなかったカード ${r.decklists.unresolved}行）`);
    return;
  }

  const g = SynergyGraph.open(graphPath, { learnedMinGames: Number(arg("min-games") ?? 20) });

  if (cmd === "stats") {
    const db = new Database(graphPath, { readonly: true });
    const rows = db.prepare("SELECT type, COUNT(*) n, ROUND(AVG(weight), 3) w FROM edges GROUP BY type ORDER BY n DESC").all();
    const meta = db.prepare("SELECT key, value FROM graph_meta").all();
    db.close();
    console.log(meta, rows, { learned: g.learned });
    return;
  }

  const resolve = (name: string) => {
    const hits = g.findCards(name);
    if (hits.length === 0) throw new Error(`「${name}」が見つかりません`);
    if (hits.length > 1 && !hits.some((h) => h.label === name)) console.error(`「${name}」→《${hits[0]!.label}》（候補${hits.length}件）`);
    return hits.find((h) => h.label === name) ?? hits[0]!;
  };

  if (cmd === "profile") {
    const n = resolve(rest.join(" "));
    console.log(renderCardLine(n.label, n.attrs));
    for (const e of g.profile(n.cardId!).slice(0, Number(arg("limit") ?? 40)))
      console.log(`  ${e.label.padEnd(8, "　")} ${e.target}${e.evidence ? `  「${e.evidence}」` : ""}  (${e.weight.toFixed(2)})`);
    return;
  }

  if (cmd === "suggest") {
    if (rest.length === 0) throw new Error("カード名を1つ以上指定してください");
    const seeds = new Map<number, number>();
    for (const name of rest) seeds.set(resolve(name).cardId!, 1);
    const format = (arg("format") as "original" | "advance") ?? "original";
    let only: Set<number> | undefined;
    if (flag("sim")) {
      const engine = new SearchEngine(openDb(arg("db") ?? DEFAULT_DB_PATH));
      only = new Set(loadSimPool(engine, format, convertedEffects(effectsArg(args))).map((c) => Number(c.id)));
    }
    const out = g.suggest(seeds, { format, civs: parseCivList(arg("civs")), limit: Number(arg("limit") ?? 20), only });
    console.log(`種: ${[...seeds.keys()].map((id) => `《${g.card(id)!.label}》`).join(" ")}\n`);
    out.forEach((s, i) => {
      console.log(`${String(i + 1).padStart(2)}. ${renderCardLine(s.name, s.attrs)}  [${s.score}]`);
      for (const r of s.reasons) console.log(`      - ${r}`);
    });
    return;
  }

  console.log("使い方: npm run graph -- build | suggest <カード名…> | profile <カード名> | stats");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
