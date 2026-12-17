import { describe, expect, it } from "vitest";
import type { Action } from "../src/sim/actions.js";
import { greedyAgent } from "../src/sim/agents/greedy.js";
import type { SimCard } from "../src/sim/cards.js";
import { PLAN_AKAKURO_JAOUMON, PLAN_LEASE_BIKE, hasOpponentCheatMeta } from "../src/sim/plan.js";
import { Rng } from "../src/sim/rng.js";
import type { PlayerView } from "../src/sim/view.js";

const mkCard = (overrides: Partial<SimCard> & { name: string }): SimCard => ({
  id: overrides.name,
  civs: ["火"],
  cost: 3,
  power: 3000,
  type: "creature",
  abilities: [],
  ...overrides,
});

function baseView(overrides: Partial<PlayerView> = {}): PlayerView {
  return {
    me: 0,
    turn: 1,
    myTurn: true,
    phase: "charge",
    attack: null,
    triggers: [],
    prompt: null,
    hand: [],
    self: { battle: [], mana: [], graveyard: [], handCount: 0, deckCount: 30, shieldCount: 5 },
    opponent: { battle: [], mana: [], graveyard: [], handCount: 5, deckCount: 30, shieldCount: 5 },
    chargesLeft: 1,
    ...overrides,
  };
}

describe("DeckPlan strategic guidance", () => {
  it("avoids charging 百鬼の邪王門 when other cards are available", () => {
    const jaoumon = mkCard({
      name: "百鬼の邪王門",
      type: "spell",
      cost: 6,
      civs: ["闇", "火"],
      abilities: [{ kind: "oniEndCast", requiredManaCivs: ["闇", "火"] }],
    });
    const other = mkCard({ name: "「大蛇」の鬼 ジャドク丸", cost: 4, civs: ["闇", "火"] });
    const view = baseView({
      phase: "charge",
      hand: [
        { iid: 1, card: jaoumon },
        { iid: 2, card: other },
      ],
    });
    const legal: Action[] = [{ type: "charge", iid: 1 }, { type: "charge", iid: 2 }, { type: "skipCharge" }];

    // Baseline greedy charges highest cost (6-cost 百鬼の邪王門)
    const basePick = greedyAgent().choose(view, legal, new Rng(1));
    expect(basePick).toEqual({ type: "charge", iid: 1 });

    // DeckPlan keeps 百鬼の邪王門 and charges ジャドク丸 instead
    const planPick = greedyAgent({ plan: PLAN_AKAKURO_JAOUMON }).choose(view, legal, new Rng(1));
    expect(planPick).toEqual({ type: "charge", iid: 2 });
  });

  it("holds キユリのASMラジオ when opponent has cheat-hate meta on board", () => {
    const asmRadio = mkCard({
      name: "キユリのASMラジオ",
      type: "spell",
      cost: 3,
      civs: ["水", "自然"],
      abilities: [{ kind: "spell", effect: [{ op: "lookTop", as: "t", n: 5, count: 2, to: "battle", rest: "deckBottom" }] }],
    });
    const caddy = mkCard({
      name: "キャディ・ビートル",
      cost: 2,
      civs: ["自然"],
      abilities: [{ kind: "enterReplace", turn: "oppTurn", costOverMana: true, to: "mana" }],
    });
    const view = baseView({
      turn: 3,
      phase: "main",
      hand: [{ iid: 10, card: asmRadio }],
      opponent: {
        battle: [{ iid: 20, card: caddy, tapped: false, sick: false, protected: false }],
        mana: [],
        graveyard: [],
        handCount: 4,
        deckCount: 28,
        shieldCount: 5,
      },
    });
    expect(hasOpponentCheatMeta(view)).toBe(true);

    const legal: Action[] = [{ type: "cast", iid: 10 }, { type: "endMain" }];
    // Baseline casts immediately into meta
    expect(greedyAgent().choose(view, legal, new Rng(1))).toEqual({ type: "cast", iid: 10 });
    // Plan holds ASMラジオ when mana < 3 under costOverMana meta
    expect(greedyAgent({ plan: PLAN_LEASE_BIKE }).choose(view, legal, new Rng(1))).toEqual({ type: "endMain" });

    // At 3+ mana, costOverMana meta (キャディ・ビートル) does NOT block cost <= 3 deploys from ASMラジオ
    const manaCard = mkCard({ name: "M", civs: ["自然"], cost: 2 });
    const viewAt3Mana = {
      ...view,
      self: {
        ...view.self,
        mana: [
          { iid: 101, card: manaCard, tapped: false },
          { iid: 102, card: manaCard, tapped: false },
          { iid: 103, card: manaCard, tapped: false },
        ],
      },
    };
    expect(hasOpponentCheatMeta(viewAt3Mana)).toBe(false);
    expect(greedyAgent({ plan: PLAN_LEASE_BIKE }).choose(viewAt3Mana, legal, new Rng(1))).toEqual({ type: "cast", iid: 10 });
  });

  it("holds non-lethal shield attacks vs counter/鬼エンド opponent until lock or lethal", () => {
    const attacker = mkCard({ name: "PP-「P」", cost: 3, power: 4000, civs: ["自然"] });
    const jaoumon = mkCard({
      name: "百鬼の邪王門",
      type: "spell",
      cost: 6,
      civs: ["闇", "火"],
      abilities: [{ kind: "oniEndCast", requiredManaCivs: ["闇", "火"] }],
    });
    const view = baseView({
      turn: 4,
      phase: "attack",
      self: {
        battle: [{ iid: 50, card: attacker, tapped: false, sick: false, protected: false }],
        mana: [],
        graveyard: [],
        handCount: 3,
        deckCount: 25,
        shieldCount: 5,
      },
      opponent: {
        battle: [],
        mana: [{ iid: 60, card: jaoumon, tapped: false }],
        graveyard: [],
        handCount: 4,
        deckCount: 25,
        shieldCount: 3,
      },
    });
    const legal: Action[] = [{ type: "attack", attacker: 50, target: "player" }, { type: "endAttack" }];
    // Baseline chips shields freely
    expect(greedyAgent().choose(view, legal, new Rng(1))).toEqual({ type: "attack", attacker: 50, target: "player" });
    // Plan holds non-lethal chip against 鬼エンド opponent without active lock
    expect(greedyAgent({ plan: PLAN_LEASE_BIKE }).choose(view, legal, new Rng(1))).toEqual({ type: "endAttack" });
  });

  it("holds ゲドウ大権現 in hand on early turns when opponent has not shown cheat threats", () => {
    const gedou = mkCard({
      name: "「涅槃」の鬼 ゲドウ大権現",
      cost: 4,
      civs: ["闇", "火"],
      abilities: [
        { kind: "sBack", civs: ["闇", "火"] },
        { kind: "triggered", when: "oppEnter", optional: false, nonSummonOnly: true, oppTurnOnly: true, effect: [] },
      ],
    });
    const view = baseView({
      turn: 2,
      phase: "main",
      hand: [{ iid: 30, card: gedou }],
      self: { battle: [], mana: [], graveyard: [], handCount: 1, deckCount: 30, shieldCount: 5 },
      opponent: { battle: [], mana: [], graveyard: [], handCount: 5, deckCount: 30, shieldCount: 5 },
    });
    const legal: Action[] = [{ type: "summon", iid: 30 }, { type: "endMain" }];

    expect(greedyAgent().choose(view, legal, new Rng(1))).toEqual({ type: "summon", iid: 30 });
    expect(greedyAgent({ plan: PLAN_AKAKURO_JAOUMON }).choose(view, legal, new Rng(1))).toEqual({ type: "endMain" });
  });
});
