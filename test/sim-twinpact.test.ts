import { describe, expect, it } from "vitest";
import { legalActions } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { ismctsAgent } from "../src/sim/agents/ismcts.js";
import { fromCardItem, type CardItemLike, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { playGame, replay } from "../src/sim/runner.js";

const vanilla = (id: string, civs: Civ[], cost = 2, power = 2000): SimCard => ({
  id,
  name: `V${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities: [],
});

const twinBoost: CardItemLike = {
  id: 9001,
  name: "ネオ・ボルシャック・ドラゴン / ボルシャックゾーン",
  civs: ["火", "自然"],
  minCost: 2,
  faces: [
    {
      name: "ネオ・ボルシャック・ドラゴン",
      type: "クリーチャー",
      civs: ["火"],
      cost: 8,
      power: 11000,
      abilities: ["W・ブレイカー"],
    },
    {
      name: "ボルシャックゾーン",
      type: "呪文",
      civs: ["自然"],
      cost: 2,
      power: null,
      abilities: ["自分の山札の上から１枚目をマナゾーンに置く。"],
    },
  ],
};

const twinCharger: CardItemLike = {
  id: 9002,
  name: "聖沌忍者 シャーリーシー / シャーリー・チャージャー",
  civs: ["光"],
  minCost: 3,
  faces: [
    {
      name: "聖沌忍者 シャーリーシー",
      type: "クリーチャー",
      civs: ["光"],
      cost: 7,
      power: 8500,
      abilities: ["ブロッカー", "W・ブレイカー"],
    },
    {
      name: "シャーリー・チャージャー",
      type: "呪文",
      civs: ["光"],
      cost: 3,
      power: null,
      abilities: ["カードを１枚引く。", "チャージャー"],
    },
  ],
};

const twinTriggerSpell: CardItemLike = {
  id: 9003,
  name: "テスト獣 / テストトリガー呪文",
  civs: ["水"],
  minCost: 2,
  faces: [
    {
      name: "テスト獣",
      type: "クリーチャー",
      civs: ["水"],
      cost: 5,
      power: 5000,
      abilities: [],
    },
    {
      name: "テストトリガー呪文",
      type: "呪文",
      civs: ["水"],
      cost: 2,
      power: null,
      abilities: ["S・トリガー", "カードを１枚引く。"],
    },
  ],
};

describe("twinpact support", () => {
  it("converts twinpact cards with combined mana civs and independent face payments", () => {
    const c = fromCardItem(twinBoost);
    expect(c.civs).toEqual(["火", "自然"]);
    expect(c.creatureCivs).toEqual(["火"]);
    expect(c.cost).toBe(8);
    expect(c.power).toBe(11000);
    expect(c.spellFace?.name).toBe("ボルシャックゾーン");
    expect(c.spellFace?.civs).toEqual(["自然"]);
    expect(c.spellFace?.cost).toBe(2);
  });

  it("taps multicolor twinpact into mana, casts the spell face, and sends charger twinpact to mana", () => {
    const boost = fromCardItem(twinBoost);
    const charger = fromCardItem(twinCharger);
    const g = new Game({
      decks: [Array.from({ length: 40 }, () => boost), Array.from({ length: 40 }, () => charger)],
      seed: 1,
      first: 0,
    });
    const p0 = g.state.players[0];
    // Multicolor twinpact enters mana tapped
    g.step({ type: "charge", iid: p0.hand[0]! });
    expect(p0.mana[0]!.tapped).toBe(true);

    // Give 2 untapped Nature mana and verify spell face is castable while 8-cost creature face is not
    p0.mana[0]!.tapped = false;
    const extra = p0.deck.shift()!;
    p0.mana.push({ iid: extra, tapped: false });
    const moves = legalActions(g.state);
    expect(moves.some((a) => a.type === "cast")).toBe(true);
    expect(moves.some((a) => a.type === "summon")).toBe(false);

    const castMove = moves.find((a) => a.type === "cast")!;
    const manaBefore = p0.mana.length;
    g.step(castMove);
    expect(p0.mana.length).toBe(manaBefore + 1); // ボルシャックゾーン ramped 1

    // Now test charger twinpact on player 1: spell face goes to mana after resolving
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    const p1 = g.state.players[1];
    p1.mana.push({ iid: p1.deck.shift()!, tapped: false }, { iid: p1.deck.shift()!, tapped: false });
    g.step({ type: "charge", iid: p1.hand[0]! }); // mono-light enters untapped -> 3 untapped light mana
    const p1Cast = legalActions(g.state).find((a) => a.type === "cast")!;
    const p1ManaBefore = p1.mana.length;
    g.step(p1Cast);
    expect(p1.mana.length).toBe(p1ManaBefore + 1); // charger moved itself to mana
    expect(p1.graveyard.length).toBe(0);
  });

  it("triggers spell-face S・トリガー on a twinpact when broken from shields", () => {
    const attacker = vanilla("atk", ["火"], 2, 3000);
    const trig = fromCardItem(twinTriggerSpell);
    const g = new Game({
      decks: [Array.from({ length: 40 }, () => attacker), Array.from({ length: 40 }, () => trig)],
      seed: 2,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];
    // Put an untapped ready attacker on board for P0
    const atkIid = p0.hand.shift()!;
    p0.battle.push({ iid: atkIid, tapped: false, enteredTurn: 0 });
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atkIid, target: "player" });
    g.step({ type: "breakShield", index: 0 });

    expect(g.state.phase).toBe("trigger");
    const trigMoves = legalActions(g.state);
    const useSpell = trigMoves.find((a) => a.type === "useTrigger" && a.as === "spell");
    expect(useSpell).toBeDefined();
    const handBefore = p1.hand.length;
    g.step(useSpell!);
    // Trigger spell was cast from hand (-1) and drew 1 card (+1), ending in graveyard
    expect(p1.hand.length).toBe(handBefore);
    expect(p1.graveyard.length).toBe(1);
  });

  it("runs full games with twinpact decks under greedy and ismcts cleanly", () => {
    const boost = fromCardItem(twinBoost);
    const charger = fromCardItem(twinCharger);
    const trig = fromCardItem(twinTriggerSpell);
    const d0 = [...Array.from({ length: 20 }, () => boost), ...Array.from({ length: 20 }, () => vanilla("f", ["火"], 2, 2000))];
    const d1 = [...Array.from({ length: 20 }, () => charger), ...Array.from({ length: 20 }, () => trig)];
    const rec = playGame({
      decks: [d0, d1],
      agents: [ismctsAgent({ budget: 16 }), greedyAgent()],
      seed: 99,
      check: true,
    });
    expect(replay(rec)).toEqual(rec.events);
  });
});
