/**
 * Human-readable game record (日本語の棋譜). Written from the spectator's view: every card is
 * shown, including draws and broken shields. Built by replaying the record, so each turn header
 * can show the board as it was.
 */
import { abilityLabel, normalizeLine } from "./abilities.js";
import { effectiveBreaks } from "./actions.js";
import { spellFaceOf, type SimCard } from "./cards.js";
import { Game, type Event } from "./engine.js";
import type { GameRecord } from "./runner.js";
import { cardOf, other, type GameState, type PlayerId } from "./state.js";

export const END_REASON_LABEL = {
  directAttack: "とどめ（ダイレクトアタック）",
  deckOut: "山札切れ",
  specialWin: "特殊勝利",
  turnLimit: "上限ターン数",
  loopLimit: "能力の連鎖が上限",
  unpaid: "逆転撃の支払い不能",
} as const;
const REASON = END_REASON_LABEL;
const MOVE_TO = {
  hand: "手札へ",
  mana: "マナゾーンへ",
  graveyard: "墓地へ",
  deckBottom: "山札の下へ",
  shield: "シールドへ",
  battle: "バトルゾーンへ",
} as const;

export function playerLabel(r: GameRecord, p: PlayerId) {
  return `${p === 0 ? "A" : "B"}（${r.agents[p]}・${p === r.first ? "先攻" : "後攻"}）`;
}

function deckLines(r: GameRecord, p: PlayerId): string[] {
  const counts = new Map<string, { name: string; cost: number; power: number; civs: string; label: string; n: number }>();
  for (const c of r.decks[p]) {
    const e = counts.get(c.id) ?? { name: c.name, cost: c.cost, power: c.power, civs: c.civs.join("/") || "無色", label: abilitiesLabel(c), n: 0 };
    e.n += 1;
    counts.set(c.id, e);
  }
  return [...counts.values()].map((c) => `  ${c.n} 《${c.name}》 ${c.civs} コスト${c.cost} パワー${c.power} ${c.label}`.trimEnd());
}

const civLabel = (civs: string[]) => civs.join("/") || "無色";
const abilitiesLabel = (c: { abilities: import("./abilities.js").Ability[] }) => (c.abilities.length ? `【${c.abilities.map(abilityLabel).join("・")}】` : "");

/** "火2・水1" — civilizations of the tapped mana cards (a multi-colored card counts for each of its civs). */
function manaLabel(s: GameState, iids: number[]) {
  const n = new Map<string, number>();
  for (const iid of iids) for (const c of cardOf(s, iid).civs.length ? cardOf(s, iid).civs : ["無色"]) n.set(c, (n.get(c) ?? 0) + 1);
  return [...n].map(([c, k]) => `${c}${k}`).join("・");
}

/** Extract the `index`-th modal choice (`▶...`) from a card's text, or fallback to `モード N`. */
export function modeTextOf(card: SimCard, index: number): string {
  const lines = [...(card.text ?? []), ...(card.spellFace?.text ?? [])];
  const modes = lines.map((l) => normalizeLine(l)).filter((l) => /^▶/.test(l));
  const raw = modes[index];
  return raw ? raw.replace(/^▶\s*/, "") : `モード ${index + 1}`;
}

/** Stateful event → Japanese log line(s) formatter (tracks battle destruction to avoid duplicate move lines). */
export function createEventFormatter() {
  const name = (s: GameState, iid: number) => `《${cardOf(s, iid).name}》`;
  const who = (p: PlayerId) => (p === 0 ? "A" : "B");
  let battleDestroyed = new Set<number>();

  return (s: GameState, e: Event): string[] => {
    switch (e.t) {
      case "start":
        return [`先攻: ${who(e.first)}`];
      case "turn": {
        const me = s.players[e.player];
        const op = s.players[other(e.player)];
        return [
          "",
          `T${e.turn} ${who(e.player)}（マナ${me.mana.length}・手札${me.hand.length}・シールド${me.shields.length}・山札${me.deck.length}／相手 シールド${op.shields.length}・場${op.battle.length}）`,
        ];
      }
      case "draw":
        return [`  ドロー ${name(s, e.iid)}`];
      case "charge":
        return [`  マナチャージ ${name(s, e.iid)}${e.tapped ? "（タップして置く）" : ""}`];
      case "summon": {
        const c = cardOf(s, e.iid);
        const prefix = e.ddd
          ? "  D・D・D "
          : e.ninja
            ? "  ニンジャ・ストライク "
            : e.abyssRush
              ? "  アビスラッシュ（墓地から） "
          : e.invasion
            ? "  侵略 "
            : e.fromMana
              ? "  マナ召喚 "
              : e.fromHyperspatial
                ? "  超次元召喚 "
                : e.mugetsu
                  ? "  無月の門 "
                  : "  召喚 ";
        const evo = e.on !== undefined ? `（${name(s, e.on)} の上に進化）` : "";
        return [
          `${prefix}${name(s, e.iid)}${evo}${abilitiesLabel(c)}（${civLabel(c.civs)}・コスト${c.cost}・パワー${c.power}）← マナ ${manaLabel(s, e.mana)} をタップ`,
        ];
      }
      case "playCastle": {
        const c = cardOf(s, e.iid);
        return [`  G城 ${name(s, e.iid)}（${civLabel(c.civs)}・コスト${c.cost}）を表向きでシールド化 ← マナ ${manaLabel(s, e.mana)} をタップ`];
      }
      case "playElement": {
        const c = cardOf(s, e.iid);
        const kindLabel = c.type === "field" ? "フィールド" : "タマシード";
        return [`  ${kindLabel} ${name(s, e.iid)}（${civLabel(c.civs)}・コスト${c.cost}）を配置 ← マナ ${manaLabel(s, e.mana)} をタップ`];
      }
      case "pandoraShift": {
        return [`  パンドラ・シフト ${name(s, e.iid)} → 超次元ゾーン ← マナ ${manaLabel(s, e.mana)} をタップ`];
      }
      case "seal": {
        return [e.unseal ? `      封印解除：${name(s, e.iid)} の封印を${e.count}つ墓地へ` : `      封印：${name(s, e.iid)} に封印を${e.count}つ付ける`];
      }
      case "skipTurn": {
        return [`      ターンスキップ！（${who(e.player)} のターンの残りをとばす）`];
      }
      case "revChange":
        return [`    革命チェンジ：${name(s, e.from)} ⇄ ${name(s, e.to)}（${who(e.player)}）`];
      case "battleRedirect":
        return [`    バトル肩代わり：${name(s, e.from)} → ${name(s, e.to)}（${who(e.player)}）`];
      case "attack": {
        const n = e.target === "player" ? effectiveBreaks(s, e.attacker, s.players[other(e.player)].shields.length) : 1;
        return [`  攻撃 ${name(s, e.attacker)}${n > 1 ? `（${n}枚ブレイク）` : ""} → ${e.target === "player" ? "プレイヤー" : name(s, e.target)}`];
      }
      case "block":
        return [`    ブロック ${name(s, e.blocker)}（${who(e.player)}）`];
      case "battle": {
        battleDestroyed = new Set([...e.destroyed, ...e.slain]);
        const d = e.destroyed.map((iid) => name(s, iid)).join("と");
        const slain = e.slain.length ? `、スレイヤーで ${e.slain.map((iid) => name(s, iid)).join("と")} を破壊` : "";
        return [`    バトル ${e.attackerPower} 対 ${e.defenderPower}：${d} を破壊${slain}`];
      }
      case "cast": {
        const c = cardOf(s, e.iid);
        const sf = spellFaceOf(c);
        const spellName = sf ? `《${sf.name}》` : name(s, e.iid);
        const spellCivs = civLabel(sf ? sf.civs : c.civs);
        const spellCost = sf ? sf.cost : c.cost;
        const freeLabel =
          e.reason === "oniEnd" ? "鬼エンド" : e.reason === "gyakuten" ? "逆転撃" : e.reason === "smash" ? "スマッシュ・バースト" : e.reason === "mlb" ? "メガ・ラスト・バースト" : e.reason === "mekraid" ? "メクレイド" : "S・トリガー";
        return [
          e.free
            ? `    ${who(e.player)} が ${spellName} を唱える（${freeLabel}、コストなし）`
            : `  呪文 ${spellName}（${spellCivs}・コスト${spellCost}）を唱える ← マナ ${manaLabel(s, e.mana)} をタップ`,
        ];
      }
      case "ability":
        if (e.spell) return []; // the cast line says it
        return [`    ${name(s, e.source)} の能力${e.skipped ? "を使わない" : ""}（${who(e.player)}）`];
      case "mode":
        return [`      モード選択（${e.index + 1}）：${modeTextOf(cardOf(s, e.source), e.index)}`];
      case "move": {
        if (e.reason === "destroy" && battleDestroyed.has(e.iid)) return []; // already in the battle line
        const evo = e.on !== undefined ? `（${name(s, e.on)} の上に進化）` : "";
        return [`      ${name(s, e.iid)} ${e.reason === "destroy" ? "を破壊" : `→ ${MOVE_TO[e.to]}${evo}`}`];
      }
      case "fieldUnder":
        return [`      ${name(s, e.spell)} を ${name(s, e.field)} の下に置く（${who(e.player)}）`];
      case "tap":
        return [`      ${name(s, e.iid)} を${e.tapped ? "タップ" : "アンタップ"}`];
      case "discard":
        return []; // the move line says it
      case "modifier":
        return [
          `      ${name(s, e.iid)} ${
            e.kind === "power"
              ? `パワー${(e.plus ?? 0) >= 0 ? "+" : ""}${e.plus}`
              : e.kind === "speedAttacker"
                ? "は「スピードアタッカー」を得る"
                : e.kind === "skipUntap"
                  ? "はアンタップしない"
                  : e.kind === "untargetableByOppSpell"
                    ? "は呪文によって相手に選ばれない"
                    : e.kind === "gBreaker"
                      ? "は「G・ブレイカー」を得る"
                      : e.kind === "ignoreAbilities"
                        ? "は能力を無視される"
                        : e.kind === "cannotAttack"
                          ? "は攻撃できない"
                          : "はブロックできない"
          }`,
        ];
      case "hyper":
        return [`      Zラッシュ：${name(s, e.iid)} がハイパーモード解放`];
      case "lock":
        return [
          `      ${who(e.player)} は${
            e.kind === "cannotCastSpells"
              ? "呪文を唱えられない"
              : e.kind === "attackBlockLimit"
                ? "攻撃・ブロック回数制限"
                : e.kind === "cannotAttack"
                  ? "このターン攻撃できない"
                  : e.kind === "attackCancelled"
                    ? "の攻撃は中止された"
                    : e.kind === "creaturesStay"
                      ? "のクリーチャーは相手の効果で離れない"
                      : e.kind === "cannotPlayCost"
                        ? "は宣言されたコストのカードを実行できない"
                    : "ゲームに負けない"
          }`,
        ];
      case "declareNumber":
        return [`      ファイナル革命：${who(e.player)} が数字 ${e.n} を宣言`];
      case "delayedPayment":
        return [`  逆転撃の支払い ← マナ ${manaLabel(s, e.mana)} をタップ（${who(e.player)}）`];
      case "extraTurn":
        return [`      ${who(e.player)} の追加ターンを獲得！`];
      case "costDiscount":
        return [`      ${who(e.player)} の次の${e.civs ? `${civLabel(e.civs)}` : ""}召喚コスト -${e.amount}`];
      case "trigger":
        if (e.kind === "gStrike") return [`    G・ストライク ${name(s, e.iid)}（${who(e.player)}）`];
        if (cardOf(s, e.iid).type === "spell") return [`    S・トリガー ${name(s, e.iid)}（${who(e.player)}）`];
        return [`    S・トリガー ${name(s, e.iid)} を召喚（${who(e.player)}）`];
      case "sBack":
        return [`    S・バック：${name(s, e.discard)} を捨てて ${name(s, e.iid)} を実行（${who(e.player)}）`];
      case "exLife":
        if (!e.added) battleDestroyed.delete(e.iid);
        return [e.added ? `      EXライフ：山札の上から1枚をシールドに` : `      EXライフ：${name(s, e.iid)} のかわりにシールドを墓地へ`];
      case "gNeoSave":
        battleDestroyed.delete(e.iid);
        return [`      G-NEO進化：${name(s, e.iid)} のかわりに下のカード ${e.under.map((u) => name(s, u)).join("・")} ${MOVE_TO[e.to]}`];
      case "lossReplaced":
        return [`      敗北の置換：${name(s, e.by)} の上に ${name(s, e.iid)} を置いた`];
      case "cryMax":
        battleDestroyed.delete(e.iid);
        return [
          `      CRY-S-MAX：${name(s, e.iid)} のかわりに${e.shield !== undefined ? "シールド1つを墓地に置いた" : ` ${e.destroyed.map((d) => name(s, d)).join("・")} を破壊`}`,
        ];
      case "leaveSave":
        battleDestroyed.delete(e.iid);
        return [`      身代わり：${name(s, e.iid)} のかわりに ${name(s, e.sacrifice)} を破壊（${who(e.player)}）`];
      case "save":
        return [`    シールド・セイバー ${name(s, e.iid)} を破壊してシールドを守る（${who(e.player)}）`];
      case "break":
        return [`    シールドをブレイク：${name(s, e.iid)} が手札へ（残り${e.shieldsLeft}）`];
      case "pass":
        // Say explicitly when a player chose not to charge (otherwise a quiet turn looks like a bug).
        if (e.phase === "charge") return ["  マナチャージしない"];
        return [];
      case "end":
        return ["", e.winner === null ? `引き分け（${REASON[e.reason]}）` : `${who(e.winner)} の勝ち（${REASON[e.reason]}）`];
    }
  };
}

export function recordToText(r: GameRecord): string {
  const out: string[] = [];
  const result = r.winner === null ? `引き分け（${REASON[r.reason]}）` : `${playerLabel(r, r.winner)} の勝ち（${REASON[r.reason]}、${r.turns}ターン）`;
  out.push(`# 対戦記録  seed=${r.seed}`, "", `結果: ${result}`, "");
  for (const p of [0, 1] as PlayerId[]) out.push(`デッキ ${playerLabel(r, p)}`, ...deckLines(r, p), "");
  out.push("## 進行", "");

  const formatEvent = createEventFormatter();
  // Replay, rendering each event with the state right after it happened (turn headers: after untap/draw).
  const game = new Game({ decks: r.decks, seed: r.seed, config: r.config, first: r.first });
  let seen = 0;
  const flush = () => {
    for (; seen < game.events.length; seen++) out.push(...formatEvent(game.state, game.events[seen]!));
  };
  flush();
  for (const { action } of r.actions) {
    game.step(action);
    flush();
  }
  return out.join("\n") + "\n";
}

export function summaryToText(s: import("./runner.js").Summary): string {
  const pct = (n: number) => `${((n / Math.max(1, s.games)) * 100).toFixed(1)}%`;
  return [
    `対戦数: ${s.games}`,
    `A（${s.agents[0]}）勝ち: ${s.wins[0]}（${pct(s.wins[0])}）`,
    `B（${s.agents[1]}）勝ち: ${s.wins[1]}（${pct(s.wins[1])}）`,
    `引き分け: ${s.draws}`,
    `先攻の勝ち: ${s.firstPlayerWins}（${pct(s.firstPlayerWins)}） / 後攻の勝ち: ${s.secondPlayerWins}（${pct(s.secondPlayerWins)}）`,
    `平均ターン数: ${s.avgTurns}`,
    `決着: とどめ ${s.reasons.directAttack} / 山札切れ ${s.reasons.deckOut} / 上限ターン ${s.reasons.turnLimit}${s.reasons.loopLimit ? ` / 連鎖上限 ${s.reasons.loopLimit}` : ""}`,
  ].join("\n");
}
