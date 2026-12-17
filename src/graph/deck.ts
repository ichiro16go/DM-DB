/**
 * A deck seen through the synergy graph: how central each card is to the rest of the deck, which
 * pairs of cards work together (and why), and the deck's themes.
 *
 * The result is derived data (deck-graphs/<deckId>.json in the store, next to decks/): it records
 * the deck version and graph it was computed from, so a stale result can be recomputed.
 */
import type { Deck, DeckCard } from "../decks/model.js";
import { nfkc } from "../lib/normalize.js";
import type { DecklistFile } from "../meta/decklist.js";
import { TYPE_WEIGHT, type SynergyGraph } from "./query.js";

export type CardRole = "core" | "support" | "flex";

export interface DeckGraphCard {
  name: string;
  zone: DeckCard["zone"];
  count: number;
  cardId: number | null; // null: not in the graph (unresolved name)
  /** 0–1: how strongly the card is tied to the other cards (1 = the most connected card in the deck). */
  weight: number;
  role: CardRole;
  /** smoothed simulated win rate, when the card has enough games */
  winRate: number | null;
}

export interface DeckGraphRelation {
  a: string;
  b: string;
  /** 0–1 relative to the deck's strongest pair */
  weight: number;
  /** strongest link: names / cooccur / learned / race / kw / theme / arch, or a direct edge type */
  kind: string;
  reasons: string[];
}

export interface DeckGraph {
  deckId: string;
  deckName: string;
  deckVersion: string;
  graphBuiltAt: string | null;
  /** when simulation results were last added to the graph */
  graphLearnedAt: string | null;
  /** tournament lists left out of the graph because they are this deck (see ownLists) */
  excludedLists: string[];
  computedAt: string;
  cards: DeckGraphCard[];
  relations: DeckGraphRelation[];
  /** theme id → share of the deck's theme links (sums to 1 when there are any) */
  themes: { id: string; weight: number }[];
}

/**
 * Roles by rank within the deck, in copies: the most connected third is core, the next third
 * support. Ranks, not fixed weights, because how much the graph knows varies a lot between decks.
 */
export const ROLE_SHARE = { core: 1 / 3, support: 2 / 3 };
/** A list sharing this much of the deck's main copies is a copy of it (other players' lists of the archetype stay). */
export const OWN_LIST_OVERLAP = 0.95;
/** Kinds of link counted per pair: rewards independent reasons without letting hub paths pile up. */
const LINKS_PER_PAIR = 3;
const MAX_RELATIONS = 40;

const round = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Tournament lists that are this deck: its source placement, or (for a deck copied from a list)
 * one sharing most of its main deck. Their co-occurrence would only confirm the deck by itself.
 */
export function ownLists(deck: Deck, lists: DecklistFile[]): string[] {
  const main = new Map<string, number>();
  for (const c of deck.cards) if (c.zone === "main") main.set(nfkc(c.name), (main.get(nfkc(c.name)) ?? 0) + c.count);
  const total = [...main.values()].reduce((s, x) => s + x, 0);
  return lists
    .filter((l) => {
      if (deck.source && l.meta.event === String(deck.source.eventId) && l.meta.placement === String(deck.source.placementIdx)) return true;
      if (total === 0) return false;
      const copies = new Map<string, number>();
      for (const x of l.lines) if (x.zone === "main") copies.set(nfkc(x.name), (copies.get(nfkc(x.name)) ?? 0) + x.count);
      let shared = 0;
      for (const [name, n] of main) shared += Math.min(n, copies.get(name) ?? 0);
      return shared / total >= OWN_LIST_OVERLAP;
    })
    .map((l) => l.file);
}

export function analyzeDeck(g: SynergyGraph, deck: Deck, deckVersion: string, excludedLists: string[] = []): DeckGraph {
  const cards = mergeCopies(deck.cards).map((c) => {
    const hits = g.findCards(c.name);
    const node = hits.find((h) => h.label === c.name) ?? (hits.length === 1 ? hits[0] : undefined);
    return { ...c, cardId: node?.cardId ?? null };
  });

  // Pair strength: the best few links between the two cards.
  const n = cards.length;
  const strength: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const best: ({ kind: string; reasons: string[] } | null)[][] = Array.from({ length: n }, () => new Array(n).fill(null));
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const a = cards[i]!.cardId;
      const b = cards[j]!.cardId;
      if (a === null || b === null) continue;
      const links = g.relate(a, b).sort((x, y) => y.score - x.score);
      // best link of each kind, so one reason (e.g. the same tournament list) is not counted thrice
      const distinct = links.filter((l, k) => links.findIndex((m) => m.kind === l.kind) === k).slice(0, LINKS_PER_PAIR);
      const s = distinct.reduce((sum, l) => sum + l.score, 0);
      if (s <= 0) continue;
      strength[i]![j] = strength[j]![i] = s;
      best[i]![j] = { kind: distinct[0]!.kind, reasons: distinct.slice(0, 2).map((l) => l.text) };
    }

  // Card weight: pair strength to the other cards, weighted by their copies.
  const totalCopies = cards.reduce((s, c) => s + c.count, 0);
  const raw = cards.map((_, i) => {
    let sum = 0;
    for (let j = 0; j < n; j++) if (j !== i) sum += strength[i]![j]! * cards[j]!.count;
    const others = totalCopies - cards[i]!.count;
    return others > 0 ? sum / others : 0;
  });
  const maxRaw = Math.max(0, ...raw);
  const outCards: DeckGraphCard[] = cards.map((c, i) => ({
    name: c.name,
    zone: c.zone,
    count: c.count,
    cardId: c.cardId,
    weight: round(maxRaw > 0 ? raw[i]! / maxRaw : 0),
    role: "flex",
    winRate: c.cardId !== null ? (g.cardWinRate.get(c.cardId) ?? null) : null,
  }));
  outCards.sort((a, b) => b.weight - a.weight || b.count - a.count);
  // Cards with the same weight share a role: the copies ranked above the first of them decide it.
  let above = 0;
  let prev: { weight: number; role: CardRole } | null = null;
  for (const c of outCards) {
    if (c.weight === 0) c.role = "flex";
    else if (prev && c.weight === prev.weight) c.role = prev.role;
    else c.role = above < totalCopies * ROLE_SHARE.core ? "core" : above < totalCopies * ROLE_SHARE.support ? "support" : "flex";
    prev = c;
    above += c.count;
  }

  const pairs: { i: number; j: number; s: number }[] = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (strength[i]![j]! > 0) pairs.push({ i, j, s: strength[i]![j]! });
  pairs.sort((x, y) => y.s - x.s);
  const maxPair = pairs[0]?.s ?? 1;
  const relations = pairs.slice(0, MAX_RELATIONS).map(({ i, j, s }) => ({
    a: cards[i]!.name,
    b: cards[j]!.name,
    weight: round(s / maxPair),
    kind: best[i]![j]!.kind,
    reasons: best[i]![j]!.reasons,
  }));

  return {
    deckId: deck.id,
    deckName: deck.name,
    deckVersion,
    graphBuiltAt: g.builtAt,
    graphLearnedAt: g.learnedAt,
    excludedLists,
    computedAt: new Date().toISOString(),
    cards: outCards,
    relations,
    themes: deckThemes(g, cards),
  };
}

/** The same card listed twice (e.g. in two zones) counts once, in its first zone. */
function mergeCopies(cards: DeckCard[]): DeckCard[] {
  const out = new Map<string, DeckCard>();
  for (const c of cards) {
    if (c.name === "?") continue;
    const cur = out.get(c.name);
    if (cur) cur.count += c.count;
    else out.set(c.name, { ...c });
  }
  return [...out.values()];
}

function deckThemes(g: SynergyGraph, cards: { cardId: number | null; count: number }[]) {
  const sums = new Map<string, number>();
  for (const c of cards) {
    if (c.cardId === null) continue;
    for (const e of g.neighbors(c.cardId))
      if (e.node.kind === "theme") sums.set(e.node.label, (sums.get(e.node.label) ?? 0) + c.count * e.weight * (TYPE_WEIGHT[e.type] ?? 1));
  }
  const total = [...sums.values()].reduce((s, x) => s + x, 0);
  return [...sums].map(([id, s]) => ({ id, weight: round(s / total) })).sort((a, b) => b.weight - a.weight);
}
