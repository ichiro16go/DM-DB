import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { parseCardText } from "../src/sim/effects/grammar.js";
import { buildReport } from "../src/sim/llm/pilot.js";
import { cardPrompt, systemPrompt, toOutputShape } from "../src/sim/llm/prompt.js";
import { checkAbilities, ConversionSchema, expressible, sameAbilities, toAbilities } from "../src/sim/llm/schema.js";
import { DEFAULT_DB_PATH } from "../src/lib/raw.js";
import { openDb, SearchEngine } from "../src/search/engine.js";
import type { Ability } from "../src/sim/abilities.js";

/** grammar abilities → the shape the model must return → schema check → back: must be unchanged. */
const roundTrip = (abilities: Ability[]) => toAbilities(ConversionSchema.parse(toOutputShape(abilities)));

describe("Phase 3b schema (no API calls)", () => {
  it("round-trips representative cards exactly", () => {
    const texts: [string[], boolean][] = [
      [["S・トリガー", "相手のクリーチャーを１体選び、持ち主のマナゾーンに置く。"], true],
      [["このクリーチャーが出た時、相手のクリーチャーを１体選んでもよい。その選んだクリーチャーとこのクリーチャーをバトルさせる。", "W・ブレイカー"], false],
      [["このクリーチャーが出た時、次のうちいずれか１つを選ぶ。", "▶カードを１枚引く。", "▶相手のパワー3000以下のクリーチャーを１体選び、破壊する。"], false],
      [["スーパー・S・トリガー", "自分の山札の上から１枚目をマナゾーンに置く。", "xB パワー5000以下のクリーチャーをすべて、持ち主のマナゾーンに置く。"], true],
      [["{GS} G・ストライク", "EXライフ", "パワーアタッカー+2000", "このクリーチャーは、相手プレイヤーを攻撃できない。"], false],
    ];
    for (const [lines, spell] of texts) {
      const g = parseCardText(lines, spell);
      expect(g.unsupported).toEqual([]);
      expect(sameAbilities(roundTrip(g.abilities), g.abilities)).toBe(true);
      expect(checkAbilities(g.abilities, spell)).toEqual([]);
    }
  });

  it("treats renamed variables and a redundant 「クリーチャー」 filter as equal, and reports broken references", () => {
    const a: Ability[] = [
      {
        kind: "spell",
        effect: [
          { op: "select", as: "x", from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1 },
          { op: "destroy", target: "x" },
        ],
      },
    ];
    const b: Ability[] = [
      {
        kind: "spell",
        effect: [
          { op: "select", as: "target", from: { zone: "battle", owner: "opponent" }, count: 1 },
          { op: "destroy", target: "target" },
        ],
      },
    ];
    expect(sameAbilities(a, b)).toBe(true);
    expect(sameAbilities(a, [{ kind: "spell", effect: [{ op: "draw", n: 1 }] }])).toBe(false);
    expect(checkAbilities([{ kind: "spell", effect: [{ op: "destroy", target: "nope" }] }], true)).toEqual(["spell: 「nope」が選ばれる前に使われている"]);
    expect(checkAbilities([{ kind: "blocker" }], true)).toContain("呪文なのに呪文の効果がない");
  });

  it("builds a valid output schema and prompts", () => {
    expect(() => zodOutputFormat(ConversionSchema)).not.toThrow();
    const sys = systemPrompt([{ name: "例", type: "呪文", lines: ["カードを１枚引く。"], abilities: [{ kind: "spell", effect: [{ op: "draw", n: 1 }] }] }]);
    expect(sys).toMatch(/最重要のルール/);
    expect(sys).toMatch(/"op":"draw"/);
    expect(sys).toMatch(/"n":1/);
    expect(cardPrompt({ name: "X", type: "呪文", lines: ["a", "b"] })).toMatch(/1\. a\n2\. b/);
  });

  it("reports accuracy per model from results", () => {
    const g: Ability[] = [{ kind: "spell", effect: [{ op: "draw", n: 2 }] }];
    const card = { id: 1, name: "C", type: "呪文", lines: ["カードを2枚引く。"], readable: true };
    const out = toOutputShape(g) as never;
    const r = buildReport(
      {
        "claude-haiku-5-5": [
          {
            model: "m",
            card,
            ok: true,
            output: out,
            abilities: g,
            problems: [],
            agrees: true,
            usage: { input: 100, output: 200, cacheRead: 5000, cacheWrite: 0 },
            ms: 1,
          },
        ],
        "claude-sonnet-5-5": [{ model: "m", card, ok: false, error: "x", ms: 1 }],
      },
      [{ id: 1, name: "C", lines: card.lines, grammar: g }],
    );
    expect(r.text).toMatch(/文法と一致.*100\.0%（1\/1）.*0\.0%（0\/1）/);
  });

  // the simulator's DSL has grown past the conversion shape (lookTop, mekraid …): those cards are skipped
  it.skipIf(!existsSync(DEFAULT_DB_PATH))("round-trips every card the grammar reads in the full DB (within the conversion shape)", () => {
    const engine = new SearchEngine(openDb(DEFAULT_DB_PATH));
    let n = 0;
    const bad: string[] = [];
    for (const q of ["is:creature f:original", "is:spell f:original"])
      for (let page = 1; ; page++) {
        const r = engine.search(q, { pageSize: 500, page });
        for (const c of r.items) {
          const f = c.faces[0];
          if (!f || c.faces.length !== 1) continue;
          const spell = f.type === "呪文";
          const g = parseCardText(f.abilities, spell);
          if (g.unsupported.length || !expressible(g.abilities)) continue;
          n++;
          if (!sameAbilities(roundTrip(g.abilities), g.abilities)) bad.push(c.name);
        }
        if (page * 500 >= r.total) break;
      }
    expect(bad).toEqual([]);
    expect(n).toBeGreaterThan(1000);
  });
});

describe("extractJson", () => {
  it("takes the last complete object when the model corrects itself", async () => {
    const { extractJson } = await import("../src/sim/llm/pilot.js");
    const t = '{"abilities":[],"unsupported":["a}"]}\n\nWait, corrected:\n\n```json\n{"abilities":[{"kind":"shieldTrigger"}],"unsupported":["x \\" {"]}\n```';
    expect(JSON.parse(extractJson(t))).toEqual({ abilities: [{ kind: "shieldTrigger" }], unsupported: ['x " {'] });
  });
});
