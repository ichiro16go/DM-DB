/**
 * Feed simulated games back into the synergy graph.
 *
 * For each game and player, the cards that player actually used (summoned, cast, or used as
 * S・トリガー) are credited with the result: learned_card counts games/wins per card, learned_pair
 * per pair of cards used together. SynergyGraph turns pairs that win more often than their
 * individual rates predict into "learned" edges, so the graph's notion of synergy improves with
 * every batch of simulations.
 *
 * "Used" rather than "in the deck": a card that never left the deck had no part in the result.
 */
import Database from "better-sqlite3";
import type { GameRecord } from "../sim/runner.js";
import { GRAPH_SCHEMA } from "./build.js";

/** DB card ids each player used in the game (simulator cards with non-numeric ids are ignored). */
export function usedCards(r: GameRecord): [Set<number>, Set<number>] {
  const len0 = r.decks[0].length;
  const cardOf = (iid: number) => (iid < len0 ? r.decks[0][iid] : r.decks[1][iid - len0]);
  const used: [Set<number>, Set<number>] = [new Set(), new Set()];
  for (const e of r.events) {
    if (e.t !== "summon" && e.t !== "cast" && e.t !== "trigger") continue;
    const card = cardOf(e.iid);
    const owner = e.iid < len0 ? 0 : 1;
    const id = Number(card?.id);
    if (card && Number.isInteger(id)) used[owner].add(id);
  }
  return used;
}

export interface LearnReport {
  games: number;
  cardRows: number;
  pairRows: number;
}

/** Add game results to learned_card / learned_pair in the graph file. Draws count as half a win. */
export function learnFromGames(graphPath: string, records: GameRecord[]): LearnReport {
  const cards = new Map<number, { games: number; wins: number }>();
  const pairs = new Map<string, { a: number; b: number; games: number; wins: number }>();
  for (const r of records) {
    const used = usedCards(r);
    for (const p of [0, 1] as const) {
      const win = r.winner === null ? 0.5 : r.winner === p ? 1 : 0;
      const ids = [...used[p]].sort((a, b) => a - b);
      for (const id of ids) {
        const c = cards.get(id) ?? { games: 0, wins: 0 };
        c.games += 1;
        c.wins += win;
        cards.set(id, c);
      }
      for (let i = 0; i < ids.length; i++)
        for (let j = i + 1; j < ids.length; j++) {
          const k = `${ids[i]}:${ids[j]}`;
          const pr = pairs.get(k) ?? { a: ids[i]!, b: ids[j]!, games: 0, wins: 0 };
          pr.games += 1;
          pr.wins += win;
          pairs.set(k, pr);
        }
    }
  }
  const db = new Database(graphPath);
  try {
    db.exec(GRAPH_SCHEMA);
    db.transaction(() => {
      const upC = db.prepare(
        "INSERT INTO learned_card (card_id, games, wins) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET games = games + excluded.games, wins = wins + excluded.wins",
      );
      for (const [id, c] of cards) upC.run(id, c.games, c.wins);
      const upP = db.prepare(
        "INSERT INTO learned_pair (a, b, games, wins) VALUES (?, ?, ?, ?) ON CONFLICT(a, b) DO UPDATE SET games = games + excluded.games, wins = wins + excluded.wins",
      );
      for (const p of pairs.values()) upP.run(p.a, p.b, p.games, p.wins);
      db.prepare("INSERT OR REPLACE INTO graph_meta (key, value) VALUES ('learned_at', ?)").run(new Date().toISOString());
    })();
  } finally {
    db.close();
  }
  return { games: records.length, cardRows: cards.size, pairRows: pairs.size };
}
