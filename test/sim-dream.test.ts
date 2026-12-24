import { describe, expect, it } from "vitest";
import { legalActions } from "../src/sim/actions.js";
import { fromCardItem, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";

const creature = (id: string, name: string, dream = false): SimCard => ({
  id,
  name,
  civs: ["火"],
  cost: 1,
  power: 1000,
  type: "creature",
  abilities: [],
  ...(dream ? { dream: true as const } : {}),
});
const filler = creature("f", "Filler");
const deck = (head: SimCard[]) => [...head, ...Array.from({ length: 40 - head.length }, () => filler)];

/** Player 0 in main phase with `onBoard` in the battle zone, `inHand` in hand and plenty of untapped mana. */
function setup(onBoard: SimCard, inHand: SimCard) {
  const g = new Game({ decks: [deck([onBoard, inHand]), deck([])], seed: 1, first: 0 });
  const s = g.state;
  const p0 = s.players[0];
  const take = (card: SimCard, exclude: number[] = []) => {
    const iid = s.instances.find((x) => x.owner === 0 && x.card === card && !exclude.includes(x.iid))!.iid;
    p0.deck = p0.deck.filter((x) => x !== iid);
    p0.hand = p0.hand.filter((x) => x !== iid);
    p0.shields = p0.shields.filter((x) => x !== iid);
    return iid;
  };
  const boardIid = take(onBoard);
  const handIid = take(inHand, [boardIid]);
  p0.battle.push({ iid: boardIid, tapped: false, enteredTurn: 0 });
  p0.hand.push(handIid);
  p0.mana = p0.deck.splice(0, 5).map((iid) => ({ iid, tapped: false }));
  s.phase = "main";
  s.decider = 0;
  return { g, handIid };
}
const canSummon = (g: Game, iid: number) => legalActions(g.state).some((a) => a.type === "summon" && a.iid === iid);

describe("ドリーム・クリーチャー: one of the same name in the battle zone", () => {
  it("cannot summon a second ドリーム・クリーチャー of the same name", () => {
    const dream = creature("d", "鬼ヶ伝双 VSジャオウガ", true);
    const { g, handIid } = setup(dream, dream);
    expect(canSummon(g, handIid)).toBe(false);
    expect(() => g.step({ type: "summon", iid: handIid })).toThrow();
  });

  it("can summon a ドリーム・クリーチャー of a different name", () => {
    const { g, handIid } = setup(creature("d1", "鬼ヶ伝双 VSジャオウガ", true), creature("d2", "鬼ヶ覇覇覇 ジャオウガ", true));
    expect(canSummon(g, handIid)).toBe(true);
  });

  it("non-ドリーム creatures of the same name are unaffected", () => {
    const c = creature("c", "カンゴク入道");
    const { g, handIid } = setup(c, c);
    expect(canSummon(g, handIid)).toBe(true);
  });

  it("marks cards whose type is ドリーム・クリーチャー", () => {
    const base = { id: 1, name: "X", civs: ["火"], minCost: 5 };
    expect(fromCardItem({ ...base, faces: [{ type: "ドリーム・クリーチャー", power: 7000, abilities: [] }] }).dream).toBe(true);
    expect(fromCardItem({ ...base, faces: [{ type: "クリーチャー", power: 7000, abilities: [] }] }).dream).toBeUndefined();
  });
});
