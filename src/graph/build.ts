/**
 * Build the synergy graph (data/graph.sqlite) from the card DB and the transcribed deck lists.
 *
 *   nodes: card:<id> | race:<token> | kw:<keyword> | theme:<id> | arch:<format>:<name>
 *   edges (stored once, walked both ways; base weights, multiplied per type at query time):
 *     refs_race  card → race    the card's text cares about that race (own side)
 *     has_race   card → race    the card is of that race (only races some card refers to)
 *     refs_kw    card → kw      the card's text cares about own cards with that keyword
 *     has_kw     card → kw      the card has that keyword (only keywords some card refers to)
 *     names      card → card    the text names another card 《…》
 *     enables    card → theme   / pays_off card → theme   (see THEMES in extract.ts)
 *     cooccur    card — card    played together in tournament lists (cosine of copy vectors)
 *     in_arch    card → arch    copies per list of that archetype
 *   Simulation results (learned_card / learned_pair) live in the same file and survive rebuilds;
 *   src/graph/learn.ts writes them and the query side turns them into "learned" edges.
 */
import Database from "better-sqlite3";
import type { Database as DB } from "better-sqlite3";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nfkc } from "../lib/normalize.js";
import { CardResolver, parseDecklistFile, type DecklistFile } from "../meta/decklist.js";
import { cleanLine, findNameRefs, findRaceRefs, findThemeRoles, isOwnKeywordRef, raceTokens, tokensOfRaces } from "./extract.js";

export const GRAPH_SCHEMA = /* sql */ `
CREATE TABLE IF NOT EXISTS graph_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS nodes (
  id      TEXT PRIMARY KEY,
  kind    TEXT NOT NULL,          -- card | race | kw | theme | arch
  label   TEXT NOT NULL,
  card_id INTEGER,
  attrs   TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS edges (
  src      TEXT NOT NULL,
  dst      TEXT NOT NULL,
  type     TEXT NOT NULL,
  weight   REAL NOT NULL,
  evidence TEXT,                  -- ability line / deck count, for explanations
  PRIMARY KEY (src, dst, type)
);
CREATE INDEX IF NOT EXISTS edges_dst ON edges(dst);
-- Simulation statistics (kept across rebuilds). Pairs are stored with a < b.
CREATE TABLE IF NOT EXISTS learned_card (card_id INTEGER PRIMARY KEY, games INTEGER NOT NULL, wins REAL NOT NULL);
CREATE TABLE IF NOT EXISTS learned_pair (a INTEGER NOT NULL, b INTEGER NOT NULL, games INTEGER NOT NULL, wins REAL NOT NULL, PRIMARY KEY (a, b));
`;

/** Card attributes kept on card nodes so queries do not need the card DB. */
export interface CardAttrs {
  civs: string[];
  cost: number | null;
  types: string[];
  races: string[];
  tags: string[];
  zone: string;
  regulation: string;
  deckLimit: number | null;
  legal: { original: boolean; advance: boolean };
  spell: boolean;
  creature: boolean;
}

export interface GraphBuildReport {
  cards: number;
  nodes: Record<string, number>;
  edges: Record<string, number>;
  decklists: { files: number; used: number; unresolved: number };
}

interface CardRow {
  id: number;
  name: string;
  zone: string;
  civs: string;
  types: string;
  races: string;
  min_cost: number | null;
  regulation: string;
  deck_limit: number | null;
  legal_original: number;
  legal_advance: number;
}

type EdgeKey = string;
class EdgeSet {
  readonly map = new Map<EdgeKey, { src: string; dst: string; type: string; weight: number; evidence: string | null }>();
  add(src: string, dst: string, type: string, weight: number, evidence: string | null = null) {
    if (src === dst || !(weight > 0)) return;
    const k = `${src}\u0000${dst}\u0000${type}`;
    const e = this.map.get(k);
    if (e) e.weight = Math.max(e.weight, weight);
    else this.map.set(k, { src, dst, type, weight, evidence });
  }
}

const idf = (n: number, df: number) => Math.min(4, Math.max(0.5, Math.log(1 + n / Math.max(1, df))));
const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Read deck lists from a folder of meta/decklists/*.txt files. Unreadable lists are skipped. */
export function readDecklists(dir: string): DecklistFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".txt"))
    .sort()
    .map((f) => parseDecklistFile(f, readFileSync(join(dir, f), "utf8")))
    .filter((d) => d.status !== "unreadable");
}

export function buildGraph(cardDb: DB, outPath: string, opts: { decklists?: DecklistFile[]; log?: (m: string) => void } = {}): GraphBuildReport {
  const log = opts.log ?? (() => {});
  const cards = cardDb
    .prepare("SELECT id, name, zone, civs, types, races, min_cost, regulation, deck_limit, legal_original, legal_advance FROM cards")
    .all() as CardRow[];

  const lines = new Map<number, string[]>();
  for (const r of cardDb
    .prepare("SELECT f.card_id, a.text FROM abilities a JOIN faces f ON f.id = a.face_id ORDER BY f.card_id, f.face_index, a.idx")
    .iterate() as Iterable<{
    card_id: number;
    text: string;
  }>) {
    const l = lines.get(r.card_id) ?? [];
    l.push(r.text);
    lines.set(r.card_id, l);
  }
  const tags = new Map<number, string[]>();
  for (const r of cardDb.prepare("SELECT DISTINCT card_id, tag FROM face_tags").iterate() as Iterable<{ card_id: number; tag: string }>)
    tags.set(r.card_id, [...(tags.get(r.card_id) ?? []), r.tag]);
  const faceInfo = new Map<number, { spell: boolean; creature: boolean; names: string[] }>();
  for (const r of cardDb.prepare("SELECT card_id, name, is_spell, is_creature FROM faces").iterate() as Iterable<{
    card_id: number;
    name: string;
    is_spell: number;
    is_creature: number;
  }>) {
    const f = faceInfo.get(r.card_id) ?? { spell: false, creature: false, names: [] };
    f.spell ||= !!r.is_spell;
    f.creature ||= !!r.is_creature;
    f.names.push(r.name);
    faceInfo.set(r.card_id, f);
  }

  const nodes = new Map<string, { kind: string; label: string; cardId: number | null; attrs: object }>();
  const edges = new EdgeSet();
  const cardNode = (id: number) => `card:${id}`;
  const node = (id: string, kind: string, label: string) => {
    if (!nodes.has(id)) nodes.set(id, { kind, label, cardId: null, attrs: {} });
    return id;
  };

  for (const c of cards) {
    const f = faceInfo.get(c.id);
    const attrs: CardAttrs = {
      civs: JSON.parse(c.civs),
      cost: c.min_cost,
      types: JSON.parse(c.types),
      races: JSON.parse(c.races),
      tags: tags.get(c.id) ?? [],
      zone: c.zone,
      regulation: c.regulation,
      deckLimit: c.deck_limit,
      legal: { original: !!c.legal_original, advance: !!c.legal_advance },
      spell: !!f?.spell,
      creature: !!f?.creature,
    };
    nodes.set(cardNode(c.id), { kind: "card", label: c.name, cardId: c.id, attrs });
  }
  const mainCount = cards.filter((c) => c.zone === "main").length;

  // ---- races: card → race token it cares about; card → race tokens it has
  const tokens = raceTokens(cards.flatMap((c) => JSON.parse(c.races) as string[]));
  const sorted = [...tokens.keys()].sort((a, b) => b.length - a.length);
  const hasTokens = new Map<number, string[]>();
  const tokenDf = new Map<string, number>();
  for (const c of cards) {
    const ts = tokensOfRaces(JSON.parse(c.races), tokens);
    hasTokens.set(c.id, ts);
    for (const t of ts) tokenDf.set(t, (tokenDf.get(t) ?? 0) + 1);
  }
  const referencedTokens = new Set<string>();
  for (const c of cards)
    for (const l of lines.get(c.id) ?? [])
      for (const ref of findRaceRefs(l, tokens, sorted)) {
        referencedTokens.add(ref.key);
        edges.add(cardNode(c.id), node(`race:${ref.key}`, "race", ref.key), "refs_race", idf(mainCount, tokenDf.get(ref.key) ?? 0), short(ref.line));
      }
  for (const c of cards)
    for (const t of hasTokens.get(c.id) ?? []) if (referencedTokens.has(t)) edges.add(cardNode(c.id), node(`race:${t}`, "race", t), "has_race", 1);

  // ---- keywords: own-side references (face_keywords scope "ref") ↔ cards having the keyword
  const kwRows = cardDb
    .prepare(
      `SELECT fk.card_id, fk.keyword, fk.scope, a.text AS line FROM face_keywords fk
       LEFT JOIN abilities a ON a.face_id = fk.face_id AND a.idx = fk.ability_idx`,
    )
    .all() as { card_id: number; keyword: string; scope: string; line: string | null }[];
  const kwDf = new Map<string, Set<number>>();
  for (const r of kwRows) if (r.scope === "self") (kwDf.get(r.keyword) ?? kwDf.set(r.keyword, new Set()).get(r.keyword)!).add(r.card_id);
  const referencedKw = new Set<string>();
  for (const r of kwRows) {
    if (r.scope !== "ref" || !r.line || !isOwnKeywordRef(r.line, r.keyword)) continue;
    referencedKw.add(r.keyword);
    edges.add(
      cardNode(r.card_id),
      node(`kw:${r.keyword}`, "kw", r.keyword),
      "refs_kw",
      idf(mainCount, kwDf.get(r.keyword)?.size ?? 0),
      short(cleanLine(r.line)),
    );
  }
  for (const [kw, ids] of kwDf) if (referencedKw.has(kw)) for (const id of ids) edges.add(cardNode(id), node(`kw:${kw}`, "kw", kw), "has_kw", 1);

  // ---- names: 《…》 in the text
  const nameIndex = new Map<string, number[]>();
  const indexName = (n: string, id: number) => {
    const k = nfkc(n);
    const l = nameIndex.get(k) ?? [];
    if (!l.includes(id)) l.push(id);
    nameIndex.set(k, l);
  };
  for (const c of cards) {
    indexName(c.name, c.id);
    for (const n of faceInfo.get(c.id)?.names ?? []) indexName(n, c.id);
  }
  const allNames = [...nameIndex.keys()];
  for (const c of cards) {
    const own = new Set([nfkc(c.name), ...(faceInfo.get(c.id)?.names ?? []).map(nfkc)]);
    for (const l of lines.get(c.id) ?? [])
      for (const ref of findNameRefs(l)) {
        const n = nfkc(ref.name);
        if (own.has(n)) continue;
        let targets = ref.partial ? [] : (nameIndex.get(n) ?? []);
        if (targets.length === 0 && n.length >= 2) {
          const hits = allNames.filter((x) => x.includes(n)).flatMap((x) => nameIndex.get(x)!);
          targets = [...new Set(hits)];
          if (ref.kind) targets = targets.filter((t) => faceInfo.get(t)?.[ref.kind!] ?? true);
          targets = targets.slice(0, 40);
        }
        const exact = !ref.partial && nameIndex.has(n);
        for (const t of targets) if (t !== c.id) edges.add(cardNode(c.id), cardNode(t), "names", exact ? 3 : 2 / Math.sqrt(targets.length), short(ref.line));
      }
  }

  // ---- themes
  for (const c of cards) {
    for (const r of findThemeRoles(lines.get(c.id) ?? []))
      edges.add(cardNode(c.id), node(`theme:${r.theme}`, "theme", r.theme), r.role === "payoff" ? "pays_off" : "enables", 1, short(r.line));
    if (faceInfo.get(c.id)?.spell) edges.add(cardNode(c.id), node("theme:spells", "theme", "spells"), "enables", 0.3, "呪文");
  }

  // ---- deck lists: co-occurrence and archetypes
  const lists = opts.decklists ?? [];
  const resolver = new CardResolver(cardDb);
  let unresolved = 0;
  const vectors: { arch: string; copies: Map<number, number> }[] = [];
  for (const d of lists) {
    const copies = new Map<number, number>();
    for (const l of d.lines) {
      if (l.name === "?" || l.zone !== "main") continue;
      const r = resolver.resolve(l.name);
      // "partial" = the only card whose name contains the (3+ char) transcription; truncated
      // names in hand-transcribed lists are common. Fuzzy matches are too risky for co-occurrence.
      if (!r.cardId || r.method === "fuzzy") {
        unresolved++;
        continue;
      }
      copies.set(r.cardId, (copies.get(r.cardId) ?? 0) + l.count);
    }
    if (copies.size === 0) continue;
    const format = d.meta.format ?? "original";
    const arch = d.meta["meta-archetype"] || d.meta.archetype || "unknown";
    vectors.push({ arch: `arch:${format}:${arch}`, copies });
    node(`arch:${format}:${arch}`, "arch", `${arch}（${format === "advance" ? "アドバンス" : "オリジナル"}）`);
  }
  const archCopies = new Map<string, Map<number, number[]>>();
  for (const v of vectors) {
    const m = archCopies.get(v.arch) ?? new Map<number, number[]>();
    for (const [id, n] of v.copies) m.set(id, [...(m.get(id) ?? []), n]);
    archCopies.set(v.arch, m);
  }
  for (const [arch, m] of archCopies) {
    const lists = vectors.filter((v) => v.arch === arch).length;
    for (const [id, ns] of m) {
      const avg = ns.reduce((a, b) => a + b, 0) / lists;
      edges.add(cardNode(id), arch, "in_arch", Math.min(1, avg / 4), `${ns.length}/${lists}リストに採用（平均${avg.toFixed(1)}枚）`);
    }
  }
  // cosine similarity of per-list copy vectors (each card's vector over lists)
  const perCard = new Map<number, Map<number, number>>(); // card → list index → copies/4
  vectors.forEach((v, i) => {
    for (const [id, n] of v.copies) (perCard.get(id) ?? perCard.set(id, new Map()).get(id)!).set(i, Math.min(1, n / 4));
  });
  const norm = new Map([...perCard].map(([id, m]) => [id, Math.sqrt([...m.values()].reduce((a, b) => a + b * b, 0))]));
  const pairs = new Map<string, { a: number; b: number; dot: number; n: number }>();
  vectors.forEach((v, i) => {
    const ids = [...v.copies.keys()].sort((a, b) => a - b);
    for (let x = 0; x < ids.length; x++)
      for (let y = x + 1; y < ids.length; y++) {
        const a = ids[x]!;
        const b = ids[y]!;
        const k = `${a}:${b}`;
        const p = pairs.get(k) ?? { a, b, dot: 0, n: 0 };
        p.dot += perCard.get(a)!.get(i)! * perCard.get(b)!.get(i)!;
        p.n += 1;
        pairs.set(k, p);
      }
  });
  for (const p of pairs.values()) {
    // Cards seen in a single list have cosine 1 with everything in it: shrink by the evidence.
    const cos = (p.dot / (norm.get(p.a)! * norm.get(p.b)!)) * (p.n / (p.n + 1));
    edges.add(cardNode(p.a), cardNode(p.b), "cooccur", cos, `${p.n}リストで同時採用`);
  }

  // ---- write
  const db = new Database(outPath);
  db.pragma("journal_mode = WAL");
  db.exec(GRAPH_SCHEMA);
  const nodeCounts: Record<string, number> = {};
  const edgeCounts: Record<string, number> = {};
  db.transaction(() => {
    db.exec("DELETE FROM nodes; DELETE FROM edges; DELETE FROM graph_meta WHERE key != 'learned_at';");
    const insN = db.prepare("INSERT INTO nodes (id, kind, label, card_id, attrs) VALUES (?, ?, ?, ?, ?)");
    for (const [id, n] of nodes) {
      insN.run(id, n.kind, n.label, n.cardId, JSON.stringify(n.attrs));
      nodeCounts[n.kind] = (nodeCounts[n.kind] ?? 0) + 1;
    }
    const insE = db.prepare("INSERT INTO edges (src, dst, type, weight, evidence) VALUES (?, ?, ?, ?, ?)");
    for (const e of edges.map.values()) {
      insE.run(e.src, e.dst, e.type, e.weight, e.evidence);
      edgeCounts[e.type] = (edgeCounts[e.type] ?? 0) + 1;
    }
    const insM = db.prepare("INSERT INTO graph_meta (key, value) VALUES (?, ?)");
    insM.run("built_at", new Date().toISOString());
    insM.run("decklists", String(vectors.length));
  })();
  db.close();
  const report = { cards: cards.length, nodes: nodeCounts, edges: edgeCounts, decklists: { files: lists.length, used: vectors.length, unresolved } };
  log(JSON.stringify(report));
  return report;
}
