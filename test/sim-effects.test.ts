import { describe, expect, it } from "vitest";
import type { Ability } from "../src/sim/abilities.js";
import { legalActions, type Action } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import { randomAgent } from "../src/sim/agents/random.js";
import type { Civ, SimCard } from "../src/sim/cards.js";
import { generateDeck } from "../src/sim/deckgen.js";
import type { Effect, Step } from "../src/sim/effects/types.js";
import { Game } from "../src/sim/engine.js";
import { recordToText } from "../src/sim/log.js";
import { Rng } from "../src/sim/rng.js";
import { playGame, replay, summarize } from "../src/sim/runner.js";
import { cardCount, type PlayerId } from "../src/sim/state.js";
import { observe } from "../src/sim/view.js";

let nid = 0;
const creature = (power: number, abilities: Ability[] = [], cost = 2, civs: Civ[] = ["火"]): SimCard => ({
  id: `c${nid++}`,
  name: `クリーチャー${nid}`,
  civs,
  cost,
  power,
  type: "creature",
  abilities,
});
const spell = (effect: Effect, cost = 2, abilities: Ability[] = [], civs: Civ[] = ["火"]): SimCard => ({
  id: `s${nid++}`,
  name: `呪文${nid}`,
  civs,
  cost,
  power: 0,
  type: "spell",
  abilities: [{ kind: "spell", effect }, ...abilities],
});
const on = (when: "enter" | "attack" | "block" | "destroyed" | "turnStart" | "turnEnd", effect: Effect, optional = false): Ability => ({
  kind: "triggered",
  when,
  optional,
  effect,
});
const filler = creature(1000);
const deckOf = (c: SimCard) => Array.from({ length: 40 }, () => c);

/** Player 0's main phase on turn 3, with `mana` untapped fire mana. Helpers put cards into zones. */
function table(mana = 6) {
  const g = new Game({ decks: [deckOf(filler), deckOf(filler)], seed: 5, first: 0 });
  const s = g.state;
  for (let i = 0; i < 2; i++) (g.step({ type: "skipCharge" }), g.step({ type: "endMain" }), g.step({ type: "endAttack" }));
  g.step({ type: "skipCharge" });
  const put = (p: PlayerId, c: SimCard, zone: "hand" | "battle" | "mana" | "graveyard", opts: { tapped?: boolean; entered?: number } = {}) => {
    const iid = s.players[p].deck.shift()!;
    s.instances[iid]!.card = c;
    if (zone === "battle") s.players[p].battle.push({ iid, tapped: !!opts.tapped, enteredTurn: opts.entered ?? 1 });
    else if (zone === "mana") s.players[p].mana.push({ iid, tapped: !!opts.tapped });
    else s.players[p][zone].push(iid);
    return iid;
  };
  for (let i = 0; i < mana; i++) put(0, filler, "mana");
  return { g, s, put };
}
const types = (as: Action[]) => as.map((a) => a.type);
const destroyUpTo = (maxPower: number): Step[] => [
  { op: "select", as: "t", from: { zone: "battle", owner: "opponent", filter: { maxPower } }, count: 1 },
  { op: "destroy", target: "t" },
];

describe("spells", () => {
  it("are cast in the main phase, resolve, and go to the graveyard", () => {
    const { g, s, put } = table();
    const removal = put(0, spell(destroyUpTo(3000)), "hand");
    const weak = put(1, creature(3000), "battle");
    const strong = put(1, creature(5000), "battle");
    expect(legalActions(s)).toContainEqual({ type: "cast", iid: removal });
    g.step({ type: "cast", iid: removal });
    expect(s.players[1].battle.map((c) => c.iid)).toEqual([strong]); // only one legal target: chosen automatically
    expect(s.players[1].graveyard).toContain(weak);
    expect(s.players[0].graveyard).toContain(removal);
    expect(s.players[0].mana.filter((m) => m.tapped)).toHaveLength(2);
    expect([s.phase, s.decider]).toEqual(["main", 0]);
    for (const pl of s.players) expect(cardCount(pl)).toBe(40);
  });

  it("ask the caster to pick when several targets qualify; ジャストダイバー cannot be chosen by the opponent", () => {
    const { g, s, put } = table();
    const removal = put(0, spell(destroyUpTo(9000)), "hand");
    const a = put(1, creature(3000), "battle");
    const b = put(1, creature(4000), "battle");
    const diver = put(1, creature(2000, [{ kind: "justDiver" }]), "battle");
    s.players[1].battle.find((c) => c.iid === diver)!.protectedUntilTurn = 99;
    g.step({ type: "cast", iid: removal });
    expect([s.phase, s.decider]).toEqual(["effect", 0]);
    expect(legalActions(s)).toEqual([
      { type: "pick", iid: a },
      { type: "pick", iid: b },
    ]);
    g.step({ type: "pick", iid: b });
    expect(s.players[1].battle.map((c) => c.iid)).toEqual([a, diver]);
    expect(s.phase).toBe("main");
  });

  it("S・トリガー spells are cast for free when their shield is broken", () => {
    const { g, s, put } = table();
    const atk = put(0, creature(5000), "battle");
    const st = spell(
      [
        { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: 1 },
        { op: "destroy", target: "t" },
      ],
      6,
      [{ kind: "shieldTrigger" }],
    );
    const shield = s.players[1].shields[0]!;
    s.instances[shield]!.card = st;
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: "player" });
    g.step({ type: "breakShield", index: 0 });
    expect(legalActions(s)).toEqual([{ type: "useTrigger", iid: shield }, { type: "doneTriggers" }]);
    const mana = s.players[1].mana.length;
    g.step({ type: "useTrigger", iid: shield });
    expect(s.players[0].battle).toHaveLength(0); // the attacker was destroyed by the trigger
    expect(s.players[1].graveyard).toContain(shield);
    expect(s.players[1].mana.length).toBe(mana);
    expect([s.phase, s.decider]).toEqual(["attack", 0]);
  });
});

describe("triggered abilities", () => {
  it("「出た時」 resolves on summon; optional steps ask first", () => {
    const { g, s, put } = table();
    const drawer = put(0, creature(2000, [on("enter", [{ op: "draw", n: 2 }])]), "hand");
    const hand = s.players[0].hand.length;
    g.step({ type: "summon", iid: drawer });
    expect(s.players[0].hand.length).toBe(hand - 1 + 2);

    const maybe = put(0, creature(2000, [on("enter", [{ op: "draw", n: 1, optional: true }])]), "hand");
    const h2 = s.players[0].hand.length;
    g.step({ type: "summon", iid: maybe });
    expect(legalActions(s)).toEqual([{ type: "yes" }, { type: "no" }]);
    g.step({ type: "no" });
    expect(s.players[0].hand.length).toBe(h2 - 1);
    expect(s.phase).toBe("main");
  });

  it("「破壊された時」 triggers when it loses a battle", () => {
    const { g, s, put } = table();
    const atk = put(0, creature(1000, [on("destroyed", [{ op: "manaFromDeck", n: 1 }])]), "battle");
    const def = put(1, creature(5000), "battle", { tapped: true });
    const mana = s.players[0].mana.length;
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: def });
    expect(s.players[0].graveyard).toContain(atk);
    expect(s.players[0].mana.length).toBe(mana + 1);
  });

  it("「攻撃する時」 resolves before the defender decides to block", () => {
    const { g, s, put } = table();
    const atk = put(
      0,
      creature(3000, [
        on("attack", [
          { op: "select", as: "t", from: { zone: "battle", owner: "opponent", filter: { tapped: false } }, count: 1 },
          { op: "tap", target: "t" },
        ]),
      ]),
      "battle",
    );
    const blocker = put(1, creature(8000, [{ kind: "blocker" }]), "battle");
    g.step({ type: "endMain" });
    g.step({ type: "attack", attacker: atk, target: "player" });
    // the only blocker was tapped by the attack trigger: no block step
    expect(s.players[1].battle.find((c) => c.iid === blocker)!.tapped).toBe(true);
    expect(s.phase).toBe("breakShield");
  });

  it("「ターンのはじめ」「ターンの終わり」 trigger on their owner's turn only", () => {
    const { g, s, put } = table();
    put(0, creature(1000, [on("turnEnd", [{ op: "draw", n: 1 }]), on("turnStart", [{ op: "manaFromDeck", n: 1 }])]), "battle");
    const hand = s.players[0].hand.length;
    const mana = s.players[0].mana.length;
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" }); // end of my turn: draw 1
    expect(s.players[0].hand.length).toBe(hand + 1);
    expect(s.players[0].mana.length).toBe(mana); // not at the opponent's turn start
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" }); // my next turn starts: +1 mana, then I draw
    expect(s.players[0].mana.length).toBe(mana + 1);
    expect(s.players[0].hand.length).toBe(hand + 2);
  });

  it("simultaneous triggers: the turn player's first, choosing the order of their own", () => {
    const { g, s, put } = table();
    const tag = (p: PlayerId) => on("destroyed", [{ op: "draw", n: 1 }]);
    const mine1 = put(0, creature(1000, [tag(0)]), "battle");
    const mine2 = put(0, creature(1000, [tag(0)]), "battle");
    const theirs = put(1, creature(1000, [tag(1)]), "battle");
    const wipe = put(
      0,
      spell([
        { op: "select", as: "all", from: { zone: "battle", owner: "any" }, count: "all" },
        { op: "destroy", target: "all" },
      ]),
      "hand",
    );
    g.step({ type: "cast", iid: wipe });
    // two of mine are waiting: I choose which first
    expect([s.phase, s.decider, s.prompt?.type]).toEqual(["effect", 0, "order"]);
    const ids = legalActions(s).map((a) => (a.type === "resolve" ? a.id : -1));
    g.step({ type: "resolve", id: ids[1]! });
    const abilityEvents = g.events.filter((e) => e.t === "ability");
    expect(abilityEvents.map((e) => (e.t === "ability" ? e.source : -1))).toEqual([wipe, mine2, mine1, theirs]);
    expect(s.phase).toBe("main");
  });

  it("modal effects ask which mode; discard can be random or chosen by the discarding player", () => {
    const { g, s, put } = table();
    const modal = put(0, spell({ chooseModes: 1, modes: [[{ op: "draw", n: 2 }], [{ op: "discard", player: "opponent", n: 1, random: false }]] }), "hand");
    g.step({ type: "cast", iid: modal });
    expect(legalActions(s)).toEqual([
      { type: "mode", index: 0 },
      { type: "mode", index: 1 },
    ]);
    const oppHand = [...s.players[1].hand];
    g.step({ type: "mode", index: 1 });
    expect([s.decider, s.prompt?.type]).toEqual([1, "pick"]); // the opponent chooses what to discard
    expect(observe(s, 1).prompt?.type).toBe("pick");
    g.step({ type: "pick", iid: oppHand[2]! });
    expect(s.players[1].graveyard).toContain(oppHand[2]);

    const rnd = put(0, spell([{ op: "discard", player: "opponent", n: 2, random: true }]), "hand");
    const before = s.players[1].hand.length;
    g.step({ type: "cast", iid: rnd });
    expect(s.players[1].hand.length).toBe(before - 2);
  });

  it("「このクリーチャーとバトルさせる」, temporary power and 「攻撃できない」 expire on time", () => {
    const { g, s, put } = table();
    const fighter = put(
      0,
      creature(4000, [
        on("enter", [
          { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: 1, upTo: true },
          { op: "battle", target: "t" },
        ]),
      ]),
      "hand",
    );
    const small = put(1, creature(3000), "battle");
    g.step({ type: "summon", iid: fighter });
    g.step({ type: "pick", iid: small });
    expect(s.players[1].graveyard).toContain(small);

    const pump = put(
      0,
      spell([
        { op: "select", as: "me", from: { zone: "battle", owner: "self" }, count: 1 },
        { op: "power", target: "me", plus: 3000, until: "endOfTurn" },
        { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: 1 },
        { op: "cannotAttack", target: "t", until: "nextOwnTurn", alsoBlock: true },
      ]),
      "hand",
    );
    const enemy = put(1, creature(6000, [{ kind: "blocker" }]), "battle");
    g.step({ type: "cast", iid: pump });
    expect(s.modifiers.map((m) => m.kind).sort()).toEqual(["cannotAttack", "cannotBlock", "power"]);
    g.step({ type: "endMain" });
    g.step({ type: "endAttack" }); // end of turn: +3000 ends; the opponent's creature still cannot attack
    expect(s.modifiers.map((m) => m.kind).sort()).toEqual(["cannotAttack", "cannotBlock"]);
    g.step({ type: "skipCharge" });
    g.step({ type: "endMain" });
    expect(legalActions(s).some((a) => a.type === "attack" && a.attacker === enemy)).toBe(false);
    g.step({ type: "endAttack" }); // my next turn starts: the restriction ends
    expect(s.modifiers).toEqual([]);
  });

  it("stops an endless chain of abilities as a draw", () => {
    const { g, s, put } = table();
    s.config.maxChainedAbilities = 3;
    const loop = put(
      0,
      creature(1000, [
        on("enter", [{ op: "draw", n: 1 }]),
        on("enter", [{ op: "draw", n: 1 }]),
        on("enter", [{ op: "draw", n: 1 }]),
        on("enter", [{ op: "draw", n: 1 }]),
      ]),
      "hand",
    );
    g.step({ type: "summon", iid: loop });
    while (s.phase === "effect") g.step(legalActions(s)[0]!);
    expect([s.phase, s.endReason]).toEqual(["over", "loopLimit"]);
  });
});

describe("games with effects", () => {
  const civs: Civ[] = ["火", "水"];
  const pool: SimCard[] = civs.flatMap((civ) => [
    ...Array.from({ length: 10 }, (_, i) => creature(2000 + i * 600, i % 3 === 0 ? [{ kind: "blocker" }] : [], 2 + (i % 5), [civ])),
    creature(3000, [on("enter", [{ op: "draw", n: 1 }])], 3, [civ]),
    creature(
      4000,
      [
        on("enter", [
          { op: "select", as: "t", from: { zone: "battle", owner: "opponent", filter: { maxPower: 3000 } }, count: 1, upTo: true },
          { op: "destroy", target: "t" },
        ]),
      ],
      5,
      [civ],
    ),
    creature(2000, [on("destroyed", [{ op: "manaFromDeck", n: 1 }])], 2, [civ]),
    creature(
      5000,
      [
        on("attack", [
          { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: 1 },
          { op: "tap", target: "t" },
        ]),
      ],
      5,
      [civ],
    ),
    spell(destroyUpTo(4000), 3, [{ kind: "shieldTrigger" }], [civ]),
    spell([{ op: "draw", n: 2 }], 3, [], [civ]),
    spell({ chooseModes: 1, modes: [[{ op: "manaFromDeck", n: 1 }], [{ op: "discard", player: "opponent", n: 1, random: true }]] }, 2, [], [civ]),
    spell(
      [
        { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: 1 },
        { op: "toHand", target: "t" },
      ],
      4,
      [{ kind: "shieldTrigger" }],
      [civ],
    ),
  ]);

  it("random and greedy games finish, keep every card and replay exactly", () => {
    const rng = new Rng(13);
    for (let i = 0; i < 300; i++) {
      const d: [SimCard[], SimCard[]] = [generateDeck(pool, { civs: ["火"] }, rng), generateDeck(pool, { civs: ["水"] }, rng)];
      const r = playGame({ decks: d, agents: i % 2 ? [greedyAgent(), randomAgent] : [randomAgent, randomAgent], seed: rng.int(2 ** 31), check: true });
      if (i % 25 === 0) expect(replay(r)).toEqual(r.events);
    }
  });

  it("the greedy agent beats the random agent, casts spells and the record shows effects", () => {
    const rng = new Rng(21);
    const recs = Array.from({ length: 200 }, (_, i) => {
      const [a, b] = [generateDeck(pool, { civs: ["火"] }, rng), generateDeck(pool, { civs: ["水"] }, rng)];
      return playGame({ decks: i % 2 ? [b, a] : [a, b], agents: [greedyAgent(), randomAgent], seed: rng.int(2 ** 31) });
    });
    expect(summarize(recs).wins[0] / recs.length).toBeGreaterThan(0.75);
    const text = recs.slice(0, 40).map(recordToText).join("\n");
    expect(text).toMatch(/呪文 《呪文\d+》.*を唱える/);
    expect(text).toMatch(/の能力（[AB]）/);
    expect(text).toMatch(/S・トリガー、コストなし/);
  });
});
