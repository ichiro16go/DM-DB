/**
 * Imperfect-information Monte Carlo lookahead agent (Phase 1 of docs/sim-ai-plan.md).
 *
 * At each decision with 2+ legal moves:
 *   1. Determinizes hidden cards (own deck+shields, opponent deck+shields+hand) fairly.
 *   2. Allocates `budget` rollouts across legal actions using UCB1, playing each rollout out
 *      with a fast heuristic policy (`greedy`) to game end.
 *   3. Picks the action with the highest empirical win rate and records per-action scores
 *      for the replay viewer.
 */
import { legalActions, sameAction, type Action } from "../actions.js";
import { Game } from "../engine.js";
import { Rng } from "../rng.js";
import { observe, type PlayerView } from "../view.js";
import { chooseBreak, type ActionScore, type Agent, type ChooseContext } from "./agent.js";
import { greedyAgent } from "./greedy.js";

export interface McOptions {
  /** Total rollouts per decision (default 40). */
  budget?: number;
  /** UCB1 exploration constant (default 0.7). */
  exploreC?: number;
  /** Safety cap on actions inside a single rollout (default 400). */
  maxRolloutActions?: number;
  /** Fast policy used inside rollouts (default greedyAgent()). */
  rolloutAgent?: Agent;
  name?: string;
}

export function mcAgent(opts: McOptions = {}): Agent {
  const budget = Math.max(1, opts.budget ?? 40);
  const exploreC = opts.exploreC ?? 0.7;
  const maxRolloutActions = opts.maxRolloutActions ?? 400;
  const rollout = opts.rolloutAgent ?? greedyAgent();
  const name = opts.name ?? (opts.budget && opts.budget !== 40 ? `mc(${opts.budget})` : "mc");

  return {
    name,
    choose(view: PlayerView, legal: Action[], rng: Rng, ctx?: ChooseContext): Action {
      if (legal.length <= 1) return legal[0]!;
      // Face-down shields are indistinguishable; don't waste rollouts on shield index (face-up G城 first).
      if (view.phase === "breakShield") return chooseBreak(legal, view.opponent.faceUpShieldIndexes ?? []);
      if (!ctx?.determinize) return rollout.choose(view, legal, rng);

      const me = view.me;
      const stats = legal.map((action) => ({ action, wins: 0, trials: 0 }));

      const runOne = (idx: number) => {
        const entry = stats[idx]!;
        const det = ctx.determinize!(rng);
        const simRng = new Rng(rng.int(2 ** 31));
        const g = Game.fromState(det, rng.int(2 ** 31), false);
        g.step(entry.action);

        let steps = 0;
        while (!g.over && steps < maxRolloutActions) {
          const p = g.state.decider;
          const moves = legalActions(g.state);
          if (moves.length === 0) break;
          const a = moves.length === 1 ? moves[0]! : rollout.choose(observe(g.state, p), moves, simRng);
          g.step(a);
          steps++;
        }

        entry.trials += 1;
        if (g.over) {
          if (g.state.winner === me) entry.wins += 1;
          else if (g.state.winner === null) entry.wins += 0.5;
        } else {
          // Unfinished rollout within cap: treat as a draw.
          entry.wins += 0.5;
        }
      };

      // Phase 1: sample each candidate once.
      let total = 0;
      for (let i = 0; i < stats.length; i++) {
        runOne(i);
        total++;
      }

      // Phase 2: UCB1 allocation for the remaining budget.
      while (total < budget) {
        const lnTotal = Math.log(total);
        let bestIdx = 0;
        let bestUcb = -Infinity;
        for (let i = 0; i < stats.length; i++) {
          const s = stats[i]!;
          const ucb = s.wins / s.trials + exploreC * Math.sqrt(lnTotal / s.trials);
          if (ucb > bestUcb) {
            bestUcb = ucb;
            bestIdx = i;
          }
        }
        runOne(bestIdx);
        total++;
      }

      // Tie-break with the rollout policy's preferred move.
      const preferred = rollout.choose(view, legal, new Rng(rng.int(2 ** 31)));
      let best = stats[0]!;
      for (const s of stats) {
        const rateS = s.wins / s.trials;
        const rateB = best.wins / best.trials;
        if (
          rateS > rateB + 1e-9 ||
          (Math.abs(rateS - rateB) <= 1e-9 &&
            (s.trials > best.trials || (s.trials === best.trials && sameAction(s.action, preferred) && !sameAction(best.action, preferred))))
        ) {
          best = s;
        }
      }

      if (ctx.recordScores) {
        const scores: ActionScore[] = stats
          .map((s) => ({
            action: s.action,
            wins: s.wins,
            trials: s.trials,
            winRate: Math.round((s.wins / s.trials) * 1000) / 1000,
          }))
          .sort((a, b) => b.winRate - a.winRate || b.trials - a.trials);
        ctx.recordScores(scores);
      }

      return best.action;
    },
  };
}
