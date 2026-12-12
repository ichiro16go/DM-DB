/**
 * Hand-written grammar: card text → effect DSL (docs/sim-phase3-design.md, Phase 3a).
 *
 * A line is split into its trigger prefix (「このクリーチャーが出た時、」…) and its body; the body
 * into sentences; each sentence is read as one of a few shapes:
 *   - selector + operation   「相手のパワー3000以下のクリーチャーを1体選び、破壊する。」
 *   - reference + operation  「その選んだクリーチャーとこのクリーチャーをバトルさせる。」
 *   - a standalone action    「カードを2枚引く。」「自分の山札の上から1枚目をマナゾーンに置く。」
 * Anything else is "unsupported" (the card is not used): we never guess.
 */
import { normalizeLine, parseAbilityLine, type Ability } from "../abilities.js";
import type { Civ } from "../cards.js";
import type { Effect, Selector, Step, Trigger } from "./types.js";

// ---------------------------------------------------------------- triggers

const TRIGGER_PREFIXES: [RegExp, Trigger[]][] = [
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、?または攻撃する時、/, ["enter", "attack"]],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、/, ["enter"]],
  [/^このクリーチャーをバトルゾーンに出した時、/, ["enter"]],
  [/^このクリーチャーが攻撃する時、/, ["attack"]],
  [/^このクリーチャーがブロックした時、/, ["block"]],
  [/^このクリーチャーが破壊された時、/, ["destroyed"]],
  [/^自分のターンのはじめに、/, ["turnStart"]],
  [/^自分のターンの終わりに、/, ["turnEnd"]],
];

export function splitTrigger(line: string): { when: Trigger[]; body: string } | null {
  for (const [re, when] of TRIGGER_PREFIXES) {
    const m = line.match(re);
    if (m) return { when, body: line.slice(m[0].length) };
  }
  return null;
}

// ---------------------------------------------------------------- sentences

interface Ctx {
  n: number; // variable counter
  last: string | null; // the most recently selected variable (「その〜」)
}
const newVar = (ctx: Ctx) => (ctx.last = `t${++ctx.n}`);

const CIVS: Civ[] = ["光", "水", "闇", "火", "自然"];

/** 「(バトルゾーンにある)(自分|相手)の<条件>クリーチャー」 → Selector, and the rest of the sentence. */
function readSelector(s: string): { sel: Selector; rest: string } | null {
  const m = s.match(
    /^(?:バトルゾーンにある)?(?:(自分|相手)の)?((?:(?:パワー\d+以[下上]|コスト\d+以[下上]|アンタップしている|タップしている|光|水|闇|火|自然)の?)*)クリーチャー/,
  );
  if (!m) return null;
  const cond = m[2] ?? "";
  const filter: NonNullable<Selector["filter"]> = {};
  let x: RegExpMatchArray | null;
  if ((x = cond.match(/パワー(\d+)以下/))) filter.maxPower = Number(x[1]);
  if ((x = cond.match(/パワー(\d+)以上/))) filter.minPower = Number(x[1]);
  if ((x = cond.match(/コスト(\d+)以下/))) filter.maxCost = Number(x[1]);
  if ((x = cond.match(/コスト(\d+)以上/))) filter.minCost = Number(x[1]);
  if (/アンタップしている/.test(cond)) filter.tapped = false;
  else if (/タップしている/.test(cond)) filter.tapped = true;
  const civs = CIVS.filter((c) => cond.includes(c));
  if (civs.length) filter.civs = civs;
  const owner = m[1] === "自分" ? "self" : m[1] === "相手" ? "opponent" : "any";
  return { sel: { zone: "battle", owner, filter: { type: "creature", ...filter } }, rest: s.slice(m[0].length) };
}

/** Operation phrases on selected cards. `optional`: 「〜してもよい」. */
const OPS: [RegExp, Step["op"]][] = [
  [/^破壊する$/, "destroy"],
  [/^(?:持ち主の)?手札に戻す$/, "toHand"],
  [/^(?:持ち主の)?マナゾーンに置く$/, "toMana"],
  [/^(?:持ち主の)?墓地に置く$/, "toGraveyard"],
  [/^(?:持ち主の)?山札の(?:一番)?下に置く$/, "toDeckBottom"],
  [/^(?:持ち主の)?シールドゾーンに裏向きにして加える$|^シールド化する$/, "toShield"],
  [/^タップする$/, "tap"],
  [/^アンタップする$/, "untap"],
];
const OPTIONAL_OPS: [RegExp, Step["op"]][] = [
  [/^破壊してもよい$/, "destroy"],
  [/^(?:持ち主の)?手札に戻してもよい$/, "toHand"],
  [/^(?:持ち主の)?マナゾーンに置いてもよい$/, "toMana"],
  [/^(?:持ち主の)?墓地に置いてもよい$/, "toGraveyard"],
  [/^タップしてもよい$/, "tap"],
];

function readOp(s: string, target: string): Step | null {
  for (const [re, op] of OPS) if (re.test(s)) return { op, target } as Step;
  for (const [re, op] of OPTIONAL_OPS) if (re.test(s)) return { op, target, optional: true } as Step;
  return null;
}

/** One sentence (without the final 「。」) → steps, or null if not understood. */
export function parseSentence(raw: string, ctx: Ctx): Step[] | null {
  const s = raw.replace(/。$/, "").trim();
  let m: RegExpMatchArray | null;

  // ---- standalone actions
  if ((m = s.match(/^カードを(\d+)枚引く$/))) return [{ op: "draw", n: Number(m[1]) }];
  if ((m = s.match(/^カードを(\d+)枚(?:まで)?引いてもよい$|^カードを(\d+)枚まで引く$/))) return [{ op: "draw", n: Number(m[1] ?? m[2]), optional: true }];
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?をマナゾーンに置(く|いてもよい)$/)))
    return [{ op: "manaFromDeck", n: Number(m[1]), ...(m[2] !== "く" ? { optional: true } : {}) }];
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?を墓地に置(く|いてもよい)$/)))
    return [{ op: "mill", n: Number(m[1]), ...(m[2] !== "く" ? { optional: true } : {}) }];
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?をシールド化する$/))) return [{ op: "shieldFromDeck", n: Number(m[1]) }];
  if ((m = s.match(/^相手の手札を(\d+)枚見ないで選び、捨てさせる$/))) return [{ op: "discard", player: "opponent", n: Number(m[1]), random: true }];
  if ((m = s.match(/^相手は自身の手札を(\d+)枚選び、捨てる$/))) return [{ op: "discard", player: "opponent", n: Number(m[1]), random: false }];
  if ((m = s.match(/^自分の(墓地|マナゾーン)にある(クリーチャー|呪文|カード)を(\d+)(?:体|枚)(?:選び、)?(?:自分の)?手札に(?:戻す|加える)$/))) {
    const as = newVar(ctx);
    const type = m[2] === "クリーチャー" ? "creature" : m[2] === "呪文" ? "spell" : undefined;
    return [
      { op: "select", as, from: { zone: m[1] === "墓地" ? "graveyard" : "mana", owner: "self", ...(type ? { filter: { type } } : {}) }, count: Number(m[3]) },
      { op: "toHand", target: as },
    ];
  }

  if ((m = s.match(/^(クリーチャー|呪文|カード)を(\d+)(?:体|枚)、自分の墓地から手札に戻す$/))) {
    const as = newVar(ctx);
    const type = m[1] === "クリーチャー" ? "creature" : m[1] === "呪文" ? "spell" : undefined;
    return [
      { op: "select", as, from: { zone: "graveyard", owner: "self", ...(type ? { filter: { type } } : {}) }, count: Number(m[2]) },
      { op: "toHand", target: as },
    ];
  }

  // ---- this creature
  if (s === "このクリーチャーをアンタップする") return [{ op: "untap", target: "self" }];
  if (s === "このクリーチャーをアンタップしてもよい") return [{ op: "untap", target: "self", optional: true }];
  if ((m = s.match(/^このターン、このクリーチャーのパワーを([+-]\d+)する$/))) return [{ op: "power", target: "self", plus: Number(m[1]), until: "endOfTurn" }];

  // ---- references to the previous selection
  if (ctx.last) {
    const last = ctx.last;
    if (/^その(?:選んだ)?クリーチャーとこのクリーチャーをバトルさせる$/.test(s)) return [{ op: "battle", target: last }];
    if ((m = s.match(/^このターン、その(?:選んだ)?クリーチャーのパワーを([+-]\d+)する$/)))
      return [{ op: "power", target: last, plus: Number(m[1]), until: "endOfTurn" }];
    if ((m = s.match(/^次の自分のターンのはじめまで、その(?:選んだ)?クリーチャーは攻撃(もブロックも)?できない$/)))
      return [{ op: "cannotAttack", target: last, until: "nextOwnTurn", ...(m[1] ? { alsoBlock: true } : {}) }];
    if (/^このターン、その(?:選んだ)?クリーチャーは攻撃できない$/.test(s)) return [{ op: "cannotAttack", target: last, until: "endOfTurn" }];
    if ((m = s.match(/^(?:その(?:選んだ)?(?:クリーチャー|\d+体)|それ)を(.+)$/))) {
      const op = readOp(m[1]!, last);
      if (op) return [op];
    }
  }

  // ---- selector (+ operation)
  const r = readSelector(s);
  if (r) {
    const { sel, rest } = r;
    let x: RegExpMatchArray | null;
    if ((x = rest.match(/^を(\d+)体(まで)?選(び、|んでもよい|ぶ)(.*)$/))) {
      const as = newVar(ctx);
      const upTo = !!x[2] || x[3] === "んでもよい";
      const select: Step = { op: "select", as, from: sel, count: Number(x[1]), ...(upTo ? { upTo: true } : {}) };
      if (x[3] !== "び、") return x[4] ? null : [select];
      const op = readOp(x[4]!, as);
      return op ? [select, op] : null;
    }
    if ((x = rest.match(/^をすべて、?(.+)$/))) {
      const as = newVar(ctx);
      const op = readOp(x[1]!, as);
      return op ? [{ op: "select", as, from: sel, count: "all" }, op] : null;
    }
    if ((x = rest.match(/^を(\d+)体(.+)$/))) {
      const as = newVar(ctx);
      const op = readOp(x[2]!, as);
      return op ? [{ op: "select", as, from: sel, count: Number(x[1]) }, op] : null;
    }
  }
  return null;
}

export function parseBody(body: string, ctx: Ctx): Step[] | null {
  const sentences = body
    .split(/(?<=。)/)
    .map((x) => x.trim())
    .filter(Boolean);
  const out: Step[] = [];
  for (const sentence of sentences) {
    const steps = parseSentence(sentence, ctx);
    if (!steps) return null;
    out.push(...steps);
  }
  return out;
}

// ---------------------------------------------------------------- whole cards

const MODE_HEADER = /^次のうちいずれか(\d+|ひとつ|一つ)(?:つ)?を選ぶ。$|^次の中から(\d+)回選ぶ。(同じものを選んでもよい。)?$/;

/** Named mechanics written as a keyword line (rules in the engine). */
const NAMED: Record<string, Ability> = {
  "G・ストライク": { kind: "gStrike" },
  EXライフ: { kind: "exLife" },
  チャージャー: { kind: "charger" },
  "スーパー・S・トリガー": { kind: "shieldTrigger" },
  パワード・ブレイカー: { kind: "poweredBreaker" },
  "シールド・セイバー": { kind: "shieldSaver" },
};

export interface ParsedCard {
  abilities: Ability[];
  unsupported: string[];
}

/** All ability lines of a card → abilities. A creature line with no trigger and no keyword is unsupported. */
export function parseCardText(lines: string[], isSpell: boolean): ParsedCard {
  const abilities: Ability[] = [];
  const unsupported: string[] = [];
  const spellSteps: Step[] = [];
  let spellModes: Effect | null = null;
  const ctx: Ctx = { n: 0, last: null };
  let superTrigger = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    // スーパー・S・トリガー's bonus lines start with "xB" (before normalizing removes the {xB} mark)
    const bonus = raw.trim().match(/^\{?xB\}?\s*(.*)$/);
    if (bonus) {
      const steps = parseBody(normalizeLine(bonus[1]!), ctx);
      if (steps && superTrigger) abilities.push({ kind: "superBonus", effect: steps });
      else unsupported.push(raw);
      continue;
    }
    const line = normalizeLine(raw);
    if (!line) continue;
    if (NAMED[line]) {
      if (line === "スーパー・S・トリガー") superTrigger = true;
      abilities.push(NAMED[line]);
      continue;
    }
    const kw = parseAbilityLine(raw);
    if (kw) {
      abilities.push(kw);
      continue;
    }

    const trig = splitTrigger(line);
    const body = trig ? trig.body : line;

    // 「次のうちいずれか1つを選ぶ。」 + following 「▶…」 lines
    const header = body.match(MODE_HEADER);
    if (header) {
      const modes: Step[][] = [];
      let ok = true;
      while (i + 1 < lines.length && /^▶/.test(normalizeLine(lines[i + 1]!))) {
        i++;
        const steps = parseBody(normalizeLine(lines[i]!).replace(/^▶\s*/, ""), ctx);
        if (!steps) {
          ok = false;
          unsupported.push(lines[i]!);
        } else modes.push(steps);
      }
      if (!ok || modes.length < 2) {
        if (ok) unsupported.push(raw);
        continue;
      }
      const n = header[1] ? (/^\d+$/.test(header[1]) ? Number(header[1]) : 1) : Number(header[2]);
      const effect: Effect = { chooseModes: n, ...(header[3] ? { repeat: true } : {}), modes };
      if (trig) for (const when of trig.when) abilities.push({ kind: "triggered", when, optional: false, effect });
      else if (isSpell && spellSteps.length === 0 && !spellModes) spellModes = effect;
      else unsupported.push(raw);
      continue;
    }

    if (trig) {
      const steps = parseBody(trig.body, { n: ctx.n, last: null });
      if (steps) for (const when of trig.when) abilities.push({ kind: "triggered", when, optional: false, effect: steps });
      else unsupported.push(raw);
      continue;
    }
    if (isSpell) {
      const steps = parseBody(line, ctx);
      if (steps && !spellModes) spellSteps.push(...steps);
      else unsupported.push(raw);
      continue;
    }
    unsupported.push(raw);
  }
  if (isSpell) abilities.unshift({ kind: "spell", effect: spellModes ?? spellSteps });
  return { abilities, unsupported };
}
