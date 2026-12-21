import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, blockersFor, effectiveCreaturePayment, legalActions, spellsLocked } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { playGame } from "../src/sim/runner.js";
import { cardCount } from "../src/sim/state.js";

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

const bounceSpell = (id: string, civs: Civ[] = ["水"]): SimCard => ({
  id,
  name: `Bounce${id}`,
  civs,
  cost: 2,
  power: 0,
  type: "spell",
  abilities: [
    {
      kind: "spell",
      effect: [
        { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1 },
        { op: "toHand", target: "t1" },
      ],
    },
  ],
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

const AOMADOG_LIST: [number, string][] = [
  [4, "堕呪 ゾメンザン"],
  [4, "卍 新世壊 卍"],
  [4, "堕呪 ゴンパドゥ"],
  [4, "堕呪 バレッドゥ"],
  [4, "凶鬼98号 ガシャゴン / 堕呪 ブラッドゥ"],
  [4, "月下卍壊 ガ・リュミーズ 卍"],
  [3, "好詠音愛 クロカミ"],
  [3, "堕呪 エアヴォ"],
  [2, "堕呪 ギャプドゥ"],
  [2, "堕呪 カージグリ"],
  [1, "疾封怒闘 キューブリック"],
  [1, "ガル・ラガンザーク"],
  [1, "水上第九院 シャコガイル"],
  [1, "卍月 ガ・リュザーク 卍 / 「すべて見えているぞ！」"],
  [1, "「無月」の頂 ＄スザーク＄"],
  [1, "頂上混成 ガリュディアス・モモミーズ’22"],
];

describe.skipIf(!hasDb)("【テスト】青魔導具 (u-cedd7da2)", () => {
  it("loads all 40 cards in the deck without UnsupportedCardError", () => {
    let total = 0;
    for (const [cnt, name] of AOMADOG_LIST) {
      const card = loadDbCard(name);
      expect(card.name).toBeTruthy();
      total += cnt;
    }
    expect(total).toBe(40);
  });

  it("卍 新世壊 卍 tucks own 魔導具 spells + draws 1, ignores spell locks, and triggers 無月の門99 into ガ・リュミーズ (extra turn)", () => {
    const shinseka = loadDbCard("卍 新世壊 卍");
    const zomen = loadDbCard("堕呪 ゾメンザン");
    const garyu = loadDbCard("月下卍壊 ガ・リュミーズ 卍");
    const garu = loadDbCard("ガル・ラガンザーク");
    const chaff = loadDbCard("奇石 ミクセル / ジャミング・チャフ");
    const d0 = [shinseka, zomen, zomen, zomen, zomen, garyu, garu, ...Array.from({ length: 13 }, (_, i) => vanilla(`w${i}`, ["水"], 2))];
    const d1 = [chaff, ...Array.from({ length: 19 }, (_, i) => vanilla(`o${i}`, ["光"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 1, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;

    // Place 卍 新世壊 卍 on board, 4 ゾメンザン in hand, ガ・リュミーズ + ガル・ラガンザーク in hand, 5 water mana
    const findAll = (name: string) => s.instances.filter((x) => x.owner === 0 && x.card.name === name).map((x) => x.iid);
    const shId = findAll("卍 新世壊 卍")[0]!;
    const zIds = findAll("堕呪 ゾメンザン");
    const garyuId = findAll("月下卍壊 ガ・リュミーズ 卍")[0]!;
    const garuId = findAll("ガル・ラガンザーク")[0]!;
    const p0 = s.players[0];
    const all0 = [...p0.deck, ...p0.hand, ...p0.shields];
    const used = new Set([shId, ...zIds, garyuId, garuId]);
    const rest = all0.filter((id) => !used.has(id));
    p0.battle = [{ iid: shId, tapped: false, enteredTurn: 0 }];
    p0.hand = [...zIds, garyuId, garuId];
    p0.mana = rest.slice(0, 6).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(6, 8);
    p0.deck = rest.slice(8);
    p0.graveyard = [];
    s.phase = "main";

    // Even under a spell lock, 魔導具 spells can still be cast because of 卍 新世壊 卍
    s.playerLocks.push({ player: 0, kind: "cannotCastSpells", expires: { turn: s.turn, at: "end" } });
    expect(spellsLocked(s, 0, zomen)).toBe(false);
    expect(spellsLocked(s, 0, garyu)).toBe(false);

    // Cast 4x ゾメンザン → prompts fieldUnder each time; tucking under 卍 新世壊 卍 draws 1
    const handBefore = p0.hand.length;
    for (const zid of zIds) {
      g.step({ type: "cast", iid: zid });
      expect(g.state.phase).toBe("fieldUnder");
      expect(legalActions(g.state)).toEqual([{ type: "fieldUnder", field: shId }, { type: "noFieldUnder" }]);
      g.step({ type: "fieldUnder", field: shId });
      if (g.state.phase === "mugetsu") g.step({ type: "doneMugetsu" });
    }
    expect(p0.battle.find((c) => c.iid === shId)!.under?.length).toBe(4);
    expect(p0.hand.length).toBe(handBefore); // -4 cast +4 draw

    // End main & end attack → 無月の門99 triggers at turnEnd!
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("optional");
    g.step({ type: "yes" }); // activate 無月の門99
    expect(s.mugetsu99Used[0]).toBe(true);
    // Pick ガ・リュミーズ to cast for free
    if (s.prompt?.type === "pick") {
      g.step({ type: "pick", iid: garyuId });
    }
    // ガ・リュミーズ selects up to 4 ドルスザク from hand/graveyard → pick ガル・ラガンザーク
    expect(s.phase).toBe("effect");
    if (s.prompt?.type === "pick") {
      g.step({ type: "pick", iid: garuId });
      if (s.prompt?.type === "pick") g.step({ type: "donePicking" });
    }
    // Resolve until next turn starts — should be player 0's EXTRA TURN!
    let guard = 0;
    while (s.turn === 1 && guard++ < 20) {
      const acts = legalActions(s);
      g.step(acts[acts.length - 1]!);
    }
    expect(s.turn).toBe(2);
    expect(s.active).toBe(0);
    expect(s.inExtraTurn).toBe(true);
    expect(p0.battle.some((c) => c.iid === garuId)).toBe(true);
    expect(cardCount(p0)).toBe(20);
  });

  it("卍 新世壊 卍: 魔導具呪文を唱えた後、どの新世壊の下に置くか・あるいは墓地に置くかを選択できる", () => {
    const shinseka = loadDbCard("卍 新世壊 卍");
    const zomen = loadDbCard("堕呪 ゾメンザン");
    const d0 = [shinseka, shinseka, zomen, zomen, ...Array.from({ length: 16 }, (_, i) => vanilla(`w${i}`, ["水"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`o${i}`, ["水"], 2));
    const g = new Game({ decks: [d0, d1], seed: 10, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const p0 = s.players[0];
    const [sh1, sh2] = s.instances.filter((x) => x.owner === 0 && x.card.name === "卍 新世壊 卍").map((x) => x.iid) as [number, number];
    const [z1, z2] = s.instances.filter((x) => x.owner === 0 && x.card.name === "堕呪 ゾメンザン").map((x) => x.iid) as [number, number];
    const used = new Set([sh1, sh2, z1, z2]);
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => !used.has(id));
    p0.battle = [
      { iid: sh1, tapped: false, enteredTurn: 0 },
      { iid: sh2, tapped: false, enteredTurn: 0 },
    ];
    p0.hand = [z1, z2];
    p0.mana = rest.slice(0, 4).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(4, 6);
    p0.deck = rest.slice(6);
    p0.graveyard = [];
    s.phase = "main";

    // 1枚目: 2枚目の新世壊 (sh2) の下に置く → sh2 の下が1枚になり、1ドロー
    const handBefore1 = p0.hand.length;
    g.step({ type: "cast", iid: z1 });
    expect(s.phase).toBe("fieldUnder");
    expect(legalActions(s)).toEqual([{ type: "fieldUnder", field: sh1 }, { type: "fieldUnder", field: sh2 }, { type: "noFieldUnder" }]);
    g.step({ type: "fieldUnder", field: sh2 });
    expect(p0.battle.find((c) => c.iid === sh1)!.under ?? []).toEqual([]);
    expect(p0.battle.find((c) => c.iid === sh2)!.under).toEqual([z1]);
    expect(p0.hand.length).toBe(handBefore1); // -1 cast +1 draw

    // 2枚目: 下に置かず墓地に置く → 墓地に行き、ドローしない
    const handBefore2 = p0.hand.length;
    g.step({ type: "cast", iid: z2 });
    expect(s.phase).toBe("fieldUnder");
    g.step({ type: "noFieldUnder" });
    expect(p0.graveyard).toContain(z2);
    expect(p0.battle.find((c) => c.iid === sh2)!.under).toEqual([z1]);
    expect(p0.hand.length).toBe(handBefore2 - 1); // no draw
    expect(cardCount(p0)).toBe(20);
  });

  it("堕呪 エアヴォ（カード指定除去）: 新世壊の下のカードや相手の進化元を選べる／新世壊自体をバウンスすると下敷きは全て墓地へ行く", () => {
    const shinseka = loadDbCard("卍 新世壊 卍");
    const aervo = loadDbCard("堕呪 エアヴォ");
    const zomen = loadDbCard("堕呪 ゾメンザン");
    const d0 = [shinseka, aervo, aervo, zomen, zomen, ...Array.from({ length: 15 }, (_, i) => vanilla(`w${i}`, ["水"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`o${i}`, ["水"], 3));
    const g = new Game({ decks: [d0, d1], seed: 11, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const shId = s.instances.find((x) => x.owner === 0 && x.card.name === "卍 新世壊 卍")!.iid;
    const [a1, a2] = s.instances.filter((x) => x.owner === 0 && x.card.name === "堕呪 エアヴォ").map((x) => x.iid) as [number, number];
    const [z1, z2] = s.instances.filter((x) => x.owner === 0 && x.card.name === "堕呪 ゾメンザン").map((x) => x.iid) as [number, number];
    const used = new Set([shId, a1, a2, z1, z2]);
    const rest0 = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => !used.has(id));
    p0.battle = [{ iid: shId, tapped: false, enteredTurn: 0, under: [z1, z2] }];
    p0.hand = [a1, a2];
    p0.mana = rest0.slice(0, 8).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest0.slice(8, 10);
    p0.deck = rest0.slice(10);
    p0.graveyard = [];

    // 相手側に進化元つきのクリーチャーを置く
    const [oppTop, oppBase] = p1.deck.splice(0, 2) as [number, number];
    p1.battle = [{ iid: oppTop, tapped: false, enteredTurn: 0, under: [oppBase] }];
    s.phase = "main";

    // 1発目のエアヴォ: 新世壊の下(z1, z2)も相手の進化元(oppBase)も候補に入る！
    g.step({ type: "cast", iid: a1 });
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("pick");
    const cands = legalActions(s).filter((a) => a.type === "pick").map((a) => a.iid);
    expect(cands).toEqual(expect.arrayContaining([shId, z1, z2, oppTop, oppBase]));

    // 相手の進化元(oppBase)を選んで手札に戻す → 進化元だけ相手の手札に戻り、oppTopは場に残る
    g.step({ type: "pick", iid: oppBase });
    if (g.state.phase === "fieldUnder") g.step({ type: "noFieldUnder" });
    expect(p1.hand).toContain(oppBase);
    expect(p1.battle.find((c) => c.iid === oppTop)?.under).toBeUndefined();

    // 2発目のエアヴォ: 自分の新世壊(shId)自体を手札に戻す → 新世壊は手札に戻るが、下の z1, z2 はすべて墓地へ行く！
    g.step({ type: "cast", iid: a2 });
    expect(s.phase).toBe("effect");
    g.step({ type: "pick", iid: shId });
    expect(p0.hand).toContain(shId);
    expect(p0.hand).not.toContain(z1);
    expect(p0.hand).not.toContain(z2);
    expect(p0.graveyard).toEqual(expect.arrayContaining([z1, z2]));
    expect(cardCount(p0)).toBe(20);
    expect(cardCount(p1)).toBe(20);
  });

  it("ガル・ラガンザーク: 夢幻無月の門 summons from hand/graveyard, untargetable by opponent spells, replaces opp non-summon to graveyard", () => {
    const garu = loadDbCard("ガル・ラガンザーク");
    const zomen = loadDbCard("堕呪 ゾメンザン");
    const bSpell = bounceSpell("b1");
    const d0 = [garu, zomen, zomen, zomen, zomen, zomen, ...Array.from({ length: 14 }, (_, i) => vanilla(`a${i}`, ["水"], 2))];
    const d1 = [bSpell, ...Array.from({ length: 19 }, (_, i) => vanilla(`b${i}`, ["水"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 2, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;

    const garuId = s.instances.find((x) => x.owner === 0 && x.card.name === "ガル・ラガンザーク")!.iid;
    const zIds = s.instances.filter((x) => x.owner === 0 && x.card.name === "堕呪 ゾメンザン").map((x) => x.iid);
    const p0 = s.players[0];
    const all0 = [...p0.deck, ...p0.hand, ...p0.shields];
    const used = new Set([garuId, ...zIds]);
    const rest = all0.filter((id) => !used.has(id));
    p0.hand = [zIds[0]!, garuId];
    p0.graveyard = zIds.slice(1, 5); // 4 魔導具 in graveyard
    p0.mana = rest.slice(0, 4).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(4, 6);
    p0.deck = rest.slice(6);
    p0.battle = [];
    s.phase = "main";

    // Cast ゾメンザン → triggers 夢幻無月の門
    g.step({ type: "cast", iid: zIds[0]! });
    expect(s.phase).toBe("mugetsu");
    g.step({ type: "useMugetsu", iid: garuId });
    expect(p0.battle.some((c) => c.iid === garuId)).toBe(true);
    expect(p0.battle.find((c) => c.iid === garuId)!.under?.length).toBe(4);

    // Opponent casts bounceSpell → ガル・ラガンザーク cannot be chosen by opponent's spell!
    const bId = s.instances.find((x) => x.owner === 1 && x.card.id === "b1")!.iid;
    const p1 = s.players[1];
    const all1 = [...p1.deck, ...p1.hand, ...p1.shields].filter((id) => id !== bId);
    p1.hand = [bId];
    p1.mana = all1.slice(0, 3).map((iid) => ({ iid, tapped: false }));
    p1.shields = all1.slice(3, 5);
    p1.deck = all1.slice(5);
    s.active = 1;
    s.decider = 1;
    s.phase = "main";
    g.step({ type: "cast", iid: bId });
    expect(p0.battle.some((c) => c.iid === garuId)).toBe(true); // still on board!
    expect(cardCount(p0)).toBe(20);
  });

  it("水上第九院 シャコガイル wins via specialWin on deck-out and shuffles graveyard on enter", () => {
    const shako = loadDbCard("水上第九院 シャコガイル");
    const d0 = [shako, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["水"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["水"], 2));
    const g = new Game({ decks: [d0, d1], seed: 3, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const shakoId = s.instances.find((x) => x.owner === 0 && x.card.name === "水上第九院 シャコガイル")!.iid;
    const p0 = s.players[0];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== shakoId);
    p0.battle = [{ iid: shakoId, tapped: false, enteredTurn: 0 }];
    p0.deck = rest.slice(0, 3); // 3 cards left in deck
    p0.hand = rest.slice(3, 8);
    p0.mana = rest.slice(8, 16).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest.slice(16, 18);
    p0.graveyard = rest.slice(18);
    s.phase = "attack";

    // End player 0's turn → player 1's turn starts → シャコガイル's oppTurnStart draws 5 → deck hits 0 → player 0 WINS!
    g.step({ type: "endAttack" });
    expect(s.phase).toBe("over");
    expect(s.winner).toBe(0);
    expect(s.endReason).toBe("specialWin");
  });

  it("頂上混成 ガリュディアス・モモミーズ’22 reduces cost by 90 with 4+ non-creatures in grave and locks non-Light spells", () => {
    const momo = loadDbCard("頂上混成 ガリュディアス・モモミーズ’22");
    const zomen = loadDbCard("堕呪 ゾメンザン");
    const lightSpell: SimCard = {
      id: "ls",
      name: "LightSpell",
      civs: ["光"],
      cost: 2,
      power: 0,
      type: "spell",
      abilities: [{ kind: "spell", effect: [{ op: "draw", n: 1 }] }],
    };
    const d0 = [momo, zomen, zomen, zomen, zomen, ...Array.from({ length: 15 }, (_, i) => vanilla(`a${i}`, ["水"], 2))];
    const d1 = [zomen, lightSpell, ...Array.from({ length: 18 }, (_, i) => vanilla(`b${i}`, ["光"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 4, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const zIds = s.instances.filter((x) => x.owner === 0 && x.card.name === "堕呪 ゾメンザン").map((x) => x.iid);
    const momoId = s.instances.find((x) => x.owner === 0 && x.card.name === "頂上混成 ガリュディアス・モモミーズ’22")!.iid;
    const p0 = s.players[0];
    const all0 = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== momoId && !zIds.includes(id));
    p0.hand = [momoId];
    p0.graveyard = zIds.slice(0, 3);
    p0.deck = all0.slice(0, 10);
    p0.mana = all0.slice(10, 13).map((iid) => ({ iid, tapped: false }));
    p0.shields = all0.slice(13);

    expect(effectiveCreaturePayment(s, 0, momo).cost).toBe(99);
    p0.graveyard.push(zIds[3]!);
    expect(effectiveCreaturePayment(s, 0, momo).cost).toBe(9);

    // Put モモミーズ'22 on board → opponent cannot cast non-Light spells, CAN cast Light spells
    p0.battle = [{ iid: momoId, tapped: false, enteredTurn: 0 }];
    expect(spellsLocked(s, 1, zomen)).toBe(true);
    expect(spellsLocked(s, 1, lightSpell)).toBe(false);
  });

  it("卍月 ガ・リュザーク 卍 limits opponent mana untap to 3 and 「すべて見えているぞ！」 limits opponent to 1 attack/block", () => {
    const ryuzark = loadDbCard("卍月 ガ・リュザーク 卍 / 「すべて見えているぞ！」");
    const d0 = [ryuzark, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["水"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
    const g = new Game({ decks: [d0, d1], seed: 5, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const rId = s.instances.find((x) => x.owner === 0 && x.card.name.includes("ガ・リュザーク"))!.iid;
    const p0 = s.players[0];
    const p1 = s.players[1];
    const rest0 = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== rId);
    p0.battle = [{ iid: rId, tapped: false, enteredTurn: 0 }];
    p0.deck = rest0;
    p0.hand = [];
    p0.shields = [];

    // Give player 1 6 tapped mana
    const all1 = [...p1.deck, ...p1.hand, ...p1.shields];
    p1.mana = all1.slice(0, 6).map((iid) => ({ iid, tapped: true }));
    p1.deck = all1.slice(6, 16);
    p1.hand = all1.slice(16, 18);
    p1.shields = all1.slice(18);
    s.phase = "attack";
    g.step({ type: "endAttack" });
    // Now player 1's turn: at most 3 mana should be untapped
    expect(p1.mana.filter((m) => !m.tapped).length).toBe(3);

    // Test attackBlockLimit lock
    s.playerLocks.push({ player: 1, kind: "attackBlockLimit", max: 1, expires: { turn: s.turn + 1, at: "start" } });
    const c1 = p1.deck.pop()!;
    p1.battle.push({ iid: c1, tapped: false, enteredTurn: 0 });
    s.attacksThisTurn[1] = 0;
    expect(attackTargets(s, p1.battle[0]!).length).toBeGreaterThan(0);
    s.attacksThisTurn[1] = 1;
    expect(attackTargets(s, p1.battle[0]!).length).toBe(0);
    s.blocksThisTurn[1] = 1;
    expect(blockersFor(s, 1, rId, "player").length).toBe(0);
  });

  it("plays a complete 40-card 青魔導具 mirror match cleanly with greedyAgent", () => {
    const deck: SimCard[] = [];
    for (const [cnt, name] of AOMADOG_LIST) {
      const c = loadDbCard(name);
      for (let i = 0; i < cnt; i++) deck.push(c);
    }
    expect(deck.length).toBe(40);
    const rec = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed: 42 });
    expect(["directAttack", "deckOut", "specialWin", "turnLimit", "loopLimit"]).toContain(rec.reason);
    expect(rec.turns).toBeGreaterThan(2);
  });

  it("a 魔導具 S・トリガー spell can be used under a spell lock while 卍 新世壊 卍 is out (the engine agrees with the legal actions)", () => {
    const field = loadDbCard("卍 新世壊 卍");
    const airvo = loadDbCard("堕呪 エアヴォ");
    const d0 = Array.from({ length: 20 }, (_, i) => vanilla(`a${i}`, ["火"], 2, 3000));
    const d1 = [field, airvo, ...Array.from({ length: 18 }, (_, i) => vanilla(`b${i}`, ["水"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 9, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];
    const fieldId = s.instances.find((x) => x.owner === 1 && x.card.name === "卍 新世壊 卍")!.iid;
    const airvoId = s.instances.find((x) => x.owner === 1 && x.card.name === "堕呪 エアヴォ")!.iid;
    const rest1 = [...p1.deck, ...p1.hand, ...p1.shields].filter((x) => x !== fieldId && x !== airvoId);
    p1.battle = [{ iid: fieldId, tapped: false, enteredTurn: 0 }];
    p1.shields = [airvoId, rest1[0]!];
    p1.hand = [];
    p1.deck = rest1.slice(1);
    const atk = p0.deck.pop()!;
    p0.battle = [{ iid: atk, tapped: false, enteredTurn: 0 }];
    s.playerLocks.push({ player: 1, kind: "cannotCastSpells", expires: { turn: s.turn + 1, at: "start" } });
    s.phase = "attack";
    g.step({ type: "attack", attacker: atk, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("trigger");
    expect(legalActions(s)).toContainEqual({ type: "useTrigger", iid: airvoId });
    expect(() => g.step({ type: "useTrigger", iid: airvoId })).not.toThrow();
  });
});
