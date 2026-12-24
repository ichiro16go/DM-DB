import { describe, expect, it } from "vitest";
import { legalActions, manaChoice, planPayment, validPayment, type Action } from "../src/sim/actions.js";
import type { Civ, SimCard } from "../src/sim/cards.js";
import { Game } from "../src/sim/engine.js";

const card = (id: string, civs: Civ[], cost = 2): SimCard => ({ id, name: `V${id}`, civs, cost, power: 2000, type: "creature", abilities: [] });

/** Main phase with `hand` as the only hand card and `mana` as the untapped mana. */
function setup(hand: SimCard, mana: SimCard[]) {
  const deck = (cards: SimCard[]) => [...cards, ...Array.from({ length: 20 - cards.length }, (_, i) => card(`f${i}`, ["光"]))];
  const g = new Game({ decks: [deck([hand, ...mana]), deck([])], seed: 1, first: 0, config: { deckSize: 20, shields: 2, initialHand: 3 } });
  const s = g.state;
  const p = s.players[0];
  const used = new Set<number>();
  const take = (c: SimCard) => {
    const iid = s.instances.find((x) => x.owner === 0 && x.card.id === c.id && !used.has(x.iid))!.iid;
    used.add(iid);
    return iid;
  };
  const handIid = take(hand);
  const manaIids = mana.map(take);
  const rest = [...p.deck, ...p.hand, ...p.shields].filter((x) => !used.has(x));
  p.hand = [handIid];
  p.mana = manaIids.map((iid) => ({ iid, tapped: false }));
  p.shields = rest.slice(0, 2);
  p.deck = rest.slice(2);
  s.phase = "main";
  const action = legalActions(s).find((a) => a.type === "summon") as Extract<Action, { type: "summon" }>;
  return { g, s, action, manaIids };
}

describe("manaChoice", () => {
  it("offers a choice and the engine taps exactly the chosen mana", () => {
    const { g, s, action, manaIids } = setup(card("h", ["火"]), [card("a", ["火"]), card("b", ["水"]), card("c", ["闇"])]);
    const choice = manaChoice(s, action)!;
    expect(choice.candidates).toEqual(manaIids);
    const other = [manaIids[0]!, manaIids.slice(1).find((x) => !choice.suggested.includes(x))!];
    g.step({ ...action, mana: other });
    expect(s.players[0].mana.filter((m) => m.tapped).map((m) => m.iid).sort()).toEqual(other.sort());
  });

  it("skips when all untapped mana is needed", () => {
    const { s, action } = setup(card("h", ["火"]), [card("a", ["火"]), card("b", ["水"])]);
    expect(manaChoice(s, action)).toBeNull();
  });

  it("skips when the required civilizations leave one payment", () => {
    const { s, action } = setup(card("h", ["火", "水"]), [card("a", ["火"]), card("b", ["水"]), card("c", ["闇"])]);
    expect(manaChoice(s, action)).toBeNull();
  });

  it("skips when the alternatives are copies of the same card", () => {
    const a = card("a", ["火"]);
    const { s, action } = setup(card("h", ["火"]), [a, a, a]);
    expect(manaChoice(s, action)).toBeNull();
  });

  it("ignores tapped mana and free plays", () => {
    const { s, action } = setup(card("h", ["火"]), [card("a", ["火"]), card("b", ["水"]), card("c", ["闇"])]);
    s.players[0].mana[2]!.tapped = true;
    expect(manaChoice(s, action)).toBeNull();
    const free = setup(card("h", ["火"], 0), [card("a", ["火"]), card("b", ["水"])]);
    expect(manaChoice(free.s, { type: "summon", iid: free.s.players[0].hand[0]! })).toBeNull();
  });

  it("agrees with trying every payment", () => {
    const pool = [card("a", ["火"]), card("b", ["水"]), card("c", ["火", "水"]), card("d", ["闇"]), card("e", [])];
    const costs: [Civ[], number][] = [[["火"], 1], [["火"], 2], [["火", "水"], 2], [["火", "水"], 3], [["火", "水", "闇"], 2], [[], 2]];
    // every multiset of 4 mana cards
    for (let n = 0; n < 5 ** 4; n++) {
      const idx = [0, 1, 2, 3].map((k) => Math.floor(n / 5 ** k) % 5);
      if (idx.some((x, i) => i > 0 && x < idx[i - 1]!)) continue;
      for (const [civs, cost] of costs) {
        const { s, manaIids } = setup(card("h", civs, cost), idx.map((x) => pool[x]!));
        const slots = s.players[0].mana;
        const distinct = new Set<string>();
        for (let m = 0; m < 16; m++) {
          const sel = manaIids.filter((_, i) => m & (1 << i));
          if (validPayment(s, slots, { civs, cost }, sel)) distinct.add(sel.map((x) => s.instances[x]!.card.id).sort().join());
        }
        const got = manaChoice(s, { type: "summon", iid: s.players[0].hand[0]! });
        expect(got !== null, `${idx} ${civs} ${cost}`).toBe(distinct.size > 1);
        expect(planPayment(s, slots, { civs, cost }) !== null).toBe(distinct.size > 0);
      }
    }
  });
});
