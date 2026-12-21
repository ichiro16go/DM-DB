import { describe, expect, it } from "vitest";
import { legalActions } from "../src/sim/actions.js";
import type { SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";

const creature = (id: string, extra: Partial<SimCard> = {}): SimCard => ({
  id,
  name: id,
  civs: ["水"],
  cost: 1,
  power: 2000,
  type: "creature",
  abilities: [],
  ...extra,
});

const vanillas = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => creature(`${prefix}${i}`));

/** Summoning a 魔導具 creature offers 夢幻無月の門; whatever the answer, the game must go back to the main phase. */
function setup() {
  const madogu = creature("madogu", { races: ["魔導具"] });
  const gate = creature("gate", { cost: 8, abilities: [{ kind: "mugetsu", trigger: "madoguPlay", count: 1 }] });
  const g = new Game({ decks: [[madogu, gate, ...vanillas("a", 18)], vanillas("b", 20)], seed: 1, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
  const s = g.state;
  const idOf = (name: string) => s.instances.find((x) => x.owner === 0 && x.card.name === name)!.iid;
  const madoguId = idOf("madogu");
  const gateId = idOf("gate");
  const p0 = s.players[0];
  const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((iid) => iid !== madoguId && iid !== gateId);
  p0.hand = [madoguId, gateId];
  p0.mana = rest.slice(0, 3).map((iid) => ({ iid, tapped: false }));
  p0.shields = rest.slice(3, 5);
  p0.deck = rest.slice(5);
  s.phase = "main";
  g.step({ type: "summon", iid: madoguId });
  expect(s.phase).toBe("mugetsu");
  return { g, s, gateId };
}

describe("夢幻無月の門 after summoning a 魔導具 creature", () => {
  it("goes back to the main phase when declined", () => {
    const { g, s } = setup();
    g.step({ type: "doneMugetsu" });
    expect(s.phase).toBe("main");
    expect(s.decider).toBe(0);
    expect(legalActions(s)).toContainEqual({ type: "endMain" });
  });

  it("goes back to the main phase when used", () => {
    const { g, s, gateId } = setup();
    g.step({ type: "useMugetsu", iid: gateId });
    expect(s.players[0].battle.map((c) => c.iid)).toEqual([gateId]);
    expect(s.phase).toBe("main");
    expect(s.decider).toBe(0);
  });
});
