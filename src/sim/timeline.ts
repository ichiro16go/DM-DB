/**
 * Build a step-by-step replay timeline from a GameRecord.
 * Pure TypeScript (no Node APIs) so the browser UI can replay any record directly.
 */
import type { Ability } from "./abilities.js";
import {
  counterKind,
  effectiveCastlePayment,
  effectiveCreaturePayment,
  effectiveSpellPayment,
  legalActions,
  sameAction,
  type Action,
  type CounterKind,
} from "./actions.js";
import { spellFaceOf, type SimCard } from "./cards.js";
import { Game, type Event } from "./engine.js";
import { createEventFormatter, modeTextOf } from "./log.js";
import type { GameRecord } from "./runner.js";
import { activeCard, cardOf, cloneState, isElementActive, other, type GameState, type Phase, type PlayerId } from "./state.js";

export const PHASE_LABEL: Record<Phase, string> = {
  charge: "マナチャージ",
  main: "メイン",
  attack: "攻撃",
  revChange: "革命チェンジ",
  invasion: "侵略選択",
  ddd: "D・D・D選択",
  counter: "攻撃時の手札カウンター",
  block: "ブロック選択",
  battleRedirect: "バトル肩代わり",
  breakShield: "ブレイク選択",
  save: "シールド・セイバー",
  sBack: "S・バック選択",
  leaveSave: "身代わり破壊選択",
  evoBase: "進化元選択",
  fieldUnder: "フィールドの下に置く選択",
  mugetsu: "無月の門",
  trigger: "S・トリガー",
  effect: "効果解決",
  over: "決着",
};

const COUNTER_LABEL: Record<CounterKind, string> = {
  oniEnd: "鬼エンド",
  gyakuten: "逆転撃",
  ninja: "ニンジャ・ストライク",
};

/** Names of the abilities the deciding player can use in the counter step (e.g. 「逆転撃／ニンジャ・ストライク」). */
function counterNames(s: GameState): string {
  const kinds = s.players[s.decider].hand.map((iid) => counterKind(s, s.decider, iid)).filter((k) => k !== null);
  return [...new Set(kinds)].map((k) => COUNTER_LABEL[k]).join("／") || "カウンター";
}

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
      const effCost = effectiveCreaturePayment(s, s.active, c, { bad: a.bad, sacrifices: a.sacrifices }).cost;
      const costText = effCost !== c.cost ? `コスト${effCost}←${c.cost}` : `コスト${c.cost}`;
      const tags: string[] = [];
      if (a.bad) tags.push("B・A・D");
      if (a.sacrifices?.length) tags.push(`ササゲール×${a.sacrifices.length}`);
      const tagStr = tags.length ? `[${tags.join("/")}] ` : "";
      return a.on !== undefined
        ? `${tagStr}進化召喚 ${nameOf(s, a.iid)}（${nameOf(s, a.on)}の上・${costText}）`
        : `${tagStr}召喚 ${nameOf(s, a.iid)}（${costText}）`;
    }
    case "summonFromMana": {
      const c = cardOf(s, a.iid);
      const effCost = effectiveCreaturePayment(s, s.active, c).cost;
      const costText = effCost !== c.cost ? `コスト${effCost}←${c.cost}` : `コスト${c.cost}`;
      return a.on !== undefined ? `マナ進化召喚 ${nameOf(s, a.iid)}（${nameOf(s, a.on)}の上・${costText}）` : `マナ召喚 ${nameOf(s, a.iid)}（${costText}）`;
    }
    case "summonFromHyperspatial": {
      const c = cardOf(s, a.iid);
      const effCost = effectiveCreaturePayment(s, s.active, c).cost;
      return `超次元召喚 ${nameOf(s, a.iid)}（コスト${effCost}）`;
    }
    case "abyssRush": {
      const c = cardOf(s, a.iid);
      const effCost = effectiveCreaturePayment(s, s.active, c).cost;
      return `アビスラッシュ ${nameOf(s, a.iid)}（墓地から・コスト${effCost}）`;
    }
    case "pandoraShift": {
      return `パンドラ・シフト ${nameOf(s, a.iid)}（超次元へ）`;
    }
    case "cast": {
      const c = cardOf(s, a.iid);
      const sf = spellFaceOf(c);
      const effCost = sf ? effectiveSpellPayment(s, s.active, sf, { bads: a.bads }).cost : c.cost;
      return `${a.bads ? "[B・A・D・S] " : ""}呪文 《${sf ? sf.name : c.name}》（コスト${effCost}）`;
    }
    case "playCastle": {
      const c = cardOf(s, a.iid);
      const effCost = effectiveCastlePayment(s, s.active, c).cost;
      return `G城 ${nameOf(s, a.iid)}（コスト${effCost}）`;
    }
    case "playElement": {
      const c = cardOf(s, a.iid);
      const effCost = effectiveCastlePayment(s, s.active, c).cost;
      return `${c.type === "field" ? "フィールド" : "タマシード"} ${nameOf(s, a.iid)}（コスト${effCost}）`;
    }
    case "endMain":
      return "メインフェイズ終了";
    case "attack":
      return `攻撃 ${nameOf(s, a.attacker)} → ${a.target === "player" ? "プレイヤー" : nameOf(s, a.target)}`;
    case "endAttack":
      return "攻撃終了（ターンエンド）";
    case "revChange":
      return `革命チェンジ ${nameOf(s, a.iid)}`;
    case "noRevChange":
      return "革命チェンジしない";
    case "invade":
      return `侵略 ${nameOf(s, a.iid)}`;
    case "doneInvasion":
      return "侵略しない";
    case "useDdd":
      return a.on !== undefined ? `D・D・D 進化 ${nameOf(s, a.iid)}（${nameOf(s, a.on)}の上）` : `D・D・D ${nameOf(s, a.iid)}`;
    case "doneDdd":
      return "D・D・Dを使わない";
    case "useCounter": {
      const kind = counterKind(s, s.decider, a.iid);
      return `${kind ? COUNTER_LABEL[kind] : "カウンター"} ${nameOf(s, a.iid)}`;
    }
    case "doneCounter":
      return `${counterNames(s)}を使わない`;
    case "block":
      return `ブロック ${nameOf(s, a.blocker)}`;
    case "noBlock":
      return "ブロックしない";
    case "redirectBattle":
      return `バトル肩代わり ${nameOf(s, a.iid)}`;
    case "noRedirectBattle":
      return "バトルを肩代わりしない";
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
    case "pickEvoBase": {
      const pe = s.pendingEvos[0];
      const evoName = pe ? nameOf(s, pe.iid) : "進化クリーチャー";
      return `進化元を選択 ${nameOf(s, a.on)}（${evoName} を重ねる）`;
    }
    case "noEvoBase": {
      const pe = s.pendingEvos[0];
      return pe ? `進化せずに出す ${nameOf(s, pe.iid)}` : "進化せずに出す";
    }
    case "fieldUnder": {
      const pf = s.pendingFieldUnder[0];
      const fieldC = pf ? s.players[pf.player].battle.find((c) => c.iid === a.field) : undefined;
      const underLen = fieldC?.under?.length ?? 0;
      return `${nameOf(s, a.field)} の下に置く（現在${underLen}枚・1ドロー）`;
    }
    case "noFieldUnder":
      return "下に置かず墓地に置く";
    case "useMugetsu":
      return `無月の門で召喚 ${nameOf(s, a.iid)}`;
    case "doneMugetsu":
      return "無月の門を使わない";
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
    case "mode": {
      const srcCard = s.exec ? cardOf(s, s.exec.ability.source) : null;
      const text = srcCard ? modeTextOf(srcCard, a.index) : `モード ${a.index + 1}`;
      return `モード ${a.index + 1}：${text}`;
    }
    case "chooseNumber": {
      if (s.prompt?.type === "chooseNumber" && s.prompt.what === "declareCostDestroyLock") {
        const opp = other(s.prompt.player);
        const hits = s.players[opp].battle.filter((c) => isElementActive(c) && cardOf(s, c.iid).cost === a.n).length;
        return hits > 0 ? `数字 ${a.n} を選ぶ（${hits}体破壊）` : `数字 ${a.n} を選ぶ`;
      }
      return `数字 ${a.n} を選ぶ`;
    }
    case "pick": {
      if (opts?.hideHiddenFor !== undefined && s.prompt?.type === "pick" && !s.prompt.reveal) {
        const viewer = opts.hideHiddenFor;
        const owner = s.instances[a.iid]!.owner;
        const pl = s.players[owner];
        const sIdx = pl.shields.indexOf(a.iid);
        if (sIdx >= 0 && !pl.faceUpShields.includes(a.iid)) {
          const isEx = pl.battle.some((c) => c.exShield === a.iid);
          return `${owner === viewer ? "自分の" : "相手の"}シールド #${sIdx + 1}${isEx ? "（EXライフ）" : ""} を選択`;
        }
        if (pl.deck.includes(a.iid)) return "山札のカードを選択";
        if (owner !== viewer && pl.hand.includes(a.iid)) return "相手の手札から選択";
      }
      const owner = s.instances[a.iid]!.owner;
      const host = s.players[owner].battle.find((c) => c.under?.includes(a.iid));
      if (host) return `対象を選択 ${nameOf(s, a.iid)}（${nameOf(s, host.iid)}の下）`;
      return `対象を選択 ${nameOf(s, a.iid)}`;
    }
    case "donePicking":
      return "対象選択を終了";
  }
}

function describeOptionalStep(s: GameState, what: string): string {
  const f = s.exec;
  if (what === "finalDeclaration") return "終極宣言を使いますか？（ゲーム中1度のみ）";
  if (what === "ability") return "この能力を使いますか？";
  if (what === "draw") return "カードを引きますか？";
  if (what === "drawEqualHand") return `手札と同じ枚数（${f ? s.players[f.ability.controller].hand.length : "?"}枚）のカードを引きますか？`;
  if (what === "manaEqualMana") return `マナと同じ枚数（${f ? s.players[f.ability.controller].mana.length : "?"}枚）山札の上からマナに置きますか？`;
  if (what === "manaFromDeck") return "山札の上からマナゾーンに置きますか？";
  if (what === "mill") return "山札の上から墓地に置きますか？";
  if (what === "untap") return "このクリーチャーをアンタップしますか？";
  if (what === "toBattle") return "墓地からタップしてバトルゾーンに出しますか？";
  if (what === "select" && f?.steps) {
    const cur = f.steps[f.pc];
    const next = f.steps[f.pc + 1];
    if (cur?.op === "select") {
      if (cur.from.zone === "shield" && next?.op === "toHand") return "自分のシールドを1つ手札に加えますか？";
      if (cur.from.zone === "hand" && !next) return "自分の手札を1枚表向きにしますか？";
      if (cur.from.zone === "hand" && next?.op === "select") return "自分の手札を1枚表向きにしますか？（同コスト相手バウンス用）";
      if (cur.from.zone === "battle" && cur.from.owner === "self" && next?.op === "toMana") {
        return `自分の${cur.from.filter?.race ? `${cur.from.filter.race}` : "クリーチャー"}を1体マナゾーンに置きますか？`;
      }
    }
  }
  return `この効果（${what}）を使いますか？`;
}

function describePickPrompt(s: GameState, pr: Extract<NonNullable<GameState["prompt"]>, { type: "pick" }>): string {
  const range = pr.min === pr.max ? `${pr.max}枚` : `${pr.min}〜${pr.max}枚`;
  const prog = `（${pr.picked.length}選択済 / ${range}）`;
  if (pr.lookTop) {
    if (pr.lookTop.to === "mekraid") return `メクレイド：コストを支払わずに実行するカードを選択${prog}`;
    if (pr.lookTop.to === "battle") return `山札の上から見たカードからバトルゾーンに出すクリーチャーを選択${prog}`;
    const restLabel = pr.lookTop.rest === "mana" ? "残りはマナへ" : pr.lookTop.rest === "graveyard" ? "残りは墓地へ" : "残りは山札の下へ";
    return `山札の上から見たカードから手札に加えるカードを選択（${restLabel}）${prog}`;
  }
  const f = s.exec;
  const cur = f?.steps?.[f.pc];
  const next = f?.steps?.[f.pc + 1];
  if (cur?.op === "select") {
    const ownerLabel = cur.from.owner === "self" ? "自分の" : cur.from.owner === "opponent" ? "相手の" : "";
    const zoneLabel = {
      battle: "バトルゾーン",
      hand: "手札",
      handOrMana: "手札かマナゾーン",
      mana: "マナゾーン",
      graveyard: "墓地",
      handOrGrave: "手札または墓地",
      shield: "シールド",
      deck: "山札",
    }[cur.from.zone];
    if (pr.as.startsWith("__discard")) return `${ownerLabel}手札から捨てるカードを選択${prog}`;
    if (next?.op === "destroy") return `破壊する${ownerLabel}クリーチャーを選択${prog}`;
    if (next?.op === "toHand") return `${ownerLabel}${zoneLabel}から手札に戻す／加えるカードを選択${prog}`;
    if (next?.op === "toBattle") return `${ownerLabel}${zoneLabel}からバトルゾーンに出すクリーチャーを選択${prog}`;
    if (next?.op === "toMana") return `${ownerLabel}${zoneLabel}からマナゾーンに置くカードを選択${prog}`;
    if (next?.op === "toGraveyard") return `${ownerLabel}${zoneLabel}から墓地に置くカードを選択${prog}`;
    if (next?.op === "toShield") return `${ownerLabel}${zoneLabel}からシールド化するカードを選択${prog}`;
    if (next?.op === "toDeckBottom") return `${ownerLabel}${zoneLabel}から山札の下に置くカードを選択${prog}`;
    if (next?.op === "tap") return `タップする${ownerLabel}クリーチャーを選択${prog}`;
    if (next?.op === "power") return `パワーを${next.plus >= 0 ? `+${next.plus}` : next.plus}する${ownerLabel}クリーチャーを選択${prog}`;
    if (next?.op === "battle") return `バトルさせる${ownerLabel}クリーチャーを選択${prog}`;
    if (next?.op === "cannotAttack") return `攻撃不可にする${ownerLabel}クリーチャーを選択${prog}`;
    if (cur.from.zone === "hand" && cur.from.owner === "self") return `表向きにする自分の手札を選択${prog}`;
    return `${ownerLabel}${zoneLabel}から対象を選択${prog}`;
  }
  return `対象を選択${prog}`;
}

export interface ResolutionContext {
  title: string;
  detail: string;
  cardText?: string[];
  queueCount?: number;
}

/** Human-readable banner describing which card/ability/interrupt is currently being resolved. */
export function describeCurrentResolution(s: GameState): ResolutionContext | null {
  switch (s.phase) {
    case "effect": {
      const pr = s.prompt;
      if (!pr) return null;
      if (pr.type === "order") {
        return {
          title: `待機中の能力が ${pr.options.length} 件あります`,
          detail: "先に解決する能力を選んでください",
          queueCount: pr.options.length,
        };
      }
      const f = s.exec;
      if (!f) return null;
      const srcCard = activeCard(s, f.ability.source);
      const sf = f.ability.spell ? spellFaceOf(srcCard) : null;
      const srcName = sf ? sf.name : srcCard.name;
      const cardText = sf ? sf.text : srcCard.text;
      const title = `解決中: 《${srcName}》 の${f.ability.spell ? "呪文効果" : "能力"}`;
      const detail =
        pr.type === "optional"
          ? describeOptionalStep(s, pr.what)
          : pr.type === "mode"
            ? `実行するモードを選んでください（残り ${pr.left} 回${pr.repeat ? "・重複可" : ""}）`
            : pr.type === "choosePlayer"
              ? "対象のプレイヤーを選んでください（1: 自分 / 2: 相手）"
              : pr.type === "chooseNumber"
                ? pr.what === "declareCostDestroyLock"
                  ? "宣言する数字（コスト）を1つ選んでください（同コストの相手エレメント全破壊＋次の自分のターン初めまで相手は実行不可）"
                  : "数字を1つ選んでください"
                : describePickPrompt(s, pr);
      return { title, detail, cardText, queueCount: s.queue.length };
    }
    case "revChange": {
      const atk = s.pendingAttack ? nameOf(s, s.pendingAttack.attacker) : "クリーチャー";
      return { title: `${atk} の攻撃時：革命チェンジ`, detail: "手札の革命チェンジ持ちと入れ替えるか選んでください" };
    }
    case "ddd": {
      const atk = s.pendingAttack ? nameOf(s, s.pendingAttack.attacker) : "クリーチャー";
      return { title: `${atk} の攻撃時：D・D・D`, detail: "手札からD・D・Dを使うか選んでください" };
    }
    case "counter": {
      const atk = s.pendingAttack ? nameOf(s, s.pendingAttack.attacker) : "クリーチャー";
      return { title: `${atk} の攻撃時：${counterNames(s)}`, detail: "手札からコストを支払わずに使うカードを選んでください" };
    }
    case "evoBase": {
      const pe = s.pendingEvos[0];
      if (!pe) return null;
      return {
        title: `進化元選択：${nameOf(s, pe.iid)}`,
        detail: "どのクリーチャーの上に重ねて出すか選んでください",
        cardText: cardOf(s, pe.iid).text,
      };
    }
    case "fieldUnder": {
      const pf = s.pendingFieldUnder[0];
      if (!pf) return null;
      const spellCard = cardOf(s, pf.spellIid);
      const sf = spellFaceOf(spellCard);
      const spellName = sf ? sf.name : spellCard.name;
      return {
        title: `フィールドの下に置く選択：《${spellName}》`,
        detail: "墓地に置くかわりにフィールドの下に置くか選んでください（下に置くと1枚ドロー）",
        cardText: pf.fields[0] !== undefined ? cardOf(s, pf.fields[0]).text : undefined,
      };
    }
    case "leaveSave": {
      const ls = s.pendingLeaveSaves[0];
      if (!ls) return null;
      return {
        title: `身代わり破壊選択：${nameOf(s, ls.iid)} が離れます`,
        detail: "かわりに破壊する自分のクリーチャーを選ぶか、そのまま離れさせてください",
      };
    }
    case "sBack": {
      const sb = s.pendingSBacks[0];
      if (!sb) return null;
      return {
        title: `S・バック選択：${nameOf(s, sb.shield)}`,
        detail: "このシールドカードを捨てて、手札からS・バックを実行するか選んでください",
      };
    }
    case "battleRedirect": {
      const pb = s.pendingBattle;
      if (!pb) return null;
      const own = s.instances[pb.defender]!.owner === pb.redirectOwner ? pb.defender : pb.attacker;
      return {
        title: `バトル肩代わり：${nameOf(s, own)} のバトル`,
        detail: "かわりにバトルするクリーチャーを選ぶか選んでください",
      };
    }
    case "trigger":
      return {
        title: `S・トリガー / G・ストライク（待機 ${s.pendingTriggers.length} 件）`,
        detail: "ブレイクされたシールドから使うカードを選んでください",
      };
    case "block": {
      const pa = s.pendingAttack;
      return {
        title: `ブロック選択：${pa ? nameOf(s, pa.attacker) : "相手"} の攻撃`,
        detail: "ブロックするクリーチャーを選ぶか、ブロックしないを選んでください",
      };
    }
    case "save":
      return {
        title: "シールド・セイバー選択",
        detail: "シールドのかわりに破壊するクリーチャーを選ぶか選んでください",
      };
    default:
      return null;
  }
}

/** Human-readable description of what `state.prompt` is currently asking. */
export function formatPrompt(s: GameState): string | null {
  const pr = s.prompt;
  if (!pr) return null;
  const who = pr.player === 0 ? "A" : "B";
  const ctx = describeCurrentResolution(s);
  if (ctx) return `${who}: ${ctx.title} — ${ctx.detail}`;
  return null;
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
    case "evo":
      return `進化`;
    case "gZero":
      return `G・ゼロ`;
    case "costReduce":
      return `軽減-${a.amount}`;
    case "revChange":
      return `革命チェンジ`;
    case "auraUnblockable":
      return `${a.race}アンブロック`;
    case "manaSummonOnce":
      return `マナ召喚`;
    case "mustBeChosen":
      return `対象誘導`;
    case "megaLastBurst":
      return `MLB`;
    case "ultraSaver":
      return `Uセイバー`;
    case "battleRedirect":
      return `バトル肩代`;
    case "oppLimit":
      return `${a.what === "spell" ? "呪文" : "召喚"}${a.max}回制`;
    case "fieldUnderOnCast":
      return "新世壊";
    case "ignoreSpellLocks":
      return "呪文封無視";
    case "mugetsu":
      return a.trigger === "madoguPlay" ? "夢幻無月" : "無月・絶";
    case "untargetableByOppSpell":
      return "呪文不可選";
    case "winOnDeckOut":
      return "特殊勝利";
    case "oppManaUntapLimit":
      return `マナ${a.max}制限`;
    case "selfCostReduce":
      return `軽減-${a.amount}`;
    case "invasion":
      return `侵略`;
    case "blockGStrikeWhileAttacking":
      return `GS封`;
    case "pandoraShift":
      return `Pシフト`;
    case "summonFromHyperspatial":
      return `超次元召喚`;
    case "balchuris":
      return `バルチュリス`;
    case "sasageru":
      return `ササゲール${a.amount}`;
    case "bad":
      return `BAD${a.amount}`;
    case "bads":
      return `BADS${a.amount}`;
    case "auraSpeedAttacker":
      return `SA付与`;
    case "gBreaker":
      return `GB`;
    case "oppCannotAttackEnteredTurn":
      return `召喚酔い強制`;
    case "rev2ShieldTrigger":
      return `革命2ST`;
    case "rev0Static":
      return `革命0`;
    case "rev0FreeSummon":
      return `革命0召喚`;
    case "grantSympathy":
      return `シンパシー付与`;
    case "enteredCannotAttackUnlessRace":
      return `${a.race}以外召喚酔い`;
    case "auraGrant":
      return `${a.races.join("/")}付与`;
    case "rainbowManaFor":
      return `全文明マナ`;
    case "gyakutenCast":
      return `逆転撃`;
    case "ninjaStrike":
      return `NS${a.mana}`;
    case "oppFreePlaySummon":
      return `タダ出し反応`;
    case "oppCannotAttackPlayerEnteredTurn":
      return `召喚酔い強制(自分)`;
    case "abyssRush":
      return `アビスラッシュ`;
    case "noUntap":
      return `アンタップしない`;
    case "sinkalize":
      return `シンカライズ`;
    case "cryMax":
      return `CRY-S-MAX`;
    case "deckToGraveyard":
      return `山札→墓地`;
    case "needsCards":
      return `${a.n}枚未満封印`;
    case "lossReplaceEvolve":
      return `敗北置換`;
    case "leaveReplaceDiscard":
      return `手札で身代わり`;
    case "untapUnderOnLeave":
      return `下をアンタップ`;
    case "shieldCostReduce":
      return `盾で軽減`;
    case "spell":
      return null;
  }
}

function actionMatches(legal: Action, chosen: Action): boolean {
  if (sameAction(legal, chosen)) return true;
  // a person may have chosen which mana to tap; the legal list never says
  if ("mana" in chosen) {
    const { mana: _mana, ...rest } = chosen;
    return actionMatches(legal, rest as Action);
  }
  if (legal.type === chosen.type && (legal.type === "summon" || legal.type === "useDdd" || legal.type === "summonFromMana")) {
    return "iid" in chosen && legal.iid === chosen.iid && legal.on === (chosen as typeof legal).on;
  }
  if (legal.type === chosen.type && (legal.type === "cast" || legal.type === "charge" || legal.type === "playCastle")) {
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
  "summonFromMana",
  "cast",
  "playCastle",
  "attack",
  "revChange",
  "useDdd",
  "useCounter",
  "useSBack",
  "leaveSave",
  "pickEvoBase",
  "redirectBattle",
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
    const major = index === 0 || (decision !== null && MAJOR_ACTIONS.has(decision.action.type)) || events.some((e) => MAJOR_EVENTS.has(e.t));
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
