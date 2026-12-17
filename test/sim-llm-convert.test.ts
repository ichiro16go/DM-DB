import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ability } from "../src/sim/abilities.js";
import { fromCardItem, UnsupportedCardError } from "../src/sim/cards.js";
import { judge, missingTags } from "../src/sim/llm/convert.js";
import { toOutputShape } from "../src/sim/llm/prompt.js";
import { ConversionError, expressible } from "../src/sim/llm/schema.js";
import { convertedEffects, effectsArg, readConversions, textHash, usable, writeConversions, type StoredConversion } from "../src/sim/llm/store.js";

const meta = { model: "claude-haiku-5-5", prompt: "test" };
const destroyOpp: Ability[] = [
  {
    kind: "spell",
    effect: [
      { op: "select", as: "t", from: { zone: "battle", owner: "opponent" }, count: 1, chooser: "self" },
      { op: "destroy", target: "t" },
    ],
  },
];
const LINES = ["相手のクリーチャーを1体選び、破壊する。どこかで見たことのない文。"];
const spellCard = { id: 900001, name: "テスト呪文", type: "呪文", lines: LINES, isSpell: true, hash: textHash(true, LINES) };
const answer = (abilities: Ability[], unsupported: string[] = []) => ({ text: JSON.stringify(toOutputShape(abilities, unsupported)), stop: "end_turn" });

describe("Phase 3b: judging an answer", () => {
  it("a complete, consistent conversion is full and usable", () => {
    const r = judge(spellCard, answer(destroyOpp), meta, new Set(["removal_destroy"]));
    expect(r.status).toBe("full");
    expect(r.problems).toEqual([]);
    expect(usable(r, "verified")).toBe(true);
    expect(usable(r, "grammar")).toBe(false);
  });

  it("an effect the DB tags do not support is a problem", () => {
    const r = judge(spellCard, answer(destroyOpp), meta, new Set());
    expect(r.problems).toEqual(["DBの効果タグ removal_destroy がない"]);
    expect(usable(r, "verified")).toBe(false);
  });

  it("only operations on the opponent's creatures need a tag", () => {
    const own: Ability[] = [
      {
        kind: "spell",
        effect: [
          { op: "select", as: "t", from: { zone: "battle", owner: "self" }, count: 1, chooser: "self" },
          { op: "destroy", target: "t" },
          { op: "discard", player: "self", n: 1, random: false },
        ],
      },
    ];
    expect(missingTags(own, new Set())).toEqual([]);
  });

  it("lines left unsupported make a partial conversion, used only in partial mode", () => {
    const r = judge(spellCard, answer(destroyOpp, ["どこかで見たことのない文。"]), meta, new Set(["removal_destroy"]));
    expect(r.status).toBe("partial");
    expect(usable(r, "verified")).toBe(false);
    expect(usable(r, "partial")).toBe(true);
    const none = judge(spellCard, answer([], LINES), meta);
    expect(none.status).toBe("none");
    expect(usable(none, "partial")).toBe(false);
  });

  it("an unreadable or cut-off answer is invalid", () => {
    expect(judge(spellCard, { text: "わかりません", stop: "end_turn" }, meta).status).toBe("invalid");
    expect(judge(spellCard, { text: "{", stop: "max_tokens" }, meta).problems).toEqual(["stop: max_tokens"]);
    // a variable used before it is selected
    const bad = judge(spellCard, answer([{ kind: "spell", effect: [{ op: "destroy", target: "x" }] }]), meta, new Set(["removal_destroy"]));
    expect(bad.problems.length).toBeGreaterThan(0);
  });
});

describe("Phase 3b: what the conversion shape can express", () => {
  it("refuses abilities the simulator has but the shape cannot hold", () => {
    expect(expressible(destroyOpp)).toBe(true);
    const look: Ability[] = [{ kind: "spell", effect: [{ op: "lookTop", as: "t", n: 3, count: 1, to: "hand", rest: "deckBottom" }] }];
    expect(expressible(look)).toBe(false);
    expect(() => toOutputShape(look)).toThrow(ConversionError);
    // a field the shape would drop (shown hand) makes it inexpressible rather than silently lost
    const reveal: Ability[] = [
      {
        kind: "spell",
        effect: [
          { op: "select", as: "t", from: { zone: "hand", owner: "opponent" }, count: 1, reveal: true },
          { op: "toGraveyard", target: "t" },
        ],
      },
    ];
    expect(expressible(reveal)).toBe(false);
    expect(expressible([{ kind: "triggered", when: "oppEnter", optional: false, effect: [{ op: "draw", n: 1 }] }])).toBe(false);
  });
});

describe("Phase 3b: stored conversions in the simulator", () => {
  const dir = mkdtempSync(join(tmpdir(), "conv-"));
  const path = join(dir, "conversions.jsonl");
  const entry: StoredConversion = { ...judge(spellCard, answer(destroyOpp), meta, new Set(["removal_destroy"])) };
  writeConversions(new Map([[entry.id, entry]]), path);
  const item = { id: spellCard.id, name: spellCard.name, civs: ["闇"], minCost: 3, faces: [{ type: "呪文", power: null, abilities: LINES }] };

  it("round-trips through the file", () => {
    expect(readConversions(path).get(entry.id)).toEqual(entry);
  });

  it("a card the grammar cannot read is played with its conversion", () => {
    expect(() => fromCardItem(item)).toThrow(UnsupportedCardError);
    const c = fromCardItem(item, { converted: convertedEffects("verified", path) });
    expect(c.abilities).toEqual(destroyOpp);
    expect(c.effects).toBe("llm");
    expect(convertedEffects("grammar", path)).toBeUndefined();
  });

  it("a conversion of different text is not used", () => {
    const changed = { ...item, faces: [{ ...item.faces[0]!, abilities: [...LINES, "S・トリガー"] }] };
    expect(() => fromCardItem(changed, { converted: convertedEffects("verified", path) })).toThrow(UnsupportedCardError);
    expect(textHash(true, LINES)).not.toBe(textHash(false, LINES));
  });

  it("reads --effects", () => {
    expect(effectsArg([])).toBe("grammar");
    expect(effectsArg(["--effects=partial"])).toBe("partial");
    expect(effectsArg(["--effects", "verified"])).toBe("verified");
    expect(() => effectsArg(["--effects=all"])).toThrow();
  });

  afterAll(() => rmSync(dir, { recursive: true }));
});
