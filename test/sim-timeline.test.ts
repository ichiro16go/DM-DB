import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { randomAgent } from "../src/sim/agents/random.js";
import type { Civ, SimCard } from "../src/sim/cards.js";
import { playGame, summarize } from "../src/sim/runner.js";
import { buildTimeline, formatAction, shortAbilityTags } from "../src/sim/timeline.js";
import { registerSimRoutes } from "../src/server/sim-api.js";
import type { AppEnv } from "../src/server/app.js";

const card = (id: string, civs: Civ[], cost: number, power: number, abilities: SimCard["abilities"] = []): SimCard => ({
  id,
  name: `テスト${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities,
});

const deckOf = (c: SimCard, n = 40) => Array.from({ length: n }, () => c);

describe("sim timeline", () => {
  it("builds a step-by-step replay with legal choices and diffs", () => {
    const f2 = card("f2", ["火"], 2, 2000, [{ kind: "speedAttacker" }]);
    const w3 = card("w3", ["水"], 3, 3000, [{ kind: "blocker" }, { kind: "shieldTrigger" }]);
    const record = playGame({
      decks: [deckOf(f2), deckOf(w3)],
      agents: [greedyAgent(), randomAgent],
      seed: 42,
    });

    const steps = buildTimeline(record);
    expect(steps.length).toBe(record.actions.length + 1);
    expect(steps[0]!.decision).toBeNull();
    expect(steps[0]!.index).toBe(0);

    for (let i = 1; i < steps.length; i++) {
      const st = steps[i]!;
      expect(st.decision).not.toBeNull();
      const chosen = st.decision!.legal.filter((c) => c.chosen);
      expect(chosen.length).toBe(1);
    }

    const last = steps[steps.length - 1]!;
    expect(last.state.phase).toBe("over");
    expect(last.state.winner).toBe(record.winner);

    const summonStep = steps.find((s) => s.decision?.action.type === "summon");
    expect(summonStep).toBeDefined();
    expect(summonStep!.diff.added.length).toBeGreaterThan(0);
    expect(summonStep!.diff.paidMana.length).toBeGreaterThan(0);

    expect(shortAbilityTags(f2)).toContain("SA");
    expect(shortAbilityTags(w3)).toEqual(["ブロッカー", "ST"]);
    expect(formatAction(steps[0]!.state, { type: "skipCharge" })).toBe("マナチャージしない");
  });
});

describe("sim API routes", () => {
  it("lists runs, returns game metadata and full records, and blocks invalid paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dm-sim-api-"));
    try {
      const f2 = card("f2", ["火"], 2, 2000);
      const rec = playGame({ decks: [deckOf(f2), deckOf(f2)], agents: [greedyAgent(), greedyAgent()], seed: 7 });
      const runDir = join(dir, "2026-12-12T17-00-00");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "game-0001.json"), JSON.stringify(rec));
      writeFileSync(join(runDir, "summary.json"), JSON.stringify({ seed: 7, ...summarize([rec]) }));

      const app = new Hono<AppEnv>();
      registerSimRoutes(app, dir);

      const runsRes = await app.request("/api/sim/runs");
      expect(runsRes.status).toBe(200);
      const runsBody = (await runsRes.json()) as { runs: { id: string; gamesCount: number }[] };
      expect(runsBody.runs).toHaveLength(1);
      expect(runsBody.runs[0]!.id).toBe("2026-12-12T17-00-00");
      expect(runsBody.runs[0]!.gamesCount).toBe(1);

      const runRes = await app.request("/api/sim/runs/2026-12-12T17-00-00");
      expect(runRes.status).toBe(200);
      const runBody = (await runRes.json()) as { games: { id: string; turns: number }[] };
      expect(runBody.games).toHaveLength(1);
      expect(runBody.games[0]!.id).toBe("game-0001");
      expect(runBody.games[0]!.turns).toBe(rec.turns);

      const gameRes = await app.request("/api/sim/runs/2026-12-12T17-00-00/games/game-0001");
      expect(gameRes.status).toBe(200);
      const gameBody = (await gameRes.json()) as { seed: number; actions: unknown[] };
      expect(gameBody.seed).toBe(7);
      expect(gameBody.actions.length).toBe(rec.actions.length);

      const badRes = await app.request("/api/sim/runs/2026-12-12T17-00-00/games/summary");
      expect(badRes.status).toBe(400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
