/**
 * Query side of the synergy graph: personalized PageRank (random walk with restart) from seed
 * cards, filtered to cards a deck can use, with an explanation of each suggestion — the
 * "retrieval" that an LLM deck builder (MCP) or the automatic deck search uses.
 *
 * Walk: at each node, first pick an edge TYPE (probability ∝ TYPE_WEIGHT among the types the node
 * has), then an edge of that type (∝ its weight). Hubs such as race:ドラゴン therefore pass on only
 * a little mass to each of their thousands of cards, and a card with 30 race edges is not dominated
 * by them.
 */
import Database from "better-sqlite3";
import { looseKey, nfkc } from "../lib/normalize.js";
import { GRAPH_SCHEMA, type CardAttrs } from "./build.js";

/** Relative chance of following each edge type (judgement values, tunable). */
export const TYPE_WEIGHT: Record<string, number> = {
  names: 3, // text names the card: strongest
  cooccur: 2.5, // played together in tournament lists
  learned: 2.5, // won together in simulations (src/graph/learn.ts)
  refs_race: 1,
  has_race: 1,
  refs_kw: 0.8,
  has_kw: 0.8,
  pays_off: 1,
  enables: 1,
  in_arch: 1.5,
};

const TYPE_LABEL: Record<string, string> = {
  names: "名前を参照",
  cooccur: "同時採用",
  learned: "シミュレーションで好相性",
  refs_race: "種族を参照",
  has_race: "種族",
  refs_kw: "能力を参照",
  has_kw: "能力",
  pays_off: "活かす",
  enables: "支える",
  in_arch: "デッキタイプ",
};
const THEME_LABEL: Record<string, string> = {
  graveyard: "墓地",
  spells: "呪文",
  mana: "マナ",
  shields: "シールド",
  swarm: "展開",
  leave: "離れた時",
  hand: "手札",
  tap: "タップ",
};

interface Edge {
  to: number;
  type: string;
  w: number;
  evidence: string | null;
  /** true when this node is the edge's stored source (src → dst). */
  out: boolean;
}

export interface GraphNode {
  id: string;
  kind: string;
  label: string;
  cardId: number | null;
  attrs: Partial<CardAttrs>;
}

export interface SuggestOptions {
  format?: "original" | "advance";
  /** Allowed civilizations: a card qualifies if all its civs are in this list (colorless always). */
  civs?: string[];
  /** Number of suggestions. */
  limit?: number;
  /** Restart probability of the walk (higher = stay closer to the seeds). */
  restart?: number;
  /** Only these card ids (e.g. the simulator's supported pool). */
  only?: Set<number>;
  /** Include hyperspatial / GR cards (default: main deck cards only). */
  extraZones?: boolean;
  /** Ignore these card ids (besides the seeds). */
  exclude?: Set<number>;
  /** Number of explanation paths per suggestion. */
  reasons?: number;
}

export interface Suggestion {
  cardId: number;
  name: string;
  score: number;
  attrs: Partial<CardAttrs>;
  reasons: string[];
}

export interface CardLink {
  score: number;
  text: string;
  kind: string;
}

export interface LearnedStats {
  minGames: number;
  pairs: number;
  cards: number;
}

export class SynergyGraph {
  readonly nodes: GraphNode[] = [];
  private index = new Map<string, number>();
  private adj: Edge[][] = [];
  /** per node: [type, total weight of that type, type weight] for the type-first walk */
  private typeTotals: Map<string, number>[] = [];
  private byCard = new Map<number, number>();
  private byName = new Map<string, number[]>();
  /** smoothed simulated win rate per card id (only cards with enough games) */
  readonly cardWinRate = new Map<number, number>();
  learned: LearnedStats = { minGames: 0, pairs: 0, cards: 0 };
  /** graph_meta.built_at / learned_at (null for graphs assembled in memory, or never learned) */
  builtAt: string | null = null;
  learnedAt: string | null = null;

  static open(path: string, opts: { learnedMinGames?: number } = {}): SynergyGraph {
    const db = new Database(path, { readonly: false, fileMustExist: true });
    try {
      db.exec(GRAPH_SCHEMA);
      return SynergyGraph.fromDb(db, opts);
    } finally {
      db.close();
    }
  }

  static fromDb(db: Database.Database, opts: { learnedMinGames?: number } = {}): SynergyGraph {
    const g = new SynergyGraph();
    for (const r of db.prepare("SELECT id, kind, label, card_id, attrs FROM nodes").iterate() as Iterable<{
      id: string;
      kind: string;
      label: string;
      card_id: number | null;
      attrs: string;
    }>)
      g.addNode({ id: r.id, kind: r.kind, label: r.label, cardId: r.card_id, attrs: JSON.parse(r.attrs) });
    for (const e of db.prepare("SELECT src, dst, type, weight, evidence FROM edges").iterate() as Iterable<{
      src: string;
      dst: string;
      type: string;
      weight: number;
      evidence: string | null;
    }>)
      g.addEdge(e.src, e.dst, e.type, e.weight, e.evidence);
    const meta = (key: string) => (db.prepare("SELECT value FROM graph_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
    g.builtAt = meta("built_at");
    g.learnedAt = meta("learned_at");
    g.loadLearned(db, opts.learnedMinGames ?? 20);
    g.finish();
    return g;
  }

  addNode(n: GraphNode): number {
    const existing = this.index.get(n.id);
    if (existing !== undefined) return existing;
    const i = this.nodes.length;
    this.nodes.push(n);
    this.index.set(n.id, i);
    this.adj.push([]);
    if (n.cardId !== null) {
      this.byCard.set(n.cardId, i);
      for (const k of new Set([nfkc(n.label), looseKey(n.label)])) this.byName.set(k, [...(this.byName.get(k) ?? []), i]);
    }
    return i;
  }

  addEdge(src: string, dst: string, type: string, weight: number, evidence: string | null = null): void {
    const a = this.index.get(src);
    const b = this.index.get(dst);
    if (a === undefined || b === undefined || a === b) return;
    this.adj[a]!.push({ to: b, type, w: weight, evidence, out: true });
    this.adj[b]!.push({ to: a, type, w: weight, evidence, out: false });
  }

  /**
   * Turn simulation statistics into "learned" card–card edges: pairs that won more often together
   * than their individual win rates predict (Bayesian-smoothed lift; only positive lifts).
   */
  private loadLearned(db: Database.Database, minGames: number) {
    const prior = 10; // pseudo-games toward the expected rate
    const cards = db.prepare("SELECT card_id, games, wins FROM learned_card").all() as { card_id: number; games: number; wins: number }[];
    const rate = new Map<number, number>();
    for (const c of cards) {
      const r = (c.wins + prior * 0.5) / (c.games + prior);
      rate.set(c.card_id, r);
      if (c.games >= minGames) this.cardWinRate.set(c.card_id, r);
    }
    let pairs = 0;
    for (const p of db.prepare("SELECT a, b, games, wins FROM learned_pair WHERE games >= ?").iterate(minGames) as Iterable<{
      a: number;
      b: number;
      games: number;
      wins: number;
    }>) {
      const expected = ((rate.get(p.a) ?? 0.5) + (rate.get(p.b) ?? 0.5)) / 2;
      const together = (p.wins + prior * expected) / (p.games + prior);
      const lift = together - expected;
      if (lift <= 0.02) continue;
      this.addEdge(
        `card:${p.a}`,
        `card:${p.b}`,
        "learned",
        Math.min(1, lift * 5),
        `${p.games}戦で勝率${(together * 100).toFixed(0)}%（期待${(expected * 100).toFixed(0)}%）`,
      );
      pairs++;
    }
    this.learned = { minGames, pairs, cards: this.cardWinRate.size };
  }

  /** Precompute per-node type totals for the walk. */
  finish(): void {
    this.typeTotals = this.adj.map((edges) => {
      const m = new Map<string, number>();
      for (const e of edges) m.set(e.type, (m.get(e.type) ?? 0) + e.w);
      return m;
    });
  }

  card(id: number): GraphNode | undefined {
    const i = this.byCard.get(id);
    return i === undefined ? undefined : this.nodes[i];
  }

  /** Find cards by name: exact, then loose (ignoring kana/separators), then partial. */
  findCards(name: string, limit = 10): GraphNode[] {
    const n = nfkc(name).replace(/^《|》$/g, "");
    const hit = this.byName.get(n) ?? this.byName.get(looseKey(n));
    if (hit) return hit.map((i) => this.nodes[i]!);
    const k = looseKey(n);
    if (!k) return [];
    return this.nodes.filter((x) => x.kind === "card" && looseKey(x.label).includes(k)).slice(0, limit);
  }

  /** Personalized PageRank: seeds (node index → weight) → stationary mass per node. */
  ppr(seeds: Map<number, number>, restart = 0.3, iterations = 40): Float64Array {
    const n = this.nodes.length;
    const s = new Float64Array(n);
    let total = 0;
    for (const [i, w] of seeds) total += w;
    for (const [i, w] of seeds) s[i] = w / total;
    let r = Float64Array.from(s);
    for (let it = 0; it < iterations; it++) {
      const next = new Float64Array(n);
      for (let u = 0; u < n; u++) {
        const mass = r[u]!;
        if (mass === 0) continue;
        const totals = this.typeTotals[u]!;
        if (totals.size === 0) {
          // dangling node: mass returns to the seeds
          for (let i = 0; i < n; i++) if (s[i]) next[i]! += (1 - restart) * mass * s[i]!;
          continue;
        }
        let typeSum = 0;
        for (const t of totals.keys()) typeSum += TYPE_WEIGHT[t] ?? 1;
        for (const e of this.adj[u]!) {
          const p = ((TYPE_WEIGHT[e.type] ?? 1) / typeSum) * (e.w / totals.get(e.type)!);
          next[e.to]! += (1 - restart) * mass * p;
        }
      }
      for (let i = 0; i < n; i++) next[i]! += restart * s[i]!;
      r = next;
    }
    return r;
  }

  /** Whether a card may be suggested under the options. */
  private eligible(node: GraphNode, o: SuggestOptions): boolean {
    if (node.kind !== "card" || node.cardId === null) return false;
    const a = node.attrs;
    if (o.only && !o.only.has(node.cardId)) return false;
    if (o.exclude?.has(node.cardId)) return false;
    if (!o.extraZones && a.zone && a.zone !== "main") return false;
    const format = o.format ?? "original";
    if (a.legal && !a.legal[format]) return false;
    if (a.regulation === "premium" || a.deckLimit === 0) return false;
    if (o.civs && (a.civs ?? []).some((c) => !o.civs!.includes(c))) return false;
    return true;
  }

  /**
   * Cards that go with the seed cards. Seeds: card id → weight (e.g. copies in the current deck).
   * Score = PPR mass, slightly adjusted by simulated win rate when there is enough data.
   */
  suggest(seeds: Map<number, number>, o: SuggestOptions = {}): Suggestion[] {
    const seedIdx = new Map<number, number>();
    for (const [id, w] of seeds) {
      const i = this.byCard.get(id);
      if (i !== undefined) seedIdx.set(i, w);
    }
    if (seedIdx.size === 0) return [];
    const r = this.ppr(seedIdx, o.restart ?? 0.3);
    const out: { i: number; score: number }[] = [];
    for (let i = 0; i < r.length; i++) {
      if (!r[i] || seedIdx.has(i)) continue;
      const node = this.nodes[i]!;
      if (!this.eligible(node, o)) continue;
      const wr = this.cardWinRate.get(node.cardId!);
      out.push({ i, score: r[i]! * (wr === undefined ? 1 : 0.5 + wr) });
    }
    out.sort((a, b) => b.score - a.score);
    const top = out.slice(0, o.limit ?? 20);
    const max = top[0]?.score ?? 1;
    return top.map(({ i, score }) => {
      const node = this.nodes[i]!;
      return {
        cardId: node.cardId!,
        name: node.label,
        score: Math.round((score / max) * 1000) / 1000,
        attrs: node.attrs,
        reasons: this.explain([...seedIdx.keys()], i, o.reasons ?? 3),
      };
    });
  }

  /** Concept-node label for explanations. */
  private conceptLabel(node: GraphNode): string {
    if (node.kind === "race") return `種族〈${node.label}〉`;
    if (node.kind === "kw") return `能力〈${node.label}〉`;
    if (node.kind === "theme") return `テーマ〈${THEME_LABEL[node.label] ?? node.label}〉`;
    if (node.kind === "arch") return `デッキタイプ〈${node.label}〉`;
    return node.label;
  }

  /** Describe one edge from the point of view of `from` (a card). */
  private describe(from: GraphNode, e: Edge, to: GraphNode): string {
    const ev = e.evidence ? `「${e.evidence}」` : "";
    if (to.kind === "card") {
      if (e.type === "names") return e.out ? `《${from.label}》が《${to.label}》を名指し${ev}` : `《${to.label}》が《${from.label}》を名指し${ev}`;
      return `《${from.label}》と《${to.label}》: ${TYPE_LABEL[e.type] ?? e.type}${e.evidence ? `（${e.evidence}）` : ""}`;
    }
    const c = this.conceptLabel(to);
    switch (e.type) {
      case "refs_race":
      case "refs_kw":
        return `《${from.label}》が${c}を参照${ev}`;
      case "has_race":
      case "has_kw":
        return `《${from.label}》は${c}を持つ`;
      case "pays_off":
        return `《${from.label}》は${c}を活かす${ev}`;
      case "enables":
        return `《${from.label}》は${c}を支える${ev}`;
      case "in_arch":
        return `《${from.label}》は${c}で採用${e.evidence ? `（${e.evidence}）` : ""}`;
      default:
        return `《${from.label}》—${TYPE_LABEL[e.type] ?? e.type}—${c}`;
    }
  }

  /** Up to `limit` short paths from any seed to `target`: direct, through one concept node, or through a card that names (or is played with) both. */
  explain(seeds: number[], target: number, limit = 3): string[] {
    const found = this.links(seeds, target);
    found.sort((a, b) => b.score - a.score);
    return [...new Set(found.map((f) => f.text))].slice(0, limit);
  }

  /**
   * Links between two cards (unsorted, see links()). `kind` is the direct edge type, the concept
   * node's kind (race / kw / theme / arch) for a path through a concept, or names / cooccur for a
   * path through a third card.
   */
  relate(a: number, b: number): CardLink[] {
    const i = this.byCard.get(a);
    const j = this.byCard.get(b);
    return i === undefined || j === undefined ? [] : this.links([i], j);
  }

  /** Edges of a card with the node at the other end (for aggregating concepts such as themes). */
  neighbors(cardId: number): { node: GraphNode; type: string; weight: number; evidence: string | null }[] {
    const i = this.byCard.get(cardId);
    if (i === undefined) return [];
    return this.adj[i]!.map((e) => ({ node: this.nodes[e.to]!, type: e.type, weight: e.w, evidence: e.evidence }));
  }

  private links(seeds: number[], target: number): CardLink[] {
    const CARD_BRIDGE = new Set(["names", "cooccur"]);
    const SAME_ROLE = new Set(["has_kw", "enables", "pays_off"]);
    const t = this.nodes[target]!;
    const found: CardLink[] = [];
    const targetEdges = new Map<number, Edge[]>();
    for (const e of this.adj[target]!) targetEdges.set(e.to, [...(targetEdges.get(e.to) ?? []), e]);
    for (const s of seeds) {
      const sn = this.nodes[s]!;
      for (const e of this.adj[s]!) {
        const via = this.nodes[e.to]!;
        if (e.to === target) {
          found.push({ score: 10 * (TYPE_WEIGHT[e.type] ?? 1) * e.w, text: this.describe(sn, e, t), kind: e.type });
          continue;
        }
        // card–card–card paths only when the middle card names both, or both are played with it
        const viaCard = via.kind === "card";
        if (viaCard && !CARD_BRIDGE.has(e.type)) continue;
        for (const back of targetEdges.get(e.to) ?? []) {
          if (viaCard && !CARD_BRIDGE.has(back.type)) continue;
          // Two cards in the same role around a concept ("both have S・トリガー", "both fill the
          // graveyard") are similar, not synergistic: not a reason. Sharing a race stays, weakly.
          if (e.type === back.type && SAME_ROLE.has(e.type)) continue;
          const weak = e.type === "has_race" && back.type === "has_race";
          const score = (TYPE_WEIGHT[e.type] ?? 1) * e.w * (TYPE_WEIGHT[back.type] ?? 1) * back.w * (weak ? 0.2 : 1) * (viaCard ? 0.5 : 1);
          const text =
            viaCard && e.type === "names" && back.type === "names" && !e.out && !back.out
              ? `《${via.label}》が《${sn.label}》と《${t.label}》の両方を名指し${e.evidence ? `「${e.evidence}」` : ""}`
              : `${this.describe(sn, e, via)} → ${this.describe(t, back, via)}`;
          found.push({ score, text, kind: viaCard ? e.type : via.kind });
        }
      }
    }
    return found;
  }

  /** Edges of a card grouped for display (the card's "profile" in the graph). */
  profile(cardId: number): { type: string; label: string; target: string; evidence: string | null; weight: number }[] {
    const i = this.byCard.get(cardId);
    if (i === undefined) return [];
    return this.adj[i]!.map((e) => {
      const to = this.nodes[e.to]!;
      return {
        type: e.type,
        label: TYPE_LABEL[e.type] ?? e.type,
        target: to.kind === "card" ? `《${to.label}》` : this.conceptLabel(to),
        evidence: e.evidence,
        weight: e.w,
      };
    }).sort((a, b) => (TYPE_WEIGHT[b.type] ?? 1) * b.weight - (TYPE_WEIGHT[a.type] ?? 1) * a.weight);
  }
}

/** Compact one-line description of a card node for LLM consumption. */
export function renderCardLine(name: string, a: Partial<CardAttrs>): string {
  const civ = a.civs?.length ? a.civs.join("/") : "無色";
  const kind = a.spell && !a.creature ? "呪文" : a.creature ? "クリーチャー" : (a.types?.[0] ?? "");
  const races = a.races?.length ? ` 種族:${a.races.join("/")}` : "";
  const tags = a.tags?.length ? ` 役割:${a.tags.join(",")}` : "";
  return `《${name}》 ${civ} コスト${a.cost ?? "-"} ${kind}${races}${tags}`;
}
