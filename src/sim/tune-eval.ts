/**
 * Fit EvalWeights from simulated games using L2-regularized logistic regression (pure TypeScript).
 *
 *   npm run sim:tune-eval -- [--games=200] [--seed=1] [--decks=deck:id1,deck:id2,...]
 */
import { argv } from "node:process";
import { DEFAULT_DB_PATH, DEFAULT_STORE } from "../lib/raw.js";
import { openDb, SearchEngine } from "../search/engine.js";
import { CardResolver } from "../meta/decklist.js";
import { DeckStore } from "../decks/store.js";
import { openStore } from "../storage/object-store.js";
import type { Agent } from "./agents/agent.js";
import { greedyAgent } from "./agents/greedy.js";
import { ismctsAgent } from "./agents/ismcts.js";
import { fromCardItem, type SimCard } from "./cards.js";
import { generateDeck, parseCivs } from "./deckgen.js";
import { Game } from "./engine.js";
import { extractFeatures, FEATURE_NAMES, sigmoid, type EvalWeights } from "./eval.js";
import { Rng, seedOf } from "./rng.js";
import { playGame } from "./runner.js";

export interface Sample {
  features: number[];
  label: number; // 1 = win, 0 = loss
}

/** Train logistic regression weights with L2 regularization on (features, outcome) samples. */
export function fitEvalWeights(samples: Sample[], opts: { epochs?: number; lr?: number; l2?: number } = {}): EvalWeights {
  const dim = FEATURE_NAMES.length;
  const w = new Array<number>(dim).fill(0);
  if (samples.length === 0) return Object.fromEntries(FEATURE_NAMES.map((k) => [k, 0])) as EvalWeights;

  const epochs = opts.epochs ?? 400;
  const lr = opts.lr ?? 0.08;
  const l2 = opts.l2 ?? 0.005;
  const n = samples.length;

  // Feature-wise standard deviation normalization for stable gradient descent.
  const scale = new Array<number>(dim).fill(1);
  for (let j = 0; j < dim; j++) {
    let sumSq = 0;
    for (const s of samples) sumSq += s.features[j]! * s.features[j]!;
    const rms = Math.sqrt(sumSq / n);
    scale[j] = rms > 1e-6 ? rms : 1;
  }

  for (let ep = 0; ep < epochs; ep++) {
    const grad = new Array<number>(dim).fill(0);
    for (const s of samples) {
      let z = 0;
      for (let j = 0; j < dim; j++) z += w[j]! * (s.features[j]! / scale[j]!);
      const err = sigmoid(z) - s.label;
      for (let j = 0; j < dim; j++) grad[j]! += err * (s.features[j]! / scale[j]!);
    }
    const step = lr / (1 + ep * 0.003);
    for (let j = 0; j < dim; j++) {
      w[j]! -= step * (grad[j]! / n + l2 * w[j]!);
    }
  }

  const out = {} as EvalWeights;
  for (let j = 0; j < dim; j++) {
    out[FEATURE_NAMES[j]!] = Math.round((w[j]! / scale[j]!) * 1000) / 1000;
  }
  return out;
}

export function accuracyOf(samples: Sample[], weights: EvalWeights): number {
  if (samples.length === 0) return 0;
  let ok = 0;
  for (const s of samples) {
    let z = 0;
    for (let j = 0; j < FEATURE_NAMES.length; j++) z += s.features[j]! * weights[FEATURE_NAMES[j]!];
    const pred = sigmoid(z) >= 0.5 ? 1 : 0;
    if (pred === s.label) ok++;
  }
  return ok / samples.length;
}

const arg = (n: string) =>
  argv
    .find((a) => a.startsWith(`--${n}=`))
    ?.split("=")
    .slice(1)
    .join("=");

async function main() {
  const games = Number(arg("games") ?? 120);
  const seed = seedOf(arg("seed") ?? "1");
  const db = openDb(arg("db") ?? DEFAULT_DB_PATH);
  const engine = new SearchEngine(db);
  const resolver = new CardResolver(db);
  const store = new DeckStore(openStore(arg("store") ?? DEFAULT_STORE));

  const deckSpecs = (arg("decks") ?? "").split(",").filter(Boolean);
  const decks: SimCard[][] = [];

  if (deckSpecs.length > 0) {
    for (const spec of deckSpecs) {
      if (spec.startsWith("deck:")) {
        const { deck } = await store.get(spec.slice(5));
        const cards: SimCard[] = [];
        for (const c of deck.cards.filter((x) => x.zone === "main")) {
          const r = resolver.resolve(c.name);
          if (!r.cardId) throw new Error(`「${c.name}」を特定できません`);
          const item = engine.card(r.cardId)!;
          for (let i = 0; i < c.count; i++) cards.push(fromCardItem(item));
        }
        decks.push(cards);
      }
    }
  } else {
    // Use saved dev decks if available, otherwise generate civ decks
    const saved = await store.list();
    for (const d of saved.slice(0, 6)) {
      try {
        const { deck } = await store.get(d.id);
        const cards: SimCard[] = [];
        for (const c of deck.cards.filter((x) => x.zone === "main")) {
          const r = resolver.resolve(c.name);
          if (!r.cardId) throw new Error("not found");
          const item = engine.card(r.cardId)!;
          for (let i = 0; i < c.count; i++) cards.push(fromCardItem(item));
        }
        if (cards.length === 40) decks.push(cards);
      } catch {
        // skip decks with unsupported cards
      }
    }
    if (decks.length < 2) {
      const pool: SimCard[] = [];
      for (const q of ["is:creature f:original", "is:spell f:original"]) {
        for (let page = 1; ; page++) {
          const r = engine.search(q, { pageSize: 500, page, unique: "cards" });
          for (const c of r.items) {
            try {
              pool.push(fromCardItem(c));
            } catch {}
          }
          if (page * 500 >= r.total) break;
        }
      }
      const r = new Rng(seed);
      for (const civ of ["火", "水", "自然", "闇"]) decks.push(generateDeck(pool, { civs: parseCivs(civ) }, r));
    }
  }

  const agentSpec = arg("agent") ?? "greedy";
  const makeAgent = (): Agent => {
    if (agentSpec === "greedy") return greedyAgent();
    if (agentSpec === "ismcts") return ismctsAgent({ budget: 40 });
    const m = /^ismcts:(\d+)$/.exec(agentSpec);
    if (m) return ismctsAgent({ budget: Number(m[1]) });
    throw new Error(`unknown --agent=${agentSpec} (greedy | ismcts | ismcts:<budget>)`);
  };

  const rng = new Rng(seed);
  const samples: Sample[] = [];
  const agents: [Agent, Agent] = [makeAgent(), makeAgent()];

  for (let i = 0; i < games; i++) {
    const d0 = decks[i % decks.length]!;
    const d1 = decks[(i + 1 + Math.floor(i / decks.length)) % decks.length]!;
    const rec = playGame({ decks: [d0, d1], agents, seed: rng.int(2 ** 31) });
    if (rec.winner === null) continue;

    // Replay and sample states at the start of every turn after turn 2
    const g = new Game({ decks: rec.decks, seed: rec.seed, config: rec.config, first: rec.first });
    let lastTurn = g.state.turn;
    for (const { action } of rec.actions) {
      g.step(action);
      if (!g.over && g.state.turn !== lastTurn && g.state.turn >= 2) {
        lastTurn = g.state.turn;
        // Add symmetric samples from both players' perspectives
        samples.push({ features: extractFeatures(g.state, 0), label: rec.winner === 0 ? 1 : 0 });
        samples.push({ features: extractFeatures(g.state, 1), label: rec.winner === 1 ? 1 : 0 });
      }
    }
  }

  // Split 80/20 train/val
  const split = Math.floor(samples.length * 0.8);
  const train = samples.slice(0, split);
  const val = samples.slice(split);
  const weights = fitEvalWeights(train);
  console.log(`Decks: ${decks.length}, Games: ${games}, Samples: ${samples.length} (train=${train.length}, val=${val.length})`);
  console.log(`Train acc: ${(accuracyOf(train, weights) * 100).toFixed(1)}%  Val acc: ${(accuracyOf(val, weights) * 100).toFixed(1)}%`);
  console.log("Learned EvalWeights:");
  console.log(JSON.stringify(weights, null, 2));
}

if (/[\\/]sim[\\/]tune-eval\.(ts|js)$/.test(argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
