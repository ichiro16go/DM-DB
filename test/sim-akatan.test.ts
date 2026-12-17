import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, effectiveCreaturePayment } from "../src/sim/actions.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { cardCount } from "../src/sim/state.js";

const hasDb = existsSync(DEFAULT_DB_PATH);

const vanilla = (id: string, civs: Civ[], cost: number, power = 2000): SimCard => ({
  id,
  name: `V${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities: [],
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

/** meta/decklists/49428-4.txt */
const AKATAN_LIST: [number, string][] = [
  [4, "ロウゴク童子"],
  [4, "凶戦士ブレイズ・クロー"],
  [4, "グレイト“Ｓ-駆”"],
  [4, "クミタテ・チュリス"],
  [3, "ブンブン・チュリス"],
  [1, "ドリル・スコール"],
  [4, "爆衆 マキシ-2"],
  [4, "魔誕獣ヤミノストライク"],
  [4, "悪名き侵略 レッドアウト"],
  [4, "楽蛇の虚 フミガルド"],
  [1, "“轟轟轟”ブランド"],
  [3, "“逆悪襲”ブランド"],
];

/**
 * Player 0 gets `cards` (by name) plus fire vanillas, player 1 fire vanillas. Zones of player 0 are
 * set from the named cards: `battle` / `hand`; the rest fill mana (`mana` cards), shields and deck.
 */
function setup(cards: string[], zones: { battle?: string[]; hand?: string[]; mana?: number; handFill?: number }) {
  const named = cards.map(loadDbCard);
  const d0 = [...named, ...Array.from({ length: 20 - named.length }, (_, i) => vanilla(`a${i}`, ["火"], 2))];
  const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
  const g = new Game({ decks: [d0, d1], seed: 7, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
  const s = g.state;
  const p0 = s.players[0];
  const all = [...p0.deck, ...p0.hand, ...p0.shields];
  const used = new Set<number>();
  const id = (name: string) => {
    const iid = all.find((x) => !used.has(x) && s.instances[x]!.card.name === name)!;
    used.add(iid);
    return iid;
  };
  const battle = (zones.battle ?? []).map(id);
  const hand = (zones.hand ?? []).map(id);
  const rest = all.filter((x) => !used.has(x) && s.instances[x]!.card.name.startsWith("V"));
  const mana = rest.splice(0, zones.mana ?? 0);
  const fill = rest.splice(0, zones.handFill ?? 0);
  p0.battle = battle.map((iid) => ({ iid, tapped: false, enteredTurn: 0 }));
  p0.hand = [...hand, ...fill];
  p0.mana = mana.map((iid) => ({ iid, tapped: false }));
  p0.shields = rest.splice(0, 2);
  p0.deck = [...rest, ...all.filter((x) => !used.has(x) && !s.instances[x]!.card.name.startsWith("V"))];
  s.phase = "main";
  return { g, s, p0, battle, hand, fill };
}

describe.skipIf(!hasDb)("赤単速攻 (meta/decklists/49428-4)", () => {
  it("loads all 40 cards", () => {
    let total = 0;
    for (const [cnt, name] of AKATAN_LIST) {
      expect(loadDbCard(name).name).toBeTruthy();
      total += cnt;
    }
    expect(total).toBe(40);
  });

  it("グレイト“Ｓ-駆”: G・G・G speed attacker with 1 card or fewer in hand, back to hand at turn end if untapped", () => {
    const { g, s, p0, hand } = setup(["グレイト“Ｓ-駆”"], { hand: ["グレイト“Ｓ-駆”"], mana: 1, handFill: 2 });
    g.step({ type: "summon", iid: hand[0]! });
    const c = p0.battle.find((x) => x.iid === hand[0])!;
    expect(p0.hand.length).toBe(2);
    expect(attackTargets(s, c)).toEqual([]); // 2 cards in hand: summoning sick
    p0.graveyard.push(p0.hand.pop()!);
    expect(attackTargets(s, c)).toContain("player");
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" }); // did not attack → untapped at the end of the turn
    expect(p0.hand).toContain(hand[0]);
    expect(cardCount(p0)).toBe(20);
  });

  it("クミタテ・チュリス: discards on attack, or is destroyed when it cannot; draws with 3 fire elements (シビルカウント)", () => {
    const { g, s, p0, battle } = setup(["クミタテ・チュリス", "凶戦士ブレイズ・クロー", "凶戦士ブレイズ・クロー"], {
      battle: ["クミタテ・チュリス", "凶戦士ブレイズ・クロー", "凶戦士ブレイズ・クロー"],
    });
    s.phase = "attack";
    p0.hand = [];
    g.step({ type: "attack", attacker: battle[0]!, target: "player" });
    // two attack abilities: resolve the discard first (the draw would otherwise give it a card to discard)
    expect(s.prompt?.type).toBe("order");
    const discardAbility = s.queue.find((q) => Array.isArray(q.effect) && q.effect[0]?.op === "discard")!;
    g.step({ type: "resolve", id: discardAbility.id });
    expect(p0.graveyard).toContain(battle[0]); // no card to discard → destroyed
    expect(p0.hand.length).toBe(1); // the draw of シビルカウント3 still resolves
  });

  it("ブンブン・チュリス stays tapped at the start of its owner's turn", () => {
    const { g, s, p0, battle } = setup(["ブンブン・チュリス"], { battle: ["ブンブン・チュリス"] });
    p0.battle[0]!.tapped = true;
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    while (s.active !== 0) g.step(s.phase === "charge" ? { type: "skipCharge" } : s.phase === "main" ? { type: "endMain" } : { type: "endAttack" });
    expect(p0.battle.find((c) => c.iid === battle[0])!.tapped).toBe(true);
  });

  it("魔誕獣ヤミノストライク: G・ゼロ with 2 fire creatures; “逆悪襲”ブランド: G・G・G -6; “轟轟轟”ブランド: free when it is the only card in hand", () => {
    const { s } = setup(["魔誕獣ヤミノストライク", "“逆悪襲”ブランド", "“轟轟轟”ブランド"], {
      hand: ["魔誕獣ヤミノストライク", "“逆悪襲”ブランド", "“轟轟轟”ブランド"],
      mana: 2,
    });
    const yami = loadDbCard("魔誕獣ヤミノストライク");
    const gyaku = loadDbCard("“逆悪襲”ブランド");
    const p0 = s.players[0];
    const [yamiId, gyakuId, gogoId] = p0.hand as [number, number, number];
    expect(effectiveCreaturePayment(s, 0, s.instances[yamiId]!.card).cost).toBe(4);
    p0.battle = p0.mana.splice(0, 2).map((m) => ({ iid: m.iid, tapped: false, enteredTurn: 0 }));
    expect(effectiveCreaturePayment(s, 0, s.instances[yamiId]!.card).cost).toBe(0);
    expect(yami.name).toBe("魔誕獣ヤミノストライク");
    // 3 cards in hand: the other two count → no G・G・G
    expect(effectiveCreaturePayment(s, 0, s.instances[gyakuId]!.card).cost).toBe(gyaku.cost);
    p0.hand = [gyakuId, yamiId];
    expect(effectiveCreaturePayment(s, 0, s.instances[gyakuId]!.card).cost).toBe(1);
    p0.hand = [gogoId, yamiId];
    expect(effectiveCreaturePayment(s, 0, s.instances[gogoId]!.card).cost).toBe(7);
    p0.hand = [gogoId];
    expect(effectiveCreaturePayment(s, 0, s.instances[gogoId]!.card).cost).toBe(0);
  });

  it("悪名き侵略 レッドアウト: fire creatures get speed attacker; another fire creature's attack lets it loot; invades onto any fire creature", () => {
    const { g, s, p0, battle, hand } = setup(["悪名き侵略 レッドアウト", "凶戦士ブレイズ・クロー", "悪名き侵略 レッドアウト"], {
      battle: ["悪名き侵略 レッドアウト", "凶戦士ブレイズ・クロー"],
      hand: ["悪名き侵略 レッドアウト"],
      handFill: 1,
    });
    const [redout, blaze] = battle as [number, number];
    p0.battle.find((c) => c.iid === blaze)!.enteredTurn = s.turn; // summoned this turn
    expect(
      attackTargets(
        s,
        p0.battle.find((c) => c.iid === blaze)!,
      ),
    ).toContain("player");
    s.phase = "attack";
    g.step({ type: "attack", attacker: blaze, target: "player" });
    expect(s.phase).toBe("invasion");
    g.step({ type: "invade", iid: hand[0]! });
    expect(p0.battle.some((c) => c.iid === hand[0] && c.under?.includes(blaze))).toBe(true);
    // ownOtherAttack of the first レッドアウト: may discard 1 → draw 1
    while (s.prompt?.type === "optional" || s.prompt?.type === "pick") {
      if (s.prompt.type === "optional") g.step({ type: "yes" });
      else g.step({ type: "pick", iid: s.prompt.candidates[0]! });
    }
    expect(p0.graveyard.length).toBeGreaterThanOrEqual(1);
    expect(redout).toBeDefined();
    expect(cardCount(p0)).toBe(20);
  });

  it("楽蛇の虚 フミガルド: -2 per attack this turn; once per own turn an opponent creature entering goes to the graveyard (hand <= 1)", () => {
    const { g, s, p0, battle } = setup(["楽蛇の虚 フミガルド", "楽蛇の虚 フミガルド"], { battle: ["楽蛇の虚 フミガルド"], hand: ["楽蛇の虚 フミガルド"] });
    const fumi = p0.hand[0]!;
    s.attacksThisTurn[0] = 2;
    expect(effectiveCreaturePayment(s, 0, s.instances[fumi]!.card).cost).toBe(1);
    s.attacksThisTurn[0] = 0;
    // the opponent's creatures entering during player 0's turn: first one is replaced, second one is not
    const p1 = s.players[1];
    const [b1, b2] = p1.hand as [number, number];
    const game = g as unknown as { enter(owner: 0 | 1, iid: number): boolean };
    p1.hand = p1.hand.filter((x) => x !== b1 && x !== b2);
    expect(game.enter(1, b1)).toBe(false);
    expect(p1.graveyard).toContain(b1);
    expect(game.enter(1, b2)).toBe(true);
    expect(battle.length).toBe(1);
  });

  it("ドリル・スコール: each player puts one of their mana cards into the graveyard", () => {
    const { g, s, p0, hand } = setup(["ドリル・スコール"], { hand: ["ドリル・スコール"], mana: 3 });
    const p1 = s.players[1];
    p1.mana = p1.deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    g.step({ type: "cast", iid: hand[0]! });
    while (s.prompt?.type === "pick") g.step({ type: "pick", iid: s.prompt.candidates[0]! });
    expect(p0.mana.length).toBe(2); // 3 - 1 to the graveyard
    expect(p1.mana.length).toBe(1);
  });

  it("plays a full game with the list (greedy vs greedy)", async () => {
    const { playGame } = await import("../src/sim/runner.js");
    const { greedyAgent } = await import("../src/sim/agents/greedy.js");
    const deck = AKATAN_LIST.flatMap(([n, name]) => Array.from({ length: n }, () => loadDbCard(name)));
    for (let seed = 1; seed <= 5; seed++) {
      const r = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed });
      expect(r.turns).toBeGreaterThan(0);
    }
  });
});
