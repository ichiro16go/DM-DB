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
import {
  findCardRule,
  hasActiveLockOnBoard,
  hasCardRole,
  hasOpponentCheatMeta,
  opponentShowsCheatThreat,
  opponentShowsCounterThreat,
  type DeckPlan,
} from "../plan.js";
import { Rng } from "../rng.js";
import { other, type GameState, type PlayerId } from "../state.js";
import { formatAction } from "../timeline.js";
import { observe, type PlayerView } from "../view.js";
import { chooseBreak, type ActionScore, type Agent, type ChooseContext } from "./agent.js";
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
  /** Optional deck-level strategic plan ("大局観") applied to this agent's search, priors, and leaf eval. */
  plan?: DeckPlan;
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

/** Hard cap on engine steps while descending the tree, so an engine loop cannot hang the search (and the browser tab). */
const MAX_TREE_STEPS = 1000;

const actionKey = (a: Action) => JSON.stringify(a);

function makeNode(parent: MctsNode | null, action: Action | null, decider: PlayerId, prior: number): MctsNode {
  return { parent, action, decider, prior, visits: 0, availability: 0, totalValue: 0, children: new Map() };
}

/**
 * Compute lightweight PUCT prior probabilities over `moves` using the rollout policy's top pick
 * plus move-category heuristics (and optional DeckPlan guidance) so high-value moves are
 * expanded and explored first without starving strategic "hold / endMain" lines.
 */
function computePriors(
  view: PlayerView,
  moves: Action[],
  rollout: Agent,
  rng: Rng,
  plan?: DeckPlan,
): Map<string, number> {
  const preferred = rollout.choose(view, moves, rng);
  const oppCheatMeta = plan ? hasOpponentCheatMeta(view) : false;
  const oppThreat = plan ? opponentShowsCheatThreat(view) : false;
  const oppCounter = plan ? opponentShowsCounterThreat(view) : false;
  const holdVsCounter = Boolean(plan?.holdAttackVsCounter && oppCounter && !hasActiveLockOnBoard(view));
  let relaxEndMain = false;

  const handCard = (iid: number) =>
    view.hand.find((h) => h.iid === iid)?.card ?? view.self.mana.find((m) => m.iid === iid)?.card;
  const countInHand = (name: string) => view.hand.filter((h) => h.card.name === name).length;

  const raw = moves.map((a) => {
    let w = 1.0;
    if (sameAction(a, preferred)) w += 2.6;
    switch (a.type) {
      case "summon":
      case "summonFromMana": {
        w += 0.6;
        if (plan) {
          const c = handCard(a.iid);
          if (c) {
            const rule = findCardRule(plan, c);
            if (rule?.roles.includes("early") && view.turn <= (rule.preferEarlyUntilTurn ?? 3)) {
              w += 0.8;
            }
            if (rule?.roles.includes("cheat_engine") && oppCheatMeta) {
              w *= 0.45;
              relaxEndMain = true;
            }
            if (rule?.roles.includes("reactive_meta") && view.opponent.shieldCount > 2 && !oppThreat) {
              const hasSBack = c.abilities.some((ab) => ab.kind === "sBack");
              if ((hasSBack && view.self.shieldCount >= 1 && countInHand(c.name) <= 1) || view.turn < (rule.holdUntilTurn ?? 3)) {
                w *= 0.45;
                relaxEndMain = true;
              }
            }
          }
        }
        break;
      }
      case "cast": {
        w += 0.6;
        if (plan) {
          const c = handCard(a.iid);
          if (c && hasCardRole(plan, c, "cheat_engine") && oppCheatMeta) {
            w *= 0.35;
            relaxEndMain = true;
          } else if (c && hasCardRole(plan, c, "early") && view.turn <= (findCardRule(plan, c)?.preferEarlyUntilTurn ?? 3)) {
            w += 0.7;
          }
        }
        break;
      }
      case "useTrigger":
        w += 0.6;
        break;
      case "attack":
        w += 0.6;
        if (holdVsCounter && a.target === "player" && view.opponent.shieldCount > 0) {
          w *= 0.55;
        }
        break;
      case "useCounter":
        w += plan?.style === "oni_aggro" ? 1.2 : 0.6;
        break;
      case "charge": {
        w += 0.4;
        if (plan) {
          const c = handCard(a.iid);
          if (c) {
            const rule = findCardRule(plan, c);
            if (rule?.roles.includes("key_keep") && countInHand(c.name) <= (rule.keepInHand ?? 1)) {
              w *= 0.3;
            }
          }
        }
        break;
      }
      case "block":
      case "save":
        w += 0.4;
        break;
      case "skipCharge": {
        const target = plan?.targetMana ?? 6;
        w *= view.self.mana.length >= target ? 1.1 : 0.4;
        break;
      }
      case "endMain":
        w *= 0.6;
        break;
      case "endAttack":
        w *= holdVsCounter ? 1.15 : 0.6;
        break;
    }
    return { action: a, key: actionKey(a), w };
  });

  if (relaxEndMain) {
    for (const x of raw) {
      if (x.action.type === "endMain") x.w = Math.max(x.w, 1.3);
    }
  }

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
  opts: Required<Pick<IsmctsOptions, "budget" | "exploreC" | "rolloutTurns" | "maxRolloutActions" | "rolloutAgent" | "weights">> & {
    oppRolloutAgent: Agent;
    plan?: DeckPlan;
  },
): { root: MctsNode; rootChildren: MctsNode[]; preferred: Action } {
  const me = view.me;
  const root = makeNode(null, null, me, 1);
  const rootKeys = new Set(legal.map(actionKey));
  const rootPriors = computePriors(view, legal, opts.rolloutAgent, new Rng(rng.int(2 ** 31)), opts.plan);

  for (let iter = 0; iter < opts.budget; iter++) {
    const det = determinize(rng);
    const simRng = new Rng(rng.int(2 ** 31));
    const g = Game.fromState(det, rng.int(2 ** 31), false);
    let node = root;

    // 1. Selection & 2. Expansion (PUCT)
    let treeSteps = 0;
    while (!g.over && treeSteps++ < MAX_TREE_STEPS) {
      const decider = g.state.decider;
      const moves = legalActions(g.state);
      if (moves.length === 0) break;

      if (moves.length === 1) {
        g.step(moves[0]!);
        continue;
      }
      if (g.state.phase === "breakShield") {
        const opp = g.state.players[other(g.state.active)];
        const faceUp = opp.shields.flatMap((iid, i) => (opp.faceUpShields.includes(iid) ? [i] : []));
        g.step(chooseBreak(moves, faceUp));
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
        const priors =
          node === root
            ? rootPriors
            : computePriors(
                observe(g.state, decider),
                moves,
                decider === me ? opts.rolloutAgent : opts.oppRolloutAgent,
                simRng,
                decider === me ? opts.plan : undefined,
              );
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
      const agent = p === me ? opts.rolloutAgent : opts.oppRolloutAgent;
      const a = moves.length === 1 ? moves[0]! : agent.choose(observe(g.state, p), moves, simRng);
      g.step(a);
      steps++;
    }

    const myValue = evaluateState(g.state, me, opts.weights, opts.plan);
    const p0Value = me === 0 ? myValue : 1 - myValue;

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
    rolloutAgent: opts.rolloutAgent ?? greedyAgent(opts.plan ? { plan: opts.plan } : {}),
    oppRolloutAgent: opts.rolloutAgent ?? greedyAgent(),
    weights: opts.weights ?? DEFAULT_EVAL_WEIGHTS,
    plan: opts.plan,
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
    rolloutAgent: opts.rolloutAgent ?? greedyAgent(opts.plan ? { plan: opts.plan } : {}),
    oppRolloutAgent: opts.rolloutAgent ?? greedyAgent(),
    weights: opts.weights ?? DEFAULT_EVAL_WEIGHTS,
    plan: opts.plan,
  };
  const baseName = opts.budget && opts.budget !== 100 ? `ismcts(${opts.budget})` : "ismcts";
  const name = opts.name ?? (opts.plan ? `${baseName}+plan` : baseName);

  return {
    name,
    choose(view: PlayerView, legal: Action[], rng: Rng, ctx?: ChooseContext): Action {
      if (legal.length <= 1) return legal[0]!;
      if (view.phase === "breakShield") return chooseBreak(legal, view.opponent.faceUpShieldIndexes ?? []);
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
