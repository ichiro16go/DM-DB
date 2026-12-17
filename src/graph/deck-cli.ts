/**
 * Per-deck synergy analysis (src/graph/deck.ts) for the decks in the store.
 *
 *   npm run deck-graph -- [--store=gs://bucket/data] [--deck=<id>] [--dry-run] [--show]
 *
 * Reads decks/<id>.json, writes deck-graphs/<id>.json (only when the deck or the graph, built or
 * learned, changed).
 * --dry-run  compute and print a summary, write nothing
 * --show     print every card and the top relations, not just the summary
 * Needs the graph (npm run graph:build) and, for decks that are tournament lists, the card DB: those
 * decks are analysed on a graph rebuilt without their own list (see ownLists in deck.ts).
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argv, env } from "node:process";
import { DEFAULT_DB_PATH, DEFAULT_STORE, ROOT } from "../lib/raw.js";
import { openDb } from "../search/engine.js";
import { DECK_GRAPH_PREFIX, DeckStore } from "../decks/store.js";
import { openStore, PreconditionFailedError } from "../storage/object-store.js";
import { buildGraph, readDecklists } from "./build.js";
import { analyzeDeck, ownLists, type DeckGraph } from "./deck.js";
import { DEFAULT_GRAPH_PATH } from "./paths.js";
import { SynergyGraph } from "./query.js";

const arg = (n: string) =>
  argv
    .find((a) => a.startsWith(`--${n}=`))
    ?.split("=")
    .slice(1)
    .join("=");
const flag = (n: string) => argv.includes(`--${n}`);

function summary(r: DeckGraph, show: boolean): string {
  const roles = { core: 0, support: 0, flex: 0 };
  for (const c of r.cards) roles[c.role] += c.count;
  const unresolved = r.cards.filter((c) => c.cardId === null).map((c) => c.name);
  const lines = [
    `■ ${r.deckName}（${r.deckId}）`,
    `  役割: core ${roles.core}枚 / support ${roles.support}枚 / flex ${roles.flex}枚` +
      (unresolved.length ? `  ※グラフにないカード: ${unresolved.join("、")}` : ""),
    ...(r.excludedLists.length ? [`  除外した大会リスト（このデッキ自身）: ${r.excludedLists.join(", ")}`] : []),
    `  テーマ: ${
      r.themes
        .slice(0, 4)
        .map((t) => `${t.id} ${(t.weight * 100).toFixed(0)}%`)
        .join(" / ") || "なし"
    }`,
  ];
  const cards = show ? r.cards : r.cards.slice(0, 5);
  lines.push(`  重み${show ? "" : "（上位5）"}:`);
  for (const c of cards)
    lines.push(`    ${c.weight.toFixed(2)} ${c.role.padEnd(7)} ${c.count}× ${c.name}${c.winRate !== null ? `  勝率${(c.winRate * 100).toFixed(0)}%` : ""}`);
  const rels = r.relations.slice(0, show ? 15 : 3);
  lines.push(`  関係${show ? "（上位15）" : "（上位3）"}: 全${r.relations.length}件`);
  for (const x of rels) {
    lines.push(`    ${x.weight.toFixed(2)} [${x.kind}] 《${x.a}》—《${x.b}》`);
    if (show) for (const t of x.reasons) lines.push(`         - ${t}`);
  }
  return lines.join("\n");
}

async function main() {
  const location = arg("store") ?? env.DM_DATA_STORE ?? DEFAULT_STORE;
  const dryRun = flag("dry-run");
  const store = openStore(location);
  const decks = new DeckStore(store);
  const graphPath = arg("graph") ?? DEFAULT_GRAPH_PATH;
  const g = SynergyGraph.open(graphPath);
  const lists = readDecklists(arg("decklists") ?? join(ROOT, "meta", "decklists"));
  const tmp = mkdtempSync(join(tmpdir(), "deck-graph-"));
  const variants = new Map<string, SynergyGraph>();
  let cardDb: ReturnType<typeof openDb> | undefined;
  // The same graph without some lists: a copy (keeps the learned statistics) rebuilt from the rest.
  const graphWithout = (files: string[]) => {
    const key = files.join(",");
    let v = variants.get(key);
    if (!v) {
      const path = join(tmp, `${variants.size}.sqlite`);
      copyFileSync(graphPath, path);
      buildGraph((cardDb ??= openDb(arg("db") ?? DEFAULT_DB_PATH)), path, { decklists: lists.filter((l) => !files.includes(l.file)) });
      v = SynergyGraph.open(path);
      variants.set(key, v);
    }
    return v;
  };
  const only = arg("deck");
  const ids = only ? [only] : (await decks.list(true)).map((d) => d.id);
  console.log(`ストア: ${location}  グラフ: ${g.builtAt ?? "?"}  デッキ ${ids.length}件${dryRun ? "（dry-run：書き込みません）" : ""}\n`);

  let written = 0;
  let skipped = 0;
  for (const id of ids) {
    const { deck, version } = await decks.get(id);
    const key = `${DECK_GRAPH_PREFIX}${id}.json`;
    const cur = await store.getText(key);
    const prev = cur ? (JSON.parse(cur.text) as DeckGraph) : null;
    if (!dryRun && prev && prev.deckVersion === version && prev.graphBuiltAt === g.builtAt && prev.graphLearnedAt === g.learnedAt) {
      skipped++;
      continue;
    }
    const own = ownLists(deck, lists);
    const r = { ...analyzeDeck(own.length ? graphWithout(own) : g, deck, version, own), graphBuiltAt: g.builtAt, graphLearnedAt: g.learnedAt };
    console.log(summary(r, flag("show")) + "\n");
    if (dryRun) continue;
    try {
      await store.putText(key, JSON.stringify(r, null, 1), { ifVersion: cur?.version ?? null, contentType: "application/json" });
      written++;
    } catch (e) {
      if (e instanceof PreconditionFailedError) console.error(`  ${key} は他で更新されたため飛ばしました（もう一度実行してください）`);
      else throw e;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  if (!dryRun) console.log(`書き込み ${written}件 / 変更なし ${skipped}件`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
