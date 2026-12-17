/**
 * HTTP routes for the synergy graph (`/api/graph/*`) and the deck improvement runs
 * (`/api/evolve/*`, the result.json files under `data/evolve/`). Both are local data: the graph is
 * built with `npm run graph:build`, the runs with `npm run evolve`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Database } from "better-sqlite3";
import type { Hono } from "hono";
import type { SynergyGraph } from "../graph/query.js";
import type { SearchEngine } from "../search/engine.js";
import { loadSimPool } from "../sim/pool.js";
import type { AppEnv } from "./app.js";

const CIVS = ["光", "水", "闇", "火", "自然"];

export interface CardBrief {
  id: number;
  name: string;
  civs: string[];
  cost: number | null;
  type: string;
  power: number | null;
}

export interface GraphSuggestResponse {
  seeds: { cardId: number; name: string }[];
  missing: string[];
  items: { cardId: number; name: string; score: number; winRate: number | null; civs: string[]; cost: number | null; type: string; reasons: string[] }[];
}

export interface GraphProfileResponse {
  card: { cardId: number; name: string };
  winRate: number | null;
  edges: { type: string; label: string; target: string; evidence: string | null; weight: number }[];
}

/** One improvement run as listed (from its result.json). */
export interface EvolveRunSummary {
  id: string;
  time: string;
  seeds: string[];
  effects: string;
  opponents: string[];
  rounds: number;
  accepted: number;
  selected: { initial: number; final: number };
  holdout: { games: number; initial: number; final: number };
}

export interface EvolveRound {
  round: number;
  tried: { out: string; in: string; winRate: number; source: "graph" | "random" }[];
  accepted: { out: string; in: string; winRate: number } | null;
  winRate: number;
}

export interface EvolveRunDetail extends EvolveRunSummary {
  seed: number;
  seedIds: string[];
  initial: { deck: Record<string, number>; winRate: number; byOpponent?: { name: string; winRate: number }[] };
  final: { deck: Record<string, number>; winRate: number; byOpponent?: { name: string; winRate: number }[] };
  opponentDecks: { name: string; deck: string[] }[];
  roundList: EvolveRound[];
  cards: Record<string, CardBrief>;
}

interface ResultFile {
  seed: number;
  seeds: string[];
  effects?: string;
  opponents: { name: string; deck: string[] }[];
  initial: EvolveRunDetail["initial"];
  final: EvolveRunDetail["final"];
  holdout: { games: number; initial: number; final: number };
  rounds: EvolveRound[];
}

const SAFE_ID = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** result.json files under the evolve dir (two levels deep), as run id → path. A loose x.json counts when there is no x/ run. */
function findRuns(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      let isDir = false;
      try {
        isDir = statSync(p).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (existsSync(join(p, "result.json"))) out.set(relative(dir, p).split(sep).join("/"), join(p, "result.json"));
        if (depth < 2) walk(p, depth + 1);
      } else if (name.endsWith(".json") && name !== "result.json") {
        const id = relative(dir, p)
          .split(sep)
          .join("/")
          .replace(/\.json$/, "");
        if (!existsSync(join(d, name.replace(/\.json$/, ""), "result.json"))) out.set(id, p);
      }
    }
  };
  if (existsSync(dir)) walk(dir, 1);
  return out;
}

function readResult(path: string): ResultFile | null {
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as ResultFile;
    return r && Array.isArray(r.seeds) && r.final?.deck && r.holdout ? r : null;
  } catch {
    return null;
  }
}

function briefs(engine: SearchEngine, ids: Iterable<string>): Record<string, CardBrief> {
  const nums = [...new Set([...ids].map(Number).filter((n) => Number.isInteger(n)))];
  const out: Record<string, CardBrief> = {};
  for (const [id, c] of engine.cardSummaries(nums)) {
    const f = c.faces[0];
    out[String(id)] = { id, name: c.name, civs: c.civs, cost: c.minCost, type: f?.type ?? "", power: f?.power ?? null };
  }
  return out;
}

function summarize(id: string, path: string, r: ResultFile, names: Record<string, CardBrief>): EvolveRunSummary {
  return {
    id,
    time: statSync(path).mtime.toISOString(),
    seeds: r.seeds.map((s) => names[s]?.name ?? s),
    effects: r.effects ?? "grammar",
    opponents: r.opponents.map((o) => o.name),
    rounds: r.rounds.length,
    accepted: r.rounds.filter((x) => x.accepted).length,
    selected: { initial: r.initial.winRate, final: r.final.winRate },
    holdout: r.holdout,
  };
}

export function registerLabRoutes(
  app: Hono<AppEnv>,
  o: { dbOf: () => Database; engineOf: (db: Database) => SearchEngine; graph?: SynergyGraph; evolveDir?: string },
) {
  // ---------------------------------------------------------------- graph
  const pools = new WeakMap<Database, Set<number>>();
  const simIds = (db: Database) => {
    let s = pools.get(db);
    if (!s) pools.set(db, (s = new Set(loadSimPool(o.engineOf(db)).map((c) => Number(c.id)))));
    return s;
  };

  app.get("/api/graph/status", (c) => {
    const g = o.graph;
    if (!g) return c.json({ available: false });
    return c.json({ available: true, cards: g.nodes.filter((n) => n.kind === "card").length, nodes: g.nodes.length, learned: g.learned });
  });

  app.get("/api/graph/suggest", (c) => {
    const g = o.graph;
    if (!g) return c.json({ error: "グラフがありません（npm run graph:build で作成）", code: "no_graph" }, 404);
    const names = (c.req.query("cards") ?? "")
      .split(/[\n|、,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.length === 0) return c.json({ error: "カード名を指定してください" }, 400);
    const seeds = new Map<number, number>();
    const missing: string[] = [];
    for (const name of names) {
      const hit = g.findCards(name)[0];
      if (hit?.cardId != null) seeds.set(hit.cardId, (seeds.get(hit.cardId) ?? 0) + 1);
      else missing.push(name);
    }
    const civs = CIVS.filter((x) => (c.req.query("civs") ?? "").includes(x));
    const format = c.req.query("format") === "advance" ? "advance" : "original";
    const limit = Math.min(60, Math.max(1, Number(c.req.query("limit") ?? 20) || 20));
    const only = c.req.query("sim") === "1" ? simIds(o.dbOf()) : undefined;
    const out = seeds.size ? g.suggest(seeds, { format, civs: civs.length ? civs : undefined, limit, only }) : [];
    const body: GraphSuggestResponse = {
      seeds: [...seeds.keys()].map((id) => ({ cardId: id, name: g.card(id)?.label ?? String(id) })),
      missing,
      items: out.map((s) => ({
        cardId: s.cardId,
        name: s.name,
        score: s.score,
        winRate: g.cardWinRate.get(s.cardId) ?? null,
        civs: s.attrs.civs ?? [],
        cost: s.attrs.cost ?? null,
        type: (s.attrs.types ?? []).join("/"),
        reasons: s.reasons,
      })),
    };
    return c.json(body);
  });

  app.get("/api/graph/profile", (c) => {
    const g = o.graph;
    if (!g) return c.json({ error: "グラフがありません（npm run graph:build で作成）", code: "no_graph" }, 404);
    const id = Number(c.req.query("id"));
    const hit = Number.isInteger(id) && id > 0 ? g.card(id) : g.findCards(c.req.query("name") ?? "")[0];
    if (hit?.cardId == null) return c.json({ error: "見つかりませんでした" }, 404);
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 60) || 60));
    const body: GraphProfileResponse = {
      card: { cardId: hit.cardId, name: hit.label },
      winRate: g.cardWinRate.get(hit.cardId) ?? null,
      edges: g.profile(hit.cardId).slice(0, limit),
    };
    return c.json(body);
  });

  // ---------------------------------------------------------------- evolve runs
  const dir = o.evolveDir;
  app.get("/api/evolve/runs", (c) => {
    if (!dir) return c.json({ runs: [] as EvolveRunSummary[] });
    const results = [...findRuns(dir)].flatMap(([id, path]) => {
      const r = readResult(path);
      return r ? [{ id, path, r }] : [];
    });
    const names = briefs(
      o.engineOf(o.dbOf()),
      results.flatMap((x) => x.r.seeds),
    );
    const runs = results.map((x) => summarize(x.id, x.path, x.r, names)).sort((a, b) => b.time.localeCompare(a.time));
    return c.json({ runs });
  });

  app.get("/api/evolve/run", (c) => {
    const id = c.req.query("id") ?? "";
    if (!dir || !SAFE_ID.test(id) || id.split("/").some((s) => s === "." || s === "..")) return c.json({ error: "不正な id です" }, 400);
    const path = findRuns(dir).get(id);
    const r = path ? readResult(path) : null;
    if (!path || !r) return c.json({ error: "見つかりませんでした" }, 404);
    const ids = [
      ...r.seeds,
      ...Object.keys(r.initial.deck),
      ...Object.keys(r.final.deck),
      ...r.opponents.flatMap((x) => x.deck),
      ...r.rounds.flatMap((x) => x.tried.flatMap((t) => [t.out, t.in])),
    ];
    const cards = briefs(o.engineOf(o.dbOf()), ids);
    const body: EvolveRunDetail = {
      ...summarize(id, path, r, cards),
      seed: r.seed,
      seedIds: r.seeds,
      initial: r.initial,
      final: r.final,
      opponentDecks: r.opponents,
      roundList: r.rounds,
      cards,
    };
    return c.json(body);
  });
}
