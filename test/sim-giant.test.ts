import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, blockersFor, currentPower, effectiveSpellPayment, effectiveCreaturePayment, isProtected, legalActions } from "../src/sim/actions.js";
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

const bounceSpell = (id: string): SimCard => ({
  id,
  name: `Bounce${id}`,
  civs: ["水"],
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

const GIANT_LIST: [number, string][] = [
  [4, "同期の妖精 / ド浮きの動悸"],
  [4, "キャディ・ビートル"],
  [4, "アシステスト・シネラリア"],
  [4, "我竜塔第七層 ハッスル・キャッスル"],
  [4, "轟腕のR ダグラジャパニカン"],
  [4, "チアスペース アカネ"],
  [4, "超重竜 ゴルファンタジスタ"],
  [3, "とこしえの超人"],
  [3, "五番龍 レイクポーチャー ParZero"],
  [2, "チアスカーレット アカネ"],
  [2, "銀河竜 ゴルファンタジスタ"],
  [1, "一音の妖精"],
  [1, "終の怒流牙 ドルゲユキムラ"],
];

function makeDeck(head: SimCard[], filler: SimCard): SimCard[] {
  const d = [...head];
  while (d.length < 40) d.push(filler);
  return d;
}

describe.skipIf(!hasDb)("青緑ジャイアント simulator support", () => {
  it("loads all 40/40 cards of 青緑ジャイアント from dm.sqlite", () => {
    const db = openDb(DEFAULT_DB_PATH);
    const engine = new SearchEngine(db);
    const resolver = new CardResolver(db);
    let total = 0;
    for (const [count, name] of GIANT_LIST) {
      const r = resolver.resolve(name);
      expect(r.cardId, name).toBeTruthy();
      const card = fromCardItem(engine.card(r.cardId!)!);
      expect(card.name).toBeTruthy();
      total += count;
    }
    expect(total).toBe(40);
  });

  it("同期の妖精 forces opponent targeting (mustBeChosen) and triggers メガ・ラスト・バースト when bounced", () => {
    const douki = loadDbCard("同期の妖精 / ド浮きの動悸");
    const waterV = vanilla("w", ["水"], 3, 5000, ["ジャイアント"]);
    const sp = bounceSpell("b1");
    const g = new Game({ decks: [makeDeck([sp], waterV), makeDeck([douki], waterV)], seed: 1, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    // Put 同期 + another Giant on p1 board; put a creature + bounce spell + 2 mana on p0
    const dIid = s.instances.find((x) => x.owner === 1 && x.card.name === douki.name)!.iid;
    p1.deck = p1.deck.filter((x) => x !== dIid);
    p1.hand = p1.hand.filter((x) => x !== dIid);
    p1.shields = p1.shields.filter((x) => x !== dIid);
    const otherP1 = p1.deck.pop()!;
    p1.battle.push({ iid: dIid, tapped: false, enteredTurn: 0 }, { iid: otherP1, tapped: false, enteredTurn: 0 });

    const spIid = s.instances.find((x) => x.owner === 0 && x.card.id === "b1")!.iid;
    p0.deck = p0.deck.filter((x) => x !== spIid);
    p0.hand = p0.hand.filter((x) => x !== spIid);
    p0.shields = p0.shields.filter((x) => x !== spIid);
    p0.hand.push(spIid);
    p0.mana = p0.deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    const p0Target = p0.deck.pop()!;
    p0.battle.push({ iid: p0Target, tapped: false, enteredTurn: 0 });
    s.phase = "main";

    const p1HandBefore = p1.hand.length;
    g.step({ type: "cast", iid: spIid });
    // Because 同期 has mustBeChosen, it was the ONLY valid candidate (auto-picked!) and bounced to p1's hand!
    expect(p1.hand).toContain(dIid);
    expect(p1.battle.some((c) => c.iid === otherP1)).toBe(true);

    // メガ・ラスト・バースト asks p1 whether to cast ド浮きの動悸 for free!
    expect(s.phase).toBe("effect");
    expect(s.decider).toBe(1);
    g.step({ type: "yes" });
    // ド浮きの動悸 bounces p0Target (only p0 creature → auto-picked) and draws 1!
    expect(p0.hand).toContain(p0Target);
    expect(p1.hand).toContain(dIid); // 同期 stays in hand!
    expect(p1.hand.length).toBe(p1HandBefore + 2); // +1 bounced 同期, +1 drawn card
    expect(cardCount(p0)).toBe(40);
    expect(cardCount(p1)).toBe(40);
  });

  it("アシステスト・シネラリア: draws if another Giant, reduces Giant cost (creature & spell), and ウルトラ・セイバー protects a Giant", () => {
    const cineraria = loadDbCard("アシステスト・シネラリア");
    const douki = loadDbCard("同期の妖精 / ド浮きの動悸");
    const bigGiant = loadDbCard("チアスペース アカネ");
    const waterV = vanilla("w", ["水"], 2, 2000, ["ジャイアント"]);
    const sp = bounceSpell("b2");
    const g = new Game({ decks: [makeDeck([cineraria, douki, bigGiant], waterV), makeDeck([sp], waterV)], seed: 2, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const cIid = s.instances.find((x) => x.owner === 0 && x.card.name === cineraria.name)!.iid;
    const bigIid = s.instances.find((x) => x.owner === 0 && x.card.name === bigGiant.name)!.iid;
    for (const iid of [cIid, bigIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p0.battle.push({ iid: bigIid, tapped: false, enteredTurn: 0 });
    p0.hand.push(cIid);
    p0.mana = p0.deck.splice(0, 3).map((iid) => ({ iid, tapped: false }));
    s.phase = "main";

    const handBefore = p0.hand.length;
    g.step({ type: "summon", iid: cIid });
    // Entered with another Giant on board → drew 1 card!
    expect(p0.hand.length).toBe(handBefore); // -1 summoned, +1 drawn
    // Cost reduction: チアスペース (5 → 4) and ド浮きの動悸 (4 → 3, ジャイアント・スキル)
    expect(effectiveCreaturePayment(s, 0, bigGiant).cost).toBe(4);
    expect(effectiveSpellPayment(s, 0, douki.spellFace!).cost).toBe(3);

    // Opponent casts bounce spell targeting bigGiant → ウルトラ・セイバー lets p0 sacrifice シネラリア instead!
    const spIid = s.instances.find((x) => x.owner === 1 && x.card.id === "b2")!.iid;
    p1.deck = p1.deck.filter((x) => x !== spIid);
    p1.hand = p1.hand.filter((x) => x !== spIid);
    p1.shields = p1.shields.filter((x) => x !== spIid);
    p1.hand.push(spIid);
    p1.mana = p1.deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    s.active = 1;
    s.decider = 1;
    s.phase = "main";

    g.step({ type: "cast", iid: spIid });
    g.step({ type: "pick", iid: bigIid });
    expect(s.phase).toBe("leaveSave");
    expect(s.decider).toBe(0);
    g.step({ type: "leaveSave", sacrifice: cIid });

    expect(p0.battle.some((c) => c.iid === bigIid)).toBe(true);
    expect(p0.graveyard).toContain(cIid);
    expect(cardCount(p0)).toBe(40);
  });

  it("我竜塔第七層 ハッスル・キャッスル: face-up G城 ramps 1 tapped, replaces opp non-summon to mana, goes to graveyard when broken", () => {
    const castle = loadDbCard("我竜塔第七層 ハッスル・キャッスル");
    const natV = vanilla("n", ["自然"], 2, 3000);
    const g = new Game({ decks: [makeDeck([castle], natV), makeDeck([], natV)], seed: 3, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const cIid = s.instances.find((x) => x.owner === 0 && x.card.name === castle.name)!.iid;
    p0.deck = p0.deck.filter((x) => x !== cIid);
    p0.hand = p0.hand.filter((x) => x !== cIid);
    p0.shields = p0.shields.filter((x) => x !== cIid);
    p0.hand.push(cIid);
    p0.mana = p0.deck.splice(0, 3).map((iid) => ({ iid, tapped: false }));
    s.phase = "main";

    const shieldsBefore = p0.shields.length;
    g.step({ type: "playCastle", iid: cIid });
    expect(p0.shields.length).toBe(shieldsBefore + 1);
    expect(p0.faceUpShields).toContain(cIid);
    expect(p0.mana.length).toBe(4);
    expect(p0.mana[3]!.tapped).toBe(true);

    // Opponent breaks the face-up G城 shield → goes to graveyard instead of hand!
    const atk = p1.deck.pop()!;
    p1.battle.push({ iid: atk, tapped: false, enteredTurn: 0 });
    s.active = 1;
    s.decider = 1;
    s.phase = "attack";
    const cIndex = p0.shields.indexOf(cIid);
    g.step({ type: "attack", attacker: atk, target: "player" });
    g.step({ type: "breakShield", index: cIndex });
    expect(p0.graveyard).toContain(cIid);
    expect(p0.hand).not.toContain(cIid);
    expect(p0.faceUpShields).not.toContain(cIid);
    expect(cardCount(p0)).toBe(40);
  });

  it("革命チェンジ (チアスペース → 超重竜) + マナ出し + アンブロック + 終極宣言 (once per game)", () => {
    const chiaspace = loadDbCard("チアスペース アカネ");
    const gol = loadDbCard("超重竜 ゴルファンタジスタ");
    const natV = vanilla("n", ["自然"], 3, 2000, ["ジャイアント"]);
    const blockerV: SimCard = { id: "blk", name: "Blocker", civs: ["光"], cost: 3, power: 5000, type: "creature", abilities: [{ kind: "blocker" }] };
    const g = new Game({ decks: [makeDeck([chiaspace, gol], natV), makeDeck([blockerV], blockerV)], seed: 4, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const csIid = s.instances.find((x) => x.owner === 0 && x.card.name === chiaspace.name)!.iid;
    const golIid = s.instances.find((x) => x.owner === 0 && x.card.name === gol.name)!.iid;
    for (const iid of [csIid, golIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    const manaGiant = p0.deck.pop()!;
    p0.mana = [{ iid: manaGiant, tapped: false }];
    p0.battle.push({ iid: csIid, tapped: false, enteredTurn: 0 });
    p0.hand.push(golIid);

    const blkIid = p1.deck.pop()!;
    p1.battle.push({ iid: blkIid, tapped: false, enteredTurn: 0 });

    s.phase = "attack";
    g.step({ type: "attack", attacker: csIid, target: "player" });
    // 革命チェンジ: cost 5 Giant (チアスペース) → 超重竜 ゴルファンタジスタ!
    expect(s.phase).toBe("revChange");
    g.step({ type: "revChange", iid: golIid });
    expect(p0.hand).toContain(csIid);
    expect(p0.battle.some((c) => c.iid === golIid)).toBe(true);

    // 超重竜 enter trigger puts manaGiant (cost 3 Giant <= 6) from mana onto battle!
    expect(s.phase).toBe("effect");
    g.step({ type: "pick", iid: manaGiant });
    expect(p0.battle.some((c) => c.iid === manaGiant)).toBe(true);

    // 超重竜 makes Giants unblockable → skips block phase straight to breakShield (T・ブレイカー = 3)!
    expect(blockersFor(s, 1, golIid, "player")).toEqual([]);
    expect(s.phase).toBe("breakShield");
    expect(s.pendingBreak!.remaining).toBe(3);
    g.step({ type: "breakShield", index: 0 });
    g.step({ type: "breakShield", index: 0 });
    g.step({ type: "breakShield", index: 0 });
    expect(p1.shields.length).toBe(2);

    // Advance to p0's next turn to test 終極宣言 (once per game)
    g.step({ type: "endAttack" }); // p1 turn
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" }); // p0 turn → 終極宣言 prompt!
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("optional");
    const handBefore = p0.hand.length;
    const manaBefore = p0.mana.length;
    g.step({ type: "yes" }); // activate 終極宣言
    g.step({ type: "yes" }); // draw equal hand
    g.step({ type: "yes" }); // mana equal mana
    expect(s.finalDeclarationUsed[0]).toBe(true);
    expect(p0.hand.length).toBe(handBefore * 2 + 1); // +1 normal drawStep!
    expect(p0.mana.length).toBe(manaBefore * 2);
    expect(cardCount(p0)).toBe(40);
  });

  it("チアスカーレット アカネ (mana summon + メクレイド8) & 銀河竜 (battleRedirect + oppEnter freeze)", () => {
    const scarlet = loadDbCard("チアスカーレット アカネ");
    const ginga = loadDbCard("銀河竜 ゴルファンタジスタ");
    const natV = vanilla("n", ["自然"], 3, 2000, ["ジャイアント"]);
    const g = new Game({ decks: [makeDeck([scarlet, ginga], natV), makeDeck([], natV)], seed: 5, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const scIid = s.instances.find((x) => x.owner === 0 && x.card.name === scarlet.name)!.iid;
    const giIid = s.instances.find((x) => x.owner === 0 && x.card.name === ginga.name)!.iid;
    for (const iid of [scIid, giIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p0.battle.push({ iid: scIid, tapped: false, enteredTurn: 0 }, { iid: giIid, tapped: false, enteredTurn: 0 });
    p0.mana = p0.deck.splice(0, 4).map((iid) => ({ iid, tapped: false })); // 4 Giants in mana
    s.phase = "main";

    // Summon a cost-3 Giant from mana using the other 3 mana + bonus 1 mana from deck!
    const msAct = legalActions(s).find((a) => a.type === "summonFromMana")!;
    expect(msAct).toBeTruthy();
    g.step(msAct);
    expect(p0.battle.length).toBe(3);
    expect(p0.mana.length).toBe(4); // -1 summoned from mana, +1 from deck!
    expect(s.manaSummonUsedThisTurn).toContain(scIid);

    // Attack with チアスカーレット → puts another Giant to mana → ジャイアント・メクレイド8!
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: scIid, target: "player" });
    expect(s.phase).toBe("effect");
    g.step({ type: "yes" }); // optional put another Giant to mana
    const pickOther = legalActions(s).find((a) => a.type === "pick" && a.iid !== giIid)!;
    g.step(pickOther);
    // Now mekraid top 3 pick prompt!
    expect(s.phase).toBe("effect");
    const pickMek = legalActions(s).find((a) => a.type === "pick")!;
    g.step(pickMek);
    expect(p0.battle.some((c) => c.iid === pickMek.iid)).toBe(true);

    // Test 銀河竜 battleRedirect: p1 has a 5000 creature attacking p0's tapped 2000 Giant → 銀河竜 (13000) redirects and wins!
    const smallG = p0.battle.find((c) => c.iid === pickMek.iid)!;
    smallG.tapped = true;
    const p1Atk = p1.deck.pop()!;
    s.instances[p1Atk]!.card = vanilla("p1a", ["火"], 4, 5000);
    p1.battle.push({ iid: p1Atk, tapped: false, enteredTurn: 0 });
    // Finish p0 breakShield then attack from p1
    while (g.state.phase === "breakShield") g.step({ type: "breakShield", index: 0 });
    s.active = 1;
    s.decider = 1;
    s.phase = "attack";
    g.step({ type: "attack", attacker: p1Atk, target: smallG.iid });
    expect(s.phase).toBe("battleRedirect");
    expect(s.decider).toBe(0);
    g.step({ type: "redirectBattle", iid: giIid });
    expect(p1.graveyard).toContain(p1Atk);
    expect(p0.battle.some((c) => c.iid === smallG.iid)).toBe(true);
    expect(cardCount(p0)).toBe(40);
  });

  it("五番龍 レイクポーチャー ParZero (top 6 pick 2 + reveal same-cost bounce) & とこしえの超人 & 一音の妖精 & ドルゲユキムラ", () => {
    const lake = loadDbCard("五番龍 レイクポーチャー ParZero");
    const tokoshie = loadDbCard("とこしえの超人");
    const ichion = loadDbCard("一音の妖精");
    const yukimura = loadDbCard("終の怒流牙 ドルゲユキムラ");
    const waterV = vanilla("w", ["水"], 3, 2000, ["ジャイアント"]);
    const g = new Game({ decks: [makeDeck([lake, ichion, yukimura], waterV), makeDeck([tokoshie], waterV)], seed: 6, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    // Put 4 Giants on p0 board → ドルゲユキムラ has G・ゼロ (cost 0!) and must evolve on a Giant
    const yIid = s.instances.find((x) => x.owner === 0 && x.card.name === yukimura.name)!.iid;
    const iIid = s.instances.find((x) => x.owner === 0 && x.card.name === ichion.name)!.iid;
    const lIid = s.instances.find((x) => x.owner === 0 && x.card.name === lake.name)!.iid;
    for (const iid of [yIid, iIid, lIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    const fourGiants = p0.deck.splice(0, 4);
    for (const gid of fourGiants) p0.battle.push({ iid: gid, tapped: false, enteredTurn: 0 });
    p0.hand.push(yIid, iIid, lIid);
    p0.mana = p0.deck.splice(0, 5).map((iid) => ({ iid, tapped: false }));
    const p1Cost3 = p1.deck.pop()!;
    p1.battle.push({ iid: p1Cost3, tapped: false, enteredTurn: 0 });
    s.phase = "main";

    // Summon レイクポーチャー (cost 5): looks at top 6, picks 2 to hand, reveals a cost-3 card to bounce p1Cost3!
    g.step({ type: "summon", iid: lIid });
    expect(s.phase).toBe("effect");
    g.step(legalActions(s).find((a) => a.type === "pick")!);
    g.step(legalActions(s).find((a) => a.type === "pick")!);
    // Optional reveal from hand → yes, pick a cost-3 waterV card!
    g.step({ type: "yes" });
    const cost3InHand = p0.hand.find((iid) => s.instances[iid]!.card.cost === 3)!;
    g.step({ type: "pick", iid: cost3InHand });
    expect(p1.hand).toContain(p1Cost3);

    // G・ゼロ makes ドルゲユキムラ cost 0 and only summonable WITH an evolution base `on`!
    const yActs = legalActions(s).filter((a) => a.type === "summon" && a.iid === yIid);
    expect(yActs.length).toBeGreaterThanOrEqual(4);
    expect(yActs.every((a) => a.type === "summon" && a.on !== undefined)).toBe(true);
    expect(effectiveCreaturePayment(s, 0, yukimura).cost).toBe(0);
    g.step(yActs[0]!);
    // Enter trigger: up to 3 creatures mana→hand (skip/pick), up to 3 hand→mana tapped (skip)
    while (g.state.phase === "effect") {
      const done = legalActions(s).find((a) => a.type === "donePicking");
      g.step(done ?? legalActions(s)[0]!);
    }
    expect(p0.battle.some((c) => c.iid === yIid)).toBe(true);

    // Evolved 一音の妖精 limits opponent to 1 creature per turn!
    const lightMana = p0.deck.pop()!;
    s.instances[lightMana]!.card = vanilla("lm", ["光"], 2, 1000);
    p0.mana.push({ iid: lightMana, tapped: false }, { iid: p0.deck.pop()!, tapped: false });
    const evoIchion = legalActions(s).find((a) => a.type === "summon" && a.iid === iIid && a.on !== undefined)!;
    expect(evoIchion).toBeTruthy();
    g.step(evoIchion);

    // Opponent's turn: とこしえの超人 on p1 board replaces non-hand entry, and 一音の妖精 limits p1 to 1 creature!
    s.active = 1;
    s.decider = 1;
    s.creaturesEnteredThisTurn = [0, 0];
    p1.mana = p1.deck.splice(0, 6).map((iid) => ({ iid, tapped: false }));
    const c1 = p1.deck.pop()!;
    const c2 = p1.deck.pop()!;
    p1.hand.push(c1, c2);
    s.phase = "main";
    g.step({ type: "summon", iid: c1 });
    expect(legalActions(s).some((a) => a.type === "summon")).toBe(false);
    expect(cardCount(p0)).toBe(40);
    expect(cardCount(p1)).toBe(40);
  });

  it("non-targeting removal (轟く邪道 レッドゾーン) bypasses ジャストダイバー on レイクポーチャー", () => {
    const redzone = loadDbCard("轟く邪道 レッドゾーン");
    const lake = loadDbCard("五番龍 レイクポーチャー ParZero");
    const fireV = vanilla("f", ["火"], 2, 2000);
    const g = new Game({ decks: [makeDeck([redzone], fireV), makeDeck([lake], fireV)], seed: 11, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const rIid = s.instances.find((x) => x.owner === 0 && x.card.name === redzone.name)!.iid;
    const lIid = s.instances.find((x) => x.owner === 1 && x.card.name === lake.name)!.iid;
    p0.deck = p0.deck.filter((x) => x !== rIid);
    p0.hand = p0.hand.filter((x) => x !== rIid);
    p0.shields = p0.shields.filter((x) => x !== rIid);
    p1.deck = p1.deck.filter((x) => x !== lIid);
    p1.hand = p1.hand.filter((x) => x !== lIid);
    p1.shields = p1.shields.filter((x) => x !== lIid);

    // Put レイクポーチャー on p1's board with active ジャストダイバー protection
    p1.battle.push({ iid: lIid, tapped: false, enteredTurn: s.turn, protectedUntilTurn: s.turn + 5 });
    p0.battle.push({ iid: rIid, tapped: false, enteredTurn: 0 });
    s.phase = "attack";

    g.step({ type: "attack", attacker: rIid, target: "player" });
    // Non-targeting "パワーが一番小さいクリーチャーをすべて破壊する" MUST destroy JD-protected レイクポーチャー!
    expect(p1.battle.some((c) => c.iid === lIid)).toBe(false);
    expect(p1.graveyard).toContain(lIid);
  });

  it("チアスカーレット マナ召喚 can tap the summoned card itself (e.g. 一音の妖精 with 銀河竜 as the only 2 untapped mana)", () => {
    const scarlet = loadDbCard("チアスカーレット アカネ");
    const ginga = loadDbCard("銀河竜 ゴルファンタジスタ");
    const ichion = loadDbCard("一音の妖精");
    const natV = vanilla("n", ["自然"], 3, 2000, ["ジャイアント"]);
    const g = new Game({ decks: [makeDeck([scarlet, ginga, ichion], natV), makeDeck([], natV)], seed: 12, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const scIid = s.instances.find((x) => x.owner === 0 && x.card.name === scarlet.name)!.iid;
    const giIid = s.instances.find((x) => x.owner === 0 && x.card.name === ginga.name)!.iid;
    const iIid = s.instances.find((x) => x.owner === 0 && x.card.name === ichion.name)!.iid;
    for (const iid of [scIid, giIid, iIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p0.battle.push({ iid: scIid, tapped: false, enteredTurn: 0 });
    // Exactly 2 untapped mana: 銀河竜 (水/自然) + 一音の妖精 (光, cost 2), plus tapped filler mana
    p0.mana = [
      { iid: giIid, tapped: false },
      { iid: iIid, tapped: false },
      { iid: p0.deck.pop()!, tapped: true },
    ];
    s.phase = "main";

    // 一音の妖精 MUST be summonable from mana (both standalone and NEO-evolving onto チアスカーレット)!
    const ichionActs = legalActions(s).filter((a) => a.type === "summonFromMana" && a.iid === iIid);
    expect(ichionActs.length).toBeGreaterThanOrEqual(2);
    const evoAct = ichionActs.find((a) => a.type === "summonFromMana" && a.on === scIid)!;
    g.step(evoAct);

    expect(p0.battle.some((c) => c.iid === iIid && c.under?.includes(scIid))).toBe(true);
    expect(p0.mana.find((m) => m.iid === giIid)!.tapped).toBe(true);
    expect(p0.mana.some((m) => m.iid === iIid)).toBe(false);
    expect(cardCount(p0)).toBe(40);
  });

  it("革命チェンジ cannot trigger from a card added to hand AFTER attack declaration (e.g. via チアスカーレット メクレイド → レイクポーチャー)", () => {
    const scarlet = loadDbCard("チアスカーレット アカネ");
    const lake = loadDbCard("五番龍 レイクポーチャー ParZero");
    const gol = loadDbCard("超重竜 ゴルファンタジスタ");
    const natV = vanilla("n", ["自然"], 3, 2000, ["ジャイアント"]);
    const g = new Game({ decks: [makeDeck([scarlet, lake, gol], natV), makeDeck([], natV)], seed: 13, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const scIid = s.instances.find((x) => x.owner === 0 && x.card.name === scarlet.name)!.iid;
    const lIid = s.instances.find((x) => x.owner === 0 && x.card.name === lake.name)!.iid;
    const gIid = s.instances.find((x) => x.owner === 0 && x.card.name === gol.name)!.iid;
    for (const iid of [scIid, lIid, gIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    const fodder = p0.deck.pop()!;
    p0.battle.push({ iid: scIid, tapped: false, enteredTurn: 0 }, { iid: fodder, tapped: false, enteredTurn: 0 });
    p0.deck.push(...p0.hand.splice(0)); // empty hand at attack declaration!
    // Stack deck: top 3 has lake (mekraid hits lake), then next 6 has gol (lake draws gol into hand!)
    p0.deck.unshift(lIid, p0.deck.pop()!, p0.deck.pop()!, gIid);
    s.phase = "attack";

    g.step({ type: "attack", attacker: scIid, target: "player" });
    // Choose yes to put fodder to mana → mekraid picks lake → lake picks gol into hand
    g.step({ type: "yes" }); // put fodder to mana
    g.step({ type: "pick", iid: lIid }); // mekraid plays lake
    g.step({ type: "pick", iid: gIid }); // lake top 6 pick #1: gol into hand!
    g.step(legalActions(s).find((a) => a.type === "pick")!); // lake top 6 pick #2
    g.step({ type: "no" }); // decline lake reveal

    // 超重竜 is now in hand, but was NOT in hand at attack declaration → NO revChange phase, straight to breakShield!
    expect(p0.hand).toContain(gIid);
    expect(s.phase).toBe("breakShield");
    expect(s.pendingAttack!.attacker).toBe(scIid);
  });

  it("effect-driven entry of 一音の妖精 (e.g. via 轟腕のR ダグラジャパニカン attackEnd) prompts for NEO evolution base", () => {
    const dagura = loadDbCard("轟腕のR ダグラジャパニカン");
    const ichion = loadDbCard("一音の妖精");
    const natV = vanilla("n", ["自然"], 3, 2000, ["ジャイアント"]);
    const g = new Game({ decks: [makeDeck([dagura, ichion], natV), makeDeck([], natV)], seed: 14, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const dIid = s.instances.find((x) => x.owner === 0 && x.card.name === dagura.name)!.iid;
    const iIid = s.instances.find((x) => x.owner === 0 && x.card.name === ichion.name)!.iid;
    for (const iid of [dIid, iIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    // Hyper ダグラジャパニカン on board, 4 mana (including cost-2 一音の妖精), tapped 3000 opp creature
    p0.battle.push({ iid: dIid, tapped: false, enteredTurn: 0, hyperUntilTurn: s.turn + 2 });
    p0.mana = [{ iid: iIid, tapped: false }, ...p0.deck.splice(0, 3).map((iid) => ({ iid, tapped: false }))];
    const oppC = p1.deck.pop()!;
    p1.battle.push({ iid: oppC, tapped: true, enteredTurn: 0 });
    s.phase = "attack";

    g.step({ type: "attack", attacker: dIid, target: oppC });
    // Attack end trigger of hyper ダグラジャパニカン: choose 一音の妖精 from mana!
    expect(s.phase).toBe("effect");
    g.step({ type: "pick", iid: iIid });
    // MUST enter evoBase phase so player can NEO-evolve 一音の妖精 onto ダグラジャパニカン (or decline)!
    expect(s.phase).toBe("evoBase");
    expect(legalActions(s)).toEqual([{ type: "pickEvoBase", on: dIid }, { type: "noEvoBase" }]);
    g.step({ type: "pickEvoBase", on: dIid });

    const evolved = p0.battle.find((c) => c.iid === iIid);
    expect(evolved).toBeTruthy();
    expect(evolved!.under).toEqual([dIid]);
    expect(cardCount(p0)).toBe(40);
  });

  it("轟速 ザ・ドック: 手札からの革命チェンジには反応せず、手札以外からの登場には反応する", () => {
    const akane = loadDbCard("チアスペース アカネ");
    const gol = loadDbCard("超重竜 ゴルファンタジスタ");
    const dock = loadDbCard("轟速 ザ・ドック");
    const natV = vanilla("n", ["自然"], 3, 2000, ["ジャイアント"]);
    const g = new Game({ decks: [makeDeck([akane, gol], natV), makeDeck([dock], natV)], seed: 15, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const aIid = s.instances.find((x) => x.owner === 0 && x.card.name === akane.name)!.iid;
    const gIid = s.instances.find((x) => x.owner === 0 && x.card.name === gol.name)!.iid;
    const dockIid = s.instances.find((x) => x.owner === 1 && x.card.name === dock.name)!.iid;
    for (const iid of [aIid, gIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p1.deck = p1.deck.filter((x) => x !== dockIid);
    p1.hand = p1.hand.filter((x) => x !== dockIid);
    p1.shields = p1.shields.filter((x) => x !== dockIid);

    p0.battle.push({ iid: aIid, tapped: false, enteredTurn: 0 });
    p0.hand.push(gIid);
    p1.battle.push({ iid: dockIid, tapped: false, enteredTurn: 0 });
    s.phase = "attack";

    g.step({ type: "attack", attacker: aIid, target: "player" });
    expect(s.phase).toBe("revChange");
    g.step({ type: "revChange", iid: gIid });
    // 革命チェンジは手札からの登場なので、ザ・ドックの「手札以外から出た時」は誘発しない
    expect(s.queue.some((q) => q.source === dockIid)).toBe(false);
    expect(s.exec?.ability.source === dockIid).toBe(false);
    // ゴルファンタジスタは破壊されずにバトルゾーンに残る
    expect(p0.battle.some((c) => c.iid === gIid)).toBe(true);
  });

  it("進化クリーチャーは進化元のジャストダイバー保護や継続的効果を引き継ぎ、進化元のSA/MF能力自体は引き継がない", () => {
    const lake = loadDbCard("五番龍 レイクポーチャー ParZero");
    const ichion = loadDbCard("一音の妖精");
    const dagura = loadDbCard("轟腕のR ダグラジャパニカン");
    const natV = vanilla("n", ["水", "光", "自然"], 3, 2000);
    const g = new Game({ decks: [makeDeck([lake, ichion, ichion, dagura], natV), makeDeck([], natV)], seed: 16, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const lakeIid = s.instances.find((x) => x.owner === 0 && x.card.name === lake.name)!.iid;
    const ichionIid = s.instances.find((x) => x.owner === 0 && x.card.name === ichion.name)!.iid;
    const daguraIid = s.instances.find((x) => x.owner === 0 && x.card.name === dagura.name)!.iid;
    for (const iid of [lakeIid, ichionIid, daguraIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }

    // 1. ジャストダイバー有効中 & パワー+2000修正中のレイクポーチャーの上に一音の妖精をNEO進化
    p0.battle.push({ iid: lakeIid, tapped: true, enteredTurn: s.turn, protectedUntilTurn: s.turn + 2 });
    s.modifiers.push({ iid: lakeIid, kind: "power", plus: 2000, expires: { turn: s.turn + 1, at: "end" } });
    p0.mana = p0.deck.splice(0, 5).map((iid) => ({ iid, tapped: false }));
    p0.hand.push(ichionIid);
    s.phase = "main";

    const evoSummon = legalActions(s).find((a) => a.type === "summon" && a.iid === ichionIid && a.on === lakeIid);
    expect(evoSummon).toBeTruthy();
    g.step(evoSummon!);

    const evolved = p0.battle.find((c) => c.iid === ichionIid)!;
    expect(evolved).toBeTruthy();
    expect(evolved.under).toEqual([lakeIid]);
    // ジャストダイバーの保護期間とパワー修正が引き継がれている
    expect(isProtected(s, evolved)).toBe(true);
    expect(currentPower(s, ichionIid, false)).toBe(ichion.power + 2000);
    // 次の相手ターンに、タップ状態の進化後一音の妖精はジャストダイバー保護で攻撃対象にならない
    const oppAtk = p1.deck.pop()!;
    p1.battle.push({ iid: oppAtk, tapped: false, enteredTurn: 0 });
    s.turn += 1;
    s.active = 1;
    s.decider = 1;
    s.phase = "attack";
    expect(attackTargets(s, p1.battle.find((c) => c.iid === oppAtk)!)).not.toContain(ichionIid);

    // 2. 進化元（ハイパーモードのダグラジャパニカン＝マッハファイター持ち）の能力自体は進化先に引き継がれない
    s.turn += 1;
    s.active = 0;
    s.decider = 0;
    s.phase = "main";
    const ichion2 = s.instances.find((x) => x.owner === 0 && x.card.name === ichion.name && x.iid !== ichionIid)!.iid;
    p0.deck = p0.deck.filter((x) => x !== ichion2);
    p0.hand = p0.hand.filter((x) => x !== ichion2);
    p0.shields = p0.shields.filter((x) => x !== ichion2);
    p0.battle.push({ iid: daguraIid, tapped: false, enteredTurn: s.turn, hyperUntilTurn: s.turn + 2 });
    p0.mana.forEach((m) => (m.tapped = false));
    p0.hand.push(ichion2);
    const evo2 = legalActions(s).find((a) => a.type === "summon" && a.iid === ichion2 && a.on === daguraIid);
    expect(evo2).toBeTruthy();
    g.step(evo2!);
    // 相手のアンタップクリーチャーは攻撃対象にならない（マッハファイター能力は引き継がれない）
    s.phase = "attack";
    expect(attackTargets(s, p0.battle.find((c) => c.iid === ichion2)!)).not.toContain(oppAtk);
  });

  it("plays 10 full AI vs AI games with 青緑ジャイアント mirror without errors or card loss", { timeout: 15000 }, () => {
    const deck: SimCard[] = [];
    for (const [count, name] of GIANT_LIST) {
      const c = loadDbCard(name);
      for (let i = 0; i < count; i++) deck.push(c);
    }
    expect(deck.length).toBe(40);
    for (let seed = 1; seed <= 10; seed++) {
      const rec = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed });
      expect(rec.turns).toBeGreaterThan(0);
      expect(["directAttack", "deckOut", "turnLimit", "loopLimit"]).toContain(rec.reason);
      const g = new Game({ decks: rec.decks, seed: rec.seed, config: rec.config, first: rec.first });
      for (const { action } of rec.actions) g.step(action);
      expect(cardCount(g.state.players[0])).toBe(40);
      expect(cardCount(g.state.players[1])).toBe(40);
    }
  });
});
