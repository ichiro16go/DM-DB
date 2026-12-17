import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, blockersFor, currentPower, effectiveBreaks, effectiveHas, legalActions } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { Rng } from "../src/sim/rng.js";
import { playGame } from "../src/sim/runner.js";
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

const lightTriggerCreature = (id: string, kind: "shieldTrigger" | "gStrike"): SimCard => ({
  id,
  name: `L${id}`,
  civs: ["光"],
  cost: 3,
  power: 2000,
  type: "creature",
  abilities: [{ kind }],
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

const JAOUMON_LIST: [number, string][] = [
  [4, "カンゴク入道"],
  [4, "ルピア&ガ:ナテハ"],
  [4, "鬼寄せの術"],
  [4, "鬼ヶ伝双 VSジャオウガ"],
  [4, "蝕眼のV ヴェノム・ランブル"],
  [4, "「涅槃」の鬼 ゲドウ大権現"],
  [4, "百鬼の邪王門"],
  [3, "「大蛇」の鬼 ジャドク丸"],
  [3, "アーテル・ゴルギーニ"],
  [2, "邪鬼 コオニ-4"],
  [2, "轟く邪道 レッドゾーン"],
  [1, "単騎連射 マグナム"],
  [1, "ギガボルバ"],
];

function makeDeck(head: SimCard[], filler: SimCard): SimCard[] {
  const d = [...head];
  while (d.length < 40) d.push(filler);
  return d;
}

describe.skipIf(!hasDb)("赤黒邪王門 simulator support", () => {
  it("loads all 40/40 cards of 赤黒邪王門 from dm.sqlite", () => {
    const db = openDb(DEFAULT_DB_PATH);
    const engine = new SearchEngine(db);
    const resolver = new CardResolver(db);
    let total = 0;
    for (const [count, name] of JAOUMON_LIST) {
      const r = resolver.resolve(name);
      expect(r.cardId, name).toBeTruthy();
      const card = fromCardItem(engine.card(r.cardId!)!);
      expect(card.name).toBeTruthy();
      total += count;
    }
    expect(total).toBe(40);
  });

  it("ルピア&ガ:ナテハ sends 1 shield to graveyard, draws 1, and triggers Zラッシュ at turnEnd", () => {
    const nateha = loadDbCard("ルピア&ガ:ナテハ");
    const venom = loadDbCard("蝕眼のV ヴェノム・ランブル");
    const d0 = makeDeck([nateha, venom], vanilla("d", ["闇"], 2, 2000));
    const d1 = makeDeck([], vanilla("f", ["火"], 2, 2000));
    const g = new Game({ decks: [d0, d1], seed: 1, first: 0 });
    const s = g.state;
    // Place nateha and venom directly on p0 battle zone, move to attack phase
    const nIid = s.instances.find((x) => x.owner === 0 && x.card.name === nateha.name)!.iid;
    const vIid = s.instances.find((x) => x.owner === 0 && x.card.name === venom.name)!.iid;
    for (const iid of [nIid, vIid]) {
      s.players[0].deck = s.players[0].deck.filter((x) => x !== iid);
      s.players[0].hand = s.players[0].hand.filter((x) => x !== iid);
      s.players[0].shields = s.players[0].shields.filter((x) => x !== iid);
      s.players[0].battle.push({ iid, tapped: false, enteredTurn: 0 });
    }
    s.phase = "attack";
    const shieldsBefore = s.players[0].shields.length;
    const handBefore = s.players[0].hand.length;
    const graveBefore = s.players[0].graveyard.length;

    g.step({ type: "endAttack" });
    // Pick a shield to send to graveyard
    expect(s.phase).toBe("effect");
    const pick = legalActions(s).find((a) => a.type === "pick")!;
    g.step(pick);

    expect(s.players[0].shields.length).toBe(shieldsBefore - 1);
    expect(s.players[0].graveyard.length).toBe(graveBefore + 1);
    expect(s.players[0].hand.length).toBe(handBefore + 1);
    // Zラッシュ unlocked hyper mode on venom!
    const vCreature = s.players[0].battle.find((c) => c.iid === vIid)!;
    expect(vCreature.hyperUntilTurn).toBeGreaterThan(s.turn);
    expect(cardCount(s.players[0])).toBe(40);
  });

  it("鬼寄せの術 enables Turn-3 鬼ヶ伝双 VSジャオウガ (3-cost 2-civ reduced to 1 mana) and is consumed once", () => {
    const oniyose = loadDbCard("鬼寄せの術");
    const vsJaouga = loadDbCard("鬼ヶ伝双 VSジャオウガ");
    const darkV = vanilla("d", ["闇"], 2, 2000);
    const fireV = vanilla("f", ["火"], 2, 2000);
    const g = new Game({ decks: [makeDeck([oniyose, vsJaouga, vsJaouga, darkV, fireV], darkV), makeDeck([], fireV)], seed: 2, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const oniIid = s.instances.find((x) => x.owner === 0 && x.card.name === oniyose.name)!.iid;
    const vsIids = s.instances.filter((x) => x.owner === 0 && x.card.name === vsJaouga.name).map((x) => x.iid);
    const fireIid = s.instances.find((x) => x.owner === 0 && x.card.id === "f")!.iid;
    const darkIids = s.instances.filter((x) => x.owner === 0 && x.card.id === "d").map((x) => x.iid);

    // Put oniIid & 2x vsJaouga in hand; 3 untapped mana (1 fire + 2 dark)
    const removeAll = (iid: number) => {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    };
    const manaIids = [fireIid, darkIids[0]!, darkIids[1]!];
    for (const id of [oniIid, vsIids[0]!, vsIids[1]!, ...manaIids]) removeAll(id);
    p0.hand.push(oniIid, vsIids[0]!, vsIids[1]!);
    p0.mana = manaIids.map((iid) => ({ iid, tapped: false }));
    s.phase = "main";

    // Cast 鬼寄せの術 (costs 2: 1 fire + 1 dark → leaves 1 untapped dark mana!)
    g.step({ type: "cast", iid: oniIid });
    // Pick 1 shield to hand
    const pick = legalActions(s).find((a) => a.type === "pick")!;
    g.step(pick);
    expect(s.phase).toBe("main");
    expect(p0.mana.filter((m) => !m.tapped).length).toBe(1);
    expect(s.costDiscounts.length).toBe(1);

    // Now VSジャオウガ (cost 3, 闇/火) is summonable for 1 mana!
    const summonVs = legalActions(s).find((a) => a.type === "summon" && vsIids.includes(a.iid));
    expect(summonVs).toBeTruthy();
    g.step(summonVs!);
    // Decline optional enter shield pickup on VSジャオウガ
    expect(s.phase).toBe("effect");
    g.step({ type: "no" });

    expect(s.phase).toBe("main");
    expect(s.costDiscounts.length).toBe(0); // discount consumed once
    expect(p0.battle.some((c) => vsIids.includes(c.iid))).toBe(true);
    expect(p0.mana.filter((m) => !m.tapped).length).toBe(0);
    expect(cardCount(p0)).toBe(40);
  });

  it("鬼タイム buffs ジャドク丸 (+4000 & W-breaker) and VSジャオウガ (aura SA + Slayer)", () => {
    const jadoku = loadDbCard("「大蛇」の鬼 ジャドク丸");
    const vsJaouga = loadDbCard("鬼ヶ伝双 VSジャオウガ");
    const darkV = vanilla("d", ["闇"], 2, 2000);
    const lightV = vanilla("l", ["光"], 2, 2000);
    const g = new Game({ decks: [makeDeck([jadoku, vsJaouga, lightV], darkV), makeDeck([], darkV)], seed: 3, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const jIid = s.instances.find((x) => x.owner === 0 && x.card.name === jadoku.name)!.iid;
    const vIid = s.instances.find((x) => x.owner === 0 && x.card.name === vsJaouga.name)!.iid;
    const lIid = s.instances.find((x) => x.owner === 0 && x.card.id === "l")!.iid;
    for (const iid of [jIid, vIid, lIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
      p0.battle.push({ iid, tapped: false, enteredTurn: s.turn }); // entered this turn (sick)
    }

    // Total shields = 10 (> 6): 鬼タイム OFF
    expect(currentPower(s, jIid, false)).toBe(2000);
    expect(effectiveBreaks(s, jIid, 5)).toBe(1);
    expect(effectiveHas(s, jIid, "speedAttacker")).toBe(false);
    expect(effectiveHas(s, jIid, "slayer")).toBe(false);

    // Drop total shields to 6 (3 + 3): 鬼タイム ON
    p0.hand.push(...p0.shields.splice(0, 2));
    s.players[1].hand.push(...s.players[1].shields.splice(0, 2));

    expect(currentPower(s, jIid, false)).toBe(6000);
    expect(effectiveBreaks(s, jIid, 3)).toBe(2);
    expect(effectiveHas(s, jIid, "speedAttacker")).toBe(true);
    expect(effectiveHas(s, jIid, "slayer")).toBe(true);
    // Light creature does NOT get Darkness/Fire aura!
    expect(effectiveHas(s, lIid, "speedAttacker")).toBe(false);
    // Sick ジャドク丸 can attack immediately thanks to VSジャオウガ's SA aura
    expect(
      attackTargets(
        s,
        p0.battle.find((c) => c.iid === jIid)!,
      ),
    ).toContain("player");
  });

  it("ゲドウ大権現: S・バック from self shield pickup, anti-cheat on opp non-summon, and 鬼エンド Blocker+Slayer", () => {
    const gedou = loadDbCard("「涅槃」の鬼 ゲドウ大権現");
    const kangoku = loadDbCard("カンゴク入道");
    const darkV = vanilla("d", ["闇"], 2, 2000);
    const fireV = vanilla("f", ["火"], 2, 2000);
    const g = new Game({ decks: [makeDeck([gedou, kangoku], darkV), makeDeck([], fireV)], seed: 4, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const gIid = s.instances.find((x) => x.owner === 0 && x.card.name === gedou.name)!.iid;
    const kIid = s.instances.find((x) => x.owner === 0 && x.card.name === kangoku.name)!.iid;
    for (const iid of [gIid, kIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p0.hand.push(gIid);
    p0.battle.push({ iid: kIid, tapped: false, enteredTurn: 0 });
    s.phase = "attack";

    // End turn → カンゴク入道 adds a Darkness shield to hand → triggers S・バック for ゲドウ大権現!
    g.step({ type: "endAttack" });
    const pick = legalActions(s).find((a) => a.type === "pick")!;
    g.step(pick);
    expect(s.phase).toBe("sBack");
    const useSb = legalActions(s).find((a) => a.type === "useSBack" && a.iid === gIid)!;
    expect(useSb).toBeTruthy();
    g.step(useSb);

    // ゲドウ大権現 is now on p0's battle zone for free, and the shield card was discarded to graveyard!
    expect(p0.battle.some((c) => c.iid === gIid)).toBe(true);
    expect(p0.graveyard.length).toBeGreaterThanOrEqual(1);
    expect(cardCount(p0)).toBe(40);

    // Test 鬼エンド Blocker + Slayer
    expect(effectiveHas(s, gIid, "blocker")).toBe(false);
    p0.hand.push(...p0.shields.splice(0)); // p0 now has 0 shields
    expect(effectiveHas(s, gIid, "blocker")).toBe(true);
    expect(effectiveHas(s, gIid, "slayer")).toBe(true);
    expect(blockersFor(s, 0, s.instances.find((x) => x.owner === 1)!.iid, "player")).toContain(gIid);

    // Test anti-cheat on opponent's turn: p1 reanimates a creature via アーテル → ゲドウ大権現 destroys it, but NOT アーテル itself (summoned)!
    const aethel = loadDbCard("アーテル・ゴルギーニ");
    const p1 = s.players[1];
    const p1Aethel = p1.deck.pop()!;
    const p1Rean = p1.deck.pop()!;
    s.instances[p1Aethel]!.card = aethel;
    s.instances[p1Rean]!.card = darkV;
    p1.hand.push(p1Aethel);
    p1.graveyard.push(p1Rean);
    p1.mana = p1.deck.splice(0, 5).map((iid) => ({ iid, tapped: false }));
    for (const m of p1.mana) s.instances[m.iid]!.card = darkV;
    s.active = 1;
    s.decider = 1;
    s.phase = "main";

    g.step({ type: "summon", iid: p1Aethel });
    // Pick mode 2 (reanimate <=4) and mode 1 (mill 4)
    g.step({ type: "mode", index: 2 });
    g.step({ type: "mode", index: 1 });
    // After reanimate enters (non-summon on p1's turn), ゲドウ大権現 destroys p1Rean, while summoned p1Aethel survives!
    expect(p1.battle.some((c) => c.iid === p1Aethel)).toBe(true);
    expect(p1.battle.some((c) => c.iid === p1Rean)).toBe(false);
    expect(p1.graveyard).toContain(p1Rean);
  });

  it("VSジャオウガ 鬼エンド attack trigger returns Darkness/Fire from graveyard and plays <=4 creature from hand", () => {
    const vsJaouga = loadDbCard("鬼ヶ伝双 VSジャオウガ");
    const darkV = vanilla("d", ["闇"], 3, 3000);
    const g = new Game({ decks: [makeDeck([vsJaouga], darkV), makeDeck([], darkV)], seed: 9, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const vIid = s.instances.find((x) => x.owner === 0 && x.card.name === vsJaouga.name)!.iid;
    p0.deck = p0.deck.filter((x) => x !== vIid);
    p0.hand = p0.hand.filter((x) => x !== vIid);
    p0.shields = p0.shields.filter((x) => x !== vIid);
    p0.battle.push({ iid: vIid, tapped: false, enteredTurn: 0 });
    // Set p0 shields to 0 (鬼エンド) and put 1 Darkness creature in graveyard, empty hand
    p0.graveyard.push(...p0.shields.splice(0));
    const graveTarget = p0.graveyard[0]!;
    p0.deck.push(...p0.hand.splice(0)); // hand now empty; graveTarget will be returned to hand then played to battle!
    s.phase = "attack";

    g.step({ type: "attack", attacker: vIid, target: "player" });
    // Step 1: pick graveTarget from graveyard to hand
    expect(s.phase).toBe("effect");
    g.step({ type: "pick", iid: graveTarget });
    // Step 2: pick graveTarget from hand to battle!
    expect(s.phase).toBe("effect");
    g.step({ type: "pick", iid: graveTarget });

    expect(p0.battle.some((c) => c.iid === graveTarget)).toBe(true);
    expect(cardCount(p0)).toBe(40);
  });

  it("百鬼の邪王門 added to hand AFTER attack declaration (e.g. via VSジャオウガ attack trigger) cannot be used on that attack", () => {
    const vsJaouga = loadDbCard("鬼ヶ伝双 VSジャオウガ");
    const jaoumon = loadDbCard("百鬼の邪王門");
    const darkFireV = vanilla("df", ["闇", "火"], 2, 2000);
    const g = new Game({ decks: [makeDeck([vsJaouga, jaoumon], darkFireV), makeDeck([], darkFireV)], seed: 10, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const vIid = s.instances.find((x) => x.owner === 0 && x.card.name === vsJaouga.name)!.iid;
    const jIid = s.instances.find((x) => x.owner === 0 && x.card.name === jaoumon.name)!.iid;
    for (const iid of [vIid, jIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p0.battle.push({ iid: vIid, tapped: false, enteredTurn: 0 });
    p0.mana = [p0.deck.pop()!].map((iid) => ({ iid, tapped: false })); // 闇/火 in mana
    // Put 0 shields (鬼エンド) and put 百鬼の邪王門 in GRAVEYARD (NOT in hand at attack declaration!)
    p0.deck.push(...p0.shields.splice(0));
    p0.deck.push(...p0.hand.splice(0));
    p0.graveyard.push(jIid);
    s.phase = "attack";

    g.step({ type: "attack", attacker: vIid, target: "player" });
    // VSジャオウガ attack trigger returns 百鬼の邪王門 from graveyard to hand!
    expect(s.phase).toBe("effect");
    g.step({ type: "pick", iid: jIid });
    expect(p0.hand).toContain(jIid);
    // Because 百鬼の邪王門 was NOT in hand at attack declaration, counter phase is SKIPPED straight to breakShield!
    expect(s.phase).toBe("breakShield");
  });

  it("D・D・D (轟く邪道 レッドゾーン) drawn AFTER attack declaration cannot be used on that attack", () => {
    const venom = loadDbCard("蝕眼のV ヴェノム・ランブル");
    const redzone = loadDbCard("轟く邪道 レッドゾーン");
    const fireV = vanilla("f", ["火"], 2, 2000);
    const g = new Game({ decks: [makeDeck([venom, redzone], fireV), makeDeck([], fireV)], seed: 11, first: 0 });
    const s = g.state;
    const p0 = s.players[0];

    const vIid = s.instances.find((x) => x.owner === 0 && x.card.name === venom.name)!.iid;
    const rIid = s.instances.find((x) => x.owner === 0 && x.card.name === redzone.name)!.iid;
    for (const iid of [vIid, rIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p0.battle.push({ iid: vIid, tapped: false, enteredTurn: 0 });
    p0.mana = p0.deck.splice(0, 4).map((iid) => ({ iid, tapped: false })); // 4 fire mana ready for D・D・D
    p0.deck.push(...p0.hand.splice(0)); // empty hand at attack declaration
    p0.deck.unshift(rIid); // redzone on top of deck → drawn by venom's oppGraveAdded trigger!
    s.phase = "attack";

    g.step({ type: "attack", attacker: vIid, target: "player" });
    // venom mills opp top 1 → oppGraveAdded optional draw draws redzone into hand
    expect(s.phase).toBe("effect");
    g.step({ type: "yes" });
    expect(p0.hand).toContain(rIid);
    // redzone was NOT in hand at attack declaration → NO ddd phase, straight to breakShield!
    expect(s.phase).toBe("breakShield");
  });

  it("百鬼の邪王門 casts for free from hand on opponent attack in 鬼エンド, brings out a creature, and kills attacker in battle", () => {
    const jaoumon = loadDbCard("百鬼の邪王門");
    const darkBig = vanilla("db", ["闇"], 5, 9000);
    const fireSmall = vanilla("fs", ["火"], 2, 3000);
    const g = new Game({ decks: [makeDeck([], fireSmall), makeDeck([jaoumon, darkBig], fireSmall)], seed: 5, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    // p0 attacks with a 3000 power creature while p1 has 0 shields, 闇+火 in mana, 百鬼の邪王門 in hand, and darkBig on top of deck
    const atkIid = p0.deck.pop()!;
    p0.battle.push({ iid: atkIid, tapped: false, enteredTurn: 0 });

    const jIid = s.instances.find((x) => x.owner === 1 && x.card.name === jaoumon.name)!.iid;
    const bigIid = s.instances.find((x) => x.owner === 1 && x.card.id === "db")!.iid;
    const removeP1 = (iid: number) => {
      p1.deck = p1.deck.filter((x) => x !== iid);
      p1.hand = p1.hand.filter((x) => x !== iid);
      p1.shields = p1.shields.filter((x) => x !== iid);
    };
    removeP1(jIid);
    removeP1(bigIid);
    // Give p1 0 shields and 闇+火 mana (a 闇/火 card or 1 dark + 1 fire)
    p1.graveyard.push(...p1.shields.splice(0));
    const fireMana = p1.deck.pop()!;
    const jaoumonMana = s.instances.find((x) => x.owner === 1 && x.card.name === jaoumon.name && x.iid !== jIid)?.iid;
    p1.mana = [{ iid: fireMana, tapped: true }];
    if (jaoumonMana !== undefined) {
      removeP1(jaoumonMana);
      p1.mana.push({ iid: jaoumonMana, tapped: true });
    } else {
      // Put a dark card in mana
      const darkCard = s.instances.find((x) => x.owner === 1 && x.card.civs.includes("闇") && x.iid !== jIid && x.iid !== bigIid);
      if (darkCard) {
        removeP1(darkCard.iid);
        p1.mana.push({ iid: darkCard.iid, tapped: true });
      }
    }
    // Wait: we only had 1 darkBig & 1 jaoumon in p1 deck, so put a second jaoumon or ensure 闇 in mana
    // Instead, give p1 mana = [jIid's twin? No, we can put a 闇 vanilla in p1 deck]
    // Let's just verify jaoumon requires 闇 & 火: push bigIid to top of deck, and make a 闇 mana card
    s.instances[fireMana]!.card = { ...fireSmall, civs: ["闇", "火"] };
    p1.hand.push(jIid);
    p1.deck.unshift(bigIid);

    s.phase = "attack";
    g.step({ type: "attack", attacker: atkIid, target: "player" });

    // Defender enters counter phase for 百鬼の邪王門!
    expect(s.phase).toBe("counter");
    expect(s.decider).toBe(1);
    g.step({ type: "useCounter", iid: jIid });

    // Choose bigIid from milled 4 (auto or pick), then choose atkIid to battle
    while ((s.phase as string) === "effect") {
      const acts = legalActions(s);
      const pickBig = acts.find((a) => a.type === "pick" && a.iid === bigIid);
      const pickAtk = acts.find((a) => a.type === "pick" && a.iid === atkIid);
      if (pickBig) g.step(pickBig);
      else if (pickAtk) g.step(pickAtk);
      else g.step(acts[0]!);
    }

    // Attacker (3000) died to bigIid (9000) in battle, so direct attack was prevented and game is NOT over!
    expect(g.over).toBe(false);
    expect(p0.graveyard).toContain(atkIid);
    expect(p1.battle.some((c) => c.iid === bigIid)).toBe(true);
    expect(cardCount(p0)).toBe(40);
    expect(cardCount(p1)).toBe(40);
  });

  it("アーテル・ゴルギーニ: -4000x2 kills 8000-power creature, reanimates <=4 from graveyard, and leaveSave sacrifices another creature", () => {
    const aethel = loadDbCard("アーテル・ゴルギーニ");
    const darkSmall = vanilla("ds", ["闇"], 3, 2000);
    const oppBig = vanilla("ob", ["火"], 6, 8000);
    const g = new Game({ decks: [makeDeck([aethel, darkSmall], darkSmall), makeDeck([oppBig], oppBig)], seed: 6, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const aIid = s.instances.find((x) => x.owner === 0 && x.card.name === aethel.name)!.iid;
    const smallIid = s.instances.find((x) => x.owner === 0 && x.card.id === "ds")!.iid;
    const oppIid = s.instances.find((x) => x.owner === 1 && x.card.id === "ob")!.iid;
    for (const iid of [aIid, smallIid]) {
      p0.deck = p0.deck.filter((x) => x !== iid);
      p0.hand = p0.hand.filter((x) => x !== iid);
      p0.shields = p0.shields.filter((x) => x !== iid);
    }
    p1.deck = p1.deck.filter((x) => x !== oppIid);
    p1.hand = p1.hand.filter((x) => x !== oppIid);
    p1.shields = p1.shields.filter((x) => x !== oppIid);

    p0.hand.push(aIid);
    p0.graveyard.push(smallIid);
    p0.mana = p0.deck.splice(0, 5).map((iid) => ({ iid, tapped: false }));
    p1.battle.push({ iid: oppIid, tapped: false, enteredTurn: 0 });
    s.phase = "main";

    // Summon アーテル・ゴルギーニ → pick mode 0 (-4000) twice to kill 8000-power oppBig!
    g.step({ type: "summon", iid: aIid });
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("mode");
    g.step({ type: "mode", index: 0 });
    g.step({ type: "mode", index: 0 });

    // oppBig (8000 - 4000 - 4000 = 0) should be destroyed by state-based zero-power check!
    expect(p1.battle.some((c) => c.iid === oppIid)).toBe(false);
    expect(p1.graveyard).toContain(oppIid);

    // Test leaveSave: put another creature on p0 board, then attack into a 10000-power tapped opp creature
    const fodder = p0.deck.pop()!;
    p0.battle.push({ iid: fodder, tapped: false, enteredTurn: 0 });
    p0.battle.find((c) => c.iid === aIid)!.enteredTurn = 0; // not sick
    const hugeOpp = p1.deck.pop()!;
    s.instances[hugeOpp]!.card = vanilla("huge", ["火"], 7, 10000);
    p1.battle.push({ iid: hugeOpp, tapped: true, enteredTurn: 0 });

    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: aIid, target: hugeOpp });
    // アーテル loses battle (6000 vs 10000) → enters leaveSave phase!
    expect(s.phase).toBe("leaveSave");
    expect(s.decider).toBe(0);
    g.step({ type: "leaveSave", sacrifice: fodder });

    // アーテル stays on battle zone, fodder is destroyed instead!
    expect(p0.battle.some((c) => c.iid === aIid)).toBe(true);
    expect(p0.graveyard).toContain(fodder);
    expect(cardCount(p0)).toBe(40);
  });

  it("蝕眼のV ヴェノム・ランブル: draws once per turn on opp grave, hyper taps opp mana & creatures and self-revives tapped", () => {
    const venom = loadDbCard("蝕眼のV ヴェノム・ランブル");
    const darkV = vanilla("d", ["闇"], 2, 2000);
    const hugeV = vanilla("h", ["火"], 5, 12000);
    const g = new Game({ decks: [makeDeck([venom], darkV), makeDeck([hugeV], darkV)], seed: 7, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const vIid = s.instances.find((x) => x.owner === 0 && x.card.name === venom.name)!.iid;
    p0.deck = p0.deck.filter((x) => x !== vIid);
    p0.hand = p0.hand.filter((x) => x !== vIid);
    p0.shields = p0.shields.filter((x) => x !== vIid);
    // Put venom on board in HYPER mode
    p0.battle.push({ iid: vIid, tapped: false, enteredTurn: 0, hyperUntilTurn: s.turn + 2 });

    // Attack p1's tapped 12000 creature → attack trigger mills p1 top 1 → oppGraveAdded triggers draw!
    // Then venom dies in battle (8000 vs 12000) → hyper destroyed trigger revives venom tapped!
    const hIid = s.instances.find((x) => x.owner === 1 && x.card.id === "h")!.iid;
    p1.deck = p1.deck.filter((x) => x !== hIid);
    p1.hand = p1.hand.filter((x) => x !== hIid);
    p1.shields = p1.shields.filter((x) => x !== hIid);
    p1.battle.push({ iid: hIid, tapped: true, enteredTurn: 0 });

    const handBefore = p0.hand.length;
    s.phase = "attack";
    g.step({ type: "attack", attacker: vIid, target: hIid });

    // Resolve optional draw from oppGraveAdded
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("optional");
    g.step({ type: "yes" });
    expect(p0.hand.length).toBe(handBefore + 1);

    // After battle, venom was destroyed → optional self-revive from graveyard!
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("optional");
    g.step({ type: "yes" });
    const revived = p0.battle.find((c) => c.iid === vIid);
    expect(revived).toBeTruthy();
    expect(revived!.tapped).toBe(true);

    // Opponent turn: with hyper venom on p0's board, p1's mono-color mana charge enters tapped!
    revived!.hyperUntilTurn = s.turn + 5;
    g.step({ type: "endAttack" });
    expect(s.active).toBe(1);
    const chargeAct = legalActions(s).find((a) => a.type === "charge")!;
    g.step(chargeAct);
    expect(p1.mana[p1.mana.length - 1]!.tapped).toBe(true);
  });

  it("ギガボルバ blocks Light S・トリガー for both players while allowing Light G・ストライク", () => {
    const gigabolba = loadDbCard("ギガボルバ");
    const darkV = vanilla("d", ["闇"], 2, 5000);
    const lightSt = lightTriggerCreature("lst", "shieldTrigger");
    const lightGs = lightTriggerCreature("lgs", "gStrike");
    const g = new Game({ decks: [makeDeck([gigabolba], darkV), makeDeck([lightSt, lightGs], darkV)], seed: 8, first: 0 });
    const s = g.state;
    const p0 = s.players[0];
    const p1 = s.players[1];

    const gIid = s.instances.find((x) => x.owner === 0 && x.card.name === gigabolba.name)!.iid;
    p0.deck = p0.deck.filter((x) => x !== gIid);
    p0.hand = p0.hand.filter((x) => x !== gIid);
    p0.shields = p0.shields.filter((x) => x !== gIid);
    p0.battle.push({ iid: gIid, tapped: false, enteredTurn: 0 });

    const stIid = s.instances.find((x) => x.owner === 1 && x.card.id === "lst")!.iid;
    const gsIid = s.instances.find((x) => x.owner === 1 && x.card.id === "lgs")!.iid;
    for (const iid of [stIid, gsIid]) {
      p1.deck = p1.deck.filter((x) => x !== iid);
      p1.hand = p1.hand.filter((x) => x !== iid);
      p1.shields = p1.shields.filter((x) => x !== iid);
    }
    p1.shields = [stIid, gsIid];

    // Attack with ギガボルバ breaking shield #0 (lightSt) → S・トリガー is blocked!
    s.phase = "attack";
    g.step({ type: "attack", attacker: gIid, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("attack"); // skipped trigger phase!

    // Attack with another creature breaking shield #0 (lightGs) → G・ストライク still works!
    const atk2 = p0.deck.pop()!;
    p0.battle.push({ iid: atk2, tapped: false, enteredTurn: 0 });
    g.step({ type: "attack", attacker: atk2, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("trigger");
    expect(legalActions(s).some((a) => a.type === "useTrigger" && a.iid === gsIid)).toBe(true);
  });

  it("plays 10 full AI vs AI games with 赤黒邪王門 mirror without errors or card loss", { timeout: 15000 }, () => {
    const deck: SimCard[] = [];
    for (const [count, name] of JAOUMON_LIST) {
      const c = loadDbCard(name);
      for (let i = 0; i < count; i++) deck.push(c);
    }
    expect(deck.length).toBe(40);
    for (let seed = 1; seed <= 10; seed++) {
      const rec = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed });
      expect(rec.turns).toBeGreaterThan(0);
      expect(["directAttack", "deckOut", "turnLimit", "loopLimit"]).toContain(rec.reason);
      // Replay and verify cardCount === 40 at end
      const g = new Game({ decks: rec.decks, seed: rec.seed, config: rec.config, first: rec.first });
      for (const { action } of rec.actions) g.step(action);
      expect(cardCount(g.state.players[0])).toBe(40);
      expect(cardCount(g.state.players[1])).toBe(40);
    }
  });
});
