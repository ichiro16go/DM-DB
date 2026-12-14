import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attackTargets, legalActions } from "../src/sim/actions.js";
import { fromCardItem, type CardItemLike, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { observe } from "../src/sim/view.js";

const vanilla = (id: string, civs: Civ[], cost: number, power = 2000): SimCard => ({
  id,
  name: `V${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities: [],
});

const asmRadioLike: CardItemLike = {
  id: 8001,
  name: "キユリのASMラジオ",
  civs: ["自然"],
  minCost: 4,
  faces: [
    {
      type: "呪文",
      power: null,
      abilities: ["自分の山札の上から５枚を見る。その中から、コスト３以下のクリーチャーを２体まで出す。残りを好きな順序で山札の下に置く。"],
    },
  ],
};

const antihamutLike: CardItemLike = {
  id: 8002,
  name: "ピザスターのアンティハムト",
  civs: ["光", "火", "自然"],
  minCost: 3,
  faces: [
    {
      type: "クリーチャー",
      power: 3000,
      abilities: [
        "このクリーチャーが出た時、カードを１枚引く。その後、コスト３以下のクリーチャーを１体、自分の手札から出してもよい。このターン、そのクリーチャーに「スピードアタッカー」を与え、パワーを+3000する。",
      ],
    },
  ],
};

const humptyLike: CardItemLike = {
  id: 8003,
  name: "ハンプティ・ルピア",
  civs: ["光", "闇", "火"],
  minCost: 3,
  faces: [
    {
      type: "クリーチャー",
      power: 3500,
      abilities: [
        "このクリーチャーが出た時、相手の手札を見て１枚選び、捨てさせる。その後、その捨てたカードと同じコストの相手のクリーチャーを１体選び、破壊する。",
      ],
    },
  ],
};

describe("meta deck effects (ASMラジオ / アンティハムト / ハンプティ・ルピア)", () => {
  it("キユリのASMラジオ: looks at top 5, deploys up to 2 cost<=3 creatures, puts rest on deck bottom", () => {
    const asm = fromCardItem(asmRadioLike);
    const c2 = vanilla("c2", ["自然"], 2, 2000);
    const c5 = vanilla("c5", ["自然"], 5, 5000);
    const deck0 = [asm, ...Array.from({ length: 20 }, () => c2), ...Array.from({ length: 19 }, () => c5)];
    const g = new Game({ decks: [deck0, Array.from({ length: 40 }, () => c2)], seed: 1, first: 0 });
    const p0 = g.state.players[0];

    // Put ASM in hand and give 4 untapped nature mana
    const asmIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8001")!.iid;
    if (!p0.hand.includes(asmIid)) {
      p0.deck = p0.deck.filter((x) => x !== asmIid);
      p0.shields = p0.shields.filter((x) => x !== asmIid);
      p0.hand.push(asmIid);
    }
    for (let i = 0; i < 4; i++) p0.mana.push({ iid: p0.deck.pop()!, tapped: false });
    // Arrange top 5 of deck: two cost<=3, three cost=5
    const cheapIids = p0.deck.filter((id) => g.state.instances[id]!.card.cost <= 3).slice(0, 2);
    const bigIids = p0.deck.filter((id) => g.state.instances[id]!.card.cost > 3).slice(0, 3);
    const rest = p0.deck.filter((id) => !cheapIids.includes(id) && !bigIids.includes(id));
    p0.deck = [...cheapIids, ...bigIids, ...rest];

    g.step({ type: "skipCharge" });
    g.step({ type: "cast", iid: asmIid });
    expect(g.state.phase).toBe("effect");
    const view = observe(g.state, 0);
    expect(view.prompt?.type).toBe("pick");
    if (view.prompt?.type === "pick") {
      // Top-of-deck cards must be revealed to the caster
      expect(view.prompt.candidates.every((c) => c.card !== null)).toBe(true);
      expect(view.prompt.candidates.length).toBe(2);
    }
    g.step({ type: "pick", iid: cheapIids[0]! });
    g.step({ type: "pick", iid: cheapIids[1]! });
    expect(p0.battle.map((c) => c.iid)).toEqual(expect.arrayContaining(cheapIids));
    // The 3 unpicked cards went to deck bottom
    expect(p0.deck.slice(-3)).toEqual(expect.arrayContaining(bigIids));
  });

  it("ピザスターのアンティハムト: draws 1, deploys a cost<=3 creature from hand with SA and +3000 power", () => {
    const anti = fromCardItem(antihamutLike);
    const c3 = vanilla("c3", ["火"], 3, 2000);
    const deck0 = [anti, ...Array.from({ length: 39 }, () => c3)];
    const g = new Game({ decks: [deck0, Array.from({ length: 40 }, () => c3)], seed: 2, first: 0 });
    const p0 = g.state.players[0];

    const antiIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8002")!.iid;
    if (!p0.hand.includes(antiIid)) {
      p0.deck = p0.deck.filter((x) => x !== antiIid);
      p0.shields = p0.shields.filter((x) => x !== antiIid);
      p0.hand.push(antiIid);
    }
    // Give 3 mana covering 光/火/自然
    const mLight = { iid: 990, card: vanilla("ml", ["光"], 1), owner: 0 as const };
    const mFire = { iid: 991, card: vanilla("mf", ["火"], 1), owner: 0 as const };
    const mNat = { iid: 992, card: vanilla("mn", ["自然"], 1), owner: 0 as const };
    g.state.instances[990] = mLight;
    g.state.instances[991] = mFire;
    g.state.instances[992] = mNat;
    p0.mana.push({ iid: 990, tapped: false }, { iid: 991, tapped: false }, { iid: 992, tapped: false });

    const handBefore = p0.hand.length;
    g.step({ type: "skipCharge" });
    g.step({ type: "summon", iid: antiIid });
    // After drawing 1, prompt asks to pick a cost<=3 creature from hand
    expect(g.state.phase).toBe("effect");
    expect(p0.hand.length).toBe(handBefore); // -1 summoned, +1 drawn
    const pickAction = legalActions(g.state).find((a) => a.type === "pick")!;
    const deployedIid = (pickAction as Extract<typeof pickAction, { type: "pick" }>).iid;
    g.step(pickAction);

    const deployed = p0.battle.find((c) => c.iid === deployedIid)!;
    expect(deployed).toBeDefined();
    // Has SA and +3000 power this turn
    expect(g.state.modifiers.some((m) => m.iid === deployedIid && m.kind === "speedAttacker")).toBe(true);
    expect(g.state.modifiers.some((m) => m.iid === deployedIid && m.kind === "power" && m.plus === 3000)).toBe(true);
    g.step({ type: "endMain" });
    expect(attackTargets(g.state, deployed)).toContain("player");
  });

  it("ハンプティ・ルピア: reveals opponent hand, discards chosen card, and destroys same-cost opponent creature", () => {
    const humpty = fromCardItem(humptyLike);
    const c2 = vanilla("c2", ["火"], 2, 2000);
    const c4 = vanilla("c4", ["火"], 4, 4000);
    const g = new Game({
      decks: [
        [humpty, ...Array.from({ length: 39 }, () => c2)],
        [...Array.from({ length: 20 }, () => c2), ...Array.from({ length: 20 }, () => c4)],
      ],
      seed: 3,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];

    const hIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8003")!.iid;
    if (!p0.hand.includes(hIid)) {
      p0.deck = p0.deck.filter((x) => x !== hIid);
      p0.shields = p0.shields.filter((x) => x !== hIid);
      p0.hand.push(hIid);
    }
    const mLight = { iid: 990, card: vanilla("ml", ["光"], 1), owner: 0 as const };
    const mDark = { iid: 991, card: vanilla("md", ["闇"], 1), owner: 0 as const };
    const mFire = { iid: 992, card: vanilla("mf", ["火"], 1), owner: 0 as const };
    g.state.instances[990] = mLight;
    g.state.instances[991] = mDark;
    g.state.instances[992] = mFire;
    p0.mana.push({ iid: 990, tapped: false }, { iid: 991, tapped: false }, { iid: 992, tapped: false });

    // Give opponent a cost-4 card in hand and a cost-4 creature + cost-2 creature on board
    const oppC4InHand = p1.hand.find((id) => g.state.instances[id]!.card.cost === 4) ?? p1.deck.find((id) => g.state.instances[id]!.card.cost === 4)!;
    if (!p1.hand.includes(oppC4InHand)) {
      p1.deck = p1.deck.filter((x) => x !== oppC4InHand);
      p1.hand.push(oppC4InHand);
    }
    const oppC4Board = p1.deck.find((id) => g.state.instances[id]!.card.cost === 4)!;
    const oppC2Board = p1.deck.find((id) => g.state.instances[id]!.card.cost === 2)!;
    p1.deck = p1.deck.filter((x) => x !== oppC4Board && x !== oppC2Board);
    p1.battle.push({ iid: oppC4Board, tapped: false, enteredTurn: 0 }, { iid: oppC2Board, tapped: false, enteredTurn: 0 });

    g.step({ type: "skipCharge" });
    g.step({ type: "summon", iid: hIid });

    // Step 1: Peeping discard prompt — opponent's hand cards must be revealed!
    const view = observe(g.state, 0);
    expect(view.prompt?.type).toBe("pick");
    if (view.prompt?.type === "pick") {
      expect(view.prompt.candidates.every((c) => c.card !== null)).toBe(true);
    }
    g.step({ type: "pick", iid: oppC4InHand });

    // Only the cost-4 creature matched and was automatically destroyed (1 candidate)
    expect(p1.graveyard).toContain(oppC4InHand);
    expect(p1.graveyard).toContain(oppC4Board);
    expect(p1.battle.map((c) => c.iid)).toEqual([oppC2Board]);
  });

  it.skipIf(!existsSync(DEFAULT_DB_PATH))("parses real DB entries for ASMラジオ, アンティハムト, ハンプティ・ルピア, and 5 meta cards", () => {
    const db = openDb(DEFAULT_DB_PATH);
    const engine = new SearchEngine(db);
    const resolver = new CardResolver(db);
    for (const name of [
      "キユリのASMラジオ",
      "ピザスターのアンティハムト",
      "ハンプティ・ルピア",
      "キャディ・ビートル",
      "単騎連射 マグナム",
      "奇石 ミクセル / ジャミング・チャフ",
      "神判のカルマ コットン / ジャッジ・水晶チャージャー",
      "鬼星の絆 フウジン天＆ライジン天",
      "PP-「P」",
      "轟く邪道 レッドゾーン",
      "轟腕のR ダグラジャパニカン",
      "世界のY チャクラ・デル・フィン",
      "カンゴク入道",
    ]) {
      const r = resolver.resolve(name);
      expect(r.cardId, `DB should resolve ${name}`).not.toBeNull();
      const item = engine.card(r.cardId!);
      expect(item, `DB should contain ${name}`).toBeDefined();
      const sim = fromCardItem(item!);
      expect(sim.name).toBe(name);
    }
    db.close();
  });

  it("キャディ・ビートル redirects over-mana opponent creatures on opponent's turn to mana instead of entering", () => {
    const caddy = fromCardItem({
      id: 8010,
      name: "キャディ・ビートル",
      civs: ["自然"],
      minCost: 2,
      faces: [
        {
          type: "クリーチャー",
          power: 4000,
          abilities: [
            "相手のターン中に、相手のマナゾーンのカードの枚数よりコストが大きい相手のクリーチャーが出る時、かわりにマナゾーンに置く。",
            "このクリーチャーが破壊される時、墓地のかわりにマナゾーンに置く。",
          ],
        },
      ],
    });
    const bigFreeSpell = fromCardItem({
      id: 8011,
      name: "踏み倒しテスト",
      civs: ["自然"],
      minCost: 1,
      faces: [{ type: "呪文", power: null, abilities: ["クリーチャーを１体、自分の手札から出す。"] }],
    });
    const bigCreature = vanilla("big6", ["自然"], 6, 6000);
    const g = new Game({
      decks: [
        [bigFreeSpell, bigCreature, ...Array.from({ length: 38 }, () => vanilla("n1", ["自然"], 1, 1000))],
        [caddy, ...Array.from({ length: 39 }, () => vanilla("n1", ["自然"], 1, 1000))],
      ],
      seed: 10,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];

    // Put キャディ・ビートル on P1's board
    const caddyIid = g.state.instances.find((x) => x.owner === 1 && x.card.id === "8010")!.iid;
    p1.deck = p1.deck.filter((x) => x !== caddyIid);
    p1.hand = p1.hand.filter((x) => x !== caddyIid);
    p1.shields = p1.shields.filter((x) => x !== caddyIid);
    p1.battle.push({ iid: caddyIid, tapped: false, enteredTurn: 0 });

    // Give P0 1 mana, spell in hand, and cost-6 creature in hand
    const spellIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8011")!.iid;
    const bigIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "big6")!.iid;
    for (const id of [spellIid, bigIid]) {
      p0.deck = p0.deck.filter((x) => x !== id);
      p0.shields = p0.shields.filter((x) => x !== id);
      if (!p0.hand.includes(id)) p0.hand.push(id);
    }
    p0.mana.push({ iid: p0.deck.pop()!, tapped: false }); // P0 has only 1 mana

    g.step({ type: "skipCharge" });
    g.step({ type: "cast", iid: spellIid });
    g.step({ type: "pick", iid: bigIid });

    // Cost 6 > P0's 1 mana on P0's turn -> replaced into P0's mana zone, NOT battle zone!
    expect(p0.battle.map((c) => c.iid)).not.toContain(bigIid);
    expect(p0.mana.map((m) => m.iid)).toContain(bigIid);
  });

  it("単騎連射 マグナム replaces opponent's S・トリガー creature on own turn into graveyard", () => {
    const magnum = fromCardItem({
      id: 8012,
      name: "単騎連射 マグナム",
      civs: ["火"],
      minCost: 3,
      faces: [
        {
          type: "クリーチャー",
          power: 2000,
          abilities: ["自分のターンに相手のクリーチャーが出る時、かわりにそのクリーチャーを墓地に置く。"],
        },
      ],
    });
    const stCreature: SimCard = {
      id: "st2",
      name: "ST獣",
      civs: ["光"],
      cost: 2,
      power: 2000,
      type: "creature",
      abilities: [{ kind: "shieldTrigger" }],
    };
    const g = new Game({
      decks: [
        [magnum, ...Array.from({ length: 39 }, () => vanilla("f2", ["火"], 2, 2000))],
        Array.from({ length: 40 }, () => stCreature),
      ],
      seed: 11,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];
    const magIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8012")!.iid;
    p0.deck = p0.deck.filter((x) => x !== magIid);
    p0.hand = p0.hand.filter((x) => x !== magIid);
    p0.shields = p0.shields.filter((x) => x !== magIid);
    p0.battle.push({ iid: magIid, tapped: false, enteredTurn: 0 });

    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: magIid, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    const useTrig = legalActions(g.state).find((a) => a.type === "useTrigger")!;
    const trigIid = (useTrig as Extract<typeof useTrig, { type: "useTrigger" }>).iid;
    g.step(useTrig);

    expect(p1.battle.map((c) => c.iid)).not.toContain(trigIid);
    expect(p1.graveyard).toContain(trigIid);
  });

  it("奇石 ミクセル / ジャミング・チャフ locks opponent spells and 鬼星の絆 grants conditional SA", () => {
    const miksel = fromCardItem({
      id: 8013,
      name: "奇石 ミクセル / ジャミング・チャフ",
      civs: ["光"],
      minCost: 2,
      faces: [
        {
          name: "奇石 ミクセル",
          type: "クリーチャー",
          civs: ["光"],
          cost: 2,
          power: 2000,
          abilities: ["相手のマナゾーンにあるカードの枚数よりコストが大きい相手のクリーチャーが出た時、相手はそれを山札の下に置く。"],
        },
        {
          name: "ジャミング・チャフ",
          type: "呪文",
          civs: ["光"],
          cost: 5,
          power: null,
          abilities: ["次の自分のターンのはじめまで、相手は呪文を唱えられない。", "カードを１枚引く。"],
        },
      ],
    });
    const fujin = fromCardItem({
      id: 8014,
      name: "鬼星の絆 フウジン天＆ライジン天",
      civs: ["光", "火", "自然"],
      minCost: 3,
      faces: [
        {
          type: "クリーチャー",
          power: 5000,
          abilities: [
            "相手のシールドがなければ、このクリーチャーに「スピードアタッカー」を与える。",
            "相手のターン中、相手はシールドゾーンにカードを置けない。",
          ],
        },
      ],
    });
    const drawSpell = fromCardItem({
      id: 8015,
      name: "ドロー呪文",
      civs: ["水"],
      minCost: 1,
      faces: [{ type: "呪文", power: null, abilities: ["カードを１枚引く。"] }],
    });
    const g = new Game({
      decks: [
        [miksel, fujin, ...Array.from({ length: 38 }, () => vanilla("l1", ["光"], 1, 1000))],
        Array.from({ length: 40 }, () => drawSpell),
      ],
      seed: 12,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];
    const mikIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8013")!.iid;
    p0.deck = p0.deck.filter((x) => x !== mikIid);
    p0.shields = p0.shields.filter((x) => x !== mikIid);
    if (!p0.hand.includes(mikIid)) p0.hand.push(mikIid);
    for (let i = 0; i < 5; i++) p0.mana.push({ iid: p0.deck.pop()!, tapped: false });

    // Cast ジャミング・チャフ
    g.step({ type: "skipCharge" });
    g.step({ type: "cast", iid: mikIid });
    expect(g.state.playerLocks.some((l) => l.player === 1 && l.kind === "cannotCastSpells")).toBe(true);

    // Also verify conditional SA when opponent shields are 0
    const fujinIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8014")!.iid;
    p0.battle.push({ iid: fujinIid, tapped: false, enteredTurn: g.state.turn });
    expect(attackTargets(g.state, p0.battle[0]!)).toEqual([]); // opponent still has 5 shields
    p1.shields = [];
    expect(attackTargets(g.state, p0.battle[0]!)).toContain("player"); // 0 shields -> SA active!

    // End turn; on P1's turn, P1 cannot cast spells despite having mana
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    g.step({ type: "charge", iid: p1.hand[0]! });
    expect(legalActions(g.state).some((a) => a.type === "cast")).toBe(false);
  });

  it("PP-「P」 triggers at opponent's turn end only when opponent has no tapped creatures, and skips mana bounce if declined", () => {
    const ppp = fromCardItem({
      id: 8016,
      name: "PP-「P」",
      civs: ["自然"],
      minCost: 3,
      faces: [
        {
          type: "クリーチャー",
          power: 4000,
          abilities: [
            "相手のマナゾーンにあるカードの枚数よりコストが大きい相手のクリーチャーが出る時、相手はかわりにそのクリーチャーをマナゾーンに置く。",
            "超魂X（これがクリーチャーの下にあれば、そのクリーチャーにも以下の能力を与える）",
            "相手のターンの終わりに、相手のタップしているクリーチャーがなければ、自分の山札の上から２枚をマナゾーンに置いてもよい。そうしたら、カードを１枚、自分のマナゾーンから手札に戻す。",
          ],
        },
      ],
    });
    const filler = vanilla("n2", ["自然"], 2, 2000);
    const g = new Game({
      decks: [Array.from({ length: 40 }, () => filler), [ppp, ...Array.from({ length: 39 }, () => filler)]],
      seed: 20,
      first: 0,
    });
    const p1 = g.state.players[1];
    const pppIid = g.state.instances.find((x) => x.owner === 1 && x.card.id === "8016")!.iid;
    p1.deck = p1.deck.filter((x) => x !== pppIid);
    p1.hand = p1.hand.filter((x) => x !== pppIid);
    p1.shields = p1.shields.filter((x) => x !== pppIid);
    p1.battle.push({ iid: pppIid, tapped: false, enteredTurn: 0 });

    // P0 ends turn 1 with no tapped creatures -> P1's PP-「P」 triggers!
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(g.state.phase).toBe("effect");
    expect(g.state.decider).toBe(1);

    const manaBefore = p1.mana.length;
    const handBefore = p1.hand.length;
    g.step({ type: "yes" }); // ramp 2 from deck, then must pick 1 card from mana to hand
    expect(p1.mana.length).toBe(manaBefore + 2);
    expect(g.state.phase).toBe("effect");
    const pickMana = legalActions(g.state).find((a) => a.type === "pick")!;
    g.step(pickMana);
    // +1 from mana bounce, +1 from P1's start-of-turn draw after P0's turn ends
    expect(p1.mana.length).toBe(manaBefore + 1);
    expect(g.state.active).toBe(1);
    expect(p1.hand.length).toBe(handBefore + 2);

    // Now P1's turn ends -> P0's turn -> P0 ends turn again -> P1 declines ("no") -> neither ramp nor bounce happens
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(g.state.phase).toBe("effect");
    const m2 = p1.mana.length;
    const h2 = p1.hand.length;
    g.step({ type: "no" });
    expect(p1.mana.length).toBe(m2);
    // Turn passes to P1 (who draws 1 on start of turn)
    expect(g.state.active).toBe(1);
    expect(p1.hand.length).toBe(h2 + 1);
  });

  it("轟く邪道 レッドゾーン: D・D・D G-NEO evolves onto attacker, untaps, wipes lowest-power foes, resists removal via G-NEO, and inherits PP-「P」 超魂X", () => {
    const redzone = fromCardItem({
      id: 8020,
      name: "轟く邪道 レッドゾーン",
      civs: ["火"],
      minCost: 6,
      faces: [
        {
          type: "G-NEOドリーム・クリーチャー",
          power: 12000,
          abilities: [
            "D・D・D [ff04]",
            "G-NEO進化：闇、火、または自然のクリーチャー１体の上に置いてもよい。",
            "T・ブレイカー",
            "このクリーチャーが出た時、アンタップする。",
            "このクリーチャーが出た時または攻撃する時、相手の、パワーが一番小さいクリーチャーをすべて破壊する。",
            "自分のクリーチャーは、相手のカードによる攻撃できない効果を無視して攻撃できる。",
          ],
        },
      ],
    });
    const ppp = fromCardItem({
      id: 8021,
      name: "PP-「P」",
      civs: ["自然"],
      minCost: 3,
      faces: [
        {
          type: "クリーチャー",
          power: 3000,
          abilities: [
            "相手のマナゾーンにあるカードの枚数よりコストが大きい相手のクリーチャーが出る時、相手はかわりにそのクリーチャーをマナゾーンに置く。",
            "超魂X（これがクリーチャーの下にあれば、そのクリーチャーにも以下の能力を与える）",
            "相手のターンの終わりに、相手のタップしているクリーチャーがなければ、自分の山札の上から２枚をマナゾーンに置いてもよい。そうしたら、カードを１枚、自分のマナゾーンから手札に戻す。",
          ],
        },
      ],
    });
    const small = vanilla("s1", ["火"], 2, 2000);
    const big = vanilla("b5", ["火"], 5, 5000);
    const killSpell = fromCardItem({
      id: 8022,
      name: "破壊テスト",
      civs: ["闇"],
      minCost: 1,
      faces: [{ type: "呪文", power: null, abilities: ["相手のクリーチャーを１体選び、破壊する。"] }],
    });

    const g = new Game({
      decks: [
        [redzone, ppp, ...Array.from({ length: 38 }, () => small)],
        [killSpell, big, ...Array.from({ length: 38 }, () => small)],
      ],
      seed: 30,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];

    // Setup P0: PP-「P」 ready on board, レッドゾーン in hand, 4 untapped Fire mana
    const rzIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8020")!.iid;
    const pppIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8021")!.iid;
    for (const id of [rzIid, pppIid]) {
      p0.deck = p0.deck.filter((x) => x !== id);
      p0.hand = p0.hand.filter((x) => x !== id);
      p0.shields = p0.shields.filter((x) => x !== id);
    }
    p0.hand.push(rzIid);
    p0.battle.push({ iid: pppIid, tapped: false, enteredTurn: 0 });
    for (let i = 0; i < 4; i++) p0.mana.push({ iid: p0.deck.pop()!, tapped: false });

    // Setup P1: two P2000 creatures and one P5000 creature
    const oppSmall1 = p1.deck.find((id) => g.state.instances[id]!.card.power === 2000)!;
    const oppSmall2 = p1.deck.find((id) => id !== oppSmall1 && g.state.instances[id]!.card.power === 2000)!;
    const oppBig = g.state.instances.find((x) => x.owner === 1 && x.card.id === "b5")!.iid;
    for (const id of [oppSmall1, oppSmall2, oppBig]) {
      p1.deck = p1.deck.filter((x) => x !== id);
      p1.hand = p1.hand.filter((x) => x !== id);
      p1.shields = p1.shields.filter((x) => x !== id);
    }
    p1.battle.push(
      { iid: oppSmall1, tapped: false, enteredTurn: 0 },
      { iid: oppSmall2, tapped: false, enteredTurn: 0 },
      { iid: oppBig, tapped: false, enteredTurn: 0 },
    );

    // P0 attacks with PP-「P」 -> triggers D・D・D phase!
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: pppIid, target: "player" });
    expect(g.state.phase).toBe("ddd");

    // Use D・D・D to G-NEO evolve レッドゾーン onto attacking PP-「P」
    const dddEvo = legalActions(g.state).find((a) => a.type === "useDdd" && a.iid === rzIid && a.on === pppIid);
    expect(dddEvo).toBeDefined();
    g.step(dddEvo!);
    // Trigger order prompt (untap + destroy lowest power) -> resolve both
    while (g.state.phase === "effect") {
      g.step(legalActions(g.state)[0]!);
    }

    // レッドゾーン evolved on top of PP-「P」, untapped itself, and destroyed BOTH P2000 foes while leaving P5000!
    const rzOnBoard = p0.battle.find((c) => c.iid === rzIid)!;
    expect(rzOnBoard).toBeDefined();
    expect(rzOnBoard.under).toEqual([pppIid]);
    expect(rzOnBoard.tapped).toBe(false);
    expect(p1.battle.map((c) => c.iid)).toEqual([oppBig]);
    // Attack continues as レッドゾーン (T・ブレイカー -> 3 shields)
    expect(g.state.phase).toBe("breakShield");
    expect(g.state.pendingBreak?.remaining).toBe(3);
    g.step({ type: "breakShield", index: 0 });
    g.step({ type: "breakShield", index: 0 });
    g.step({ type: "breakShield", index: 0 });
    expect(p1.shields.length).toBe(2);

    // Even if given a cannotAttack modifier, レッドゾーン ignores it
    g.state.modifiers.push({ iid: rzIid, kind: "cannotAttack", expires: { turn: g.state.turn, at: "end" } });
    expect(attackTargets(g.state, rzOnBoard)).toContain("player");

    // End P0's turn; on P1's turn, P1 ends with no tapped creatures -> レッドゾーン inherits PP-「P」's 超魂X!
    g.step({ type: "endAttack" });
    expect(g.state.active).toBe(1);
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(g.state.phase).toBe("effect");
    expect(g.state.decider).toBe(0); // レッドゾーン triggered PP-「P」's oppTurnEnd via 超魂X!
    g.step({ type: "no" });

    // Finally verify G-NEO resistance: destroying レッドゾーン removes PP-「P」 underneath instead of レッドゾーン!
    const killIid = g.state.instances.find((x) => x.owner === 1 && x.card.id === "8022")!.iid;
    p1.deck = p1.deck.filter((x) => x !== killIid);
    p1.shields = p1.shields.filter((x) => x !== killIid);
    if (!p1.hand.includes(killIid)) p1.hand.push(killIid);
    p1.mana.push({ iid: killIid, tapped: false }); // dummy? better use another card for dark mana
    // Cleanly end P0's turn and let P1 cast 破壊テスト
    p1.mana.pop();
    const darkCard = { iid: 999, card: vanilla("dk", ["闇"], 1, 1000), owner: 1 as const };
    g.state.instances[999] = darkCard;
    p1.mana.push({ iid: 999, tapped: false });
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    g.step({ type: "skipCharge" });
    g.step({ type: "cast", iid: killIid });
    // レッドゾーン stayed on board with under cleared; PP-「P」 went to P0's graveyard!
    expect(p0.battle.some((c) => c.iid === rzIid)).toBe(true);
    expect(p0.battle.find((c) => c.iid === rzIid)!.under).toBeUndefined();
    expect(p0.graveyard).toContain(pppIid);
  });

  it("超化獣 (ダグラジャパニカン / チャクラ・デル・フィン): Zラッシュ unlocks hyper mode, attackEnd deploys from mana, shieldAdded freezes, and cost<=5 spells lock", () => {
    const dagura = fromCardItem({
      id: 8030,
      name: "轟腕のR ダグラジャパニカン",
      civs: ["自然"],
      minCost: 3,
      faces: [
        {
          name: "轟腕のR ダグラジャパニカン",
          type: "クリーチャー",
          civs: ["自然"],
          cost: 3,
          power: 3000,
          abilities: [
            "このクリーチャーが出た時、自分のシールドを１つマナゾーンに置く。",
            "Zラッシュ（シールドが離れたら、次の自分のターンのはじめまで、このクリーチャーのハイパーモードを解放する）",
          ],
        },
        {
          name: "轟腕のR ダグラジャパニカン",
          type: "クリーチャー",
          civs: ["自然"],
          cost: 3,
          power: 6000,
          abilities: [
            "このクリーチャーが出た時、自分のシールドを１つマナゾーンに置く。",
            "Zラッシュ（シールドが離れたら、次の自分のターンのはじめまで、このクリーチャーのハイパーモードを解放する）",
            "マッハファイター",
            "W・ブレイカー",
            "このクリーチャーの攻撃の終わりに、自分のマナゾーンにあるカードの枚数よりコストが小さい、進化ではないクリーチャーを１体、自分のマナゾーンから出してもよい。",
          ],
        },
      ],
    });
    const chakra = fromCardItem({
      id: 8031,
      name: "世界のY チャクラ・デル・フィン",
      civs: ["光"],
      minCost: 3,
      faces: [
        {
          name: "世界のY チャクラ・デル・フィン",
          type: "クリーチャー",
          civs: ["光"],
          cost: 3,
          power: 4000,
          abilities: [
            "このクリーチャーが出た時、自分の山札の上から１枚をシールド化する。",
            "カードが自分のシールドゾーンに置かれた時、相手のクリーチャーを１体選び、タップする。次の自分のターンのはじめまで、それはアンタップしない。",
            "Zラッシュ（シールドが離れたら、次の自分のターンのはじめまで、このクリーチャーのハイパーモードを解放する）",
          ],
        },
        {
          name: "世界のY チャクラ・デル・フィン",
          type: "クリーチャー",
          civs: ["光"],
          cost: 3,
          power: 7500,
          abilities: [
            "このクリーチャーが出た時、自分の山札の上から１枚をシールド化する。",
            "カードが自分のシールドゾーンに置かれた時、相手のクリーチャーを１体選び、タップする。次の自分のターンのはじめまで、それはアンタップしない。",
            "Zラッシュ（シールドが離れたら、次の自分のターンのはじめまで、このクリーチャーのハイパーモードを解放する）",
            "ブロッカー",
            "W・ブレイカー",
            "相手はコスト５以下の呪文を唱えられない。",
          ],
        },
      ],
    });
    const spell3 = fromCardItem({
      id: 8032,
      name: "3コス呪文",
      civs: ["水"],
      minCost: 3,
      faces: [{ type: "呪文", power: null, abilities: ["カードを１枚引く。"] }],
    });
    const filler = vanilla("n2", ["自然"], 2, 2000);
    const g = new Game({
      decks: [
        [dagura, ...Array.from({ length: 39 }, () => filler)],
        [chakra, spell3, ...Array.from({ length: 38 }, () => vanilla("w2", ["水"], 2, 2000))],
      ],
      seed: 40,
      first: 0,
    });
    const p0 = g.state.players[0];
    const p1 = g.state.players[1];

    const dagIid = g.state.instances.find((x) => x.owner === 0 && x.card.id === "8030")!.iid;
    p0.deck = p0.deck.filter((x) => x !== dagIid);
    p0.shields = p0.shields.filter((x) => x !== dagIid);
    if (!p0.hand.includes(dagIid)) p0.hand.push(dagIid);
    for (let i = 0; i < 3; i++) p0.mana.push({ iid: p0.deck.pop()!, tapped: false });

    // Put an untapped opponent creature on P1's board so ダグラジャパニカン can Mach Fighter it!
    const oppTarget = p1.deck.pop()!;
    p1.battle.push({ iid: oppTarget, tapped: false, enteredTurn: 0 });

    g.step({ type: "skipCharge" });
    g.step({ type: "summon", iid: dagIid });
    // Choose a shield to move to mana -> shield leaves -> Zラッシュ unlocks hyper mode!
    g.step(legalActions(g.state).find((a) => a.type === "pick")!);
    const dagOnBoard = p0.battle.find((c) => c.iid === dagIid)!;
    expect(dagOnBoard.hyperUntilTurn).toBeGreaterThan(g.state.turn);

    // Hyper mode grants マッハファイター -> can attack untapped oppTarget on entry turn!
    g.step({ type: "endMain" });
    expect(attackTargets(g.state, dagOnBoard)).toContain(oppTarget);
    g.step({ type: "attack", attacker: dagIid, target: oppTarget });
    // After winning battle, attackEnd triggers -> can deploy cost < mana (4) creature from mana!
    expect(g.state.phase).toBe("effect");
    const deployFromMana = legalActions(g.state).find((a) => a.type === "pick")!;
    const deployedIid = (deployFromMana as Extract<typeof deployFromMana, { type: "pick" }>).iid;
    g.step(deployFromMana);
    expect(p0.battle.map((c) => c.iid)).toContain(deployedIid);

    // Now test チャクラ・デル・フィン on P1's turn: shieldAdded taps & freezes P0's creature, hyper locks cost<=5 spells
    g.step({ type: "endAttack" });
    const chkIid = g.state.instances.find((x) => x.owner === 1 && x.card.id === "8031")!.iid;
    p1.deck = p1.deck.filter((x) => x !== chkIid);
    p1.shields = p1.shields.filter((x) => x !== chkIid);
    if (!p1.hand.includes(chkIid)) p1.hand.push(chkIid);
    const l1 = { iid: 995, card: vanilla("l1", ["光"], 1), owner: 1 as const };
    const l2 = { iid: 996, card: vanilla("l2", ["光"], 1), owner: 1 as const };
    const l3 = { iid: 997, card: vanilla("l3", ["光"], 1), owner: 1 as const };
    g.state.instances[995] = l1;
    g.state.instances[996] = l2;
    g.state.instances[997] = l3;
    p1.mana.push({ iid: 995, tapped: false }, { iid: 996, tapped: false }, { iid: 997, tapped: false });

    g.step({ type: "skipCharge" });
    g.step({ type: "summon", iid: chkIid });
    // shieldAdded triggered on entering (shieldFromDeck) -> pick P0's creature to tap & skipUntap
    expect(g.state.phase).toBe("effect");
    const freezeTarget = (legalActions(g.state).find((a) => a.type === "pick") as { type: "pick"; iid: number }).iid;
    g.step({ type: "pick", iid: freezeTarget });
    expect(p0.battle.find((c) => c.iid === freezeTarget)!.tapped).toBe(true);
    expect(g.state.modifiers.some((m) => m.iid === freezeTarget && m.kind === "skipUntap")).toBe(true);

    // End P1's turn -> P0's turn starts -> frozen creature stays tapped!
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(p0.battle.find((c) => c.iid === freezeTarget)!.tapped).toBe(true);
  });
});
