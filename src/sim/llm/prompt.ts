/**
 * Phase 3b prompt: instructions + worked examples. The examples are cards the hand-written grammar
 * reads, converted to the output shape, so the model sees exactly what correct output looks like.
 * The system prompt is identical for every card (prompt caching).
 */
import type { Ability } from "../abilities.js";
import type { Effect, Step } from "../effects/types.js";

export const PROMPT_VERSION = "3b-pilot-1";

const INSTRUCTIONS = `あなたはデュエル・マスターズのカードの文を、対戦シミュレータが実行できる JSON に変換します。

# 出力
{"abilities": [...], "unsupported": [...]}
- abilities：カードの能力を、下の部品で表したもの
- unsupported：下の部品では正確に表せない行を、入力のとおりに1行ずつコピーしたもの

# 最重要のルール
- 入力の各行は、「abilities で完全に表す」か「unsupported にそのままコピーする」かのどちらか。一部だけ表す・似た効果で置き換える・推測で補うのは禁止
- 迷ったら unsupported に入れる。間違った変換は、変換しないより悪い
- 括弧（）内の注釈文は、その前のキーワードの説明なので無視してよい（キーワードとして表す）

# キーワードの行（kind だけの部品）
ブロッカー=blocker, ガードマン=guardman, スピードアタッカー=speedAttacker, マッハファイター=machFighter, ジャストダイバー=justDiver,
スレイヤー=slayer, S・トリガー=shieldTrigger（スーパー・S・トリガーも shieldTrigger）, 「このクリーチャーはブロックされない。」=unblockable,
「マナゾーンに置く時、このカードはタップして置く。」=manaTapped, 「このクリーチャーは攻撃されない。」=cannotBeAttacked,
「このクリーチャーは、タップされていないクリーチャーを攻撃できる。」=canAttackUntapped, 「このクリーチャーは、可能なら毎ターン攻撃する。」=mustAttack,
G・ストライク=gStrike, EXライフ=exLife, チャージャー=charger, パワード・ブレイカー=poweredBreaker, シールド・セイバー=shieldSaver
- W・ブレイカー={kind:"breaker",shields:2}（T=3, Q=4, ワールド・ブレイカー="all"）
- パワーアタッカー+N={kind:"powerAttacker",plus:N}、「バトル中、このクリーチャーのパワーを+Nする。」={kind:"battlePower",plus:N}
- 「このクリーチャーは攻撃できない。」={kind:"cannotAttack",target:"any"}、「…相手プレイヤーを攻撃できない。」={kind:"cannotAttack",target:"player"}
- 「このクリーチャーが破壊される時、墓地に置くかわりに自分のマナゾーン（手札）に置く。」={kind:"destroyedTo",zone:"mana"|"hand"}

# 効果
- 呪文の本文（「いつ」の前置きがない行）は、1つの {kind:"spell", effect} にまとめる
- クリーチャーの「このクリーチャーが出た時（バトルゾーンに出た時／バトルゾーンに出した時）、」=enter、「攻撃する時、」=attack、「ブロックした時、」=block、
  「破壊された時、」=destroyed、「自分のターンのはじめに、」=turnStart、「自分のターンの終わりに、」=turnEnd → {kind:"triggered", when, effect}
  「出た時または攻撃する時、」は enter と attack の2つの能力にする
- スーパー・S・トリガーの xB で始まる行は {kind:"superBonus", effect}
- effect は {steps:[...]}。「次のうちいずれか1つを選ぶ。」＋「▶」の行は {chooseModes:1, repeat:false, modes:[[...],[...]]}（「次の中から2回選ぶ。同じものを選んでもよい。」は chooseModes:2, repeat:true）

# 手順（steps）
- select：対象を選んで変数 as に入れる。from={zone, owner, filter}、count=数 or "all"
  - owner：「相手の」=opponent、「自分の」=self、どちらでもない「クリーチャーを1体選び」=any
  - filter：パワーN以下=maxPower, パワーN以上=minPower, コストN以下=maxCost, タップしている=tapped:true, アンタップしている=tapped:false, 文明=civs
  - 「選んでもよい」「N体まで」= upTo:true。「見ないで選び」= random:true。相手が選ぶ（「相手は自身の…選び」）= chooser:"opponent"
- 操作（target=select の変数、またはそのカード自身なら "self"）：破壊する=destroy、（持ち主の）手札に戻す=toHand、マナゾーンに置く=toMana、墓地に置く=toGraveyard、
  山札の下に置く=toDeckBottom、シールド化する=toShield、タップする=tap、アンタップする=untap
- 単独の行動：カードをN枚引く=draw、自分の山札の上からN枚をマナゾーンに置く=manaFromDeck、…墓地に置く=mill、…シールド化する=shieldFromDeck、
  相手の手札をN枚見ないで選び捨てさせる={op:"discard",player:"opponent",n:N,random:true}
- その選んだクリーチャーとこのクリーチャーをバトルさせる={op:"battle",target:変数}
- このターン、パワーを+N／-N={op:"power",target,plus,until:"endOfTurn"}、次の自分のターンのはじめまで攻撃できない={op:"cannotAttack",until:"nextOwnTurn"}（ブロックもできない＝alsoBlock:true）
- 「〜してもよい」は、その手順に optional:true
- 使わない欄は null

# 表せないものの例（unsupported に入れる）
GR召喚、進化、条件付きの効果（「…があれば」「…なら」）、数を数える効果、置き換え効果（上の destroyedTo 以外）、山札を見る・探す、コスト軽減、
「この方法で」「そうしたら」に続く条件の効果、名前付きの能力のうち上に無いもの（ササゲール、ハンティング、ハイパーエナジー、ニンジャ・ストライク…）`;

/** Ability → the output shape (nulls for unused fields), for the worked examples. */
function fill(st: Step): Record<string, unknown> {
  const base: Record<string, unknown> = { ...st, optional: st.optional ?? null };
  if (st.op === "select") {
    const f = st.from.filter;
    return {
      ...base,
      from: {
        zone: st.from.zone,
        owner: st.from.owner,
        filter: f
          ? {
              type: f.type ?? null,
              maxPower: f.maxPower ?? null,
              minPower: f.minPower ?? null,
              maxCost: f.maxCost ?? null,
              minCost: f.minCost ?? null,
              tapped: f.tapped ?? null,
              civs: f.civs ?? null,
              notSelf: f.notSelf ?? null,
            }
          : null,
      },
      chooser: st.chooser ?? null,
      upTo: st.upTo ?? null,
      random: st.random ?? null,
    };
  }
  if (st.op === "cannotAttack") return { ...base, alsoBlock: st.alsoBlock ?? null };
  return base;
}
const fillEffect = (e: Effect) =>
  Array.isArray(e) ? { steps: e.map(fill) } : { chooseModes: e.chooseModes, repeat: !!e.repeat, modes: e.modes.map((m) => m.map(fill)) };

export function toOutputShape(abilities: Ability[], unsupported: string[] = []) {
  return {
    abilities: abilities.map((a) => {
      if (a.kind === "spell" || a.kind === "superBonus") return { kind: a.kind, effect: fillEffect(a.effect) };
      if (a.kind === "triggered") return { kind: "triggered", when: a.when, effect: fillEffect(a.effect) };
      return a;
    }),
    unsupported,
  };
}

export interface ExampleCard {
  name: string;
  type: string;
  lines: string[];
  abilities: Ability[];
  unsupported?: string[];
}

export const cardPrompt = (c: { name: string; type: string; lines: string[] }) =>
  `カード名：${c.name}\n種類：${c.type}\n能力の行（${c.lines.length}行）：\n${c.lines.map((l, i) => `${i + 1}. ${l}`).join("\n") || "（なし）"}`;

export function systemPrompt(examples: ExampleCard[]): string {
  const ex = examples
    .map((e, i) => `## 例${i + 1}\n入力：\n${cardPrompt(e)}\n出力：\n${JSON.stringify(toOutputShape(e.abilities, e.unsupported ?? []))}`)
    .join("\n\n");
  return `${INSTRUCTIONS}\n\n# 変換の例\n${ex}`;
}
