import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { GRAPH_SCHEMA } from "../src/graph/build.js";
import { SynergyGraph } from "../src/graph/query.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import type { Civ, SimCard } from "../src/sim/cards.js";
import { deckCards, evolveDeck, type Opponent } from "../src/sim/evolve.js";

const card = (id: number, cost: number, power: number, civs: Civ[] = ["火"]): SimCard => ({
  id: String(id),
  name: `カード${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities: [],
});

// Pool: card 1 is the seed; 2–6 are weak but linked to it in the graph; 7–16 are strong and unlinked;
// 20 is a water card (outside the seed's civ).
const pool: SimCard[] = [
  card(1, 3, 3000),
  ...[2, 3, 4, 5, 6].map((i) => card(i, 2 + (i % 4), 1000)),
  ...[7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((i) => card(i, 2 + (i % 5), 2000 + (i % 5) * 2000)),
  card(20, 3, 9000, ["水"]),
];

function graph(): SynergyGraph {
  const db = new Database(":memory:");
  db.exec(GRAPH_SCHEMA);
  for (const c of pool)
    db.prepare("INSERT INTO nodes (id, kind, label, card_id, attrs) VALUES (?, 'card', ?, ?, ?)").run(
      `card:${c.id}`,
      c.name,
      Number(c.id),
      JSON.stringify({ civs: c.civs, zone: "main", legal: { original: true, advance: true }, regulation: "none", deckLimit: 4 }),
    );
  db.prepare("INSERT INTO nodes (id, kind, label) VALUES ('race:テスト', 'race', 'テスト')").run();
  db.prepare("INSERT INTO edges (src, dst, type, weight) VALUES ('card:1', 'race:テスト', 'refs_race', 2)").run();
  for (const i of [2, 3, 4, 5, 6, 20]) db.prepare("INSERT INTO edges (src, dst, type, weight) VALUES (?, 'race:テスト', 'has_race', 1)").run(`card:${i}`);
  return SynergyGraph.fromDb(db);
}

const opponents: Opponent[] = [{ name: "相手", deck: Array.from({ length: 40 }, (_, i) => card(100 + (i % 10), 2 + (i % 4), 3000)) }];
const run = (seed = 1, rounds = 3) =>
  evolveDeck({ pool, graph: graph(), seeds: ["1"], opponents, games: 30, rounds, tries: 3, holdoutGames: 30, explore: 0.5, agent: () => greedyAgent(), seed });

describe("evolveDeck", () => {
  it("builds a 40-card deck around the seed from graph suggestions first, within the seed's civs", () => {
    const { initial } = run(1, 0);
    const deck = initial.deck;
    expect([...deck.values()].reduce((a, b) => a + b, 0)).toBe(40);
    expect(deck.get("1")).toBe(4);
    for (const n of deck.values()) expect(n).toBeLessThanOrEqual(4);
    // linked cards come in before unlinked ones; the water card (linked, other civ) never does
    expect([2, 3, 4, 5, 6].every((i) => deck.has(String(i)))).toBe(true);
    expect(deck.has("20")).toBe(false);
  });

  it("keeps the seed, only accepts swaps that raise the win rate, and is deterministic", () => {
    const a = run();
    const b = run();
    expect(a.final.deck).toEqual(b.final.deck);
    expect(a.final.deck.get("1")).toBe(4);
    let rate = a.initial.eval.winRate;
    for (const r of a.rounds) {
      if (r.accepted) {
        expect(r.accepted.winRate).toBeGreaterThan(rate + 0.02);
        rate = r.accepted.winRate;
      }
      expect(r.winRate).toBe(rate);
      for (const t of r.tried) expect(t.out).not.toBe("1");
    }
    expect(a.rounds.every((r) => r.tried.length > 0)).toBe(true);
    expect(a.final.eval.winRate).toBe(rate);
    expect(deckCards(a.final.deck, new Map(pool.map((c) => [c.id, c])))).toHaveLength(40);
    expect(a.holdout.final.games).toBe(30);
  });

  it("refuses a seed the simulator does not support", () => {
    expect(() => evolveDeck({ pool, graph: graph(), seeds: ["999"], opponents, agent: () => greedyAgent(), seed: 1 })).toThrow(/pool/);
  });
});
