import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import type { Ability } from "../src/sim/abilities.js";
import { legalActions } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { randomAgent } from "../src/sim/agents/random.js";
import { fromCardItem, type Civ, type SimCard } from "../src/sim/cards.js";
import { coverage } from "../src/sim/coverage.js";
import { generateDeck } from "../src/sim/deckgen.js";
import { parseCardText } from "../src/sim/effects/grammar.js";
import type { Step } from "../src/sim/effects/types.js";
import { Game } from "../src/sim/engine.js";
import { Rng } from "../src/sim/rng.js";
import { playGame, replay } from "../src/sim/runner.js";
import type { PlayerId } from "../src/sim/state.js";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { openDb, SearchEngine } from "../src/search/engine.js";

const spellOf = (lines: string[]) => {
  const r = parseCardText(lines, true);
  return { ...r, effect: r.abilities.find((a) => a.kind === "spell") };
};

describe("grammar: real card texts", () => {
  it("reads the classic removal and draw spells", () => {
    const cases: [string[], Step[]][] = [
      [
        ["S・トリガー（この呪文をシールドゾーンから手札に加える時、コストを支払わずにすぐ唱えてもよい）", "相手のクリーチャーをすべてタップする。"], // ホーリー・スパーク
        [
          { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: "all" },
          { op: "tap", target: "t1" },
        ],
      ],
      [
        ["相手のクリーチャーを１体破壊する。"], // デーモン・ハンド
        [
          { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1 },
          { op: "destroy", target: "t1" },
        ],
      ],
      [
        ["相手のクリーチャーを１体選び、持ち主のマナゾーンに置く。"], // ナチュラル・トラップ
        [
          { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1 },
          { op: "toMana", target: "t1" },
        ],
      ],
      [
        ["バトルゾーンにある相手のクリーチャーを１体選び、タップする。"], // ソーラー・レイ
        [
          { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1 },
          { op: "tap", target: "t1" },
        ],
      ],
      [
        ["クリーチャーを１体選び、持ち主の手札に戻す。"], // スパイラル・ゲート: either player's creature
        [
          { op: "select", as: "t1", from: { zone: "battle", owner: "any", filter: { type: "creature" } }, count: 1 },
          { op: "toHand", target: "t1" },
        ],
      ],
      [
        ["相手のパワー2000以下のクリーチャーを１体選び、破壊する。"], // クリムゾン・ハンマー
        [
          { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature", maxPower: 2000 } }, count: 1 },
          { op: "destroy", target: "t1" },
        ],
      ],
      [["カードを２枚引く。"], [{ op: "draw", n: 2 }]], // エナジー・ライト
    ];
    for (const [lines, steps] of cases) {
      const r = spellOf(lines);
      expect(r.unsupported).toEqual([]);
      expect(r.effect).toEqual({ kind: "spell", effect: steps });
    }
  });

  it("reads triggers, references, optional choices and modes", () => {
    const fight = parseCardText(
      ["このクリーチャーが出た時、相手のクリーチャーを１体選んでもよい。その選んだクリーチャーとこのクリーチャーをバトルさせる。"],
      false,
    );
    expect(fight.abilities).toEqual([
      {
        kind: "triggered",
        when: "enter",
        optional: false,
        effect: [
          { op: "select", as: "t1", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1, upTo: true },
          { op: "battle", target: "t1" },
        ],
      },
    ]);
    const both = parseCardText(["このクリーチャーが出た時または攻撃する時、カードを１枚引いてもよい。"], false);
    expect(both.abilities.map((a) => (a.kind === "triggered" ? a.when : a.kind))).toEqual(["enter", "attack"]);

    const modal = parseCardText(
      ["このクリーチャーが出た時、次のうちいずれか１つを選ぶ。", "▶カードを１枚引く。", "▶相手のパワー3000以下のクリーチャーを１体選び、破壊する。"],
      false,
    );
    const t = modal.abilities[0] as Extract<Ability, { kind: "triggered" }>;
    expect(modal.unsupported).toEqual([]);
    expect(t.effect).toMatchObject({ chooseModes: 1, modes: [[{ op: "draw", n: 1 }], [{ op: "select" }, { op: "destroy" }]] });

    const sbonus = spellOf([
      "スーパー・S・トリガー（この呪文を自分のシールドゾーンから手札に加える時、コストを支払わずにすぐ唱えてもよい。その時自分のシールドが１つもなければ、この呪文にxB 能力を与える）",
      "自分の山札の上から１枚目をマナゾーンに置く。",
      "xB パワー5000以下のクリーチャーをすべて、持ち主のマナゾーンに置く。",
    ]);
    expect(sbonus.unsupported).toEqual([]);
    expect(sbonus.abilities.map((a) => a.kind)).toEqual(["spell", "shieldTrigger", "superBonus"]);
  });

  it("leaves anything it does not fully understand unsupported", () => {
    // デーモン・スパーク: the mode header has an extra condition
    const r = parseCardText(
      [
        "S・トリガー",
        "次のうちいずれか１つを選ぶ。自分のクリーチャーまたはタマシードの中に光と闇があれば、かわりに両方選んでもよい。",
        "▶相手のクリーチャーをすべてタップする。",
        "▶相手のクリーチャーを１体選び、破壊する。",
      ],
      true,
    );
    expect(r.unsupported.length).toBeGreaterThan(0);
    expect(parseCardText(["このクリーチャーが出た時、GR召喚する。"], false).unsupported).toHaveLength(1);
    expect(parseCardText(["相手のクリーチャーを１体選び、好きなようにする。"], true).unsupported).toHaveLength(1);
  });

  it("reads named mechanics and new fixed phrases", () => {
    const kinds = (lines: string[], spell = false) => parseCardText(lines, spell).abilities.map((a) => a.kind);
    expect(kinds(["{GS} G・ストライク（このカードを…）"])).toEqual(["gStrike"]);
    expect(kinds(["EXライフ（このクリーチャーを出す時…）"])).toEqual(["exLife"]);
    expect(kinds(["カードを1枚引く。", "チャージャー（この呪文を唱えた後…）"], true)).toEqual(["spell", "charger"]);
    expect(kinds(["パワード・ブレイカー（…）", "シールド・セイバー（…）"])).toEqual(["poweredBreaker", "shieldSaver"]);
    expect(kinds(["このクリーチャーは攻撃されない。", "このクリーチャーは、可能なら毎ターン攻撃する。"])).toEqual(["cannotBeAttacked", "mustAttack"]);
    expect(parseCardText(["このクリーチャーが破壊される時、墓地に置くかわりに自分のマナゾーンに置く。"], false).abilities).toEqual([
      { kind: "destroyedTo", zone: "mana" },
    ]);
  });
});

// ---------------------------------------------------------------- named mechanics in the engine

let nid = 0;
const creature = (power: number, abilities: Ability[] = [], cost = 2): SimCard => ({
  id: `n${nid++}`,
  name: `名前付き${nid}`,
  civs: ["火"],
  cost,
  power,
  type: "creature",
  abilities,
});
const spell = (abilities: Ability[], cost = 2): SimCard => ({ id: `n${nid++}`, name: `呪文${nid}`, civs: ["火"], cost, power: 0, type: "spell", abilities });
const filler = creature(1000);
const deckOf = (c: SimCard) => Array.from({ length: 40 }, () => c);

function table() {
  const g = new Game({ decks: [deckOf(filler), deckOf(filler)], seed: 3, first: 0 });
  const s = g.state;
  for (let i = 0; i < 2; i++) (g.step({ type: "skipCharge" }), g.step({ type: "endMain" }), g.step({ type: "endAttack" }));
  g.step({ type: "skipCharge" });
  const put = (p: PlayerId, c: SimCard, zone: "hand" | "battle" | "mana", opts: { tapped?: boolean } = {}) => {
    const iid = s.players[p].deck.shift()!;
    s.instances[iid]!.card = c;
    if (zone === "battle") s.players[p].battle.push({ iid, tapped: !!opts.tapped, enteredTurn: 1 });
    else if (zone === "mana") s.players[p].mana.push({ iid, tapped: false });
    else s.players[p].hand.push(iid);
    return iid;
  };
  for (let i = 0; i < 6; i++) put(0, filler, "mana");
  return { g, s, put };
}

describe("named mechanics in the engine", () => {
  it("G・ストライク: stays in hand; the chosen attacker cannot attack this turn", () => {
    const { g, s, put } = table();
    const a = put(0, creature(5000), "battle");
    const b = put(0, creature(5000), "battle");
    const shield = s.players[1].shields[0]!;
    s.instances[shield]!.card = creature(1000, [{ kind: "gStrike" }]);
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: a, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    g.step({ type: "useTrigger", iid: shield });
    expect(s.players[1].hand).toContain(shield);
    expect(s.decider).toBe(1);
    g.step({ type: "pick", iid: b });
    expect(legalActions(s).some((x) => x.type === "attack" && x.attacker === b)).toBe(false);
  });

  it("EXライフ: adds a shield on entering; the shield goes instead the first time it would leave", () => {
    const { g, s, put } = table();
    const ex = put(0, creature(3000, [{ kind: "exLife" }]), "hand");
    const shields = s.players[0].shields.length;
    g.step({ type: "summon", iid: ex });
    expect(s.players[0].shields.length).toBe(shields + 1);
    const kill = put(
      1,
      spell([
        {
          kind: "spell",
          effect: [
            { op: "select", as: "t", from: { zone: "battle", owner: "any" }, count: "all" },
            { op: "destroy", target: "t" },
          ],
        },
      ]),
      "hand",
    );
    // destroy it twice (cast the opponent's spell through a direct engine call is awkward: reuse our own wipe)
    const wipe = put(
      0,
      spell([
        {
          kind: "spell",
          effect: [
            { op: "select", as: "t", from: { zone: "battle", owner: "self" }, count: "all" },
            { op: "destroy", target: "t" },
          ],
        },
      ]),
      "hand",
    );
    g.step({ type: "cast", iid: wipe });
    expect(s.players[0].battle.map((c) => c.iid)).toEqual([ex]); // still there
    expect(s.players[0].shields.length).toBe(shields);
    const wipe2 = put(
      0,
      spell([
        {
          kind: "spell",
          effect: [
            { op: "select", as: "t", from: { zone: "battle", owner: "self" }, count: "all" },
            { op: "destroy", target: "t" },
          ],
        },
      ]),
      "hand",
    );
    g.step({ type: "cast", iid: wipe2 });
    expect(s.players[0].battle).toHaveLength(0);
    void kill;
  });

  it("チャージャー spells go to the mana zone; 破壊時マナへ replaces the graveyard", () => {
    const { g, s, put } = table();
    const ch = put(0, spell([{ kind: "spell", effect: [{ op: "draw", n: 1 }] }, { kind: "charger" }]), "hand");
    const mana = s.players[0].mana.length;
    g.step({ type: "cast", iid: ch });
    expect(s.players[0].mana.length).toBe(mana + 1);
    expect(s.players[0].mana.some((m) => m.iid === ch)).toBe(true);

    const back = put(0, creature(1000, [{ kind: "destroyedTo", zone: "mana" }]), "battle");
    const def = put(1, creature(5000), "battle", { tapped: true });
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: back, target: def });
    expect(s.players[0].mana.some((m) => m.iid === back)).toBe(true);
    expect(s.players[0].graveyard).not.toContain(back);
  });

  it("パワード・ブレイカー breaks one more shield per 6000 power", () => {
    const { g, s, put } = table();
    const pb = put(0, creature(12500, [{ kind: "poweredBreaker" }]), "battle");
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: pb, target: "player" });
    expect(s.pendingBreak?.remaining).toBe(3); // 1 + floor(12500 / 6000)
  });

  it("シールド・セイバー: the defender may destroy it instead of a shield", () => {
    const { g, s, put } = table();
    const a = put(0, creature(5000, [{ kind: "breaker", shields: 2 }]), "battle");
    const saver = put(1, creature(1000, [{ kind: "shieldSaver" }]), "battle");
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: a, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect([s.phase, s.decider]).toEqual(["save", 1]);
    g.step({ type: "save", iid: saver });
    expect(s.players[1].graveyard).toContain(saver);
    expect([s.phase, s.players[1].shields.length]).toEqual(["breakShield", 5]);
    g.step({ type: "breakShield", index: 0 }); // no saver left: breaks
    expect(s.players[1].shields.length).toBe(4);
    expect(s.phase).toBe("attack");
  });

  it("スーパー・S・トリガー adds its bonus only when its owner has no shields left", () => {
    const run = (shieldsLeft: number) => {
      const { g, s, put } = table();
      const a = put(0, creature(5000), "battle");
      put(0, creature(2000), "battle");
      s.players[1].hand.push(...s.players[1].shields.splice(0, 5 - shieldsLeft));
      const shield = s.players[1].shields[0]!;
      s.instances[shield]!.card = spell([
        { kind: "spell", effect: [{ op: "draw", n: 1 }] },
        { kind: "shieldTrigger" },
        {
          kind: "superBonus",
          effect: [
            { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: "all" },
            { op: "destroy", target: "t" },
          ],
        },
      ]);
      g.step({ type: "endMain" });
      g.step({ type: "attack", attacker: a, target: "player" });
      g.step({ type: "breakShield", index: 0 });
      g.step({ type: "useTrigger", iid: shield });
      return s.players[0].battle.length;
    };
    expect(run(1)).toBe(0); // last shield broken: bonus destroys everything
    expect(run(3)).toBe(2);
  });

  it("攻撃されない / アンタップを攻撃できる / 可能なら毎ターン攻撃する", () => {
    const { g, s, put } = table();
    const must = put(0, creature(3000, [{ kind: "mustAttack" }, { kind: "canAttackUntapped" }]), "battle");
    const untapped = put(1, creature(1000), "battle");
    put(1, creature(1000, [{ kind: "cannotBeAttacked" }]), "battle", { tapped: true });
    g.step({ type: "endMain" });
    const acts = legalActions(s);
    expect(acts.filter((a) => a.type === "attack").map((a) => (a.type === "attack" ? a.target : 0))).toEqual(["player", untapped]);
    expect(acts.some((a) => a.type === "endAttack")).toBe(false); // must attack
    g.step({ type: "attack", attacker: must, target: untapped });
    expect(legalActions(s).some((a) => a.type === "endAttack")).toBe(true);
  });
});

// ---------------------------------------------------------------- whole DB (skipped without the built DB)

describe.skipIf(!existsSync(DEFAULT_DB_PATH))("the full card DB", () => {
  const db = existsSync(DEFAULT_DB_PATH) ? openDb(DEFAULT_DB_PATH) : null;
  const engine = db ? new SearchEngine(db) : null;
  const pool: SimCard[] = [];
  if (engine)
    for (const q of ["is:creature f:original", "is:spell f:original"])
      for (let page = 1; ; page++) {
        const r = engine.search(q, { pageSize: 500, page });
        for (const c of r.items) {
          try {
            pool.push(fromCardItem(c));
          } catch {
            /* unsupported */
          }
        }
        if (page * 500 >= r.total) break;
      }

  it("covers a growing share of the cards (regression guard)", () => {
    const c = coverage(engine!);
    expect(c.creatures.supported).toBeGreaterThan(850);
    expect(c.spells.supported).toBeGreaterThan(110);
    expect(c.blockers.length).toBeGreaterThan(0);
  });

  it("agrees with the card DB's effect tags (an independent parser)", () => {
    // operation on the opponent's cards → the tag the DB should have. Only 「相手の」 effects: the DB tagger does
    // not tag 「クリーチャーを1体選び」 (either player's creature) as removal, which is a judgement, not an error.
    const TAG: Partial<Record<Step["op"], string>> = {
      destroy: "removal_destroy",
      toHand: "removal_bounce",
      toMana: "removal_mana",
      draw: "draw",
      manaFromDeck: "mana_boost",
      discard: "hand_disruption",
    };
    const tagsOf = db!.prepare("SELECT DISTINCT tag FROM face_tags WHERE card_id = ?").pluck();
    let checked = 0;
    const misses: string[] = [];
    for (const c of pool) {
      const steps = c.abilities.flatMap((a) =>
        a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus" ? (Array.isArray(a.effect) ? a.effect : a.effect.modes.flat()) : [],
      );
      const oppVars = new Set(steps.flatMap((st) => (st.op === "select" && st.from.owner === "opponent" && st.from.zone === "battle" ? [st.as] : [])));
      const want = new Set(
        steps.flatMap((st) => {
          const tag = TAG[st.op];
          if (!tag) return [];
          if ("target" in st && !oppVars.has(st.target)) return [];
          if (st.op === "discard" && st.player !== "opponent") return [];
          return [tag];
        }),
      );
      if (want.size === 0) continue;
      checked++;
      const have = new Set(tagsOf.all(Number(c.id)) as string[]);
      const missing = [...want].filter((t) => !have.has(t));
      if (missing.length) misses.push(`${c.name}: ${missing.join(",")}`);
    }
    expect(checked).toBeGreaterThan(150);
    // The DB tagger is heuristic; require near-complete agreement and show what differs.
    expect(misses.length / checked, misses.slice(0, 15).join("\n")).toBeLessThan(0.05);
  });

  it("random and greedy games with the full pool finish, keep every card and replay", () => {
    const rng = new Rng(77);
    const civs: Civ[][] = [["光"], ["水"], ["闇"], ["火"], ["自然"], ["光", "闇"], ["火", "自然"]];
    for (let i = 0; i < 300; i++) {
      const d: [SimCard[], SimCard[]] = [generateDeck(pool, { civs: rng.pick(civs) }, rng), generateDeck(pool, { civs: rng.pick(civs) }, rng)];
      const r = playGame({ decks: d, agents: i % 2 ? [greedyAgent(), greedyAgent()] : [randomAgent, greedyAgent()], seed: rng.int(2 ** 31), check: true });
      if (i % 30 === 0) expect(replay(r)).toEqual(r.events);
    }
  });
});
