import { describe, expect, it } from "vitest";
import type { Action } from "../src/sim/actions.js";
import { chooseBreak } from "../src/sim/agents/agent.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { Rng } from "../src/sim/rng.js";
import type { PlayerView } from "../src/sim/view.js";

const breaks = (n: number): Action[] => Array.from({ length: n }, (_, index) => ({ type: "breakShield", index }));

describe("break-shield choice", () => {
  it("breaks a face-up G城 before face-down shields", () => {
    expect(chooseBreak(breaks(5), [4])).toEqual({ type: "breakShield", index: 4 });
  });

  it("falls back to the first shield when nothing is face-up", () => {
    expect(chooseBreak(breaks(5), [])).toEqual({ type: "breakShield", index: 0 });
  });

  it("greedy agent targets the opponent's face-up shield", () => {
    const side = { battle: [], mana: [], graveyard: [], handCount: 5, deckCount: 30, shieldCount: 5 };
    const view = {
      me: 0,
      turn: 9,
      myTurn: true,
      phase: "breakShield",
      attack: null,
      triggers: [],
      prompt: null,
      hand: [],
      self: side,
      opponent: { ...side, faceUpShieldIndexes: [3] },
      chargesLeft: 0,
    } as unknown as PlayerView;
    expect(greedyAgent().choose(view, breaks(5), new Rng(1))).toEqual({ type: "breakShield", index: 3 });
  });
});
