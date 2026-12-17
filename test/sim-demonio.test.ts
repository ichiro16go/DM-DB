import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, canUseOniEndCast, creatureLimitReached, evoTargets, legalActions, sBackCandidates } from "../src/sim/actions.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { candidates } from "../src/sim/effects/select.js";
import { Game } from "../src/sim/engine.js";
import { cardCount, type PlayerId } from "../src/sim/state.js";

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

/** meta/decklists/49400-1.txt */
const DEMONIO_LIST: [number, string][] = [
  [4, "ヘルコプ太の心絵"],
  [4, "ジャスミンの地版"],
  [4, "禁断英雄 モモキングダムX"],
  [3, "カレイコの黒像"],
  [4, "ドファドファ叩くナウ"],
  [3, "バクロ法師の封"],
  [2, "「非道」の鬼 ゴウケン齋"],
  [3, "CRY-S-MAX ジャオウガ"],
  [4, "キャンベロ <レッゾ.Star>"],
  [3, "一王二命三眼槍の封"],
  [4, "鬼黒皇グレイテスト・ジャオウガ"],
  [2, "終来王鬼 ジャオウガ"],
];

/** Engine internals the tests drive directly. */
type Internals = {
  enter(owner: PlayerId, iid: number, on?: number, opts?: { summoned?: boolean }): boolean;
  destroy(iid: number): void;
  checkDeckOut(p: PlayerId): void;
  addUnder(iid: number, cards: number[]): void;
  pump(): void;
};

/**
 * Both players get the named cards plus 3-civilization vanillas (so any card can be paid for). All of player 0's cards
 * start in the deck; `take(name)` pulls one out for the test to place.
 */
function setup(names0: string[], names1: string[] = []) {
  const filler = (p: string, n: number) => Array.from({ length: n }, (_, i) => vanilla(`${p}${i}`, ["闇", "火", "自然"], 2 + (i % 3)));
  const d0 = [...names0.map(loadDbCard), ...filler("a", 30 - names0.length)];
  const d1 = [...names1.map(loadDbCard), ...filler("b", 30 - names1.length)];
  const g = new Game({ decks: [d0, d1], seed: 3, first: 0, config: { deckSize: 30, shields: 2, initialHand: 0 } });
  const s = g.state;
  const internals = g as unknown as Internals;
  for (const p of [0, 1] as PlayerId[]) {
    const pl = s.players[p];
    pl.deck = [...pl.deck, ...pl.shields, ...pl.hand];
    pl.shields = [];
    pl.hand = [];
  }
  const take = (name: string, p: PlayerId = 0) => {
    const pl = s.players[p];
    const iid = pl.deck.find((x) => s.instances[x]!.card.name === name)!;
    expect(iid, name).toBeDefined();
    pl.deck = pl.deck.filter((x) => x !== iid);
    return iid;
  };
  const takeVanillas = (n: number, p: PlayerId = 0) =>
    Array.from({ length: n }, () => {
      const pl = s.players[p];
      const iid = pl.deck.find((x) => s.instances[x]!.card.name.startsWith("V"))!;
      pl.deck = pl.deck.filter((x) => x !== iid);
      return iid;
    });
  const mana = (n: number, p: PlayerId = 0) => {
    s.players[p].mana.push(...takeVanillas(n, p).map((iid) => ({ iid, tapped: false })));
  };
  const onBoard = (iid: number, p: PlayerId = 0, tapped = false) => s.players[p].battle.push({ iid, tapped, enteredTurn: 0 });
  /** Answer prompts the simple way: decline optional steps, pick the first candidates. */
  const settle = () => {
    for (let guard = 0; guard < 50 && s.phase !== "main" && s.phase !== "attack" && s.phase !== "over"; guard++) {
      const acts = legalActions(s);
      const pick = acts.find((a) => a.type === "pick") ?? acts.find((a) => a.type === "donePicking") ?? acts.find((a) => a.type === "no") ?? acts[0]!;
      g.step(pick);
    }
  };
  s.phase = "main";
  return { g, s, internals, take, takeVanillas, mana, onBoard, settle };
}

describe.skipIf(!hasDb)("デアリデモニオ (meta/decklists/49400-1)", () => {
  it("loads all 40 cards", () => {
    let total = 0;
    for (const [cnt, name] of DEMONIO_LIST) {
      expect(loadDbCard(name).name).toBeTruthy();
      total += cnt;
    }
    expect(total).toBe(40);
  });

  it("シンカライズ + スター進化: evolves onto a tamaseed; when it leaves only the top card leaves", () => {
    const { g, s, internals, take, mana, onBoard, settle } = setup(["ジャスミンの地版", "終来王鬼 ジャオウガ"]);
    const jas = take("ジャスミンの地版");
    const oni = take("終来王鬼 ジャオウガ");
    onBoard(jas);
    s.players[0].hand = [oni];
    mana(5);
    expect(evoTargets(s, 0, s.instances[oni]!.card)).toEqual([jas]);
    g.step({ type: "summon", iid: oni, on: jas });
    settle();
    expect(s.players[0].battle).toEqual([expect.objectContaining({ iid: oni, under: [jas] })]);
    internals.destroy(oni);
    expect(s.players[0].battle.map((c) => c.iid)).toEqual([jas]);
    expect(s.players[0].graveyard).toContain(oni);
    expect(cardCount(s.players[0])).toBe(30);
  });

  it("キャンベロ: the creature under it is untapped when it leaves; the opponent may put out 1 creature during their next turn", () => {
    const { g, s, internals, take, takeVanillas, mana, onBoard, settle } = setup(["キャンベロ <レッゾ.Star>"]);
    const cam = take("キャンベロ <レッゾ.Star>");
    const [base] = takeVanillas(1) as [number];
    onBoard(base, 0, true);
    s.players[0].hand = [cam];
    mana(5);
    g.step({ type: "summon", iid: cam, on: base });
    settle();
    expect(s.playerLocks).toContainEqual(expect.objectContaining({ player: 1, kind: "creatureLimit", pending: true }));
    expect(creatureLimitReached(s, 1)).toBe(false); // not yet: it is still player 0's turn
    internals.destroy(cam);
    expect(s.players[0].battle).toEqual([expect.objectContaining({ iid: base, tapped: false })]);
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(s.active).toBe(1);
    s.creaturesEnteredThisTurn[1] = 1;
    expect(creatureLimitReached(s, 1)).toBe(true);
  });

  it("CRY-S-MAX ジャオウガ: needs no base; leaving or losing is replaced by a shield to the graveyard or destroying 3 own cards", () => {
    const { g, s, internals, take, takeVanillas, mana, onBoard, settle } = setup(["CRY-S-MAX ジャオウガ"]);
    const cry = take("CRY-S-MAX ジャオウガ");
    s.players[0].hand = [cry];
    s.players[0].shields = takeVanillas(1);
    mana(5);
    expect(legalActions(s)).toContainEqual({ type: "summon", iid: cry });
    g.step({ type: "summon", iid: cry });
    settle();
    internals.destroy(cry); // the shield goes instead
    expect(s.players[0].battle.map((c) => c.iid)).toEqual([cry]);
    expect(s.players[0].shields).toEqual([]);
    for (const v of takeVanillas(3)) onBoard(v);
    s.players[0].deck = [];
    internals.checkDeckOut(0); // losing by deck-out: 3 other cards are destroyed instead
    expect(s.phase).not.toBe("over");
    expect(s.players[0].battle.map((c) => c.iid)).toEqual([cry]);
    internals.checkDeckOut(0); // nothing left to pay with
    expect(s.phase).toBe("over");
    expect(s.winner).toBe(1);
  });

  it("一王二命三眼槍の封: losing is replaced by putting a デモニオ from hand onto it", () => {
    const { s, internals, take, onBoard } = setup(["一王二命三眼槍の封", "終来王鬼 ジャオウガ"]);
    const yari = take("一王二命三眼槍の封");
    const oni = take("終来王鬼 ジャオウガ");
    onBoard(yari);
    s.players[0].hand = [oni];
    s.players[0].deck = [];
    internals.checkDeckOut(0);
    expect(s.phase).not.toBe("over");
    expect(s.players[0].battle).toEqual([expect.objectContaining({ iid: oni, under: [yari] })]);
  });

  it("a deck-out replaced during the draw step resolves the new creature's abilities, then the turn goes on", () => {
    const { g, s, take, onBoard } = setup(["一王二命三眼槍の封", "終来王鬼 ジャオウガ", "禁断英雄 モモキングダムX"]);
    onBoard(take("一王二命三眼槍の封"));
    onBoard(take("禁断英雄 モモキングダムX")); // its optional 「他のレクスターズが出た時」 asks during the draw step
    s.players[0].hand = [take("終来王鬼 ジャオウガ")];
    s.players[0].deck = s.players[0].deck.slice(0, 1); // the next draw empties the deck
    s.players[0].graveyard.push(...s.players[0].deck.splice(1));
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    while (s.active !== 0 && s.phase !== "over")
      g.step(s.phase === "charge" ? { type: "skipCharge" } : s.phase === "main" ? { type: "endMain" } : { type: "endAttack" });
    expect(s.phase).not.toBe("over");
    expect(s.players[0].battle[0]).toEqual(expect.objectContaining({ under: [expect.any(Number)] }));
    expect(s.phase).toBe("effect"); // モモキングダムX and 終来王鬼's 「出た時」 are waiting
    for (let i = 0; i < 10 && s.phase === "effect"; i++) {
      const acts = legalActions(s);
      g.step(acts.find((x) => x.type === "no") ?? acts[0]!);
    }
    expect(["charge", "main"]).toContain(s.phase);
  });

  it("一王二命三眼槍の封 can be put out for free as a 鬼エンド counter when the mana has 闇・火・自然", () => {
    const { s, take, mana } = setup(["一王二命三眼槍の封"]);
    const yari = take("一王二命三眼槍の封");
    s.players[0].hand = [yari];
    mana(1);
    s.players[0].shields = [s.players[0].deck.pop()!];
    s.players[1].shields = [s.players[1].deck.pop()!];
    s.pendingAttack = { attacker: 0, target: "player", handAtDeclare: [[yari], []], oniEndAtDeclare: true, declareSteps: [] };
    expect(canUseOniEndCast(s, 0, yari)).toBe(false); // every player still has a shield
    s.players[1].deck.push(s.players[1].shields.pop()!);
    expect(canUseOniEndCast(s, 0, yari)).toBe(true);
  });

  it("カレイコの黒像: a card put from the deck into the mana zone goes to the graveyard instead", () => {
    const { g, s, take, mana, onBoard, settle } = setup(["カレイコの黒像", "ジャスミンの地版"]);
    onBoard(take("カレイコの黒像"));
    const jas = take("ジャスミンの地版");
    s.players[0].hand = [jas];
    mana(2);
    const top = s.players[0].deck[0]!;
    g.step({ type: "playElement", iid: jas });
    settle();
    expect(s.players[0].mana.length).toBe(2);
    expect(s.players[0].graveyard).toContain(top);
  });

  it("禁断英雄 モモキングダムX: builds cards under itself, cannot attack or be chosen below 6 cards; reaching 6 wipes the opponent's creatures", () => {
    const { g, s, internals, take, takeVanillas, mana, onBoard, settle } = setup(["禁断英雄 モモキングダムX", "ヘルコプ太の心絵"]);
    const momo = take("禁断英雄 モモキングダムX");
    const helco = take("ヘルコプ太の心絵");
    s.players[0].deck.splice(2, 0, helco); // the first non-evolution レクスターズ from the top
    s.players[0].hand = [momo];
    mana(2);
    const [opp] = takeVanillas(1, 1) as [number];
    onBoard(opp, 1, true);
    g.step({ type: "summon", iid: momo });
    settle();
    const c = s.players[0].battle.find((x) => x.iid === momo)!;
    expect(c.under).toEqual([helco]);
    c.enteredTurn = 0;
    s.phase = "attack";
    expect(attackTargets(s, c)).toEqual([]);
    expect(candidates(s, { zone: "battle", owner: "opponent" }, 1, 1, opp)).not.toContain(momo);
    internals.addUnder(momo, takeVanillas(4));
    internals.pump();
    settle();
    expect(s.players[1].battle).toEqual([]); // -99999 → destroyed
    expect(attackTargets(s, c)).toContain("player");
  });

  it("バクロ法師の封: S・バック with a デモニオ shield; on entering, a shield to mana then an evolution デモニオ from mana", () => {
    const { g, s, take, takeVanillas, mana, settle } = setup(["バクロ法師の封", "CRY-S-MAX ジャオウガ", "終来王鬼 ジャオウガ"]);
    const bakuro = take("バクロ法師の封");
    const cry = take("CRY-S-MAX ジャオウガ");
    const oni = take("終来王鬼 ジャオウガ");
    s.players[0].hand = [bakuro, oni];
    expect(sBackCandidates(s, 0, oni)).toEqual([bakuro]); // 終来王鬼 is a デモニオ
    s.players[0].hand = [bakuro];
    mana(3);
    s.players[0].mana.push({ iid: cry, tapped: false });
    s.players[0].shields = takeVanillas(1);
    g.step({ type: "playElement", iid: bakuro });
    settle();
    expect(s.players[0].shields).toEqual([]);
    expect(s.players[0].battle.map((c) => c.iid)).toContain(cry); // cost 5 <= 5 mana
  });

  it("鬼黒皇グレイテスト・ジャオウガ: choose 2 shields for -2; they go to the hand when it enters", () => {
    const { g, s, take, takeVanillas, mana, onBoard, settle } = setup(["鬼黒皇グレイテスト・ジャオウガ"]);
    const gj = take("鬼黒皇グレイテスト・ジャオウガ");
    const [base] = takeVanillas(1) as [number];
    onBoard(base);
    s.players[0].hand = [gj];
    s.players[0].shields = takeVanillas(2);
    mana(3);
    expect(legalActions(s)).toContainEqual({ type: "summon", iid: gj, on: base, shields: 2 });
    g.step({ type: "summon", iid: gj, on: base, shields: 2 });
    settle();
    expect(s.players[0].shields).toEqual([]);
    expect(s.players[0].hand.length).toBe(2);
  });

  it("ドファドファ叩くナウ: after discarding a 6000+ creature, destroy opponent elements costing 6 or less in total", () => {
    const { g, s, take, mana, onBoard } = setup(["ドファドファ叩くナウ", "CRY-S-MAX ジャオウガ"]);
    const dofa = take("ドファドファ叩くナウ");
    const cry = take("CRY-S-MAX ジャオウガ");
    s.players[0].hand = [dofa, cry];
    mana(3);
    const cost = (iid: number) => s.instances[iid]!.card.cost;
    // the opponent's 2, 3 and 4 cost vanillas
    const opps = [2, 3, 4].map((c) => s.players[1].deck.find((x) => cost(x) === c && s.instances[x]!.card.name.startsWith("V"))!);
    s.players[1].deck = s.players[1].deck.filter((x) => !opps.includes(x));
    for (const o of opps) onBoard(o, 1);
    g.step({ type: "cast", iid: dofa }); // the only card left in hand (CRY-S-MAX, 8000) is discarded
    expect(s.players[0].graveyard).toContain(cry);
    expect(s.prompt?.type).toBe("pick");
    g.step({ type: "pick", iid: opps[2]! }); // cost 4
    expect(legalActions(s).filter((a) => a.type === "pick")).toEqual([{ type: "pick", iid: opps[0]! }]); // 2 fits, 3 does not
    g.step({ type: "pick", iid: opps[0]! });
    if (s.prompt?.type === "pick") g.step({ type: "donePicking" });
    expect(s.players[1].battle.map((c) => c.iid)).toEqual([opps[1]]);
  });

  it("「非道」の鬼 ゴウケン齋: discards instead of leaving; 鬼タイム makes the opponent's creatures enter tapped", () => {
    const { s, internals, take, takeVanillas, onBoard } = setup(["「非道」の鬼 ゴウケン齋"]);
    const gk = take("「非道」の鬼 ゴウケン齋");
    onBoard(gk);
    s.players[0].hand = takeVanillas(1);
    internals.destroy(gk);
    expect(s.players[0].battle.map((c) => c.iid)).toEqual([gk]);
    expect(s.players[0].hand).toEqual([]);
    const [o] = takeVanillas(1, 1) as [number];
    internals.enter(1, o); // no shields at all → 鬼タイム
    expect(s.players[1].battle.find((c) => c.iid === o)!.tapped).toBe(true);
    internals.destroy(gk);
    expect(s.players[0].graveyard).toContain(gk);
  });

  it("greedy does not keep attacking a player with no shields who cannot lose (CRY-S-MAX untaps at the end of each attack)", async () => {
    const { greedyAgent } = await import("../src/sim/agents/greedy.js");
    const { observe } = await import("../src/sim/view.js");
    const { Rng } = await import("../src/sim/rng.js");
    const { s, take, onBoard } = setup(["CRY-S-MAX ジャオウガ"]);
    const cry = take("CRY-S-MAX ジャオウガ");
    onBoard(cry);
    s.phase = "attack";
    s.playerLocks.push({ player: 1, kind: "cannotLose", expires: { turn: s.turn + 1, at: "start" } });
    const legal = legalActions(s);
    expect(legal).toContainEqual({ type: "attack", attacker: cry, target: "player" });
    expect(greedyAgent().choose(observe(s, 0), legal, new Rng(1))).toEqual({ type: "endAttack" });
  });

  it("plays full games with the list (greedy vs greedy)", async () => {
    const { playGame } = await import("../src/sim/runner.js");
    const { greedyAgent } = await import("../src/sim/agents/greedy.js");
    const deck = DEMONIO_LIST.flatMap(([n, name]) => Array.from({ length: n }, () => loadDbCard(name)));
    for (let seed = 1; seed <= 5; seed++) {
      const r = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed });
      expect(r.turns).toBeGreaterThan(0);
    }
  });
});
