import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, legalActions } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { playGame } from "../src/sim/runner.js";
import { cardCount, isSealed } from "../src/sim/state.js";

const hasDb = existsSync(DEFAULT_DB_PATH);

const vanilla = (id: string, civs: Civ[], cost: number, power = 2000, races?: string[]): SimCard => ({
  id,
  name: `V${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities: [],
  ...(races ? { races } : {}),
});

let cachedDb: { engine: SearchEngine; resolver: CardResolver } | null = null;
function loadDbCard(name: string): SimCard {
  if (!cachedDb) {
    const db = openDb(DEFAULT_DB_PATH);
    cachedDb = { engine: new SearchEngine(db), resolver: new CardResolver(db) };
  }
  const r = cachedDb.resolver.resolve(name);
  if (!r.cardId) throw new Error(`not found: ${name}`);
  return fromCardItem(cachedDb.engine.card(r.cardId)!);
}

const CROSIS_BIKE_LIST: [number, string][] = [
  [4, "燃える禁断 ドルマゲドンW"],
  [4, "轟速 ザ・ドック"],
  [4, "冥土人形クリン・ラビィ"],
  [4, "凶怖覇王 ブラックXENARCH"],
  [4, "覇帝なき侵略 レッドゾーンF"],
  [3, "終末の時計 ザ・クロック"],
  [1, "逆転の影ガレック"],
  [3, "影速 ザ・トリッパー"],
  [3, "超次元の王家"],
  [2, "忍蛇の聖沌 c0br4"],
  [3, "禁断の轟速 ブラックゾーン"],
  [3, "禁断の超轟速 バイオレットゾーン"],
  [2, "龍装者 バルチュリス"],
];

describe.skipIf(!hasDb)("【テスト】クローシスバイク (u-bfb2708d)", () => {
  it("loads all 40 cards in the deck without UnsupportedCardError", () => {
    let total = 0;
    for (const [cnt, name] of CROSIS_BIKE_LIST) {
      const card = loadDbCard(name);
      expect(card.name).toBeTruthy();
      total += cnt;
    }
    expect(total).toBe(40);
  });

  it("燃える禁断 ドルマゲドンW seals itself with 4 cards on enter and unseals 1 per matching-civ コマンド", () => {
    const dolma = loadDbCard("燃える禁断 ドルマゲドンW");
    const dock = loadDbCard("轟速 ザ・ドック");
    const d0 = [dolma, dock, ...Array.from({ length: 18 }, (_, i) => vanilla(`a${i}`, ["火", "闇"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
    const g = new Game({ decks: [d0, d1], seed: 1, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const dolmaId = s.instances.find((x) => x.owner === 0 && x.card.name === "燃える禁断 ドルマゲドンW")!.iid;
    const dockId = s.instances.find((x) => x.owner === 0 && x.card.name === "轟速 ザ・ドック")!.iid;
    const p0 = s.players[0];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== dolmaId && id !== dockId);
    p0.hand = [dolmaId, dockId, rest[0]!];
    p0.mana = rest.slice(1, 7).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(7, 9);
    p0.deck = rest.slice(9);
    s.phase = "main";

    g.step({ type: "summon", iid: dolmaId });
    // Discard 1 from hand (pick prompt)
    if (g.state.phase === "effect" && g.state.prompt?.type === "pick") {
      g.step({ type: "pick", iid: rest[0]! });
    }
    const dolmaC = p0.battle.find((c) => c.iid === dolmaId)!;
    expect(isSealed(dolmaC)).toBe(true);
    expect(dolmaC.seals?.length).toBe(4);
    expect(attackTargets(s, dolmaC).length).toBe(0); // ignored while sealed

    // Summon 火 コマンド (轟速 ザ・ドック) → removes 1 seal
    g.step({ type: "summon", iid: dockId });
    expect(dolmaC.seals?.length).toBe(3);
    expect(cardCount(p0)).toBe(20);
  });

  it("覇帝なき侵略 レッドゾーンF invades onto Fire コマンド, untaps and destroys top card at attack end", () => {
    const rzf = loadDbCard("覇帝なき侵略 レッドゾーンF");
    const dock = loadDbCard("轟速 ザ・ドック");
    const d0 = [rzf, dock, ...Array.from({ length: 18 }, (_, i) => vanilla(`a${i}`, ["火"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
    const g = new Game({ decks: [d0, d1], seed: 2, first: 0, config: { deckSize: 20, shields: 4, initialHand: 3 } });
    const s = g.state;
    const rzfId = s.instances.find((x) => x.owner === 0 && x.card.name === "覇帝なき侵略 レッドゾーンF")!.iid;
    const dockId = s.instances.find((x) => x.owner === 0 && x.card.name === "轟速 ザ・ドック")!.iid;
    const p0 = s.players[0];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== rzfId && id !== dockId);
    p0.battle = [{ iid: dockId, tapped: false, enteredTurn: 0 }];
    p0.hand = [rzfId];
    p0.mana = rest.slice(0, 4).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(4, 8);
    p0.deck = rest.slice(8);
    s.phase = "attack";

    g.step({ type: "attack", attacker: dockId, target: "player" });
    expect(s.phase).toBe("invasion");
    g.step({ type: "invade", iid: rzfId });
    expect(p0.battle.some((c) => c.iid === rzfId && c.under?.includes(dockId))).toBe(true);
    // Break 2 shields (W・ブレイカー)
    while (g.state.phase === "breakShield") g.step({ type: "breakShield", index: 0 });
    expect(s.players[1].shields.length).toBe(2);
    // At attackEnd: untaps and destroys top card (レッドゾーンF), leaving 轟速 ザ・ドック untapped!
    expect(s.phase).toBe("attack");
    expect(p0.graveyard.includes(rzfId)).toBe(true);
    const remainingDock = p0.battle.find((c) => c.iid === dockId);
    expect(remainingDock).toBeDefined();
    expect(remainingDock!.tapped).toBe(false);
    expect(cardCount(p0)).toBe(20);
  });

  it("終末の時計 ザ・クロック skips the rest of the turn when triggered from shields", () => {
    const clock = loadDbCard("終末の時計 ザ・クロック");
    const d0 = Array.from({ length: 20 }, (_, i) => vanilla(`a${i}`, ["火"], 2, 3000));
    const d1 = [clock, ...Array.from({ length: 19 }, (_, i) => vanilla(`b${i}`, ["水"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 3, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const clockId = s.instances.find((x) => x.owner === 1 && x.card.name === "終末の時計 ザ・クロック")!.iid;
    const p0 = s.players[0];
    const p1 = s.players[1];
    const atk1 = p0.deck.pop()!;
    const atk2 = p0.deck.pop()!;
    p0.battle = [
      { iid: atk1, tapped: false, enteredTurn: 0 },
      { iid: atk2, tapped: false, enteredTurn: 0 },
    ];
    const rest1 = [...p1.deck, ...p1.hand, ...p1.shields].filter((id) => id !== clockId);
    p1.shields = [clockId, rest1[0]!];
    p1.deck = rest1.slice(1, 16);
    p1.hand = rest1.slice(16);
    s.phase = "attack";

    g.step({ type: "attack", attacker: atk1, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("trigger");
    g.step({ type: "useTrigger", iid: clockId });
    // Clock entered → skipped rest of turn 1 → now turn 2 (player 1's turn)!
    expect(s.turn).toBe(2);
    expect(s.active).toBe(1);
    expect(p1.battle.some((c) => c.iid === clockId)).toBe(true);
  });

  it("超次元の王家 supports パンドラ・シフト to hyperspatial (+draw2 discard1) and summonFromHyperspatial", () => {
    const royal = loadDbCard("超次元の王家");
    const d0 = [royal, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["水", "火"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
    const g = new Game({ decks: [d0, d1], seed: 4, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const royalId = s.instances.find((x) => x.owner === 0 && x.card.name === "超次元の王家")!.iid;
    const p0 = s.players[0];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== royalId);
    p0.hand = [royalId];
    p0.mana = rest.slice(0, 6).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(6, 8);
    p0.deck = rest.slice(8);
    s.phase = "main";

    g.step({ type: "pandoraShift", iid: royalId });
    // Drew 2, now discard 1
    if (g.state.phase === "effect" && g.state.prompt?.type === "pick") {
      g.step({ type: "pick", iid: g.state.prompt.candidates[0]! });
    }
    expect(p0.hyperspatial.includes(royalId)).toBe(true);
    expect(p0.hand.length).toBe(1);

    // Now summon 超次元の王家 from hyperspatial using remaining 4 untapped mana
    g.step({ type: "summonFromHyperspatial", iid: royalId });
    if (g.state.phase === "effect" && g.state.prompt?.type === "pick") {
      g.step({ type: "pick", iid: g.state.prompt.candidates[0]! });
    }
    expect(p0.battle.some((c) => c.iid === royalId)).toBe(true);
    expect(p0.hyperspatial.includes(royalId)).toBe(false);
    expect(cardCount(p0)).toBe(20);
  });

  it("龍装者 バルチュリス enters from hand after the 2nd attack of the turn", () => {
    const bal = loadDbCard("龍装者 バルチュリス");
    const d0 = [bal, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["火"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
    const g = new Game({ decks: [d0, d1], seed: 5, first: 0, config: { deckSize: 20, shields: 4, initialHand: 3 } });
    const s = g.state;
    const balId = s.instances.find((x) => x.owner === 0 && x.card.name === "龍装者 バルチュリス")!.iid;
    const p0 = s.players[0];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== balId);
    p0.battle = [
      { iid: rest[0]!, tapped: false, enteredTurn: 0 },
      { iid: rest[1]!, tapped: false, enteredTurn: 0 },
    ];
    p0.hand = [balId];
    p0.shields = rest.slice(2, 6);
    p0.deck = rest.slice(6);
    s.phase = "attack";

    // 1st attack: no バルチュリス trigger
    g.step({ type: "attack", attacker: rest[0]!, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("attack");
    expect(p0.battle.some((c) => c.iid === balId)).toBe(false);

    // 2nd attack: バルチュリス triggers after attack!
    g.step({ type: "attack", attacker: rest[1]!, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("optional");
    g.step({ type: "yes" });
    expect(p0.battle.some((c) => c.iid === balId)).toBe(true);
    expect(cardCount(p0)).toBe(20);
  });

  it("plays a complete 40-card クローシスバイク mirror match cleanly with greedyAgent", () => {
    const deck: SimCard[] = [];
    for (const [cnt, name] of CROSIS_BIKE_LIST) {
      const c = loadDbCard(name);
      for (let i = 0; i < cnt; i++) deck.push(c);
    }
    expect(deck.length).toBe(40);
    const rec = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed: 77 });
    expect(["directAttack", "deckOut", "specialWin", "turnLimit", "loopLimit"]).toContain(rec.reason);
    expect(rec.turns).toBeGreaterThan(2);
  });
});
