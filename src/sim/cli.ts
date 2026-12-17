/**
 * Run AI vs AI games and write the records.
 *
 *   npm run sim -- [--games=100] [--seed=1] [--deck-a=火] [--deck-b=水] [--agent-a=greedy] [--agent-b=random]
 *                  [--out=data/sim/<time>] [--max-records=20] [--quiet] [--learn[=data/graph.sqlite]]
 *                  [--effects=grammar|verified|partial]
 *
 * --deck-a / --deck-b:
 *   火 / 火自然          auto-generated from the DB's creatures of those civilizations that the simulator supports
 *   vanilla:火           the same, vanilla creatures only
 *   deck:<id>            a deck saved in the deck editor (every card must be supported)
 * --effects: also play cards Claude converted (src/sim/llm/store.ts; default grammar only)
 * --agent-a / --agent-b: greedy | random | mc | mc:<budget> | ismcts | ismcts:<budget>
 *
 * --learn: add the results (cards used and won with) to the synergy graph's learned statistics
 *          (src/graph/learn.ts). Build the graph first with npm run graph:build.
 *
 * Output: summary.json / summary.txt, and game-NNNN.json (replayable) + game-NNNN.txt (棋譜) for
 * the first --max-records games.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { argv } from "node:process";
import { DEFAULT_DB_PATH, DEFAULT_STORE, DATA_DIR } from "../lib/raw.js";
import { openDb, SearchEngine } from "../search/engine.js";
import { CardResolver } from "../meta/decklist.js";
import { DeckStore } from "../decks/store.js";
import { openStore } from "../storage/object-store.js";
import type { Agent } from "./agents/agent.js";
import { greedyAgent } from "./agents/greedy.js";
import { ismctsAgent } from "./agents/ismcts.js";
import { mcAgent } from "./agents/mc.js";
import { randomAgent } from "./agents/random.js";
import { fromCardItem, type SimCard } from "./cards.js";
import { convertedEffects, effectsArg } from "./llm/store.js";
import { loadSimPool } from "./pool.js";
import { learnFromGames } from "../graph/learn.js";
import { DEFAULT_GRAPH_PATH } from "../graph/paths.js";
import { generateDeck, parseCivs } from "./deckgen.js";
import { recordToText, summaryToText } from "./log.js";
import { resolveDeckPlan, type DeckPlan } from "./plan.js";
import { Rng, seedOf } from "./rng.js";
import { playGame, summarize, type GameRecord } from "./runner.js";

const arg = (n: string) =>
  argv
    .find((a) => a.startsWith(`--${n}=`))
    ?.split("=")
    .slice(1)
    .join("=");
const flag = (n: string) => argv.includes(`--${n}`);

function agentOf(rawName: string, deckCards: SimCard[]): Agent {
  const withPlan = rawName.endsWith("+plan");
  const name = withPlan ? rawName.slice(0, -5) : rawName;
  const plan: DeckPlan | undefined = withPlan ? resolveDeckPlan(undefined, deckCards.map((c) => c.name)) : undefined;
  if (name === "greedy") return greedyAgent(plan ? { plan } : {});
  if (name === "random") return randomAgent;
  if (name === "mc") return mcAgent();
  if (name === "ismcts") return ismctsAgent({ plan });
  const mcMatch = /^mc:(\d+)$/.exec(name);
  if (mcMatch) return mcAgent({ budget: Number(mcMatch[1]) });
  const isMatch = /^ismcts:(\d+)$/.exec(name);
  if (isMatch) return ismctsAgent({ budget: Number(isMatch[1]), plan });
  throw new Error(`unknown agent "${rawName}" (greedy | random | mc | mc:<budget> | ismcts | ismcts:<budget>, optional +plan)`);
}

async function main() {
  const games = Number(arg("games") ?? 100);
  const seed = seedOf(arg("seed") ?? String(Date.now() % 1_000_000));
  const maxRecords = Number(arg("max-records") ?? 20);
  const db = openDb(arg("db") ?? DEFAULT_DB_PATH);
  const engine = new SearchEngine(db);

  // Card pool: creatures and spells legal in オリジナル whose every ability the simulator supports.
  const converted = convertedEffects(effectsArg(argv));
  const pool = loadSimPool(engine, "original", converted);

  const deckRng = new Rng(seed).fork(99);
  const deckOf = async (spec: string): Promise<SimCard[]> => {
    if (spec.startsWith("deck:")) {
      const { deck } = await new DeckStore(openStore(arg("store") ?? DEFAULT_STORE)).get(spec.slice(5));
      const resolver = new CardResolver(db);
      const out: SimCard[] = [];
      for (const c of deck.cards.filter((x) => x.zone === "main")) {
        const r = resolver.resolve(c.name);
        if (!r.cardId) throw new Error(`「${c.name}」を特定できません`);
        const item = engine.card(r.cardId);
        if (!item) throw new Error(`card ${r.cardId} not found`);
        for (let i = 0; i < c.count; i++) out.push(fromCardItem(item, { converted }));
      }
      return out;
    }
    // "vanilla:火" = vanilla creatures only (to compare with ability decks)
    const vanilla = spec.startsWith("vanilla:");
    const cards = vanilla ? pool.filter((c) => c.abilities.length === 0) : pool;
    return generateDeck(cards, { civs: parseCivs(vanilla ? spec.slice(8) : spec) }, deckRng);
  };
  const decks: [SimCard[], SimCard[]] = [await deckOf(arg("deck-a") ?? "火"), await deckOf(arg("deck-b") ?? "水")];
  const agents: [Agent, Agent] = [agentOf(arg("agent-a") ?? "greedy", decks[0]), agentOf(arg("agent-b") ?? "greedy", decks[1])];

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = arg("out") ?? join(DATA_DIR, "sim", stamp);
  mkdirSync(out, { recursive: true });

  const records: GameRecord[] = [];
  const gameRng = new Rng(seed);
  for (let i = 0; i < games; i++) {
    const r = playGame({ decks, agents, seed: gameRng.int(2 ** 31) });
    records.push(r);
    if (i < maxRecords) {
      const n = String(i + 1).padStart(4, "0");
      writeFileSync(join(out, `game-${n}.json`), JSON.stringify(r));
      writeFileSync(join(out, `game-${n}.txt`), recordToText(r));
    }
  }
  const summary = summarize(records);
  writeFileSync(join(out, "summary.json"), JSON.stringify({ seed, decks: decks.map((d) => d.map((c) => c.name)), ...summary }, null, 1));
  const text = summaryToText(summary);
  writeFileSync(join(out, "summary.txt"), `seed=${seed}\n${text}\n`);
  if (flag("learn") || arg("learn")) {
    const r = learnFromGames(arg("learn") ?? DEFAULT_GRAPH_PATH, records);
    if (!flag("quiet")) console.log(`グラフに学習: ${r.games}局 / カード${r.cardRows}種 / 組み合わせ${r.pairRows}組`);
  }
  if (!flag("quiet")) console.log(`${text}\n\n棋譜: ${relative(process.cwd(), out) || out}/game-0001.txt …（最初の${Math.min(games, maxRecords)}局）`);
}

if (/[\\/]sim[\\/]cli\.(ts|js)$/.test(argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
