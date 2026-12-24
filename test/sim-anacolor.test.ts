import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { CardResolver } from "../src/meta/decklist.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { attackTargets, effectiveCreaturePayment, effectiveHas, legalActions, revChangeCandidates } from "../src/sim/actions.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { Game } from "../src/sim/engine.js";
import { PLAN_ANACOLOR_SEITOKAI, resolveDeckPlan } from "../src/sim/plan.js";
import { Rng } from "../src/sim/rng.js";
import { observe } from "../src/sim/view.js";
import { cardCount, type GameState } from "../src/sim/state.js";
import { describeCurrentResolution, formatAction } from "../src/sim/timeline.js";

const hasDb = existsSync(DEFAULT_DB_PATH);

const vanilla = (id: string, civs: Civ[], cost: number, power = 2000, abilities: SimCard["abilities"] = []): SimCard => ({
  id,
  name: `V${id}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities,
});

let cachedDb: { engine: SearchEngine; resolver: CardResolver } | null = null;
function db() {
  if (!cachedDb) {
    const d = openDb(DEFAULT_DB_PATH);
    cachedDb = { engine: new SearchEngine(d), resolver: new CardResolver(d) };
  }
  return cachedDb;
}
function loadDbCard(name: string): SimCard {
  const r = db().resolver.resolve(name);
  if (!r.cardId) throw new Error(`not found: ${name}`);
  return fromCardItem(db().engine.card(r.cardId)!);
}

/** 利用者のデッキ「アナカラー生徒会」（オリジナル、data/store/decks/u-a6370880.json） */
const ANACOLOR_LIST: [number, string][] = [
  [4, "我竜塔第七層 ハッスル・キャッスル"],
  [4, "流星アーシュ＜私が主役⁉＞"],
  [4, "熊田すず＜わらわは天才！＞"],
  [4, "地封院ギャイ＜まかしとき！＞"],
  [4, "邪幽 ジャヴェール / 「ヤベーのを見たいか？」"],
  [4, "流星のガイアッシュ・カイザー"],
  [4, "烈しき切札 ドギラゴン逆"],
  [3, "天革の騎令嬢 ミラクルステラ"],
  [3, "深淵の逆転撃"],
  [3, "悪魔龍 ダークマスターズ"],
  [1, "完璧団長 オーパーツ銃"],
  [2, "切札混成 光隼 蒼斬丸"],
];

const ASH = "流星アーシュ＜私が主役⁉＞";
const SUZU = "熊田すず＜わらわは天才！＞";
const GYAI = "地封院ギャイ＜まかしとき！＞";
const DARK = "悪魔龍 ダークマスターズ";
const GYAKUTEN = "深淵の逆転撃";
const AOGIRI = "切札混成 光隼 蒼斬丸";
const STELLA = "天革の騎令嬢 ミラクルステラ";
const GAIASH = "流星のガイアッシュ・カイザー";
const DOGI = "烈しき切札 ドギラゴン逆";
const OPA = "完璧団長 オーパーツ銃";
const JAV = "邪幽 ジャヴェール / 「ヤベーのを見たいか？」";

/** Recolor player 0's vanilla filler cards (mana etc.) */
function recolor(s: GameState, civs: Civ[]) {
  s.instances.forEach((x) => {
    if (x.owner === 0 && x.card.name.startsWith("V")) x.card = { ...x.card, civs };
  });
}

/** End player 0's turn and stop at player 1's main phase, with `attackers` vanilla creatures of player 1 ready to attack. */
function toOpponentMain(g: Game, s: GameState, attackers = 1): number[] {
  if (s.phase === "main") g.step({ type: "endMain" });
  g.step({ type: "endAttack" });
  for (let guard = 0; guard < 20 && !(s.active === 1 && s.phase === "main"); guard++) {
    if (s.phase === "charge") g.step({ type: "skipCharge" });
    else if (s.phase === "effect") resolveAll(g, s);
    else throw new Error(`unexpected phase ${s.phase}`);
  }
  const p1 = s.players[1];
  const ids = p1.deck.splice(0, attackers);
  for (const iid of ids) p1.battle.push({ iid, tapped: false, enteredTurn: 0 });
  return ids;
}

/**
 * Player 0 gets `cards` (by name) plus fire vanillas, player 1 fire vanillas. Zones of player 0 are
 * set from the named cards: `battle` / `hand` / `manaCards`; the rest fill mana (`mana` vanillas), shields and deck.
 */
function setup(cards: string[], zones: { battle?: string[]; hand?: string[]; manaCards?: string[]; mana?: number; handFill?: number }) {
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
  const manaCards = (zones.manaCards ?? []).map(id);
  const rest = all.filter((x) => !used.has(x) && s.instances[x]!.card.name.startsWith("V"));
  const mana = [...manaCards, ...rest.splice(0, zones.mana ?? 0)];
  const fill = rest.splice(0, zones.handFill ?? 0);
  p0.battle = battle.map((iid) => ({ iid, tapped: false, enteredTurn: 0 }));
  p0.hand = [...hand, ...fill];
  p0.mana = mana.map((iid) => ({ iid, tapped: false }));
  p0.shields = rest.splice(0, 2);
  p0.deck = [...rest, ...all.filter((x) => !used.has(x) && !s.instances[x]!.card.name.startsWith("V"))];
  s.phase = "main";
  return { g, s, p0, battle, hand, manaCards };
}

/** Answer every pending prompt: resolve abilities in order, say yes, pick the first candidates up to the max. */
function resolveAll(g: Game, s: GameState, pickPrefer?: (candidates: number[]) => number) {
  for (let guard = 0; guard < 50 && s.phase === "effect" && s.prompt; guard++) {
    const p = s.prompt;
    if (p.type === "order") g.step({ type: "resolve", id: p.options[0]! });
    else if (p.type === "optional") g.step({ type: "yes" });
    else if (p.type === "mode" || p.type === "choosePlayer") g.step({ type: "mode", index: 0 });
    else if (p.type === "chooseNumber") g.step({ type: "chooseNumber", n: p.options[0]! });
    else if (p.type === "pick") {
      const left = p.candidates.filter((c) => !p.picked.includes(c));
      if (p.picked.length >= p.max || left.length === 0) g.step({ type: "donePicking" });
      else g.step({ type: "pick", iid: pickPrefer ? pickPrefer(left) : left[0]! });
    }
  }
}

describe.skipIf(!hasDb)("アナカラー生徒会 (u-a6370880)", () => {
  it("resolves all 40 cards in the DB", () => {
    let total = 0;
    for (const [cnt, name] of ANACOLOR_LIST) {
      expect(db().resolver.resolve(name).cardId).toBeTruthy();
      total += cnt;
    }
    expect(total).toBe(40);
  });

  it("流星アーシュ: 手札の生徒会組にシンパシー（自分のドラゴン1体につき1少なく）、生徒会組以外には与えない", () => {
    const { s, hand } = setup([ASH, GYAI, SUZU, DARK], { battle: [ASH, GYAI], hand: [SUZU, DARK] });
    const [suzuId, darkId] = hand as [number, number];
    expect(effectiveCreaturePayment(s, 0, s.instances[suzuId]!.card).cost).toBe(2); // 4 - 2 dragons
    expect(effectiveCreaturePayment(s, 0, s.instances[darkId]!.card).cost).toBe(7); // not 生徒会組
    s.players[0].battle = s.players[0].battle.slice(1); // without アーシュ: no シンパシー
    expect(effectiveCreaturePayment(s, 0, s.instances[suzuId]!.card).cost).toBe(4);
  });

  it("流星アーシュ: シンパシーはアーシュの数だけ重複し、コストは1未満にならない", () => {
    const { s, hand } = setup([ASH, ASH, SUZU, GYAI, DOGI], { battle: [ASH, ASH], hand: [SUZU, GYAI, DOGI] });
    const costOf = (iid: number) => effectiveCreaturePayment(s, 0, s.instances[iid]!.card).cost;
    const [suzuId, gyaiId, dogiId] = hand as [number, number, number];
    // 2 アーシュ × 2 dragons = 4 less
    expect(costOf(gyaiId)).toBe(1); // 5 - 4
    expect(costOf(suzuId)).toBe(1); // 4 - 4 → min 1
    expect(costOf(dogiId)).toBe(s.instances[dogiId]!.card.cost); // not 生徒会組
    s.players[0].battle = s.players[0].battle.slice(0, 1);
    expect(costOf(gyaiId)).toBe(4); // 1 アーシュ × 1 dragon
  });

  it("流星アーシュ: ドラゴンではないクリーチャーは出たターンに攻撃できない（自分のクリーチャーも）", () => {
    const { s, p0, battle } = setup([ASH], { battle: [ASH] });
    const sa = s.instances.length;
    s.instances.push({ iid: sa, owner: 0, card: vanilla("sa", ["火"], 2, 3000, [{ kind: "speedAttacker" }]) } as never);
    p0.battle.push({ iid: sa, tapped: false, enteredTurn: s.turn });
    s.phase = "attack";
    const saC = p0.battle.find((c) => c.iid === sa)!;
    expect(attackTargets(s, saC)).toEqual([]);
    p0.battle = p0.battle.filter((c) => c.iid !== battle[0]);
    expect(attackTargets(s, saC)).toContain("player");
  });

  it("熊田すず: 自分の生徒会組にスレイヤーを与える（生徒会組でないクリーチャーには与えない）", () => {
    const { s, battle } = setup([SUZU, ASH, DARK], { battle: [SUZU, ASH, DARK] });
    const [suzuId, ashId, darkId] = battle as [number, number, number];
    expect(effectiveHas(s, suzuId, "slayer")).toBe(true);
    expect(effectiveHas(s, ashId, "slayer")).toBe(true);
    expect(effectiveHas(s, darkId, "slayer")).toBe(false);
  });

  it("地封院ギャイ: 生徒会組は火のマナだけで召喚でき、ドラゴンが出た時にすずの手札破壊とギャイのマナ加速・回収が誘発する", () => {
    const { g, s, p0, hand } = setup([GYAI, SUZU, DARK], { battle: [GYAI], hand: [SUZU], manaCards: [DARK], mana: 3 });
    const suzuId = hand[0]!;
    const darkId = p0.mana[0]!.iid;
    expect(effectiveCreaturePayment(s, 0, s.instances[suzuId]!.card)).toEqual({ cost: 4, civs: [] });
    s.players[1].hand = s.players[1].deck.splice(0, 3);
    const oppHand = s.players[1].hand.length;
    const manaBefore = p0.mana.length;
    g.step({ type: "summon", iid: suzuId });
    expect(p0.battle.some((c) => c.iid === suzuId)).toBe(true);
    resolveAll(g, s, (cands) => (cands.includes(darkId) ? darkId : cands[0]!));
    expect(s.players[1].hand.length).toBe(oppHand - 1); // すず: 見ないで1枚捨てさせる
    expect(p0.hand).toContain(darkId); // ギャイ: マナからドラゴンを回収
    expect(p0.mana.length).toBe(manaBefore + 2 - 1); // +2 from deck, -1 returned
    expect(cardCount(p0)).toBe(20);
  });

  it("地封院ギャイ等の「各ターンに1度、自分のドラゴンが出た時」は1ターンに1度だけ", () => {
    const { g, s, p0, hand } = setup([ASH, GYAI, SUZU, SUZU], { battle: [ASH, GYAI], hand: [SUZU, SUZU], mana: 8 });
    const handBefore = p0.hand.length;
    g.step({ type: "summon", iid: hand[0]! });
    resolveAll(g, s);
    g.step({ type: "summon", iid: hand[1]! });
    resolveAll(g, s);
    // アーシュのドローは1回だけ（2枚出して -2 + 1）
    expect(p0.hand.length).toBe(handBefore - 2 + 1);
  });

  it("悪魔龍 ダークマスターズ: 出た時、相手の手札を見て3枚まで捨てさせる", () => {
    const { g, s, hand } = setup([DARK], { hand: [DARK], manaCards: [], mana: 7 });
    s.instances.forEach((x) => {
      if (x.owner === 0 && x.card.name.startsWith("V")) x.card = { ...x.card, civs: ["闇"] };
    });
    s.players[1].hand = s.players[1].deck.splice(0, 5);
    g.step({ type: "summon", iid: hand[0]! });
    resolveAll(g, s);
    expect(s.players[1].hand.length).toBe(2);
  });

  it("深淵の逆転撃: プレイヤーへの攻撃に手札からタダで唱え、攻撃クリーチャーをパワー−∞で破壊。次の自分のターンのはじめに闇3を支払う", () => {
    const { g, s, p0, hand } = setup([GYAKUTEN], { hand: [GYAKUTEN], mana: 3 });
    recolor(s, ["闇"]);
    const [atk] = toOpponentMain(g, s) as [number];
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: "player" });
    expect(s.phase).toBe("counter");
    expect(s.decider).toBe(0);
    // shown as 逆転撃, not 鬼エンド
    expect(legalActions(s).map((a) => formatAction(s, a))).toEqual(["逆転撃 《深淵の逆転撃》", "逆転撃を使わない"]);
    expect(describeCurrentResolution(s)!.title).toMatch(/の攻撃時：逆転撃$/);
    g.step({ type: "useCounter", iid: hand[0]! });
    resolveAll(g, s);
    expect(s.players[1].graveyard).toContain(atk);
    expect(p0.shields.length).toBe(2); // the attack ended: nothing broken
    expect(s.delayedPayments).toEqual([{ player: 0, cost: 3, civs: ["闇"] }]);
    g.step({ type: "endAttack" });
    resolveAll(g, s);
    expect(s.active).toBe(0);
    expect(s.winner).toBeNull();
    expect(p0.mana.filter((m) => m.tapped).length).toBe(3); // paid at the start of the turn
    expect(s.delayedPayments).toEqual([]);
  });

  it("深淵の逆転撃: G-NEO や EXライフで1度残っても、パワー0以下のままなので続けて破壊される", () => {
    for (const kind of ["G-NEO", "EXライフ"] as const) {
      const { g, s, p0, hand } = setup([GYAKUTEN], { hand: [GYAKUTEN], mana: 3 });
      recolor(s, ["闇"]);
      const [atk] = toOpponentMain(g, s) as [number];
      const p1 = s.players[1];
      const attacker = p1.battle.find((c) => c.iid === atk)!;
      const extra = p1.deck.shift()!; // the card under the G-NEO / the EXライフ shield
      if (kind === "G-NEO") {
        s.instances[atk]!.card = loadDbCard("轟く邪道 レッドゾーン");
        attacker.under = [extra];
      } else {
        s.instances[atk]!.card = vanilla("ex", ["火"], 2, 5000, [{ kind: "exLife" }]);
        attacker.exShield = extra;
        p1.shields.push(extra);
      }
      const shields = p0.shields.length;
      g.step({ type: "endMain" });
      g.step({ type: "attack", attacker: atk, target: "player" });
      resolveAll(g, s);
      expect(s.phase).toBe("counter");
      g.step({ type: "useCounter", iid: hand[0]! });
      resolveAll(g, s);
      expect(p1.battle.some((c) => c.iid === atk), kind).toBe(false);
      expect(p1.graveyard, kind).toEqual(expect.arrayContaining([atk, extra]));
      expect(p0.shields.length).toBe(shields); // the attack ended
      expect(cardCount(p1)).toBe(20);
    }
  });

  it("深淵の逆転撃: 支払えなければゲームに負ける／クリーチャーへの攻撃には使えない", () => {
    const { g, s, p0, hand } = setup([GYAKUTEN], { hand: [GYAKUTEN], mana: 3 });
    recolor(s, ["火"]); // no darkness: the cost cannot be paid
    const [atk, atk2] = toOpponentMain(g, s, 2) as [number, number];
    // an attack on a creature does not allow 逆転撃
    const mine = p0.deck.shift()!;
    p0.battle.push({ iid: mine, tapped: true, enteredTurn: 0 });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk2, target: mine });
    expect(s.phase).not.toBe("counter");
    resolveAll(g, s);
    g.step({ type: "attack", attacker: atk, target: "player" });
    expect(s.phase).toBe("counter");
    g.step({ type: "useCounter", iid: hand[0]! });
    resolveAll(g, s);
    g.step({ type: "endAttack" });
    resolveAll(g, s);
    expect(s.winner).toBe(1);
    expect(s.endReason).toBe("unpaid");
  });

  it("蒼斬丸: ウラ・ニンジャ・ストライク6（光/水）— マナ6枚以上で光と水があれば攻撃時にタダで召喚し、ターンの終わりに山札の下へ", () => {
    const { g, s, p0, hand } = setup([AOGIRI], { hand: [AOGIRI], mana: 6 });
    recolor(s, ["光", "水"]);
    const [atk] = toOpponentMain(g, s) as [number];
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: "player" });
    expect(s.phase).toBe("counter");
    g.step({ type: "useCounter", iid: hand[0]! });
    resolveAll(g, s);
    expect(p0.battle.some((c) => c.iid === hand[0])).toBe(true);
    // ブロッカーとしてそのまま攻撃を止められる
    if (s.phase === "block") g.step({ type: "block", blocker: hand[0]! });
    resolveAll(g, s);
    const shieldsWithEx = p0.shields.length; // EXライフ added a shield
    expect(shieldsWithEx).toBe(3);
    g.step({ type: "endAttack" });
    resolveAll(g, s);
    // 山札の下へ行く時、かわりにEXライフのシールドが墓地へ（蒼斬丸は残る）
    expect(p0.battle.some((c) => c.iid === hand[0])).toBe(true);
    expect(p0.shields.length).toBe(2);
    expect(cardCount(p0)).toBe(20);
  });

  it("ニンジャ・ストライクで出たシノビは、EXライフが無ければターンの終わりに山札の下へ", () => {
    const { g, s, p0, hand } = setup([AOGIRI], { hand: [AOGIRI], mana: 6 });
    recolor(s, ["光", "水"]);
    s.instances[hand[0]!]!.card = { ...s.instances[hand[0]!]!.card, abilities: s.instances[hand[0]!]!.card.abilities.filter((a) => a.kind !== "exLife") };
    const [atk] = toOpponentMain(g, s) as [number];
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: "player" });
    g.step({ type: "useCounter", iid: hand[0]! });
    resolveAll(g, s);
    if (s.phase === "block") g.step({ type: "block", blocker: hand[0]! });
    resolveAll(g, s);
    g.step({ type: "endAttack" });
    resolveAll(g, s);
    expect(p0.battle.some((c) => c.iid === hand[0])).toBe(false);
    expect(p0.deck[p0.deck.length - 1]).toBe(hand[0]);
    expect(cardCount(p0)).toBe(20);
  });

  it("蒼斬丸: マナが5枚、または光か水が無ければニンジャ・ストライクできない", () => {
    const { g, s } = setup([AOGIRI], { hand: [AOGIRI], mana: 5 });
    recolor(s, ["光", "水"]);
    const [atk] = toOpponentMain(g, s) as [number];
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: "player" });
    expect(s.phase).not.toBe("counter");
    const r = setup([AOGIRI], { hand: [AOGIRI], mana: 6 });
    recolor(r.s, ["水"]);
    const [atk2] = toOpponentMain(r.g, r.s) as [number];
    r.g.step({ type: "endMain" });
    r.g.step({ type: "attack", attacker: atk2, target: "player" });
    expect(r.s.phase).not.toBe("counter");
  });

  it("蒼斬丸: 各ターンに1度、相手のクリーチャーが攻撃する時、手札を1枚捨てて攻撃を中止する", () => {
    const { g, s, p0, battle } = setup([AOGIRI], { battle: [AOGIRI], handFill: 2 });
    const [a1, a2] = toOpponentMain(g, s, 2) as [number, number];
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: a1, target: "player" });
    resolveAll(g, s); // yes → discard 1 → cancel
    expect(p0.hand.length).toBe(1);
    expect(p0.shields.length).toBe(2);
    expect(s.phase).toBe("attack");
    // 2回目の攻撃には誘発しない（ブロックもしない）
    g.step({ type: "attack", attacker: a2, target: "player" });
    if (s.phase === "block") g.step({ type: "noBlock" });
    resolveAll(g, s);
    if (s.phase === "breakShield") g.step({ type: "breakShield", index: 0 });
    resolveAll(g, s);
    expect(p0.shields.length).toBe(1);
    expect(battle.length).toBe(1);
  });

  it("蒼斬丸: 手札が無ければ攻撃を中止できない", () => {
    const { g, s, p0 } = setup([AOGIRI], { battle: [AOGIRI] });
    p0.hand = [];
    const [a1] = toOpponentMain(g, s) as [number];
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: a1, target: "player" });
    resolveAll(g, s);
    if (s.phase === "block") g.step({ type: "noBlock" });
    resolveAll(g, s);
    if (s.phase === "breakShield") g.step({ type: "breakShield", index: 0 });
    resolveAll(g, s);
    expect(p0.shields.length).toBe(1);
  });

  it("ミラクルステラ: 相手がカードを実行した時に1枚引け、そのターン相手のクリーチャーは攻撃できない", () => {
    const { g, s, p0 } = setup([STELLA], { battle: [STELLA] });
    const [atk] = toOpponentMain(g, s) as [number];
    const p1 = s.players[1];
    const handBefore = p0.hand.length;
    p1.mana = p1.deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    p1.hand.push(p1.deck.shift()!);
    g.step({ type: "summon", iid: p1.hand[p1.hand.length - 1]! });
    resolveAll(g, s);
    expect(p0.hand.length).toBe(handBefore + 1);
    g.step({ type: "endMain" });
    const c = p1.battle.find((x) => x.iid === atk)!;
    expect(attackTargets(s, c)).toEqual([]);
  });

  it("ガイアッシュ・カイザー: 相手がマナをタップせずにクリーチャーを出したターンの終わりに、手札からタダで召喚できる（2枚あっても1体）", () => {
    const { g, s, p0, hand } = setup([GAIASH, GAIASH], { hand: [GAIASH, GAIASH] });
    toOpponentMain(g, s, 0);
    const p1 = s.players[1];
    // a paid summon does not count
    p1.mana = p1.deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    p1.hand.push(p1.deck.shift()!);
    g.step({ type: "summon", iid: p1.hand[p1.hand.length - 1]! });
    expect(s.freePlayThisTurn[1]).toBe(false);
    // a cost-0 summon taps no mana
    const free = p1.deck.shift()!;
    s.instances[free]!.card = { ...s.instances[free]!.card, cost: 0 };
    p1.hand.push(free);
    g.step({ type: "summon", iid: free });
    expect(s.freePlayThisTurn[1]).toBe(true);
    const handBefore = p0.hand.length;
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    expect(s.prompt?.type).toBe("optional");
    expect(s.prompt?.player).toBe(0);
    resolveAll(g, s);
    expect(p0.battle.filter((c) => hand.includes(c.iid)).length).toBe(1);
    expect(p0.hand.length).toBe(handBefore - 1 + 2 + 1); // -1 ガイアッシュ, +2 出た時, +1 own draw step
  });

  it("ガイアッシュ・カイザー: 相手がマナを払っただけなら誘発しない", () => {
    const { g, s, p0, hand } = setup([GAIASH], { hand: [GAIASH] });
    toOpponentMain(g, s, 0);
    const p1 = s.players[1];
    p1.mana = p1.deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    p1.hand.push(p1.deck.shift()!);
    g.step({ type: "summon", iid: p1.hand[p1.hand.length - 1]! });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    resolveAll(g, s);
    expect(p0.battle.some((c) => c.iid === hand[0])).toBe(false);
  });

  it("ガイアッシュ・カイザー: コスト10以上のクリーチャーを4軽減／相手のクリーチャーは出たターンに自分を攻撃できない（クリーチャーへは可）", () => {
    const { g, s, p0 } = setup([GAIASH, DOGI], { battle: [GAIASH], hand: [DOGI] });
    const big = p0.deck.find((x) => s.instances[x]!.card.name.startsWith("V"))!;
    s.instances[big]!.card = { ...s.instances[big]!.card, cost: 11 };
    p0.hand.push(big);
    expect(effectiveCreaturePayment(s, 0, s.instances[big]!.card).cost).toBe(7);
    expect(effectiveCreaturePayment(s, 0, loadDbCard(DOGI)).cost).toBe(8);
    const mine = p0.deck.shift()!;
    p0.battle.push({ iid: mine, tapped: true, enteredTurn: 0 });
    toOpponentMain(g, s, 0);
    const p1 = s.players[1];
    const sa = p1.deck.shift()!;
    s.instances[sa]!.card = { ...s.instances[sa]!.card, abilities: [{ kind: "speedAttacker" }] };
    p1.battle.push({ iid: sa, tapped: false, enteredTurn: s.turn });
    g.step({ type: "endMain" });
    const targets = attackTargets(s, p1.battle.find((c) => c.iid === sa)!);
    expect(targets).not.toContain("player");
    expect(targets).toContain(mine);
  });

  it("ドギラゴン逆: 光または自然のパワー8000以上の攻撃に革命チェンジ。生徒会の「ドラゴンが出た時」と極限ファイナル革命が誘発する", () => {
    const { g, s, p0, battle, hand } = setup([GYAI, ASH, DOGI, DARK], { battle: [GYAI, ASH, DARK], hand: [DOGI] });
    const [gyai, , dark] = battle as [number, number, number];
    s.phase = "attack";
    s.players[1].hand = s.players[1].deck.splice(0, 2);
    g.step({ type: "attack", attacker: dark, target: "player" });
    expect(revChangeCandidates(s, 0, dark)).toEqual([]); // ダークマスターズ: 闇・7000
    resolveAll(g, s);
    while (s.phase !== "attack" && s.phase !== "effect") {
      if (s.phase === "block") g.step({ type: "noBlock" });
      else if (s.phase === "breakShield") g.step({ type: "breakShield", index: 0 });
      else if (s.phase === "trigger") g.step({ type: "doneTriggers" });
      else break;
      resolveAll(g, s);
    }
    const handBefore = p0.hand.length;
    g.step({ type: "attack", attacker: gyai, target: "player" });
    expect(s.phase).toBe("revChange");
    g.step({ type: "revChange", iid: hand[0]! });
    resolveAll(g, s);
    expect(p0.battle.some((c) => c.iid === hand[0])).toBe(true);
    expect(p0.hand).toContain(gyai);
    expect(p0.hand.length).toBe(handBefore - 1 + 1 + 1); // -ドギラゴン +ギャイ +アーシュのドロー
    expect(s.playerLocks.some((l) => l.player === 0 && l.kind === "cannotLose")).toBe(true);
    expect(s.playerLocks.some((l) => l.player === 0 && l.kind === "creaturesStay")).toBe(true);
    expect(s.finalRevolutionUsed[0]).toBe(true);
  });

  it("ドギラゴン逆: 自分のターンの終わりに2枚マナ加速し、手札かマナからコスト合計7以下のクリーチャーを2体まで出す", () => {
    const { g, s, p0, hand, manaCards } = setup([DOGI, ASH, SUZU], { battle: [DOGI], hand: [ASH], manaCards: [SUZU], mana: 2 });
    const manaBefore = p0.mana.length;
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    resolveAll(g, s, (cands) => cands.find((c) => c === hand[0] || c === manaCards[0]) ?? cands[0]!);
    expect(p0.battle.some((c) => c.iid === hand[0])).toBe(true);
    expect(p0.battle.some((c) => c.iid === manaCards[0])).toBe(true);
    expect(p0.mana.length).toBe(manaBefore + 2 - 1);
    expect(cardCount(p0)).toBe(20);
  });

  it("極限ファイナル革命: ゲーム中1度だけ。相手の効果で自分のクリーチャーは離れない", () => {
    const { g, s, p0, battle } = setup([DOGI, DOGI], { hand: [DOGI, DOGI], mana: 8 });
    recolor(s, ["光", "自然"]);
    const [d1, d2] = p0.hand as [number, number];
    void battle;
    g.step({ type: "summon", iid: d1 });
    resolveAll(g, s);
    expect(s.playerLocks.filter((l) => l.kind === "creaturesStay").length).toBe(1);
    p0.mana.forEach((m) => (m.tapped = false));
    // ドリーム・クリーチャーは同名1体まで: 1体目が場を離れてから2体目を出す
    p0.battle = p0.battle.filter((c) => c.iid !== d1);
    p0.graveyard.push(d1);
    g.step({ type: "summon", iid: d2 });
    resolveAll(g, s);
    expect(s.playerLocks.filter((l) => l.kind === "creaturesStay").length).toBe(1);
    expect((g as unknown as { staysByLock(ctl: number, iid: number): boolean }).staysByLock(1, d2)).toBe(true);
    expect((g as unknown as { staysByLock(ctl: number, iid: number): boolean }).staysByLock(0, d2)).toBe(false);
  });

  it("オーパーツ銃: 水か闇のパワー8000以上に革命チェンジ。ファイナル革命で数字を選択でき、選んだコストを全破壊しそのコストを使えなくする", () => {
    const { g, s, p0, battle, hand } = setup([JAV, OPA], { battle: [JAV], hand: [OPA] });
    const p1 = s.players[1];
    const [c2a, c2b, c5] = p1.deck.splice(0, 3) as [number, number, number];
    s.instances[c5]!.card = { ...s.instances[c5]!.card, cost: 5 };
    p1.battle.push({ iid: c2a, tapped: false, enteredTurn: 0 }, { iid: c2b, tapped: false, enteredTurn: 0 }, { iid: c5, tapped: false, enteredTurn: 0 });
    s.phase = "attack";
    const handBefore = p0.hand.length;
    g.step({ type: "attack", attacker: battle[0]!, target: "player" });
    expect(s.phase).toBe("revChange");
    g.step({ type: "revChange", iid: hand[0]! });
    // 同時誘発（ジャヴェールの離れた時等）があればファイナル革命の解決順を選ぶまで進める
    for (let guard = 0; guard < 10 && g.state.phase === "effect" && g.state.prompt && g.state.prompt.type !== "chooseNumber"; guard++) {
      if (g.state.prompt.type === "order") {
        const opaAb = g.state.queue.find((q) => q.source === hand[0]!);
        g.step({ type: "resolve", id: opaAb ? opaAb.id : g.state.prompt.options[0]! });
      } else if (g.state.prompt.type === "optional") {
        g.step({ type: "yes" });
      } else {
        break;
      }
    }
    // ファイナル革命の数字選択ステップで止まること（スキップされないこと）
    expect(s.phase).toBe("effect");
    expect(s.prompt?.type).toBe("chooseNumber");
    const legal = legalActions(s);
    expect(legal).toContainEqual({ type: "chooseNumber", n: 2 });
    expect(legal).toContainEqual({ type: "chooseNumber", n: 5 });
    expect(formatAction(s, { type: "chooseNumber", n: 2 })).toBe("数字 2 を選ぶ（2体破壊）");
    expect(formatAction(s, { type: "chooseNumber", n: 5 })).toBe("数字 5 を選ぶ（1体破壊）");
    expect(formatAction(s, { type: "chooseNumber", n: 3 })).toBe("数字 3 を選ぶ");
    // greedyAgent は最も多く破壊できるコスト2を選ぶ
    const aiPick = greedyAgent().choose(observe(s, 0), legal, new Rng(1));
    expect(aiPick).toEqual({ type: "chooseNumber", n: 2 });
    g.step({ type: "chooseNumber", n: 2 });
    resolveAll(g, s);
    expect(p1.graveyard).toEqual(expect.arrayContaining([c2a, c2b]));
    expect(p1.battle.map((c) => c.iid)).toEqual([c5]);
    expect(s.playerLocks.some((l) => l.player === 1 && l.kind === "cannotPlayCost" && l.cost === 2)).toBe(true);
    // 相手の墓地にカードが置かれるたびに1枚引ける（2体破壊で2枚）。ジャヴェールは手札に戻る
    expect(p0.hand.length).toBe(handBefore - 1 + 1 + 2);
    // 相手のターン：コスト2のカードを召喚できない
    while (s.phase !== "attack") {
      if (s.phase === "block") g.step({ type: "noBlock" });
      else if (s.phase === "breakShield") g.step({ type: "breakShield", index: 0 });
      else if (s.phase === "trigger") g.step({ type: "doneTriggers" });
      else if (s.phase === "effect") resolveAll(g, s);
      else break;
    }
    toOpponentMain(g, s, 0);
    p1.mana = p1.deck.splice(0, 3).map((iid) => ({ iid, tapped: false }));
    p1.hand.push(p1.deck.shift()!);
    expect(legalActions(s).some((a) => a.type === "summon")).toBe(false);
  });

  it("オーパーツ銃: ファイナル革命で最多破壊以外の数字（例: コスト5）もプレイヤーが自由に選べる", () => {
    const { g, s, battle, hand } = setup([JAV, OPA], { battle: [JAV], hand: [OPA] });
    const p1 = s.players[1];
    const [c2a, c2b, c5] = p1.deck.splice(0, 3) as [number, number, number];
    s.instances[c5]!.card = { ...s.instances[c5]!.card, cost: 5 };
    p1.battle.push({ iid: c2a, tapped: false, enteredTurn: 0 }, { iid: c2b, tapped: false, enteredTurn: 0 }, { iid: c5, tapped: false, enteredTurn: 0 });
    s.phase = "attack";
    g.step({ type: "attack", attacker: battle[0]!, target: "player" });
    g.step({ type: "revChange", iid: hand[0]! });
    for (let guard = 0; guard < 10 && g.state.phase === "effect" && g.state.prompt && g.state.prompt.type !== "chooseNumber"; guard++) {
      if (g.state.prompt.type === "order") {
        const opaAb = g.state.queue.find((q) => q.source === hand[0]!);
        g.step({ type: "resolve", id: opaAb ? opaAb.id : g.state.prompt.options[0]! });
      } else if (g.state.prompt.type === "optional") {
        g.step({ type: "yes" });
      } else {
        break;
      }
    }
    expect(s.prompt?.type).toBe("chooseNumber");
    g.step({ type: "chooseNumber", n: 5 });
    resolveAll(g, s);
    expect(p1.graveyard).toContain(c5);
    expect(p1.battle.map((c) => c.iid)).toEqual([c2a, c2b]);
    expect(s.playerLocks.some((l) => l.player === 1 && l.kind === "cannotPlayCost" && l.cost === 5)).toBe(true);
  });

  it("ファイナル革命: ドギラゴン逆の極限ファイナル革命を使ったターンは、オーパーツ銃のファイナル革命は使えない", () => {
    const { g, s, p0, battle, hand } = setup([DOGI, JAV, OPA], { battle: [JAV], hand: [DOGI, OPA], mana: 8 });
    recolor(s, ["光", "自然"]);
    g.step({ type: "summon", iid: hand[0]! });
    resolveAll(g, s);
    expect(s.finalRevolutionUsed[0]).toBe(true);
    const p1 = s.players[1];
    const t = p1.deck.shift()!;
    p1.battle.push({ iid: t, tapped: false, enteredTurn: 0 });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: battle[0]!, target: "player" });
    g.step({ type: "revChange", iid: hand[1]! });
    resolveAll(g, s);
    expect(p1.battle.some((c) => c.iid === t)).toBe(true);
    expect(s.playerLocks.some((l) => l.kind === "cannotPlayCost")).toBe(false);
    expect(p0.battle.some((c) => c.iid === hand[1])).toBe(true);
  });

  it("ジャヴェール: アビスラッシュで墓地から召喚し、そのターンにプレイヤーを攻撃でき、ターンの終わりに山札の下へ。アビスが離れた時に相手は手札を1枚捨てる", () => {
    const { g, s, p0 } = setup([JAV], { mana: 5 });
    recolor(s, ["闇", "自然"]);
    const jav = p0.deck.find((x) => s.instances[x]!.card.name === JAV)!;
    p0.deck = p0.deck.filter((x) => x !== jav);
    p0.graveyard.push(jav);
    s.players[1].hand = s.players[1].deck.splice(0, 3);
    const act = legalActions(s).find((a) => a.type === "abyssRush");
    expect(act).toEqual({ type: "abyssRush", iid: jav });
    g.step(act!);
    resolveAll(g, s);
    g.step({ type: "endMain" });
    expect(attackTargets(s, p0.battle.find((c) => c.iid === jav)!)).toContain("player");
    g.step({ type: "endAttack" });
    resolveAll(g, s);
    expect(p0.deck[p0.deck.length - 1]).toBe(jav);
    expect(s.players[1].hand.length).toBe(3 - 1 + 1); // 捨てる1枚、相手のドロー1枚
    expect(cardCount(p0)).toBe(20);
  });

  it("ジャヴェール: スマッシュ・バーストで攻撃時に呪文側を唱える。マナがすべてアビスなら相手クリーチャー1体を-2000", () => {
    const { g, s, p0, battle } = setup([JAV, JAV, JAV, JAV], { battle: [JAV], manaCards: [JAV, JAV] });
    const top = p0.deck.find((x) => s.instances[x]!.card.name === JAV)!;
    p0.deck = [top, ...p0.deck.filter((x) => x !== top)];
    const p1 = s.players[1];
    const t = p1.deck.shift()!;
    p1.battle.push({ iid: t, tapped: true, enteredTurn: 0 });
    s.phase = "attack";
    g.step({ type: "attack", attacker: battle[0]!, target: "player" });
    resolveAll(g, s);
    expect(p0.battle.some((c) => c.iid === battle[0])).toBe(true); // stays in the battle zone
    expect(p0.mana.map((m) => m.iid)).toContain(top);
    expect(p1.graveyard).toContain(t); // 2000 - 2000 = 0 → destroyed
  });

  it("回し方の方針: デッキのカード名からアナカラー生徒会の方針を選ぶ", () => {
    expect(resolveDeckPlan(undefined, ANACOLOR_LIST.map(([, n]) => n))).toBe(PLAN_ANACOLOR_SEITOKAI);
    expect(resolveDeckPlan("アナカラー生徒会")).toBe(PLAN_ANACOLOR_SEITOKAI);
  });

  it("回し方の方針: 逆転撃はメインで唱えずに相手のターン用に温存する（方針なしなら唱える）", () => {
    const { s } = setup([GYAKUTEN], { hand: [GYAKUTEN], mana: 4 });
    recolor(s, ["闇"]);
    const t = s.players[1].deck.shift()!;
    s.players[1].battle.push({ iid: t, tapped: false, enteredTurn: 0 });
    const legal = legalActions(s);
    expect(legal.some((a) => a.type === "cast")).toBe(true);
    expect(greedyAgent().choose(observe(s, 0), legal, new Rng(1)).type).toBe("cast");
    expect(greedyAgent({ plan: PLAN_ANACOLOR_SEITOKAI }).choose(observe(s, 0), legal, new Rng(1)).type).not.toBe("cast");
  });

  it("回し方の方針: 手札にドギラゴン逆があれば、ジャヴェールで勝てない相手にもマッハファイターで仕掛ける", () => {
    const { s, battle } = setup([JAV, DOGI], { battle: [JAV], hand: [DOGI] });
    const t = s.players[1].deck.shift()!;
    s.instances[t]!.card = { ...s.instances[t]!.card, power: 12000 };
    s.players[1].battle.push({ iid: t, tapped: true, enteredTurn: 0 });
    s.phase = "attack";
    const a = greedyAgent({ plan: PLAN_ANACOLOR_SEITOKAI }).choose(observe(s, 0), legalActions(s), new Rng(1));
    expect(a).toEqual({ type: "attack", attacker: battle[0], target: t });
  });
});
