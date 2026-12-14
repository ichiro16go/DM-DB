/**
 * Information Set Monte Carlo Tree Search (ISMCTS) with PUCT policy priors, depth-limited
 * rollouts, and a board evaluation function (Phase 2+ of docs/sim-ai-plan.md).
 *
 * Improvements over basic UCB1 ISMCTS:
 *   - Policy Prior (PUCT): uses the fast heuristic policy (`greedy`) and simple move-type
 *     priors to order expansion and bias search toward promising lines, avoiding wasted budget
 *     on dominated moves when branching factor is high.
 *   - `analyzePosition`: exposes per-move win rates, visit counts, and principal variations (PV)
 *     for interactive position analysis in the web UI.
 */
import { legalActions, sameAction, type Action } from "../actions.js";
import { determinizeState, Game } from "../engine.js";
import { DEFAULT_EVAL_WEIGHTS, evaluateState, type EvalWeights } from "../eval.js";
import { Rng } from "../rng.js";
import type { GameState, PlayerId } from "../state.js";
import { formatAction } from "../timeline.js";
import { observe, type PlayerView } from "../view.js";
import type { ActionScore, Agent, ChooseContext } from "./agent.js";
import { greedyAgent } from "./greedy.js";

export interface IsmctsOptions {
  /** Number of tree search iterations per decision (default 100). */
  budget?: number;
  /** PUCT exploration constant (default 1.25). */
  exploreC?: number;
  /** Number of additional turns to roll out before calling the board evaluator (default 2). */
  rolloutTurns?: number;
  /** Hard cap on rollout steps after expansion (default 60). */
  maxRolloutActions?: number;
  /** Fast heuristic policy used for priors and depth-limited rollouts (default greedyAgent()). */
  rolloutAgent?: Agent;
  /** Evaluation weights for leaf estimation (default DEFAULT_EVAL_WEIGHTS). */
  weights?: EvalWeights;
  name?: string;
}

export interface AnalyzedMove extends ActionScore {
  label: string;
  /** Principal variation (most-visited line starting from this move). */
  pv: string[];
}

interface MctsNode {
  parent: MctsNode | null;
  action: Action | null;
  decider: PlayerId;
  prior: number;
  visits: number;
  availability: number;
  totalValue: number;
  children: Map<string, MctsNode>;
}

const actionKey = (a: Action) => JSON.stringify(a);

function makeNode(parent: MctsNode | null, action: Action | null, decider: PlayerId, prior: number): MctsNode {
  return { parent, action, decider, prior, visits: 0, availability: 0, totalValue: 0, children: new Map() };
}

/**
 * Compute lightweight PUCT prior probabilities over `moves` using the rollout policy's top pick
 * plus move-category heuristics so high-value moves are expanded and explored first.
 */
function computePriors(view: PlayerView, moves: Action[], rollout: Agent, rng: Rng): Map<string, number> {
  const preferred = rollout.choose(view, moves, rng);
  const raw = moves.map((a) => {
    let w = 1.0;
    if (sameAction(a, preferred)) w += 2.6;
    switch (a.type) {
      case "summon":
      case "cast":
      case "useTrigger":
      case "attack":
        w += 0.6;
        break;
      case "charge":
      case "block":
      case "save":
        w += 0.4;
        break;
      case "skipCharge":
        w *= view.self.mana.length >= 6 ? 1.0 : 0.4;
        break;
      case "endMain":
      case "endAttack":
        w *= 0.6;
        break;
    }
    return { key: actionKey(a), w };
  });
  const sum = raw.reduce((acc, x) => acc + x.w, 0) || 1;
  const map = new Map<string, number>();
  for (const x of raw) map.set(x.key, x.w / sum);
  return map;
}

function runSearch(
  view: PlayerView,
  legal: Action[],
  rng: Rng,
  determinize: (r: Rng) => GameState,
  opts: Required<Pick<IsmctsOptions, "budget" | "exploreC" | "rolloutTurns" | "maxRolloutActions" | "rolloutAgent" | "weights">>,
): { root: MctsNode; rootChildren: MctsNode[]; preferred: Action } {
  const me = view.me;
  const root = makeNode(null, null, me, 1);
  const rootKeys = new Set(legal.map(actionKey));
  const rootPriors = computePriors(view, legal, opts.rolloutAgent, new Rng(rng.int(2 ** 31)));

  for (let iter = 0; iter < opts.budget; iter++) {
    const det = determinize(rng);
    const simRng = new Rng(rng.int(2 ** 31));
    const g = Game.fromState(det, rng.int(2 ** 31), false);
    let node = root;

    // 1. Selection & 2. Expansion (PUCT)
    while (!g.over) {
      const decider = g.state.decider;
      const moves = legalActions(g.state);
      if (moves.length === 0) break;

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
        // Order expansion by prior probability (highest prior expanded first)
        const priors = node === root ? rootPriors : computePriors(observe(g.state, decider), moves, opts.rolloutAgent, simRng);
        let pick = untried[0]!;
        let bestPrior = -1;
        for (const u of untried) {
          const p = priors.get(u.key) ?? 1 / moves.length;
          if (p > bestPrior) {
            bestPrior = p;
            pick = u;
          }
        }
        const child = makeNode(node, pick.action, decider, bestPrior);
        child.availability = 1;
        node.children.set(pick.key, child);
        g.step(pick.action);
        node = child;
        break;
      }

      // All legal moves are expanded: PUCT selection using ISMCTS availability
      let bestChild = availChildren[0]!;
      let bestScore = -Infinity;
      for (const ch of availChildren) {
        ch.availability += 1;
        const q = ch.totalValue / ch.visits;
        const u = opts.exploreC * ch.prior * (Math.sqrt(ch.availability) / (1 + ch.visits));
        const score = q + u;
        if (score > bestScore) {
          bestScore = score;
          bestChild = ch;
        }
      }
      g.step(bestChild.action!);
      node = bestChild;
    }

    // 3. Depth-limited rollout + board evaluation
    const turnCap = g.state.turn + opts.rolloutTurns;
    let steps = 0;
    while (!g.over && steps < opts.maxRolloutActions && g.state.turn <= turnCap) {
      const p = g.state.decider;
      const moves = legalActions(g.state);
      if (moves.length === 0) break;
      const a = moves.length === 1 ? moves[0]! : opts.rolloutAgent.choose(observe(g.state, p), moves, simRng);
      g.step(a);
      steps++;
    }

    const p0Value = evaluateState(g.state, 0, opts.weights);

    // 4. Backpropagation
    let cur: MctsNode | null = node;
    while (cur !== null) {
      cur.visits += 1;
      cur.totalValue += cur.decider === 0 ? p0Value : 1 - p0Value;
      cur = cur.parent;
    }
  }

  const rootChildren = [...root.children.entries()]
    .filter(([k]) => rootKeys.has(k))
    .map(([, ch]) => ch);
  const preferred = opts.rolloutAgent.choose(view, legal, new Rng(rng.int(2 ** 31)));
  return { root, rootChildren, preferred };
}

/** Extract the principal variation (most-visited line) from a root child using a sample state. */
function extractPv(state: GameState, child: MctsNode, maxPlies = 6): string[] {
  const g = Game.fromState(determinizeState(state, state.decider, new Rng(1)), 1, false);
  const pv: string[] = [];
  let cur: MctsNode | undefined = child;
  for (let ply = 0; ply < maxPlies && cur?.action && !g.over; ply++) {
    const moves = legalActions(g.state);
    if (!moves.some((m) => sameAction(m, cur!.action!))) break;
    const who = g.state.decider === 0 ? "A" : "B";
    pv.push(`${who}: ${formatAction(g.state, cur.action)}`);
    g.step(cur.action);
    // Advance forced single-move steps silently
    let guard = 0;
    while (!g.over && guard++ < 12) {
      const nextMoves = legalActions(g.state);
      if (nextMoves.length === 1) g.step(nextMoves[0]!);
      else break;
    }
    // Follow most-visited child in tree
    let bestNext: MctsNode | undefined;
    for (const ch of cur.children.values()) {
      if (!bestNext || ch.visits > bestNext.visits) bestNext = ch;
    }
    cur = bestNext;
  }
  return pv;
}

/**
 * Interactive position analysis for the web UI ("検討モード"):
 * runs ISMCTS on `state` and returns ranked moves with win rates, visit counts, and PV lines.
 */
export function analyzePosition(state: GameState, opts: IsmctsOptions & { seed?: number } = {}): AnalyzedMove[] {
  if (state.phase === "over") return [];
  const legal = legalActions(state);
  if (legal.length === 0) return [];
  const viewer = state.decider;
  const view = observe(state, viewer);
  if (legal.length === 1) {
    return [{ action: legal[0]!, label: formatAction(state, legal[0]!), wins: 1, trials: 1, winRate: evaluateState(state, viewer, opts.weights), pv: [`${viewer === 0 ? "A" : "B"}: ${formatAction(state, legal[0]!)}`] }];
  }

  const rng = new Rng(opts.seed ?? 42);
  const fullOpts = {
    budget: Math.max(legal.length + 1, opts.budget ?? 120),
    exploreC: opts.exploreC ?? 1.25,
    rolloutTurns: opts.rolloutTurns ?? 2,
    maxRolloutActions: opts.maxRolloutActions ?? 60,
    rolloutAgent: opts.rolloutAgent ?? greedyAgent(),
    weights: opts.weights ?? DEFAULT_EVAL_WEIGHTS,
  };
  const { rootChildren } = runSearch(view, legal, rng, (r) => determinizeState(state, viewer, r), fullOpts);

  return rootChildren
    .map((ch) => ({
      action: ch.action!,
      label: formatAction(state, ch.action!),
      wins: Math.round(ch.totalValue * 100) / 100,
      trials: ch.visits,
      winRate: Math.round((ch.totalValue / ch.visits) * 1000) / 1000,
      pv: extractPv(state, ch),
    }))
    .sort((a, b) => b.trials - a.trials || b.winRate - a.winRate);
}

export function ismctsAgent(opts: IsmctsOptions = {}): Agent {
  const fullOpts = {
    budget: Math.max(2, opts.budget ?? 100),
    exploreC: opts.exploreC ?? 1.25,
    rolloutTurns: opts.rolloutTurns ?? 2,
    maxRolloutActions: opts.maxRolloutActions ?? 60,
    rolloutAgent: opts.rolloutAgent ?? greedyAgent(),
    weights: opts.weights ?? DEFAULT_EVAL_WEIGHTS,
  };
  const name = opts.name ?? (opts.budget && opts.budget !== 100 ? `ismcts(${opts.budget})` : "ismcts");

  return {
    name,
    choose(view: PlayerView, legal: Action[], rng: Rng, ctx?: ChooseContext): Action {
      if (legal.length <= 1) return legal[0]!;
      if (view.phase === "breakShield") return legal[0]!;
      // Indistinguishable face-down shield pick (all candidates hidden shields, no donePicking choice): skip search.
      if (
        view.phase === "effect" &&
        view.prompt?.type === "pick" &&
        view.prompt.candidates.every((c) => c.zone === "shield" && c.card === null) &&
        !legal.some((a) => a.type === "donePicking")
      ) {
        return legal[0]!;
      }
      if (!ctx?.determinize) return fullOpts.rolloutAgent.choose(view, legal, rng);

      const { rootChildren, preferred } = runSearch(view, legal, rng, ctx.determinize, fullOpts);
      if (rootChildren.length === 0) return preferred;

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
