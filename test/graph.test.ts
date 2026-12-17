import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Database as DB } from "better-sqlite3";
import { buildFixtureDb } from "./helpers/fixture-db.js";
import { findNameRefs, findRaceRefs, findThemeRoles, isOwnKeywordRef, raceTokens, tokensOfRaces } from "../src/graph/extract.js";
import { buildGraph, GRAPH_SCHEMA } from "../src/graph/build.js";
import { SynergyGraph } from "../src/graph/query.js";
import { learnFromGames, usedCards } from "../src/graph/learn.js";
import { analyzeDeck, ownLists } from "../src/graph/deck.js";
import type { Deck } from "../src/decks/model.js";
import { parseDecklistFile } from "../src/meta/decklist.js";
import type { GameRecord } from "../src/sim/runner.js";
import type { SimCard } from "../src/sim/cards.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/tools.js";

const tmp = () => mkdtempSync(join(tmpdir(), "dmgraph-"));

describe("extract", () => {
  const tokens = raceTokens(["アーマード・ドラゴン", "ガイアール・コマンド・ドラゴン", "リキッド・ピープル", "ジョーカーズ", "ガーディアン"]);

  it("splits races into tokens (min 3 chars)", () => {
    expect([...tokens.get("ドラゴン")!].sort()).toEqual(["アーマード・ドラゴン", "ガイアール・コマンド・ドラゴン"]);
    expect(tokens.has("コマンド")).toBe(true);
    expect(tokens.has("リキッド・ピープル")).toBe(true);
    expect(tokensOfRaces(["アーマード・ドラゴン"], tokens).sort()).toEqual(["アーマード", "アーマード・ドラゴン", "ドラゴン"]);
  });

  it("finds own-side race references, longest match first", () => {
    const keys = (l: string) => findRaceRefs(l, tokens).map((r) => r.key);
    expect(keys("NEO進化：ドラゴン・クリーチャー1体の上に置いてもよい。")).toEqual(["ドラゴン"]);
    expect(keys("自分のアーマード・ドラゴンすべてのパワーを+2000する。")).toEqual(["アーマード・ドラゴン"]);
    expect(keys("自分のリキッド・ピープルはブロックされない。")).toEqual(["リキッド・ピープル"]);
  });

  it("ignores opponent-only mentions and words inside card names", () => {
    const keys = (l: string) => findRaceRefs(l, tokens).map((r) => r.key);
    expect(keys("相手のドラゴンを1体破壊する。")).toEqual([]);
    expect(keys("相手のクリーチャーを1体破壊する。その後、自分のドラゴンを1体出す。")).toEqual(["ドラゴン"]);
    expect(keys("自分の山札から《ボルメテウス・ホワイト・ドラゴン》を1枚手札に加える。")).toEqual([]);
    // a longer katakana word is not a race mention
    expect(keys("ドラゴンボーンを1枚引く")).toEqual([]);
  });

  it("tells own keyword references from hate", () => {
    expect(isOwnKeywordRef("自分のブロッカーを持つクリーチャーのパワーを+2000する。", "ブロッカー")).toBe(true);
    expect(isOwnKeywordRef("相手のブロッカーを持つクリーチャーをすべて破壊する。", "ブロッカー")).toBe(false);
    expect(isOwnKeywordRef("自分のシールドを1つ手札に加える。その「S・トリガー」は使えない。", "S・トリガー")).toBe(false);
    expect(isOwnKeywordRef("このクリーチャーがバトルゾーンにある間、誰も光のカードの「S・トリガー」を使えない。", "S・トリガー")).toBe(false);
  });

  it("finds card names, exact and partial", () => {
    expect(findNameRefs("自分の山札から《ボルシャック・ドラゴン》を1枚手札に加える。")).toMatchObject([{ name: "ボルシャック・ドラゴン", partial: false }]);
    expect(findNameRefs("自分の、名前に《ボルメテウス》とあるカードのコストを1少なくする。")).toMatchObject([{ name: "ボルメテウス", partial: true }]);
    expect(findNameRefs("自分の、名前に《ボルメテウス》とあるカードのコストを1少なくする。")[0]!.kind).toBeUndefined();
    expect(findNameRefs("名前に《ヘブンズ》とある呪文を1枚、コストを支払わずに唱えてもよい。")[0]!.kind).toBe("spell");
    expect(findNameRefs("名前に《ボルシャック》とある進化ではないドラゴンを1体出してもよい。")[0]!.kind).toBe("creature");
  });

  it("finds theme roles", () => {
    const roles = (l: string[]) =>
      findThemeRoles(l)
        .map((r) => `${r.theme}:${r.role}`)
        .sort();
    expect(roles(["このクリーチャーが出た時、自分の山札の上から4枚を墓地に置く。"])).toEqual(["graveyard:enabler"]);
    expect(roles(["自分の墓地からクリーチャーを1体、バトルゾーンに出してもよい。"])).toEqual(["graveyard:payoff"]);
    expect(roles(["自分が呪文を唱えた時、カードを1枚引いてもよい。"])).toEqual(["hand:enabler", "spells:payoff"]);
    expect(roles(["自分の手札が13枚以上あれば、…"])).toEqual(["hand:payoff"]);
  });
});

describe("build from the fixture DB", () => {
  let db: DB;
  let path: string;
  let g: SynergyGraph;
  const id = (name: string) => (db.prepare("SELECT id FROM cards WHERE name = ?").get(name) as { id: number }).id;

  beforeAll(() => {
    db = buildFixtureDb().db;
    path = join(tmp(), "graph.sqlite");
    const list = parseDecklistFile(
      "t.txt",
      [
        "# format: original",
        "# archetype: テスト",
        "# status: complete",
        "4 ボルメテウス・サファイア・ドラゴン",
        "4 熱血の親衛隊クラップ",
        "4 西虎の炎 ボルメテウス・イエロー",
      ].join("\n"),
    );
    const report = buildGraph(db, path, { decklists: [list, list] });
    expect(report.decklists.used).toBe(2);
    g = SynergyGraph.open(path);
  });
  afterAll(() => db?.close());

  it("links partial name references to every matching card", () => {
    const yellow = id("西虎の炎 ボルメテウス・イエロー / ボルメテウス・スパーク");
    const targets = g
      .profile(yellow)
      .filter((e) => e.type === "names")
      .map((e) => e.target);
    expect(targets).toContain("《ボルメテウス・サファイア・ドラゴン》");
    expect(targets).toContain("《ボルメテウス・ホワイト・ドラゴン・ネクサス》");
  });

  it("links race references to cards of that race", () => {
    const neo = id("切札連結 「修羅」「黄金」「覇」");
    expect(g.profile(neo).some((e) => e.type === "refs_race" && e.target === "種族〈ドラゴン〉")).toBe(true);
    const sapphire = id("ボルメテウス・サファイア・ドラゴン");
    expect(g.profile(sapphire).some((e) => e.type === "has_race" && e.target === "種族〈ドラゴン〉")).toBe(true);
  });

  it("adds co-occurrence and archetype edges from deck lists", () => {
    const clap = id("熱血の親衛隊クラップ");
    const p = g.profile(clap);
    expect(p.find((e) => e.type === "cooccur")?.evidence).toBe("2リストで同時採用");
    expect(p.some((e) => e.type === "in_arch" && e.target.includes("テスト"))).toBe(true);
  });

  it("suggests named cards first, with reasons", () => {
    const yellow = id("西虎の炎 ボルメテウス・イエロー / ボルメテウス・スパーク");
    const out = g.suggest(new Map([[yellow, 1]]), { limit: 5 });
    expect(out[0]!.name).toMatch(/ボルメテウス/);
    expect(out[0]!.reasons.length).toBeGreaterThan(0);
  });

  it("serves graph_synergy and graph_profile over MCP", async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createMcpServer(db, { graph: g }).connect(serverT);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientT);
    const text = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["graph_synergy", "graph_profile"]));
    const r = text(await client.callTool({ name: "graph_synergy", arguments: { cards: ["西虎の炎 ボルメテウス・イエロー"], limit: 3 } }));
    expect(r).toMatch(/^起点: 《西虎の炎/);
    expect(r).toContain("名指し");
    const p = text(await client.callTool({ name: "graph_profile", arguments: { name: "熱血の親衛隊クラップ" } }));
    expect(p).toContain("同時採用");
    await client.close();
  });

  it("keeps learned statistics across rebuilds", () => {
    const raw = new Database(path);
    raw.prepare("INSERT INTO learned_card (card_id, games, wins) VALUES (1, 5, 3)").run();
    raw.close();
    buildGraph(db, path, {});
    const again = new Database(path, { readonly: true });
    expect(again.prepare("SELECT games FROM learned_card WHERE card_id = 1").get()).toEqual({ games: 5 });
    again.close();
  });
});

/** Small hand-made graph for the walk and the filters. */
function toyGraph(learned?: (db: DB) => void): SynergyGraph {
  const db = new Database(":memory:");
  db.exec(GRAPH_SCHEMA);
  const card = (id: number, name: string, civs: string[], extra: object = {}) =>
    db
      .prepare("INSERT INTO nodes (id, kind, label, card_id, attrs) VALUES (?, 'card', ?, ?, ?)")
      .run(
        `card:${id}`,
        name,
        id,
        JSON.stringify({ civs, zone: "main", legal: { original: true, advance: true }, regulation: "none", deckLimit: 4, ...extra }),
      );
  card(1, "竜の王", ["火"]);
  card(2, "火の竜", ["火"]);
  card(3, "水の竜", ["水"]);
  card(4, "無関係", ["火"]);
  card(5, "プレ殿の竜", ["火"], { regulation: "premium", deckLimit: 0 });
  card(6, "相棒", ["火"]);
  db.prepare("INSERT INTO nodes (id, kind, label) VALUES ('race:ドラゴン', 'race', 'ドラゴン')").run();
  const edge = (s: string, d: string, t: string, w: number, ev: string | null = null) =>
    db.prepare("INSERT INTO edges (src, dst, type, weight, evidence) VALUES (?, ?, ?, ?, ?)").run(s, d, t, w, ev);
  edge("card:1", "race:ドラゴン", "refs_race", 2, "自分のドラゴンのパワーを+3000");
  for (const i of [2, 3, 5]) edge(`card:${i}`, "race:ドラゴン", "has_race", 1);
  edge("card:4", "card:6", "cooccur", 1);
  learned?.(db);
  return SynergyGraph.fromDb(db, { learnedMinGames: 10 });
}

describe("SynergyGraph", () => {
  it("walks through concept nodes and explains the path", () => {
    const g = toyGraph();
    const out = g.suggest(new Map([[1, 1]]));
    expect(out.map((s) => s.name)).toEqual(["火の竜", "水の竜"]); // 無関係/相棒 unreachable, プレ殿 filtered
    expect(out[0]!.reasons[0]).toBe("《竜の王》が種族〈ドラゴン〉を参照「自分のドラゴンのパワーを+3000」 → 《火の竜》は種族〈ドラゴン〉を持つ");
  });

  it("filters by civilization and pool", () => {
    const g = toyGraph();
    expect(g.suggest(new Map([[1, 1]]), { civs: ["火"] }).map((s) => s.name)).toEqual(["火の竜"]);
    expect(g.suggest(new Map([[1, 1]]), { only: new Set([3]) }).map((s) => s.name)).toEqual(["水の竜"]);
  });

  it("turns winning pairs from simulations into learned edges", () => {
    const g = toyGraph((db) => {
      db.prepare("INSERT INTO learned_card VALUES (1, 100, 50), (4, 100, 50)").run();
      db.prepare("INSERT INTO learned_pair VALUES (1, 4, 40, 34)").run(); // 85% together vs 50% expected
    });
    expect(g.learned.pairs).toBe(1);
    const out = g.suggest(new Map([[1, 1]]));
    expect(out.map((s) => s.name)).toContain("無関係");
    const r = out.find((s) => s.name === "無関係")!.reasons[0]!;
    expect(r).toContain("シミュレーションで好相性");
  });

  it("finds cards by loose name", () => {
    const g = toyGraph();
    expect(g.findCards("火の竜")[0]!.cardId).toBe(2);
    expect(g.findCards("竜の")[0]!.cardId).toBe(1);
  });
});

describe("learn", () => {
  const sc = (id: string): SimCard => ({ id, name: id, civs: [], cost: 1, power: 1000, type: "creature", abilities: [] });
  const record = (winner: 0 | 1 | null): GameRecord =>
    ({
      version: 1,
      decks: [
        [sc("10"), sc("11"), sc("12")],
        [sc("20"), sc("x"), sc("21")],
      ],
      winner,
      events: [
        { t: "summon", player: 0, iid: 0, mana: [] },
        { t: "cast", player: 0, iid: 1, mana: [], free: false },
        { t: "summon", player: 1, iid: 3, mana: [] },
        { t: "summon", player: 1, iid: 4, mana: [] }, // non-numeric id: ignored
        { t: "trigger", player: 1, iid: 5 },
      ],
    }) as unknown as GameRecord;

  it("collects the cards each player used", () => {
    const [a, b] = usedCards(record(0));
    expect([...a]).toEqual([10, 11]);
    expect([...b]).toEqual([20, 21]);
  });

  it("accumulates card and pair statistics", () => {
    const path = join(tmp(), "g.sqlite");
    learnFromGames(path, [record(0), record(0), record(null)]);
    learnFromGames(path, [record(1)]);
    const db = new Database(path, { readonly: true });
    expect(db.prepare("SELECT games, wins FROM learned_card WHERE card_id = 10").get()).toEqual({ games: 4, wins: 2.5 });
    expect(db.prepare("SELECT games, wins FROM learned_pair WHERE a = 20 AND b = 21").get()).toEqual({ games: 4, wins: 1.5 });
    db.close();
    expect(SynergyGraph.open(path).learnedAt).toMatch(/^\d{4}-/); // deck analyses recompute when it changes
  });
});

describe("analyzeDeck", () => {
  const deck = (cards: [string, number][]): Deck => ({
    id: "u-test",
    kind: "user",
    name: "テスト",
    format: "original",
    archetype: null,
    status: "complete",
    source: null,
    note: "",
    cards: cards.map(([name, count]) => ({ zone: "main", name, count })),
    createdAt: "",
    updatedAt: "",
    updatedBy: null,
    revisions: [],
  });

  it("weights cards by their ties to the rest of the deck and lists the related pairs", () => {
    const g = toyGraph();
    const r = analyzeDeck(
      g,
      deck([
        ["竜の王", 4],
        ["火の竜", 4],
        ["無関係", 4],
        ["相棒", 4],
        ["幻のカード", 1],
      ]),
      "v1",
    );
    const w = Object.fromEntries(r.cards.map((c) => [c.name, c]));
    expect(w["竜の王"]!.weight).toBeGreaterThan(0);
    expect(w["火の竜"]!.weight).toBeGreaterThan(0);
    expect(w["幻のカード"]).toMatchObject({ cardId: null, weight: 0, role: "flex" });
    expect(Math.max(...r.cards.map((c) => c.weight))).toBe(1);
    const pairs = r.relations.map((x) => [x.a, x.b, x.kind]);
    expect(pairs).toContainEqual(["竜の王", "火の竜", "race"]);
    expect(pairs).toContainEqual(["無関係", "相棒", "cooccur"]);
    expect(r.relations.find((x) => x.a === "竜の王")!.reasons[0]).toContain("種族〈ドラゴン〉を参照");
    expect(r).toMatchObject({ deckId: "u-test", deckVersion: "v1" });
  });

  it("counts a card listed in two zones once", () => {
    const g = toyGraph();
    const d = deck([
      ["竜の王", 2],
      ["火の竜", 4],
    ]);
    d.cards.push({ zone: "hyperspatial", name: "竜の王", count: 2 });
    const r = analyzeDeck(g, d, "v1");
    expect(r.cards.filter((c) => c.name === "竜の王")).toHaveLength(1);
    expect(r.cards.find((c) => c.name === "竜の王")!.count).toBe(4);
  });
});

describe("ownLists", () => {
  const list = (file: string, meta: Record<string, string>, cards: [string, number][]) => ({
    file,
    meta,
    status: "complete" as const,
    lines: cards.map(([name, count]) => ({ zone: "main" as const, name, count })),
  });
  const deck = (cards: [string, number][], source: Deck["source"] = null) =>
    ({ id: "d", cards: cards.map(([name, count]) => ({ zone: "main", name, count })), source }) as Deck;

  it("finds the deck's source placement and lists that are copies of it", () => {
    const lists = [
      list("1-1.txt", { event: "1", placement: "1" }, [["X", 4]]),
      list("2-1.txt", {}, [
        ["A", 4],
        ["B", 4],
        ["C", 2],
      ]),
      list("3-1.txt", {}, [
        ["A", 4],
        ["B", 4],
        ["E", 2],
      ]), // same archetype, another player
    ];
    const source = { eventId: 1, placementIdx: 1 } as Deck["source"];
    expect(
      ownLists(
        deck(
          [
            ["A", 4],
            ["B", 4],
            ["C", 2],
          ],
          source,
        ),
        lists,
      ),
    ).toEqual(["1-1.txt", "2-1.txt"]);
    expect(
      ownLists(
        deck([
          ["A", 4],
          ["B", 4],
          ["C", 2],
        ]),
        lists,
      ),
    ).toEqual(["2-1.txt"]);
  });
});
