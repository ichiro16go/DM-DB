/**
 * HTTP routes for browsing local simulation runs and game records (`data/sim/<runId>/`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { GameRecord, Summary } from "../sim/runner.js";
import type { EndReason, PlayerId } from "../sim/state.js";
import type { AppEnv } from "./app.js";

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const GAME_FILE = /^(game-\d+)\.json$/;

export interface SimRunSummary {
  id: string;
  gamesCount: number;
  summary: (Summary & { seed?: number; decks?: string[][] }) | null;
}

export interface SimGameMeta {
  id: string;
  seed: number;
  agents: [string, string];
  first: PlayerId;
  winner: PlayerId | null;
  reason: EndReason;
  turns: number;
  actions: number;
}

function safeSegment(s: string): string | null {
  if (!s || s === "." || s === ".." || !SAFE_SEGMENT.test(s)) return null;
  return s;
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function listGameIds(runDir: string): string[] {
  if (!existsSync(runDir)) return [];
  return readdirSync(runDir)
    .map((f) => GAME_FILE.exec(f)?.[1] ?? null)
    .filter((id): id is string => id !== null)
    .sort();
}

export function registerSimRoutes(app: Hono<AppEnv>, simDir: string) {
  app.get("/api/sim/runs", (c) => {
    if (!existsSync(simDir)) return c.json({ runs: [] as SimRunSummary[] });
    const entries = readdirSync(simDir)
      .filter((name) => {
        if (!safeSegment(name)) return false;
        try {
          return statSync(join(simDir, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort()
      .reverse();

    const runs: SimRunSummary[] = entries.map((id) => {
      const dir = join(simDir, id);
      const gameIds = listGameIds(dir);
      const summary = readJson<Summary & { seed?: number; decks?: string[][] }>(join(dir, "summary.json"));
      return { id, gamesCount: gameIds.length, summary };
    });
    return c.json({ runs });
  });

  app.get("/api/sim/runs/:runId", (c) => {
    const runId = safeSegment(c.req.param("runId"));
    if (!runId) return c.json({ error: "不正な runId です" }, 400);
    const dir = join(simDir, runId);
    if (!existsSync(dir)) return c.json({ error: "対戦結果が見つかりません" }, 404);

    const summary = readJson<Summary & { seed?: number; decks?: string[][] }>(join(dir, "summary.json"));
    const games: SimGameMeta[] = [];
    for (const id of listGameIds(dir)) {
      const rec = readJson<GameRecord>(join(dir, `${id}.json`));
      if (!rec) continue;
      games.push({
        id,
        seed: rec.seed,
        agents: rec.agents,
        first: rec.first,
        winner: rec.winner,
        reason: rec.reason,
        turns: rec.turns,
        actions: rec.actions.length,
      });
    }
    return c.json({ id: runId, summary, games });
  });

  app.get("/api/sim/runs/:runId/games/:gameId", (c) => {
    const runId = safeSegment(c.req.param("runId"));
    const gameId = safeSegment(c.req.param("gameId"));
    if (!runId || !gameId || !/^game-\d+$/.test(gameId)) return c.json({ error: "不正な ID です" }, 400);
    const path = join(simDir, runId, `${gameId}.json`);
    const rec = readJson<GameRecord>(path);
    if (!rec) return c.json({ error: "棋譜が見つかりません" }, 404);
    return c.json(rec);
  });
}
