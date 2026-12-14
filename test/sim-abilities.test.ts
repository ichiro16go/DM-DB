import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import type { Database } from "better-sqlite3";
import { BREAKER_SHIELDS, normalizeLine, parseAbilities, parseAbilityLine, type Ability } from "../src/sim/abilities.js";
import { legalActions, type Action } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { randomAgent } from "../src/sim/agents/random.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { cardScore, generateDeck } from "../src/sim/deckgen.js";
import { Game, IllegalActionError } from "../src/sim/engine.js";
import { recordToText } from "../src/sim/log.js";
import { Rng } from "../src/sim/rng.js";
import { playGame, replay, summarize } from "../src/sim/runner.js";
import type { PlayerId } from "../src/sim/state.js";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import { buildFixtureDb } from "./helpers/fixture-db.js";

let nextId = 0;
const card = (power: number, abilities: Ability[] = [], cost = 2, civs: Civ[] = ["火"]): SimCard => ({
  id: `t${nextId++}`,
  name: `テスト${nextId}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities,
});
const filler = card(1000);
const deckOf = (c: SimCard) => Array.from({ length: 40 }, () => c);

/**
 * Player 0 to move in its attack phase (turn 3) with `mine` and `theirs` in the battle zones.
 * Creatures entered on turn 1 (not sick) unless `sick`.
 */
function scene(mine: { c: SimCard; sick?: boolean }[], theirs: { c: SimCard; tapped?: boolean; sick?: boolean }[]) {
  const g = new Game({ decks: [deckOf(filler), deckOf(filler)], seed: 1, first: 0 });
  const s = g.state;
  // advance to turn 3 (player 0)
  for (let i = 0; i < 2; i++) (g.step({ type: "skipCharge" }), g.step({ type: "endMain" }), g.step({ type: "endAttack" }));
  const put = (p: PlayerId, c: SimCard, tapped: boolean, sick: boolean) => {
    const iid = s.players[p].deck.shift()!;
    s.instances[iid]!.card = c;
    s.players[p].battle.push({ iid, tapped, enteredTurn: sick ? s.turn : 1 });
    return iid;
  };
  const m = mine.map((x) => put(0, x.c, false, !!x.sick));
  const t = theirs.map((x) => put(1, x.c, !!x.tapped, !!x.sick));
  g.step({ type: "skipCharge" });
  g.step({ type: "endMain" });
  return { g, s, m, t };
}
const lastBattle = (g: Game) => g.events.filter((e) => e.t === "battle").at(-1);
const targetsOf = (as: Action[], attacker: number) => as.flatMap((a) => (a.type === "attack" && a.attacker === attacker ? [a.target] : []));

describe("ability text → abilities", () => {
  it("parses every supported line (with reminder text, full-width and {NW} marks)", () => {
    expect(parseAbilityLine("ブロッカー（このクリーチャーをタップして…）")).toEqual({ kind: "blocker" });
    expect(parseAbilityLine("{NW} W・ブレイカー")).toEqual({ kind: "breaker", shields: 2 });
    expect(parseAbilityLine("ワールド・ブレイカー")).toEqual({ kind: "breaker", shields: "all" });
    expect(parseAbilityLine("パワーアタッカー＋２０００")).toEqual({ kind: "powerAttacker", plus: 2000 });
    expect(parseAbilityLine("バトル中、このクリーチャーのパワーを＋４０００する。")).toEqual({ kind: "battlePower", plus: 4000 });
    expect(parseAbilityLine("このクリーチャーは、相手プレイヤーを攻撃できない。")).toEqual({ kind: "cannotAttack", target: "player" });
    expect(parseAbilityLine("このクリーチャーは攻撃することができない。")).toEqual({ kind: "cannotAttack", target: "any" });
    expect(parseAbilityLine("マナゾーンに置く時、このカードはタップして置く。")).toEqual({ kind: "manaTapped" });
    expect(normalizeLine("S・トリガー（このクリーチャーを（入れ子）シールドゾーンから…）")).toBe("S・トリガー");
    expect(BREAKER_SHIELDS).toMatchObject({ W: 2, T: 3, Q: 4 });
  });
  it("reports unknown lines instead of ignoring them", () => {
    const r = parseAbilities(["ブロッカー", "このクリーチャーが出た時、カードを1枚引く。"]); // (Phase 2 table only: effects are read by the Phase 3 grammar)
    expect(r.abilities).toEqual([{ kind: "blocker" }]);
    expect(r.unsupported).toEqual(["このクリーチャーが出た時、カードを1枚引く。"]);
  });
});

describe("keyword abilities in the engine", () => {
  it("ブロッカー: the defender may redirect the attack; no shield is broken", () => {
    const { g, s, m, t } = scene([{ c: card(3000) }], [{ c: card(5000, [{ kind: "blocker" }]) }]);
    g.step({ type: "attack", attacker: m[0]!, target: "player" });
    expect([s.phase, s.decider]).toEqual(["block", 1]);
    expect(legalActions(s)).toEqual([{ type: "block", blocker: t[0] }, { type: "noBlock" }]);
    g.step({ type: "block", blocker: t[0]! });
    expect(s.players[0].battle).toHaveLength(0); // 3000 vs 5000
    expect(s.players[1].shields).toHaveLength(5);
    expect([s.phase, s.decider]).toEqual(["attack", 0]);
  });

  it("a declined block breaks the shield; tapped blockers cannot block; ブロックされない skips the block step", () => {
    const blk = card(5000, [{ kind: "blocker" }]);
    const a = scene([{ c: card(3000) }], [{ c: blk }]);
    a.g.step({ type: "attack", attacker: a.m[0]!, target: "player" });
    a.g.step({ type: "noBlock" });
    expect(a.s.phase).toBe("breakShield");
    const b = scene([{ c: card(3000) }], [{ c: blk, tapped: true }]);
    b.g.step({ type: "attack", attacker: b.m[0]!, target: "player" });
    expect(b.s.phase).toBe("breakShield");
    const c = scene([{ c: card(3000, [{ kind: "unblockable" }]) }], [{ c: blk }]);
    c.g.step({ type: "attack", attacker: c.m[0]!, target: "player" });
    expect(c.s.phase).toBe("breakShield");
  });

  it("ガードマン: can take attacks on its other creatures, not on the player", () => {
    const guard = card(6000, [{ kind: "guardman" }]);
    const a = scene([{ c: card(3000) }], [{ c: guard }]);
    a.g.step({ type: "attack", attacker: a.m[0]!, target: "player" });
    expect(a.s.phase).toBe("breakShield");
    const b = scene([{ c: card(3000) }], [{ c: guard }, { c: card(1000), tapped: true }]);
    b.g.step({ type: "attack", attacker: b.m[0]!, target: b.t[1]! });
    expect(b.s.phase).toBe("block");
    b.g.step({ type: "block", blocker: b.t[0]! });
    expect(b.s.players[1].battle.map((c) => c.iid)).toEqual([b.t[0], b.t[1]]); // the target survives, the attacker lost
    expect(b.s.players[0].battle).toHaveLength(0);
  });

  it("W・ブレイカー breaks 2, ワールド・ブレイカー all; never more than the shields left", () => {
    const w = scene([{ c: card(6000, [{ kind: "breaker", shields: 2 }]) }], []);
    w.g.step({ type: "attack", attacker: w.m[0]!, target: "player" });
    w.g.step({ type: "breakShield", index: 0 });
    expect(w.s.phase).toBe("breakShield");
    w.g.step({ type: "breakShield", index: 0 });
    expect([w.s.phase, w.s.players[1].shields.length, w.s.players[1].hand.length]).toEqual(["attack", 3, 8]);

    const all = scene([{ c: card(9000, [{ kind: "breaker", shields: "all" }]) }], []);
    all.g.step({ type: "attack", attacker: all.m[0]!, target: "player" });
    for (let i = 0; i < 5; i++) all.g.step({ type: "breakShield", index: 0 });
    expect([all.s.phase, all.s.players[1].shields.length]).toEqual(["attack", 0]);

    const few = scene([{ c: card(6000, [{ kind: "breaker", shields: 3 }]) }], []);
    few.s.players[1].hand.push(...few.s.players[1].shields.splice(0, 4));
    few.g.step({ type: "attack", attacker: few.m[0]!, target: "player" });
    few.g.step({ type: "breakShield", index: 0 });
    expect([few.s.phase, few.s.players[1].shields.length]).toEqual(["attack", 0]);
  });

  it("スピードアタッカー attacks the turn it enters; マッハファイター attacks untapped creatures (not the player) that turn only", () => {
    const sa = scene(
      [
        { c: card(3000, [{ kind: "speedAttacker" }]), sick: true },
        { c: card(3000), sick: true },
      ],
      [],
    );
    expect(targetsOf(legalActions(sa.s), sa.m[0]!)).toEqual(["player"]);
    expect(targetsOf(legalActions(sa.s), sa.m[1]!)).toEqual([]);

    const mf = card(4000, [{ kind: "machFighter" }]);
    const a = scene([{ c: mf, sick: true }], [{ c: card(2000) }]);
    expect(targetsOf(legalActions(a.s), a.m[0]!)).toEqual([a.t[0]]);
    const b = scene([{ c: mf }], [{ c: card(2000) }]); // not the turn it entered: normal rules
    expect(targetsOf(legalActions(b.s), b.m[0]!)).toEqual(["player"]);
  });

  it("パワーアタッカー adds power only while attacking; バトル中+N always", () => {
    const pa = card(2000, [{ kind: "powerAttacker", plus: 2000 }]);
    const a = scene([{ c: pa }], [{ c: card(3000), tapped: true }]);
    a.g.step({ type: "attack", attacker: a.m[0]!, target: a.t[0]! });
    expect(lastBattle(a.g)).toMatchObject({ t: "battle", attackerPower: 4000, defenderPower: 3000, destroyed: [a.t[0]] });

    // the same card blocking does not get the bonus
    const b = scene([{ c: card(3000) }], [{ c: { ...pa, abilities: [...pa.abilities, { kind: "blocker" }] } }]);
    b.g.step({ type: "attack", attacker: b.m[0]!, target: "player" });
    b.g.step({ type: "block", blocker: b.t[0]! });
    expect(lastBattle(b.g)).toMatchObject({ t: "battle", attackerPower: 3000, defenderPower: 2000 });

    const bp = card(2000, [{ kind: "battlePower", plus: 4000 }, { kind: "blocker" }]);
    const c = scene([{ c: card(5000) }], [{ c: bp }]);
    c.g.step({ type: "attack", attacker: c.m[0]!, target: "player" });
    c.g.step({ type: "block", blocker: c.t[0]! });
    expect(lastBattle(c.g)).toMatchObject({ t: "battle", defenderPower: 6000, destroyed: [c.m[0]] });
  });

  it("スレイヤー destroys the creature it battled, even when it loses", () => {
    const { g, s, m, t } = scene([{ c: card(1000, [{ kind: "slayer" }]) }], [{ c: card(9000), tapped: true }]);
    g.step({ type: "attack", attacker: m[0]!, target: t[0]! });
    expect(lastBattle(g)).toMatchObject({ t: "battle", destroyed: [m[0]], slain: [t[0]] });
    expect(s.players[0].battle).toHaveLength(0);
    expect(s.players[1].battle).toHaveLength(0);
  });

  it("ジャストダイバー cannot be attacked until the start of its owner's next turn", () => {
    const jd = card(1000, [{ kind: "justDiver" }]);
    const g = new Game({ decks: [deckOf(jd), deckOf(filler)], seed: 2, first: 0 });
    const s = g.state;
    s.players[0].mana = s.players[0].deck.splice(0, 2).map((iid) => ({ iid, tapped: false }));
    g.step({ type: "skipCharge" });
    g.step({ type: "summon", iid: s.players[0].hand[0]! });
    const diver = s.players[0].battle[0]!;
    diver.tapped = true;
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" });
    // opponent's turn 2: a ready attacker cannot target the (tapped) diver
    const atk = s.players[1].deck.shift()!;
    s.instances[atk]!.card = card(5000);
    s.players[1].battle.push({ iid: atk, tapped: false, enteredTurn: 0 });
    diver.tapped = true;
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    expect(targetsOf(legalActions(s), atk)).toEqual(["player"]);
    expect(() => g.step({ type: "attack", attacker: atk, target: diver.iid })).toThrow(IllegalActionError);
    g.step({ type: "endAttack" }); // → turn 3 (owner): protection ends
    expect((diver.protectedUntilTurn ?? 0) > s.turn).toBe(false);
  });

  it("S・トリガー: the defender may summon it for free; it can attack on its owner's next turn", () => {
    const trig = card(3000, [{ kind: "shieldTrigger" }]);
    const g = new Game({ decks: [deckOf(card(5000)), deckOf(trig)], seed: 4, first: 0 });
    const s = g.state;
    for (let i = 0; i < 2; i++) (g.step({ type: "skipCharge" }), g.step({ type: "endMain" }), g.step({ type: "endAttack" }));
    const a = s.players[0].deck.shift()!;
    s.players[0].battle.push({ iid: a, tapped: false, enteredTurn: 1 });
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: a, target: "player" });
    const broken = s.players[1].shields[0]!;
    g.step({ type: "breakShield", index: 0 });
    expect([s.phase, s.decider]).toEqual(["trigger", 1]);
    expect(legalActions(s)).toEqual([{ type: "useTrigger", iid: broken }, { type: "doneTriggers" }]);
    const mana = s.players[1].mana.length;
    g.step({ type: "useTrigger", iid: broken });
    expect(s.players[1].battle.map((c) => c.iid)).toEqual([broken]);
    expect(s.players[1].mana.length).toBe(mana); // free
    expect([s.phase, s.decider]).toEqual(["attack", 0]);
    g.step({ type: "endAttack" });
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    expect(legalActions(s).some((x) => x.type === "attack" && x.attacker === broken)).toBe(true);
  });

  it("several broken S・トリガー can be used in any order (or not at all)", () => {
    const trig = card(3000, [{ kind: "shieldTrigger" }]);
    const g = new Game({ decks: [deckOf(card(5000, [{ kind: "breaker", shields: 2 }])), deckOf(trig)], seed: 4, first: 0 });
    const s = g.state;
    for (let i = 0; i < 2; i++) (g.step({ type: "skipCharge" }), g.step({ type: "endMain" }), g.step({ type: "endAttack" }));
    const a = s.players[0].deck.shift()!;
    s.players[0].battle.push({ iid: a, tapped: false, enteredTurn: 1 });
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: a, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(s.phase).toBe("breakShield"); // triggers wait until both shields are in the hand
    g.step({ type: "breakShield", index: 0 });
    expect(s.pendingTriggers).toHaveLength(2);
    g.step({ type: "useTrigger", iid: s.pendingTriggers[1]! });
    g.step({ type: "doneTriggers" });
    expect(s.players[1].battle).toHaveLength(1);
    expect(s.phase).toBe("attack");
  });

  it("攻撃できない / 相手プレイヤーを攻撃できない restrict targets; タップしてマナに置く", () => {
    const { s, m, t } = scene(
      [{ c: card(3000, [{ kind: "cannotAttack", target: "any" }]) }, { c: card(3000, [{ kind: "cannotAttack", target: "player" }]) }],
      [{ c: card(1000), tapped: true }],
    );
    expect(targetsOf(legalActions(s), m[0]!)).toEqual([]);
    expect(targetsOf(legalActions(s), m[1]!)).toEqual([t[0]]);

    const g = new Game({ decks: [deckOf(card(2000, [{ kind: "manaTapped" }])), deckOf(filler)], seed: 1, first: 0 });
    g.step({ type: "charge", iid: g.state.players[0].hand[0]! });
    expect(g.state.players[0].mana[0]!.tapped).toBe(true);
  });

  it("スレイヤー still destroys a weaker EXライフ creature after EXライフ absorbs the battle loss", () => {
    const { g, s, m, t } = scene(
      [{ c: card(8000, [{ kind: "slayer" }]) }],
      [{ c: card(6000, [{ kind: "exLife" }]), tapped: true }],
    );
    // Attach an EX-Life shield to the defender
    const exShield = s.players[1].shields[0]!;
    s.players[1].battle[0]!.exShield = exShield;

    g.step({ type: "attack", attacker: m[0]!, target: t[0]! });
    // Battle loss removes the EX-Life shield, then スレイヤー destroys the creature itself.
    expect(s.players[1].shields).not.toContain(exShield);
    expect(s.players[1].graveyard).toContain(exShield);
    expect(s.players[1].battle.map((c) => c.iid)).not.toContain(t[0]);
    expect(s.players[1].graveyard).toContain(t[0]);
  });
});

describe("agents and games with abilities", () => {
  const pool: SimCard[] = (["火", "水"] as Civ[]).flatMap((civ) =>
    Array.from({ length: 14 }, (_, i) => {
      const cost = 2 + Math.floor(i / 2);
      const abil: Ability[][] = [
        [],
        [{ kind: "blocker" }],
        [{ kind: "breaker", shields: 2 }],
        [{ kind: "shieldTrigger" }],
        [{ kind: "speedAttacker" }],
        [{ kind: "slayer" }],
        [{ kind: "powerAttacker", plus: 2000 }],
      ];
      return card(cost * 1000, cost >= 5 && i % 2 ? [{ kind: "breaker", shields: 2 }] : abil[i % abil.length]!, cost, [civ]);
    }),
  );
  const vanillaPool = pool.map((c) => ({ ...c, id: `${c.id}v`, abilities: [] }));

  it("random and greedy games with abilities always finish, keep every card and replay exactly", () => {
    const rng = new Rng(3);
    for (let i = 0; i < 200; i++) {
      const d: [SimCard[], SimCard[]] = [generateDeck(pool, { civs: ["火"] }, rng), generateDeck(pool, { civs: ["水"] }, rng)];
      const r = playGame({ decks: d, agents: i % 2 ? [greedyAgent(), randomAgent] : [randomAgent, randomAgent], seed: rng.int(2 ** 31), check: true });
      if (i % 20 === 0) expect(replay(r)).toEqual(r.events);
    }
  });

  it("the greedy agent blocks a lethal attack and uses S・トリガー", () => {
    const { g, s, m, t } = scene([{ c: card(3000) }], [{ c: card(1000, [{ kind: "blocker" }]) }]);
    s.players[1].hand.push(...s.players[1].shields.splice(0));
    g.step({ type: "attack", attacker: m[0]!, target: "player" });
    const view = (p: PlayerId) => import("../src/sim/view.js").then((v) => v.observe(s, p));
    return view(1).then((v) => {
      expect(greedyAgent().choose(v, legalActions(s), new Rng(1))).toEqual({ type: "block", blocker: t[0] });
    });
  });

  it("decks with abilities beat vanilla decks of the same curve (abilities matter)", () => {
    const rng = new Rng(17);
    const recs = Array.from({ length: 200 }, (_, i) => {
      const civ: Civ[] = [i % 2 ? "火" : "水"];
      const withAb = generateDeck(pool, { civs: civ }, rng);
      const plain = generateDeck(vanillaPool, { civs: civ }, rng);
      return playGame({ decks: [withAb, plain], agents: [greedyAgent(), greedyAgent()], seed: rng.int(2 ** 31) });
    });
    expect(summarize(recs).wins[0] / recs.length).toBeGreaterThan(0.6);
  });

  it("scores abilities and writes them into the record", () => {
    expect(cardScore(card(5000, [{ kind: "breaker", shields: 2 }]))).toBeGreaterThan(cardScore(card(5000)));
    expect(cardScore(card(5000, [{ kind: "cannotAttack", target: "any" }]))).toBeLessThan(cardScore(card(5000)));
    const rng = new Rng(8);
    let text = "";
    const done = () => /ブロック 《/.test(text) && /S・トリガー 《/.test(text) && /2枚ブレイク/.test(text);
    for (let i = 0; i < 100 && !done(); i++) {
      const d: [SimCard[], SimCard[]] = [generateDeck(pool, { civs: ["火"] }, rng), generateDeck(pool, { civs: ["水"] }, rng)];
      text += recordToText(playGame({ decks: d, agents: [greedyAgent(), greedyAgent()], seed: rng.int(2 ** 31) }));
    }
    expect(text).toMatch(/【.*ブロッカー.*】/);
    expect(text).toMatch(/ブロック 《/);
    expect(text).toMatch(/S・トリガー 《.*》 を召喚/);
    expect(text).toMatch(/（2枚ブレイク） → プレイヤー/);
  });
});

/**
 * The ability table must agree with the card DB's own keyword extraction (face_keywords) for every
 * card the simulator accepts: two independent parsers, cross-checked.
 */
function crossCheck(db: Database) {
  const engine = new SearchEngine(db);
  const KW: Record<string, (a: Ability) => string | null> = {
    blocker: () => "ブロッカー",
    guardman: () => "ガードマン",
    breaker: (a) => (a.kind === "breaker" ? (a.shields === "all" ? "ワールド・ブレイカー" : `${{ 2: "W", 3: "T", 4: "Q" }[a.shields]}・ブレイカー`) : null),
    speedAttacker: () => "スピードアタッカー",
    machFighter: () => "マッハファイター",
    justDiver: () => "ジャストダイバー",
    powerAttacker: () => "パワーアタッカー",
    slayer: () => "スレイヤー",
    shieldTrigger: () => "S・トリガー",
  };
  // DB keyword names the simulator's table covers (スーパー・S・トリガー counts as S・トリガー + a bonus)
  const SUPPORTED = new Set([
    "ブロッカー",
    "ガードマン",
    "W・ブレイカー",
    "T・ブレイカー",
    "Q・ブレイカー",
    "ワールド・ブレイカー",
    "スピードアタッカー",
    "マッハファイター",
    "ジャストダイバー",
    "パワーアタッカー",
    "スレイヤー",
    "S・トリガー",
  ]);
  const dbKw = db.prepare(`SELECT DISTINCT keyword, value FROM face_keywords WHERE card_id = ? AND scope = 'self' AND conditional = 0`);
  const mismatches: string[] = [];
  let checked = 0;
  for (let page = 1; ; page++) {
    const r = engine.search("type=クリーチャー", { pageSize: 500, page });
    for (const c of r.items) {
      let sim: SimCard;
      try {
        sim = fromCardItem(c);
      } catch {
        continue;
      }
      checked++;
      const allAbilities = [...sim.abilities, ...(sim.spellFace?.abilities ?? []), ...(sim.hyperFace?.abilities ?? [])];
      const mine = new Set(allAbilities.flatMap((a) => (KW[a.kind] ? [KW[a.kind]!(a)!] : [])));
      const rows = dbKw.all(c.id) as { keyword: string; value: number | null }[];
      const theirs = new Set(rows.map((k) => (k.keyword === "スーパー・S・トリガー" ? "S・トリガー" : k.keyword)).filter((k) => SUPPORTED.has(k)));
      const pa = sim.abilities.find((a) => a.kind === "powerAttacker");
      const dbPa = rows.find((k) => k.keyword === "パワーアタッカー");
      const same = mine.size === theirs.size && [...mine].every((k) => theirs.has(k));
      if (!same || (pa && pa.kind === "powerAttacker" && dbPa?.value !== pa.plus)) mismatches.push(`${c.name}: sim[${[...mine]}] db[${[...theirs]}]`);
    }
    if (page * 500 >= r.total) break;
  }
  return { checked, mismatches };
}

describe("cross-check with the card DB's keyword extraction", () => {
  let fixture: ReturnType<typeof buildFixtureDb>;
  beforeAll(() => (fixture = buildFixtureDb()));
  afterAll(() => fixture?.db.close());
  it("agrees on the fixture cards", () => {
    const { checked, mismatches } = crossCheck(fixture.db);
    expect(mismatches).toEqual([]);
    expect(checked).toBeGreaterThan(0);
  });
  it.skipIf(!existsSync(DEFAULT_DB_PATH))("agrees on every supported card of the full DB", () => {
    const db = openDb(DEFAULT_DB_PATH);
    const { checked, mismatches } = crossCheck(db);
    db.close();
    expect(mismatches.slice(0, 20)).toEqual([]);
    expect(checked).toBeGreaterThan(500);
  });
});
