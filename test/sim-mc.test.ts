import { describe, expect, it } from "vitest";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { ismctsAgent } from "../src/sim/agents/ismcts.js";
import { mcAgent } from "../src/sim/agents/mc.js";
import type { Civ, SimCard } from "../src/sim/cards.js";
import { determinizeState, Game } from "../src/sim/engine.js";
import { evaluateState } from "../src/sim/eval.js";
import { Rng } from "../src/sim/rng.js";
import { playGame, replay } from "../src/sim/runner.js";
import { cardCount } from "../src/sim/state.js";
import { buildTimeline } from "../src/sim/timeline.js";
import { accuracyOf, fitEvalWeights, type Sample } from "../src/sim/tune-eval.js";

const card = (id: string, civs: Civ[], cost: number, power: number, abilities: SimCard["abilities"] = []): SimCard => ({
  id,
  name: `C${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities,
});

const mixedDeck = (): SimCard[] => [
  ...Array.from({ length: 10 }, () => card("a", ["火"], 2, 2000, [{ kind: "speedAttacker" }])),
  ...Array.from({ length: 10 }, () => card("b", ["火"], 3, 3000, [{ kind: "shieldTrigger" }])),
  ...Array.from({ length: 10 }, () => card("c", ["火"], 4, 6000, [{ kind: "breaker", shields: 2 }])),
  ...Array.from({ length: 10 }, () => card("d", ["火"], 5, 5000, [{ kind: "blocker" }])),
];

describe("determinizeState and mcAgent", () => {
  it("preserves viewer's hand and all zone sizes while shuffling hidden zones", () => {
    const g = new Game({ decks: [mixedDeck(), mixedDeck()], seed: 1, first: 0 });
    const handBefore = g.state.players[0].hand.map((iid) => g.state.instances[iid]!.card.id);
    const det = determinizeState(g.state, 0, new Rng(99));

    expect(det.players[0].hand.map((iid) => det.instances[iid]!.card.id)).toEqual(handBefore);
    expect(cardCount(det.players[0])).toBe(40);
    expect(cardCount(det.players[1])).toBe(40);
    // Original state must remain untouched
    expect(g.state.players[0].hand.map((iid) => g.state.instances[iid]!.card.id)).toEqual(handBefore);
  });

  it("plays a valid replayable game and records rollout scores for the timeline", () => {
    const rec = playGame({
      decks: [mixedDeck(), mixedDeck()],
      agents: [mcAgent({ budget: 12 }), greedyAgent()],
      seed: 123,
      check: true,
    });
    expect(rec.winner !== undefined).toBe(true);
    expect(replay(rec)).toEqual(rec.events);

    const scoredActions = rec.actions.filter((a) => a.scores && a.scores.length > 0);
    expect(scoredActions.length).toBeGreaterThan(0);

    const steps = buildTimeline(rec);
    const scoredSteps = steps.filter((s) => s.decision?.legal.some((l) => l.winRate !== undefined));
    expect(scoredSteps.length).toBe(scoredActions.length);
  });

  it("evaluates board states symmetrically, fits weights, and runs ismcts cleanly", () => {
    const g = new Game({ decks: [mixedDeck(), mixedDeck()], seed: 5, first: 0 });
    const v0 = evaluateState(g.state, 0);
    const v1 = evaluateState(g.state, 1);
    expect(v0).toBeGreaterThan(0);
    expect(v0).toBeLessThan(1);
    expect(v0 + v1).toBeCloseTo(1, 5);

    const synthetic: Sample[] = [
      { features: [3, 0, 2, 10, 2, 1, 1, 1, 2, 0, 2, 0, 0, 1], label: 1 },
      { features: [-3, 1, -2, -10, -2, -1, -1, -1, -2, 1, -2, 1, 0, -1], label: 0 },
    ];
    const fitted = fitEvalWeights(synthetic, { epochs: 80 });
    expect(accuracyOf(synthetic, fitted)).toBe(1);

    const rec = playGame({
      decks: [mixedDeck(), mixedDeck()],
      agents: [ismctsAgent({ budget: 24 }), greedyAgent()],
      seed: 321,
      check: true,
    });
    expect(replay(rec)).toEqual(rec.events);
    expect(rec.actions.some((a) => a.scores && a.scores.length > 0)).toBe(true);
  });
});
