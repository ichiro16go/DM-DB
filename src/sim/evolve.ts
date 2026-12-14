/**
 * Deck improvement loop: build a deck from the synergy graph, play it against a gauntlet of
 * opponents ("仮想敵"), and keep the card swaps that raise the win rate.
 *
 *   1. initial deck: the seed cards, then the graph's suggestions for the deck so far (4 copies
 *      each), filling a cost curve; cards with no graph link fall back to the evaluation score
 *   2. evaluate: N games against the gauntlet with fixed game seeds (common random numbers: every
 *      deck version plays the same draws and the same opponents, so differences are the deck's)
 *   3. propose swaps: take out a card that did badly when it was used (smoothed win rate of the
 *      games it was used in), put in a graph suggestion for the rest of the deck (cost close to the
 *      removed card), sometimes a random pool card (exploration)
 *   4. accept the best swap if it beats the current deck by `margin`; otherwise keep the deck
 *   5. re-measure the first and last decks on fresh games (choosing on the same games flatters)
 *
 * Seeds are kept in the deck. A card taken out is not put back in later rounds (no cycling).
 * Everything is deterministic for a given seed.
 */
import type { Agent } from "./agents/agent.js";
import type { SimCard } from "./cards.js";
import { cardScore } from "./deckgen.js";
import { Rng } from "./rng.js";
import { playGame, type GameRecord } from "./runner.js";
import { usedCards } from "../graph/learn.js";
import type { SynergyGraph } from "../graph/query.js";

/** card id → copies */
export type DeckList = Map<string, number>;

export interface Opponent {
  name: string;
  deck: SimCard[];
}

export interface EvolveOptions {
  pool: SimCard[];
  graph: SynergyGraph;
  /** Card ids kept in the deck (4 copies each). */
  seeds: string[];
  /** Cards must be within these civilizations (colorless always allowed). Default: the seeds' civs. */
  civs?: string[];
  opponents: Opponent[];
  /** Games per evaluation, split evenly over the opponents. */
  games?: number;
  /** Improvement rounds. */
  rounds?: number;
  /** Swaps tried per round. */
  tries?: number;
  /** A swap is kept if it raises the win rate by more than this (0.02 = 2 points). */
  margin?: number;
  /** Games of the final check on fresh games (default: max(200, 2 × games)). */
  holdoutGames?: number;
  /** Chance that a tried swap adds a random pool card instead of a graph suggestion. */
  explore?: number;
  agent: () => Agent;
  seed: number;
  deckSize?: number;
  maxCopies?: number;
  maxSpells?: number;
  /** Called with every evaluation's records (e.g. to feed the graph's learned statistics). */
  onRecords?: (records: GameRecord[]) => void;
  log?: (line: string) => void;
}

export interface Evaluation {
  winRate: number;
  wins: number;
  games: number;
  byOpponent: { name: string; winRate: number }[];
  /** per card id in our deck: games it was used in, and wins among them */
  cardUse: Map<string, { games: number; wins: number }>;
}

export interface Round {
  round: number;
  tried: { out: string; in: string; winRate: number; source: "graph" | "random" }[];
  accepted: { out: string; in: string; winRate: number } | null;
  winRate: number;
}

export interface EvolveResult {
  initial: { deck: DeckList; eval: Evaluation };
  final: { deck: DeckList; eval: Evaluation };
  rounds: Round[];
  names: Map<string, string>;
  /** The first and last decks on games not used for choosing (the honest comparison). */
  holdout: { initial: Evaluation; final: Evaluation };
}

/** Cost buckets of the target curve (≤2, 3, 4, 5, ≥6) in card counts for a 40-card deck. */
const CURVE: [number, number][] = [
  [2, 8],
  [3, 10],
  [4, 8],
  [5, 8],
  [99, 6],
];
const bucketOf = (cost: number) => CURVE.findIndex(([max]) => cost <= max);

export function deckCards(list: DeckList, byId: Map<string, SimCard>): SimCard[] {
  const out: SimCard[] = [];
  for (const [id, n] of list) for (let i = 0; i < n; i++) out.push(byId.get(id)!);
  return out.sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name, "ja"));
}

/** One line per card; † = abilities from Claude's conversion (Phase 3b), not the grammar. */
export function deckText(list: DeckList, byId: Map<string, SimCard>): string[] {
  return [...list]
    .map(([id, n]) => ({ c: byId.get(id)!, n }))
    .sort((a, b) => a.c.cost - b.c.cost || a.c.name.localeCompare(b.c.name, "ja"))
    .map(
      ({ c, n }) =>
        `${n} ${c.name}${c.effects === "llm" ? "†" : ""}（${c.civs.join("/") || "無色"}・コスト${c.cost}・${c.type === "spell" ? "呪文" : `パワー${c.power}`}）`,
    );
}

export function evolveDeck(o: EvolveOptions): EvolveResult {
  const log = o.log ?? (() => {});
  const size = o.deckSize ?? 40;
  const maxCopies = o.maxCopies ?? 4;
  const maxSpells = o.maxSpells ?? 12;
  const byId = new Map(o.pool.map((c) => [c.id, c]));
  for (const s of o.seeds) if (!byId.has(s)) throw new Error(`card ${s} is not in the simulator's pool`);
  const civs = o.civs ?? [...new Set(o.seeds.flatMap((s) => byId.get(s)!.civs))];
  const fits = (c: SimCard) => c.civs.every((x) => civs.includes(x));
  const candidates = o.pool.filter(fits);
  const only = new Set(candidates.map((c) => Number(c.id)));
  const rng = new Rng(o.seed);
  const names = new Map(o.pool.map((c) => [c.id, c.name]));

  const spellCount = (l: DeckList) => [...l].reduce((s, [id, n]) => s + (byId.get(id)!.type === "spell" ? n : 0), 0);
  const total = (l: DeckList) => [...l.values()].reduce((a, b) => a + b, 0);
  const bucketCount = (l: DeckList, b: number) => [...l].reduce((s, [id, n]) => s + (bucketOf(byId.get(id)!.cost) === b ? n : 0), 0);

  /** Graph suggestions for a deck (weights = copies), restricted to the pool and civs. */
  const suggestFor = (l: DeckList, exclude: Set<string>, limit: number) =>
    o.graph
      .suggest(new Map([...l].map(([id, n]) => [Number(id), n])), {
        civs,
        only,
        limit,
        reasons: 0,
        exclude: new Set([...exclude].map(Number)),
      })
      .map((s) => String(s.cardId))
      .filter((id) => byId.has(id) && !l.has(id) && !exclude.has(id));

  // ---- 1. initial deck
  const deck: DeckList = new Map();
  for (const s of o.seeds) deck.set(s, maxCopies);
  const addCopies = (id: string, room: number) => {
    const c = byId.get(id)!;
    let n = Math.min(maxCopies, room);
    if (c.type === "spell") n = Math.min(n, maxSpells - spellCount(deck));
    if (n > 0) deck.set(id, n);
    return n;
  };
  while (total(deck) < size) {
    const room = size - total(deck);
    const open = CURVE.map(([, want], b) => want - bucketCount(deck, b));
    const ok = (id: string) => {
      const c = byId.get(id)!;
      return open[bucketOf(c.cost)]! > 0 && (c.type !== "spell" || spellCount(deck) < maxSpells);
    };
    let pick = suggestFor(deck, new Set(), 60).find(ok);
    // no graph link left for this curve slot: the best-rated pool card that fits
    pick ??= candidates.filter((c) => !deck.has(c.id) && ok(c.id)).sort((a, b) => cardScore(b) - cardScore(a) || a.id.localeCompare(b.id))[0]?.id;
    pick ??= candidates.filter((c) => !deck.has(c.id)).sort((a, b) => cardScore(b) - cardScore(a))[0]?.id;
    if (!pick) throw new Error(`カードが足りません（${civs.join("/")}：${candidates.length}種）`);
    addCopies(pick, room);
  }

  // ---- 2. evaluation with fixed game seeds
  const games = o.games ?? 100;
  const seedsOf = (n: number, fork: number) => {
    const r = new Rng(o.seed).fork(fork);
    return Array.from({ length: n }, (_, i) => ({ opp: i % o.opponents.length, seed: r.int(2 ** 31) }));
  };
  const gameSeeds = seedsOf(games, 7);
  let evaluations = 0;
  let played = 0;
  const evaluate = (l: DeckList, set = gameSeeds, feed = true): Evaluation => {
    evaluations++;
    played += set.length;
    const ours = deckCards(l, byId);
    const records: GameRecord[] = [];
    const per = o.opponents.map(() => ({ games: 0, wins: 0 }));
    const cardUse = new Map<string, { games: number; wins: number }>();
    let wins = 0;
    for (const g of set) {
      const r = playGame({ decks: [ours, o.opponents[g.opp]!.deck], agents: [o.agent(), o.agent()], seed: g.seed });
      records.push(r);
      const w = r.winner === null ? 0.5 : r.winner === 0 ? 1 : 0;
      wins += w;
      per[g.opp]!.games++;
      per[g.opp]!.wins += w;
      for (const id of usedCards(r)[0]) {
        const u = cardUse.get(String(id)) ?? { games: 0, wins: 0 };
        u.games++;
        u.wins += w;
        cardUse.set(String(id), u);
      }
    }
    if (feed) o.onRecords?.(records);
    return {
      winRate: wins / set.length,
      wins,
      games: set.length,
      byOpponent: o.opponents.map((op, i) => ({ name: op.name, winRate: per[i]!.wins / Math.max(1, per[i]!.games) })),
      cardUse,
    };
  };

  const initialDeck = new Map(deck);
  let current = { deck: new Map(deck), eval: evaluate(deck) };
  const initialEval = current.eval;
  log(`初期デッキ：勝率 ${pct(initialEval.winRate)}（${games}戦）`);
  const removed = new Set<string>();
  const triedSwaps = new Set<string>();
  const rounds: Round[] = [];

  // ---- 3–4. improvement rounds
  for (let round = 1; round <= (o.rounds ?? 10); round++) {
    const base = current.eval;
    // worst performers first (smoothed toward the deck's rate); never-used cards count as weak
    const prior = 5;
    const perf = (id: string) => {
      const u = base.cardUse.get(id) ?? { games: 0, wins: 0 };
      return (u.wins + prior * base.winRate * 0.8) / (u.games + prior);
    };
    const outs = [...current.deck.keys()].filter((id) => !o.seeds.includes(id)).sort((a, b) => perf(a) - perf(b) || a.localeCompare(b));
    const sugg = suggestFor(current.deck, removed, 40);
    const tried: Round["tried"] = [];
    let best: { deck: DeckList; eval: Evaluation; out: string; in: string } | null = null;
    for (let t = 0, k = 0; t < (o.tries ?? 4) && k < outs.length * 3; k++) {
      const out = outs[k % Math.min(outs.length, 3)]!; // the three weakest, in turn
      const oc = byId.get(out)!;
      const n = current.deck.get(out)!;
      const okIn = (id: string) => {
        const c = byId.get(id)!;
        if (current.deck.has(id) || removed.has(id) || triedSwaps.has(`${out}>${id}`)) return false;
        const spells = spellCount(current.deck) - (oc.type === "spell" ? n : 0);
        return c.type !== "spell" || spells + Math.min(n, maxCopies) <= maxSpells;
      };
      const random = rng.next() < (o.explore ?? 0.25);
      let inId: string | undefined;
      if (!random) {
        // the graph's order among cards of similar cost (±1), else the closest cost
        const ok = sugg.filter(okIn);
        const gap = (id: string) => Math.abs(byId.get(id)!.cost - oc.cost);
        inId = ok.find((id) => gap(id) <= 1) ?? [...ok].sort((a, b) => gap(a) - gap(b))[0];
      }
      if (random || !inId) {
        const pool = candidates.filter((c) => okIn(c.id) && Math.abs(c.cost - oc.cost) <= 1);
        if (pool.length) inId = rng.pick(pool).id;
      }
      if (!inId) continue;
      triedSwaps.add(`${out}>${inId}`);
      t++;
      const next = new Map(current.deck);
      next.delete(out);
      next.set(inId, n);
      const ev = evaluate(next);
      const source = random || !sugg.includes(inId) ? "random" : "graph";
      tried.push({ out, in: inId, winRate: ev.winRate, source });
      log(`  ${round}-${t}: 《${names.get(out)}》→《${names.get(inId)}》（${source === "graph" ? "グラフ" : "ランダム"}） ${pct(ev.winRate)}`);
      if (!best || ev.winRate > best.eval.winRate) best = { deck: next, eval: ev, out, in: inId };
    }
    let accepted: Round["accepted"] = null;
    if (best && best.eval.winRate > base.winRate + (o.margin ?? 0.02)) {
      accepted = { out: best.out, in: best.in, winRate: best.eval.winRate };
      removed.add(best.out);
      current = { deck: best.deck, eval: best.eval };
      log(`ラウンド${round}：採用《${names.get(best.out)}》→《${names.get(best.in)}》 ${pct(base.winRate)} → ${pct(best.eval.winRate)}`);
    } else log(`ラウンド${round}：採用なし（${pct(base.winRate)} のまま）`);
    rounds.push({ round, tried, accepted, winRate: current.eval.winRate });
  }
  // The rounds pick whatever did best on the same games, which flatters the result. Re-measure the
  // first and last decks on games neither has been chosen on.
  const holdoutGames = o.holdoutGames ?? Math.max(200, games * 2);
  const holdout = seedsOf(holdoutGames, 8);
  const check = { initial: evaluate(initialDeck, holdout, false), final: evaluate(current.deck, holdout, false) };
  log(`別の${holdoutGames}戦で確認：初期 ${pct(check.initial.winRate)} → 最終 ${pct(check.final.winRate)}`);
  log(`評価 ${evaluations}回・${played}戦`);
  return { initial: { deck: initialDeck, eval: initialEval }, final: current, rounds, names, holdout: check };
}

export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
