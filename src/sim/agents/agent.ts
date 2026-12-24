import type { Action } from "../actions.js";
import type { Rng } from "../rng.js";
import type { GameState } from "../state.js";
import type { PlayerView } from "../view.js";

/** Search agent evaluation for one legal action (recorded optionally in GameRecord for replay analysis). */
export interface ActionScore {
  action: Action;
  wins: number;
  trials: number;
  winRate: number;
}

/** Optional search/logging hooks passed by runner.ts; simple agents ignore this. */
export interface ChooseContext {
  /** Fairly determinized GameState clone (hidden cards shuffled) for lookahead search. */
  determinize?: (rng: Rng) => GameState;
  /** Report per-action evaluation scores so the replay viewer can display why the agent chose a move. */
  recordScores?: (scores: ActionScore[]) => void;
}

/**
 * A player. Gets only its own view of the game and the legal actions, returns one of them.
 * New agents (search-based, Claude …) implement this same interface.
 */
export interface Agent {
  readonly name: string;
  choose(view: PlayerView, legal: Action[], rng: Rng, ctx?: ChooseContext): Action;
}

/**
 * Break-shield choice shared by all agents. Face-down shields are indistinguishable, but a face-up
 * G城 goes to the graveyard (no card for the opponent) and loses its effect, so break it first.
 */
export function chooseBreak(legal: Action[], faceUpIndexes: readonly number[]): Action {
  if (faceUpIndexes.length > 0) {
    const castle = legal.find((a) => a.type === "breakShield" && faceUpIndexes.includes(a.index));
    if (castle) return castle;
  }
  return legal[0]!;
}
