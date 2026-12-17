import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixtureDb } from "./helpers/fixture-db.js";
import { buildGraph } from "../src/graph/build.js";
import { SynergyGraph } from "../src/graph/query.js";
import { createApp } from "../src/server/app.js";
import type { EvolveRunDetail, EvolveRunSummary, GraphProfileResponse, GraphSuggestResponse } from "../src/server/lab-api.js";

let fixture: ReturnType<typeof buildFixtureDb>;
let graph: SynergyGraph;
let evolveDir: string;
const id = (name: string) => (fixture.db.prepare("SELECT id FROM cards WHERE name = ?").get(name) as { id: number }).id;

beforeAll(() => {
  fixture = buildFixtureDb();
  const dir = mkdtempSync(join(tmpdir(), "lab-"));
  buildGraph(fixture.db, join(dir, "graph.sqlite"), {});
  graph = SynergyGraph.open(join(dir, "graph.sqlite"));

  evolveDir = join(dir, "evolve");
  const a = String(id("ボルメテウス・サファイア・ドラゴン"));
  const b = String(id("熱血の親衛隊クラップ"));
  const result = {
    seed: 1,
    seeds: [a],
    opponents: [{ name: "火", deck: [b, b] }],
    initial: { deck: { [a]: 4, [b]: 4 }, winRate: 0.4 },
    final: { deck: { [a]: 4 }, winRate: 0.6, byOpponent: [{ name: "火", winRate: 0.6 }] },
    holdout: { games: 200, initial: 0.45, final: 0.55 },
    rounds: [{ round: 1, tried: [{ out: b, in: a, winRate: 0.6, source: "graph" }], accepted: { out: b, in: a, winRate: 0.6 }, winRate: 0.6 }],
  };
  mkdirSync(join(evolveDir, "run1"), { recursive: true });
  writeFileSync(join(evolveDir, "run1", "result.json"), JSON.stringify(result));
  mkdirSync(join(evolveDir, "league"), { recursive: true });
  writeFileSync(join(evolveDir, "league", "x.json"), JSON.stringify(result));
  writeFileSync(join(evolveDir, "league", "broken.json"), "{");
});
afterAll(() => fixture?.db.close());

const app = (withGraph = true) => createApp(fixture.db, { graph: withGraph ? graph : undefined, evolveDir });
const get = async <T>(path: string, withGraph = true) => {
  const r = await app(withGraph).request(path);
  return { status: r.status, body: (await r.json()) as T };
};

describe("/api/graph", () => {
  it("says when there is no graph", async () => {
    expect((await get<{ available: boolean }>("/api/graph/status", false)).body.available).toBe(false);
    expect((await get("/api/graph/suggest?cards=x", false)).status).toBe(404);
  });

  it("suggests cards with reasons, and reports names it cannot find", async () => {
    const q = new URLSearchParams({ cards: "ボルメテウス・サファイア・ドラゴン|存在しないカード", limit: "5" });
    const { status, body } = await get<GraphSuggestResponse>(`/api/graph/suggest?${q}`);
    expect(status).toBe(200);
    expect(body.seeds.map((s) => s.name)).toEqual(["ボルメテウス・サファイア・ドラゴン"]);
    expect(body.missing).toEqual(["存在しないカード"]);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThanOrEqual(5);
    expect(body.items[0]).toMatchObject({ score: 1 });
    expect((await get("/api/graph/suggest")).status).toBe(400);
  });

  it("returns a card's connections", async () => {
    const { body } = await get<GraphProfileResponse>(`/api/graph/profile?id=${id("ボルメテウス・サファイア・ドラゴン")}`);
    expect(body.card.name).toBe("ボルメテウス・サファイア・ドラゴン");
    expect(body.edges.length).toBeGreaterThan(0);
  });
});

describe("/api/evolve", () => {
  it("lists runs in folders and loose league files, skipping broken ones", async () => {
    const { body } = await get<{ runs: EvolveRunSummary[] }>("/api/evolve/runs");
    expect(body.runs.map((r) => r.id).sort()).toEqual(["league/x", "run1"]);
    const r = body.runs.find((x) => x.id === "run1")!;
    expect(r).toMatchObject({ seeds: ["ボルメテウス・サファイア・ドラゴン"], rounds: 1, accepted: 1, effects: "grammar" });
    expect(r.holdout).toEqual({ games: 200, initial: 0.45, final: 0.55 });
  });

  it("returns a run with the names of every card in it", async () => {
    const { body } = await get<EvolveRunDetail>("/api/evolve/run?id=league/x");
    expect(body.final.byOpponent).toEqual([{ name: "火", winRate: 0.6 }]);
    expect(body.cards[String(id("熱血の親衛隊クラップ"))]?.name).toBe("熱血の親衛隊クラップ");
  });

  it("refuses paths outside the folder", async () => {
    expect((await get("/api/evolve/run?id=../etc")).status).toBe(400);
    expect((await get("/api/evolve/run?id=nope")).status).toBe(404);
  });
});
