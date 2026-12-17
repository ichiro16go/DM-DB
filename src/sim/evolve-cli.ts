/**
 * Deck improvement loop from the command line (src/sim/evolve.ts).
 *
 *   npm run evolve -- <カード名…> [--civs=火自然] [--games=100] [--rounds=10] [--tries=4] [--margin=0.02]
 *                     [--opponents=火自然,水闇,光水,火闇,光自然] [--agent=greedy] [--seed=1] [--learn] [--out=dir]
 *                     [--effects=grammar|verified|partial]
 *
 * <カード名…>: cards kept in the deck (the simulator must support them; see npm run sim:coverage).
 * --opponents: the gauntlet ("仮想敵"), comma-separated: civilizations ("火自然" = an auto-generated deck)
 *              or an earlier run's result.json (its final deck: evolved decks as each other's opponents).
 * --holdout=N: games of the final check on fresh games (default max(200, 2 × games)).
 * --effects: also use cards Claude converted (src/sim/llm/store.ts; default grammar only).
 * --learn: add every game to the synergy graph's learned statistics.
 * Output: <out>/report.md and result.json (default data/evolve/<time>).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { argv } from "node:process";
import { DEFAULT_DB_PATH, DATA_DIR } from "../lib/raw.js";
import { openDb, SearchEngine } from "../search/engine.js";
import { CardResolver } from "../meta/decklist.js";
import { learnFromGames } from "../graph/learn.js";
import { DEFAULT_GRAPH_PATH } from "../graph/paths.js";
import { SynergyGraph } from "../graph/query.js";
import type { Agent } from "./agents/agent.js";
import { greedyAgent } from "./agents/greedy.js";
import { mcAgent } from "./agents/mc.js";
import { randomAgent } from "./agents/random.js";
import { generateDeck, parseCivs } from "./deckgen.js";
import { deckText, evolveDeck, pct, type Opponent } from "./evolve.js";
import { convertedEffects, effectsArg } from "./llm/store.js";
import { loadSimPool } from "./pool.js";
import { Rng, seedOf } from "./rng.js";

const args = argv.slice(2);
const arg = (n: string) => {
  const a = args.find((x) => x.startsWith(`--${n}=`));
  return a?.slice(n.length + 3);
};
const flag = (n: string) => args.includes(`--${n}`);

function agentFactory(name: string): () => Agent {
  if (name === "greedy") return () => greedyAgent();
  if (name === "random") return () => randomAgent;
  const mc = /^mc(?::(\d+))?$/.exec(name);
  if (mc) return () => mcAgent(mc[1] ? { budget: Number(mc[1]) } : {});
  throw new Error(`unknown agent "${name}" (greedy | random | mc | mc:<budget>)`);
}

async function main() {
  const names = args.filter((a) => !a.startsWith("--"));
  if (names.length === 0) throw new Error("デッキの軸にするカード名を1つ以上指定してください");
  const seed = seedOf(arg("seed") ?? "1");
  const db = openDb(arg("db") ?? DEFAULT_DB_PATH);
  const engine = new SearchEngine(db);
  const effects = effectsArg(args);
  const pool = loadSimPool(engine, "original", convertedEffects(effects));
  const byId = new Map(pool.map((c) => [c.id, c]));
  const resolver = new CardResolver(db);
  const seeds = names.map((n) => {
    const r = resolver.resolve(n);
    if (!r.cardId) throw new Error(`「${n}」を特定できません${r.candidates.length ? `（候補: ${r.candidates.join(" / ")}）` : ""}`);
    if (!byId.has(String(r.cardId))) throw new Error(`《${r.name}》はシミュレーターが対応していないカードです`);
    return String(r.cardId);
  });
  const graphPath = arg("graph") ?? DEFAULT_GRAPH_PATH;
  const graph = SynergyGraph.open(graphPath);

  const oppRng = new Rng(seed).fork(31);
  // "火自然" = an auto-generated deck of those civs; "path/result.json" = the final deck of an earlier run
  const opponents: Opponent[] = (arg("opponents") ?? "火自然,水闇,光水,火闇,光自然").split(",").map((spec) => {
    if (!spec.endsWith(".json")) return { name: spec, deck: generateDeck(pool, { civs: parseCivs(spec) }, oppRng) };
    const prev = JSON.parse(readFileSync(spec, "utf8")) as { seeds: string[]; final: { deck: Record<string, number> } };
    const deck = Object.entries(prev.final.deck).flatMap(([id, n]) => {
      const c = byId.get(id);
      if (!c) throw new Error(`${spec}: card ${id} is not in the simulator's pool（Claude の変換を使ったデッキなら --effects を合わせる）`);
      return Array<typeof c>(n).fill(c);
    });
    return { name: `改良済み${prev.seeds.map((id) => `《${byId.get(id)?.name}》`).join("")}軸`, deck };
  });

  let learned = 0;
  const lines: string[] = [];
  const log = (l: string) => {
    lines.push(l);
    if (!flag("quiet")) console.log(l);
  };
  const t0 = Date.now();
  const res = evolveDeck({
    pool,
    graph,
    seeds,
    civs: arg("civs") ? parseCivs(arg("civs")!) : undefined,
    opponents,
    games: Number(arg("games") ?? 100),
    rounds: Number(arg("rounds") ?? 10),
    tries: Number(arg("tries") ?? 4),
    margin: Number(arg("margin") ?? 0.02),
    explore: Number(arg("explore") ?? 0.25),
    holdoutGames: arg("holdout") ? Number(arg("holdout")) : undefined,
    agent: agentFactory(arg("agent") ?? "greedy"),
    seed,
    onRecords: flag("learn")
      ? (records) => {
          learnFromGames(graphPath, records);
          learned += records.length;
        }
      : undefined,
    log,
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = arg("out") ?? join(DATA_DIR, "evolve", stamp);
  mkdirSync(out, { recursive: true });
  const nameOf = (id: string) => `《${res.names.get(id)}》`;
  const md = [
    `# デッキ改良の記録`,
    ``,
    `- 軸: ${seeds.map(nameOf).join(" ")}`,
    `- 仮想敵: ${opponents.map((o) => o.name).join(" / ")}（文明名は自動生成デッキ）`,
    `- 1回の評価: ${res.initial.eval.games}戦（各デッキで同じ対戦を再現して比べる）、シード ${seed}`,
    `- 勝率（選んだ対戦）: ${pct(res.initial.eval.winRate)} → ${pct(res.final.eval.winRate)}（${res.rounds.length}ラウンド、${((Date.now() - t0) / 1000).toFixed(1)}秒）`,
    `- 勝率（選ぶのに使っていない別の${res.holdout.final.games}戦）: ${pct(res.holdout.initial.winRate)} → ${pct(res.holdout.final.winRate)}`,
    effects !== "grammar"
      ? `- 効果: ${effects}（Claude で変換したカードを含む。最終デッキ中 ${[...res.final.deck.keys()].filter((id) => byId.get(id)?.effects === "llm").length}種、†印）`
      : "",
    learned ? `- グラフに学習: ${learned}局` : "",
    ``,
    `## 最終デッキ`,
    ``,
    ...deckText(res.final.deck, byId).map((l) => `- ${l}`),
    ``,
    `仮想敵ごとの勝率: ${res.final.eval.byOpponent.map((b) => `${b.name} ${pct(b.winRate)}`).join(" / ")}`,
    ``,
    `## 初期デッキ`,
    ``,
    ...deckText(res.initial.deck, byId).map((l) => `- ${l}`),
    ``,
    `仮想敵ごとの勝率: ${res.initial.eval.byOpponent.map((b) => `${b.name} ${pct(b.winRate)}`).join(" / ")}`,
    ``,
    `## ラウンドごと`,
    ``,
    `| ラウンド | 試した入れ替え | 採用 | 勝率 |`,
    `|---|---|---|---|`,
    ...res.rounds.map(
      (r) =>
        `| ${r.round} | ${r.tried.map((t) => `${nameOf(t.out)}→${nameOf(t.in)} ${pct(t.winRate)}${t.source === "random" ? "（ランダム）" : ""}`).join("<br>")} | ${r.accepted ? `${nameOf(r.accepted.out)}→${nameOf(r.accepted.in)}` : "なし"} | ${pct(r.winRate)} |`,
    ),
    ``,
    `## ログ`,
    ``,
    "```",
    ...lines,
    "```",
    ``,
  ]
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n");
  writeFileSync(join(out, "report.md"), md);
  writeFileSync(
    join(out, "result.json"),
    JSON.stringify(
      {
        seed,
        seeds,
        effects,
        opponents: opponents.map((o) => ({ name: o.name, deck: o.deck.map((c) => c.id) })),
        initial: { deck: Object.fromEntries(res.initial.deck), winRate: res.initial.eval.winRate, byOpponent: res.initial.eval.byOpponent },
        final: { deck: Object.fromEntries(res.final.deck), winRate: res.final.eval.winRate, byOpponent: res.final.eval.byOpponent },
        holdout: { games: res.holdout.final.games, initial: res.holdout.initial.winRate, final: res.holdout.final.winRate },
        rounds: res.rounds,
      },
      null,
      1,
    ),
  );
  if (!flag("quiet")) {
    console.log(`\n最終デッキ（別の${res.holdout.final.games}戦で ${pct(res.holdout.initial.winRate)} → ${pct(res.holdout.final.winRate)}）`);
    for (const l of deckText(res.final.deck, byId)) console.log(`  ${l}`);
    console.log(`\n記録: ${relative(process.cwd(), out) || out}/report.md`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
