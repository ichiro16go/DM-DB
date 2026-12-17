import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, currentPower, effectiveBreaks, effectiveCreaturePayment, effectiveHas, legalActions } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";
import { playGame } from "../src/sim/runner.js";
import { activeCard, cardCount } from "../src/sim/state.js";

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

const JORAND_LIST: [number, string][] = [
  [4, "爆衆 マキシ-2"],
  [4, "ザエッサの海影 / 六奇怪の無 ～氾濫する覇王～"],
  [4, "アアルカイトの電影"],
  [4, "裏魔導書グリモア-Ⅰ章"],
  [4, "“必駆”蛮触礼亞"],
  [4, "切札電融 ”銃銃銃“ジョランド"],
  [4, "めっちゃ！デンヂャラスG３ / ケッシング・ゼロ"],
  [3, "～進封せし大悪魔～"],
  [3, "切札勝太&カツキング ー熱血の物語ー"],
  [3, "E2連結 俺丸「ライバック」"],
  [3, "勝次逆夢 スコラッシュ“覇嵐”"],
];

describe.skipIf(!hasDb)("【テスト】4Cジョランド覇嵐 (u-cfdab532)", () => {
  it("loads all 40 cards in the deck without UnsupportedCardError", () => {
    let total = 0;
    for (const [cnt, name] of JORAND_LIST) {
      const card = loadDbCard(name);
      expect(card.name).toBeTruthy();
      total += cnt;
    }
    expect(total).toBe(40);
  });

  it("タマシード + ササゲール reduces ディスペクター summon cost and destroys sacrificed elements", () => {
    const aal = loadDbCard("アアルカイトの電影");
    const zae = loadDbCard("ザエッサの海影 / 六奇怪の無 ～氾濫する覇王～");
    const jorand = loadDbCard("切札電融 ”銃銃銃“ジョランド");
    const d0 = [aal, zae, jorand, ...Array.from({ length: 17 }, (_, i) => vanilla(`a${i}`, ["水", "火"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2));
    const g = new Game({ decks: [d0, d1], seed: 1, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const aalId = s.instances.find((x) => x.owner === 0 && x.card.name === "アアルカイトの電影")!.iid;
    const zaeId = s.instances.find((x) => x.owner === 0 && x.card.name.includes("ザエッサ"))!.iid;
    const jorandId = s.instances.find((x) => x.owner === 0 && x.card.name.includes("ジョランド"))!.iid;
    const p0 = s.players[0];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== aalId && id !== zaeId && id !== jorandId);
    p0.battle = [
      { iid: aalId, tapped: false, enteredTurn: 0 },
      { iid: zaeId, tapped: false, enteredTurn: 0 },
    ];
    p0.hand = [jorandId];
    p0.mana = rest.slice(0, 2).map((iid) => ({ iid, tapped: false })); // only 2 mana!
    p0.shields = rest.slice(2, 4);
    p0.deck = rest.slice(4);
    s.phase = "main";

    // ジョランド base cost 7 - 2 elements = 5; with アアルカイト (ササゲール3) = 2!
    expect(effectiveCreaturePayment(s, 0, jorand).cost).toBe(5);
    expect(effectiveCreaturePayment(s, 0, jorand, { sacrifices: [aalId] }).cost).toBe(2);

    g.step({ type: "summon", iid: jorandId, sacrifices: [aalId] });
    // アアルカイト destroyed (may trigger untargetable prompt if another creature exists)
    while (g.state.phase === "effect") {
      const acts = legalActions(s);
      g.step(acts[0]!);
    }
    expect(p0.graveyard.includes(aalId)).toBe(true);
    expect(p0.battle.some((c) => c.iid === jorandId)).toBe(true);
    expect(cardCount(p0)).toBe(20);
  });

  it("勝次逆夢 スコラッシュ“覇嵐”: B・A・D 2 reduces cost + destroys at turn end, and EXライフ leaving while tapped grants extra turn", () => {
    const sko = loadDbCard("勝次逆夢 スコラッシュ“覇嵐”");
    const d0 = [sko, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["水", "火"], 2))];
    const d1 = Array.from({ length: 20 }, (_, i) => vanilla(`b${i}`, ["火"], 2, 15000));
    const g = new Game({ decks: [d0, d1], seed: 2, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const skoId = s.instances.find((x) => x.owner === 0 && x.card.name.includes("スコラッシュ"))!.iid;
    const p0 = s.players[0];
    const p1 = s.players[1];
    const rest = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== skoId);
    p0.hand = [skoId];
    p0.mana = rest.slice(0, 9).map((iid) => ({ iid, tapped: false })); // 9 mana (11 - 2 via B・A・D 2)
    p0.shields = rest.slice(9, 11);
    p0.deck = rest.slice(11);
    // Opponent has a tapped 15000 creature so スコラッシュ attacks into it, loses battle → EXライフ leaves while tapped → extra turn!
    const bigOpp = p1.deck.pop()!;
    p1.battle = [{ iid: bigOpp, tapped: true, enteredTurn: 0 }];
    s.phase = "main";

    g.step({ type: "summon", iid: skoId, bad: true });
    expect(p0.battle.some((c) => c.iid === skoId)).toBe(true);
    const skoC = p0.battle.find((c) => c.iid === skoId)!;
    expect(skoC.exShield).toBeDefined();

    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: skoId, target: bigOpp });
    // Loses battle (11000 vs 15000) → EXライフ shield goes to graveyard instead → triggers extraTurn!
    expect(s.extraTurnQueue).toEqual([0]);
    expect(p0.battle.some((c) => c.iid === skoId)).toBe(true);

    // End turn → B・A・D destroys スコラッシュ at turn end, then player 0 takes their EXTRA TURN!
    g.step({ type: "endAttack" });
    expect(p0.graveyard.includes(skoId)).toBe(true);
    expect(s.turn).toBe(2);
    expect(s.active).toBe(0);
    expect(s.inExtraTurn).toBe(true);
    expect(cardCount(p0)).toBe(20);
  });

  it("E2連結 俺丸「ライバック」 triggers 革命0 free summon at 0 shields and prevents losing via directAttack", () => {
    const ryback = loadDbCard("E2連結 俺丸「ライバック」");
    const d0 = Array.from({ length: 20 }, (_, i) => vanilla(`a${i}`, ["火"], 2, 3000));
    const d1 = [ryback, ...Array.from({ length: 19 }, (_, i) => vanilla(`b${i}`, ["光", "火"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 3, first: 0, config: { deckSize: 20, shields: 1, initialHand: 3 } });
    const s = g.state;
    const rbId = s.instances.find((x) => x.owner === 1 && x.card.name.includes("ライバック"))!.iid;
    const p0 = s.players[0];
    const p1 = s.players[1];
    const atk1 = p0.deck.pop()!;
    const atk2 = p0.deck.pop()!;
    p0.battle = [
      { iid: atk1, tapped: false, enteredTurn: 0 },
      { iid: atk2, tapped: false, enteredTurn: 0 },
    ];
    const rest1 = [...p1.deck, ...p1.hand, ...p1.shields].filter((id) => id !== rbId);
    p1.shields = [rbId]; // last shield is ライバック
    p1.deck = rest1.slice(0, 15);
    p1.hand = rest1.slice(15);
    s.phase = "attack";

    // Break last shield → 革命0 triggers!
    g.step({ type: "attack", attacker: atk1, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("trigger");
    g.step({ type: "useTrigger", iid: rbId });
    expect(p1.battle.some((c) => c.iid === rbId)).toBe(true);
    expect(s.playerLocks.some((l) => l.player === 1 && l.kind === "cannotLose")).toBe(true);

    // Clear EXライフ shield to test direct attack while cannotLose is active
    p1.shields = [];
    g.step({ type: "attack", attacker: atk2, target: "player" });
    expect(s.phase).not.toBe("over"); // Player 1 did NOT lose!
  });

  it("切札勝太&カツキング gets 革命0 (+10000/SA/TB) at 0 shields and ケッシング・ゼロ ignores opponent abilities", () => {
    const katsu = loadDbCard("切札勝太&カツキング ー熱血の物語ー");
    const denja = loadDbCard("めっちゃ！デンヂャラスG３ / ケッシング・ゼロ");
    const d0 = [denja, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["火"], 2))];
    const d1 = [katsu, ...Array.from({ length: 19 }, (_, i) => vanilla(`b${i}`, ["火"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 4, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const denjaId = s.instances.find((x) => x.owner === 0 && x.card.name.includes("デンヂャラス"))!.iid;
    const katsuId = s.instances.find((x) => x.owner === 1 && x.card.name.includes("カツキング"))!.iid;
    const p0 = s.players[0];
    const p1 = s.players[1];
    const rest0 = [...p0.deck, ...p0.hand, ...p0.shields].filter((id) => id !== denjaId);
    p0.hand = [denjaId];
    p0.mana = rest0.slice(0, 5).map((iid) => ({ iid, tapped: false }));
    p0.shields = rest0.slice(5, 7);
    p0.deck = rest0.slice(7);
    const rest1 = [...p1.deck, ...p1.hand, ...p1.shields].filter((id) => id !== katsuId);
    p1.battle = [{ iid: katsuId, tapped: false, enteredTurn: 0 }];
    p1.shields = []; // 0 shields → 革命0 active!
    p1.deck = rest1;
    p1.hand = [];
    s.phase = "main";

    expect(currentPower(s, katsuId, false)).toBe(15000);
    expect(effectiveHas(s, katsuId, "speedAttacker")).toBe(true);
    expect(effectiveBreaks(s, katsuId, 5)).toBe(3);

    // Cast ケッシング・ゼロ and say yes → opponent's カツキング abilities are ignored this turn!
    g.step({ type: "cast", iid: denjaId });
    expect(s.phase).toBe("effect");
    g.step({ type: "yes" });
    expect(activeCard(s, katsuId).abilities.length).toBe(0);
    expect(currentPower(s, katsuId, false)).toBe(5000);
  });

  it("～進封せし大悪魔～ prevents opponent creatures from attacking on the turn they entered", () => {
    const shinfu = loadDbCard("～進封せし大悪魔～");
    const jorand = loadDbCard("切札電融 ”銃銃銃“ジョランド");
    const d0 = [jorand, ...Array.from({ length: 19 }, (_, i) => vanilla(`a${i}`, ["火"], 2, 2000, ["ジョーカーズ"]))];
    const d1 = [shinfu, ...Array.from({ length: 19 }, (_, i) => vanilla(`b${i}`, ["水"], 2))];
    const g = new Game({ decks: [d0, d1], seed: 5, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
    const s = g.state;
    const jId = s.instances.find((x) => x.owner === 0 && x.card.name.includes("ジョランド"))!.iid;
    const sId = s.instances.find((x) => x.owner === 1 && x.card.name.includes("進封"))!.iid;
    s.players[0].battle = [{ iid: jId, tapped: false, enteredTurn: s.turn }];
    s.players[1].battle = [{ iid: sId, tapped: false, enteredTurn: 0 }];
    // Even though ジョランド grants SA to itself, 進封せし大悪魔 blocks attacking on the turn it entered!
    expect(effectiveHas(s, jId, "speedAttacker")).toBe(true);
    expect(attackTargets(s, s.players[0].battle[0]!).length).toBe(0);
  });

  it("plays a complete 40-card 4Cジョランド覇嵐 mirror match cleanly with greedyAgent", () => {
    const deck: SimCard[] = [];
    for (const [cnt, name] of JORAND_LIST) {
      const c = loadDbCard(name);
      for (let i = 0; i < cnt; i++) deck.push(c);
    }
    expect(deck.length).toBe(40);
    const rec = playGame({ decks: [deck, deck], agents: [greedyAgent(), greedyAgent()], seed: 99 });
    expect(["directAttack", "deckOut", "specialWin", "turnLimit", "loopLimit"]).toContain(rec.reason);
    expect(rec.turns).toBeGreaterThan(2);
  });
});
