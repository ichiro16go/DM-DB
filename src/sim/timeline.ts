/**
 * Build a step-by-step replay timeline from a GameRecord.
 * Pure TypeScript (no Node APIs) so the browser UI can replay any record directly.
 */
import type { Ability } from "./abilities.js";
import { effectiveCreaturePayment, legalActions, sameAction, type Action } from "./actions.js";
import { spellFaceOf, type SimCard } from "./cards.js";
import { Game, type Event } from "./engine.js";
import { createEventFormatter } from "./log.js";
import type { GameRecord } from "./runner.js";
import { cardOf, cloneState, type GameState, type Phase, type PlayerId } from "./state.js";

export const PHASE_LABEL: Record<Phase, string> = {
  charge: "マナチャージ",
  main: "メイン",
  attack: "攻撃",
  ddd: "D・D・D選択",
  counter: "鬼エンド宣言",
  block: "ブロック選択",
  breakShield: "ブレイク選択",
  save: "シールド・セイバー",
  sBack: "S・バック選択",
  leaveSave: "身代わり破壊選択",
  trigger: "S・トリガー",
  effect: "効果解決",
  over: "決着",
};

export interface LegalChoice {
  action: Action;
  label: string;
  chosen: boolean;
  /** Present when a search agent recorded rollout statistics for this move. */
  winRate?: number;
  trials?: number;
}

export interface StepDecision {
  player: PlayerId;
  phase: Phase;
  action: Action;
  label: string;
  legal: LegalChoice[];
}

export interface StepDiff {
  added: number[];
  paidMana: number[];
  attacker: number | null;
  target: "player" | number | null;
  blocker: number | null;
  destroyed: number[];
  broken: number[];
  triggered: number[];
  moved: number[];
}

export interface ReplayStep {
  index: number;
  turn: number;
  active: PlayerId;
  state: GameState;
  decision: StepDecision | null;
  events: Event[];
  /** Human-readable Japanese lines produced by this step (empty lines stripped). */
  lines: string[];
  /** True for key game milestones (turn start, charge, summon, cast, attack, block, trigger, end). */
  major: boolean;
  diff: StepDiff;
}

const nameOf = (s: GameState, iid: number) => `《${cardOf(s, iid).name}》`;

/** Human-readable Japanese label for any player Action in the context of `s` (before the action runs). */
export function formatAction(s: GameState, a: Action, opts?: { hideHiddenFor?: PlayerId }): string {
  switch (a.type) {
    case "charge":
      return `マナチャージ ${nameOf(s, a.iid)}`;
    case "skipCharge":
      return "マナチャージしない";
    case "summon": {
      const c = cardOf(s, a.iid);
      const effCost = effectiveCreaturePayment(s, s.active, c).cost;
      const costText = effCost !== c.cost ? `コスト${effCost}←${c.cost}` : `コスト${c.cost}`;
      return a.on !== undefined
        ? `進化召喚 ${nameOf(s, a.iid)}（${nameOf(s, a.on)}の上・${costText}）`
        : `召喚 ${nameOf(s, a.iid)}（${costText}）`;
    }
    case "cast": {
      const c = cardOf(s, a.iid);
      const sf = spellFaceOf(c);
      return `呪文 《${sf ? sf.name : c.name}》（コスト${sf ? sf.cost : c.cost}）`;
    }
    case "endMain":
      return "メインフェイズ終了";
    case "attack":
      return `攻撃 ${nameOf(s, a.attacker)} → ${a.target === "player" ? "プレイヤー" : nameOf(s, a.target)}`;
    case "endAttack":
      return "攻撃終了（ターンエンド）";
    case "useDdd":
      return a.on !== undefined
        ? `D・D・D 進化 ${nameOf(s, a.iid)}（${nameOf(s, a.on)}の上）`
        : `D・D・D ${nameOf(s, a.iid)}`;
    case "doneDdd":
      return "D・D・Dを使わない";
    case "useCounter":
      return `鬼エンド詠唱 ${nameOf(s, a.iid)}`;
    case "doneCounter":
      return "鬼エンドを使わない";
    case "block":
      return `ブロック ${nameOf(s, a.blocker)}`;
    case "noBlock":
      return "ブロックしない";
    case "breakShield":
      return `シールド #${a.index + 1} をブレイク`;
    case "save":
      return `シールド・セイバー ${nameOf(s, a.iid)}`;
    case "noSave":
      return "シールド・セイバーを使わない";
    case "useSBack":
      return `S・バック ${nameOf(s, a.iid)}（${nameOf(s, a.discard)} を捨てる）`;
    case "noSBack":
      return "S・バックを使わない";
    case "leaveSave":
      return `身代わり破壊 ${nameOf(s, a.sacrifice)}`;
    case "noLeaveSave":
      return "身代わりを使わない";
    case "useTrigger": {
      const c = cardOf(s, a.iid);
      if (a.as === "spell" && c.spellFace) return `S・トリガー（呪文） 《${c.spellFace.name}》`;
      if (a.as === "creature" && c.spellFace) return `S・トリガー（召喚） ${nameOf(s, a.iid)}`;
      return `S・トリガーを使う ${nameOf(s, a.iid)}`;
    }
    case "doneTriggers":
      return "S・トリガー終了";
    case "resolve": {
      const ab = s.queue.find((q) => q.id === a.id);
      return ab ? `能力を解決 ${nameOf(s, ab.source)}` : `能力 #${a.id} を解決`;
    }
    case "yes":
      return "はい（使う）";
    case "no":
      return "いいえ（使わない）";
    case "mode":
      return `モード ${a.index + 1} を選択`;
    case "pick": {
      if (opts?.hideHiddenFor !== undefined && s.prompt?.type === "pick" && !s.prompt.reveal) {
        const viewer = opts.hideHiddenFor;
        const owner = s.instances[a.iid]!.owner;
        const pl = s.players[owner];
        const sIdx = pl.shields.indexOf(a.iid);
        if (sIdx >= 0) {
          const isEx = pl.battle.some((c) => c.exShield === a.iid);
          return `${owner === viewer ? "自分の" : "相手の"}シールド #${sIdx + 1}${isEx ? "（EXライフ）" : ""} を選択`;
        }
        if (pl.deck.includes(a.iid)) return "山札のカードを選択";
        if (owner !== viewer && pl.hand.includes(a.iid)) return "相手の手札から選択";
      }
      return `対象を選択 ${nameOf(s, a.iid)}`;
    }
    case "donePicking":
      return "対象選択を終了";
  }
}

/** Human-readable description of what `state.prompt` is currently asking. */
export function formatPrompt(s: GameState): string | null {
  const pr = s.prompt;
  if (!pr) return null;
  const who = pr.player === 0 ? "A" : "B";
  switch (pr.type) {
    case "order":
      return `${who}: 解決する能力の順番を選択（待機 ${pr.options.length} 件）`;
    case "optional":
      return `${who}: 「${pr.what}」を使うか選択`;
    case "mode":
      return `${who}: モードを選択（残り ${pr.left} / 全 ${pr.options}）`;
    case "pick":
      return `${who}: 対象を選択（${pr.picked.length} 選択済 / ${pr.min}〜${pr.max} 枚、候補 ${pr.candidates.length}）`;
  }
}

/** Short badge labels for a card chip on the board. */
export function shortAbilityTags(card: SimCard): string[] {
  const out: string[] = [];
  for (const ab of card.abilities) {
    const tag = shortTag(ab);
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

function shortTag(a: Ability): string | null {
  switch (a.kind) {
    case "blocker":
      return "ブロッカー";
    case "guardman":
      return "ガードマン";
    case "breaker":
      return a.shields === "all" ? "WB(全)" : a.shields === 2 ? "WB" : a.shields === 3 ? "TB" : a.shields === 4 ? "QB" : `${a.shields}B`;
    case "speedAttacker":
      return "SA";
    case "machFighter":
      return "MF";
    case "justDiver":
      return "JD";
    case "powerAttacker":
      return `PA+${a.plus}`;
    case "battlePower":
      return `BP+${a.plus}`;
    case "slayer":
      return "スレイヤー";
    case "shieldTrigger":
      return "ST";
    case "gStrike":
      return "GS";
    case "exLife":
      return "EXライフ";
    case "charger":
      return "チャージャー";
    case "poweredBreaker":
      return "PB";
    case "shieldSaver":
      return "セイバー";
    case "unblockable":
      return "アンブロック";
    case "cannotAttack":
      return a.target === "any" ? "攻撃不可" : "P攻撃不可";
    case "cannotBeAttacked":
      return "攻撃されない";
    case "canAttackUntapped":
      return "アンタップ攻撃";
    case "mustAttack":
      return "強制攻撃";
    case "manaTapped":
      return "タップイン";
    case "destroyedTo":
      return a.zone === "mana" ? "破壊→マナ" : "破壊→手札";
    case "triggered":
      return "誘発";
    case "superBonus":
      return "SST";
    case "enterReplace":
      return "メタ置換";
    case "conditionalSa":
      return "条件SA";
    case "noOppShieldAdd":
      return "盾追加不可";
    case "hyperSoulX":
      return "超魂X";
    case "neoEvo":
      return a.gNeo ? "G-NEO" : "NEO";
    case "ddd":
      return `DDD${a.cost}`;
    case "ignoreCannotAttack":
      return "攻撃不可無視";
    case "zRush":
      return "Zラッシュ";
    case "lockOppSpells":
      return a.maxCost !== undefined ? `呪文≦${a.maxCost}封` : "呪文封";
    case "oniTime":
      return a.power ? `鬼タイム+${a.power}` : a.sasageru ? `鬼タイム(ササゲール${a.sasageru})` : "鬼タイム";
    case "oniEndStatic":
      return "鬼エンド";
    case "oniEndCast":
      return "鬼エンド詠唱";
    case "sBack":
      return `S・バック`;
    case "oppEntersTapped":
      return a.battle ? "相手タップイン" : "マナタップイン";
    case "leaveReplaceSacrifice":
      return "身代わり";
    case "lockShieldTrigger":
      return `${a.civs.join("/")}ST封`;
    case "spell":
      return null;
  }
}

function actionMatches(legal: Action, chosen: Action): boolean {
  if (sameAction(legal, chosen)) return true;
  if (legal.type === chosen.type && (legal.type === "summon" || legal.type === "useDdd")) {
    return "iid" in chosen && legal.iid === chosen.iid && legal.on === (chosen as typeof legal).on;
  }
  if (legal.type === chosen.type && (legal.type === "cast" || legal.type === "charge")) {
    return "iid" in chosen && legal.iid === chosen.iid;
  }
  return false;
}

function emptyDiff(): StepDiff {
  return { added: [], paidMana: [], attacker: null, target: null, blocker: null, destroyed: [], broken: [], triggered: [], moved: [] };
}

function computeDiff(events: Event[]): StepDiff {
  const d = emptyDiff();
  for (const e of events) {
    switch (e.t) {
      case "draw":
      case "charge":
        d.added.push(e.iid);
        break;
      case "summon":
        d.added.push(e.iid);
        d.paidMana.push(...e.mana);
        break;
      case "cast":
        d.added.push(e.iid);
        d.paidMana.push(...e.mana);
        break;
      case "attack":
        d.attacker = e.attacker;
        d.target = e.target;
        break;
      case "block":
        d.blocker = e.blocker;
        break;
      case "battle":
        d.destroyed.push(...e.destroyed, ...e.slain);
        break;
      case "break":
        d.broken.push(e.iid);
        break;
      case "trigger":
        d.triggered.push(e.iid);
        break;
      case "exLife":
        if (e.added) d.added.push(e.shield);
        else d.destroyed.push(e.shield);
        break;
      case "save":
        d.destroyed.push(e.iid);
        break;
      case "move":
        if (e.reason === "destroy") d.destroyed.push(e.iid);
        else d.moved.push(e.iid);
        break;
    }
  }
  return d;
}

const MAJOR_ACTIONS = new Set<Action["type"]>([
  "charge",
  "skipCharge",
  "summon",
  "cast",
  "attack",
  "useDdd",
  "useCounter",
  "useSBack",
  "leaveSave",
  "block",
  "save",
  "useTrigger",
]);
const MAJOR_EVENTS = new Set<Event["t"]>(["turn", "summon", "cast", "attack", "block", "battle", "break", "trigger", "save", "end"]);

export function buildTimeline(record: GameRecord): ReplayStep[] {
  const game = new Game({ decks: record.decks, seed: record.seed, config: record.config, first: record.first });
  const formatEvent = createEventFormatter();
  const steps: ReplayStep[] = [];
  let seen = 0;

  const collect = (decision: StepDecision | null, index: number) => {
    const events = game.events.slice(seen);
    seen = game.events.length;
    const lines: string[] = [];
    for (const e of events) {
      for (const line of formatEvent(game.state, e)) {
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
      }
    }
    const major =
      index === 0 ||
      (decision !== null && MAJOR_ACTIONS.has(decision.action.type)) ||
      events.some((e) => MAJOR_EVENTS.has(e.t));
    steps.push({
      index,
      turn: game.state.turn,
      active: game.state.active,
      state: cloneState(game.state),
      decision,
      events,
      lines,
      major,
      diff: computeDiff(events),
    });
  };

  // Step 0: initial board (after setup + turn 1 untap/draw)
  collect(null, 0);

  for (let i = 0; i < record.actions.length; i++) {
    const entry = record.actions[i]!;
    const phaseBefore = game.state.phase;
    const legal = legalActions(game.state);
    const label = formatAction(game.state, entry.action);
    const legalChoices: LegalChoice[] = legal.map((a) => {
      const sc = entry.scores?.find((x) => actionMatches(a, x.action));
      return {
        action: a,
        label: formatAction(game.state, a),
        chosen: actionMatches(a, entry.action),
        ...(sc ? { winRate: sc.winRate, trials: sc.trials } : {}),
      };
    });
    if (entry.scores) {
      legalChoices.sort((a, b) => (b.winRate ?? -1) - (a.winRate ?? -1) || (b.trials ?? 0) - (a.trials ?? 0));
    }
    const decision: StepDecision = {
      player: entry.player,
      phase: phaseBefore,
      action: entry.action,
      label,
      legal: legalChoices,
    };
    game.step(entry.action);
    collect(decision, i + 1);
  }

  return steps;
}
