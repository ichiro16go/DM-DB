/**
 * Information Set Monte Carlo Tree Search (ISMCTS) with depth-limited rollouts and a board
 * evaluation function (Phase 2 of docs/sim-ai-plan.md).
 *
 * Compared to flat Monte Carlo (`mc.ts`), ISMCTS builds a multi-ply search tree across both
 * players' decisions (so it reasons about the opponent's counterplay and multi-turn plans)
 * and cuts rollouts off after `rolloutTurns` turns using `evaluateState`, allowing far more
 * iterations in the same wall-clock time.
 */
import { legalActions, sameAction, type Action } from "../actions.js";
import { Game } from "../engine.js";
import { DEFAULT_EVAL_WEIGHTS, evaluateState, type EvalWeights } from "../eval.js";
import { Rng } from "../rng.js";
import type { PlayerId } from "../state.js";
import { observe, type PlayerView } from "../view.js";
import type { ActionScore, Agent, ChooseContext } from "./agent.js";
import { greedyAgent } from "./greedy.js";

export interface IsmctsOptions {
  /** Number of tree search iterations per decision (default 80). */
  budget?: number;
  /** UCB1 exploration constant (default 0.7). */
  exploreC?: number;
  /** Number of additional turns to roll out before calling the board evaluator (default 2). */
  rolloutTurns?: number;
  /** Hard cap on rollout steps after expansion (default 60). */
  maxRolloutActions?: number;
  /** Fast heuristic policy used inside depth-limited rollouts (default greedyAgent()). */
  rolloutAgent?: Agent;
  /** Evaluation weights for leaf estimation (default DEFAULT_EVAL_WEIGHTS). */
  weights?: EvalWeights;
  name?: string;
}

interface MctsNode {
  parent: MctsNode | null;
  action: Action | null;
  /** Player who chose `action` to reach this node (value is tracked from this player's view). */
  decider: PlayerId;
  visits: number;
  availability: number;
  totalValue: number;
  children: Map<string, MctsNode>;
}

const actionKey = (a: Action) => JSON.stringify(a);

function makeNode(parent: MctsNode | null, action: Action | null, decider: PlayerId): MctsNode {
  return { parent, action, decider, visits: 0, availability: 0, totalValue: 0, children: new Map() };
}

export function ismctsAgent(opts: IsmctsOptions = {}): Agent {
  const budget = Math.max(2, opts.budget ?? 80);
  const exploreC = opts.exploreC ?? 0.7;
  const rolloutTurns = opts.rolloutTurns ?? 2;
  const maxRolloutActions = opts.maxRolloutActions ?? 60;
  const rollout = opts.rolloutAgent ?? greedyAgent();
  const weights = opts.weights ?? DEFAULT_EVAL_WEIGHTS;
  const name = opts.name ?? (opts.budget && opts.budget !== 80 ? `ismcts(${opts.budget})` : "ismcts");

  return {
    name,
    choose(view: PlayerView, legal: Action[], rng: Rng, ctx?: ChooseContext): Action {
      if (legal.length <= 1) return legal[0]!;
      if (view.phase === "breakShield") return legal[0]!;
      if (!ctx?.determinize) return rollout.choose(view, legal, rng);

      const me = view.me;
      const root = makeNode(null, null, me);
      const rootKeys = new Set(legal.map(actionKey));

      for (let iter = 0; iter < budget; iter++) {
        const det = ctx.determinize(rng);
        const simRng = new Rng(rng.int(2 ** 31));
        const g = Game.fromState(det, rng.int(2 ** 31), false);
        let node = root;

        // 1. Selection & 2. Expansion
        while (!g.over) {
          const decider = g.state.decider;
          const moves = legalActions(g.state);
          if (moves.length === 0) break;

          // If only 1 legal move exists (or face-down shield choice), advance without branching.
          if (moves.length === 1 || g.state.phase === "breakShield") {
            g.step(moves[0]!);
            continue;
          }

          const untried: { action: Action; key: string }[] = [];
          const availChildren: MctsNode[] = [];
          for (const a of moves) {
            const k = actionKey(a);
            const ch = node.children.get(k);
            if (ch) availChildren.push(ch);
            else untried.push({ action: a, key: k });
          }

          if (untried.length > 0) {
            // Expand one untried move
            const pick = untried[simRng.int(untried.length)]!;
            const child = makeNode(node, pick.action, decider);
            child.availability = 1;
            node.children.set(pick.key, child);
            g.step(pick.action);
            node = child;
            break;
          }

          // All legal moves are expanded: update availability and pick via ISMCTS UCB1
          let bestChild = availChildren[0]!;
          let bestUcb = -Infinity;
          for (const ch of availChildren) {
            ch.availability += 1;
            const ucb = ch.totalValue / ch.visits + exploreC * Math.sqrt(Math.log(Math.max(1, ch.availability)) / ch.visits);
            if (ucb > bestUcb) {
              bestUcb = ucb;
              bestChild = ch;
            }
          }
          g.step(bestChild.action!);
          node = bestChild;
        }

        // 3. Depth-limited rollout + board evaluation
        const turnCap = g.state.turn + rolloutTurns;
        let steps = 0;
        while (!g.over && steps < maxRolloutActions && g.state.turn <= turnCap) {
          const p = g.state.decider;
          const moves = legalActions(g.state);
          if (moves.length === 0) break;
          const a = moves.length === 1 ? moves[0]! : rollout.choose(observe(g.state, p), moves, simRng);
          g.step(a);
          steps++;
        }

        // Value from player 0's perspective in [0, 1]
        const p0Value = evaluateState(g.state, 0, weights);

        // 4. Backpropagation
        let cur: MctsNode | null = node;
        while (cur !== null) {
          cur.visits += 1;
          cur.totalValue += cur.decider === 0 ? p0Value : 1 - p0Value;
          cur = cur.parent;
        }
      }

      // Pick the root child with the highest visit count (tie-break: win rate, then rollout preference)
      const rootChildren = [...root.children.entries()]
        .filter(([k]) => rootKeys.has(k))
        .map(([, ch]) => ch);

      if (rootChildren.length === 0) return rollout.choose(view, legal, rng);

      const preferred = rollout.choose(view, legal, new Rng(rng.int(2 ** 31)));
      let best = rootChildren[0]!;
      for (const ch of rootChildren) {
        const rateCh = ch.totalValue / ch.visits;
        const rateBest = best.totalValue / best.visits;
        if (
          ch.visits > best.visits ||
          (ch.visits === best.visits &&
            (rateCh > rateBest + 1e-9 ||
              (Math.abs(rateCh - rateBest) <= 1e-9 && sameAction(ch.action!, preferred) && !sameAction(best.action!, preferred))))
        ) {
          best = ch;
        }
      }

      if (ctx.recordScores) {
        const scores: ActionScore[] = rootChildren
          .map((ch) => ({
            action: ch.action!,
            wins: Math.round(ch.totalValue * 100) / 100,
            trials: ch.visits,
            winRate: Math.round((ch.totalValue / ch.visits) * 1000) / 1000,
          }))
          .sort((a, b) => b.trials - a.trials || b.winRate - a.winRate);
        ctx.recordScores(scores);
      }

      return best.action!;
    },
  };
}
