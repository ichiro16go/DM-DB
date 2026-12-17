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
import type { Condition, Effect, Selector, Step, Trigger } from "./types.js";

// ---------------------------------------------------------------- triggers

interface TriggerMatch {
  when: Trigger[];
  costOverMana?: boolean;
  oppTurnOnly?: boolean;
  nonSummonOnly?: boolean;
  oncePerTurn?: boolean;
  oncePerGame?: "finalDeclaration";
  optional?: boolean;
  condition?: Condition;
  conditionRace?: string;
}

const TRIGGER_PREFIXES: [RegExp, TriggerMatch][] = [
  [/^相手のターンに、相手のクリーチャーが召喚以外の方法で出た時、/, { when: ["oppEnter"], oppTurnOnly: true, nonSummonOnly: true }],
  [/^相手のマナゾーンにあるカードの枚数よりコストが大きい相手のクリーチャーが出た時、/, { when: ["oppEnter"], costOverMana: true }],
  [/^相手のクリーチャーが出た時、/, { when: ["oppEnter"] }],
  [/^各ターンはじめて、カードがどこからでも相手の墓地に置かれた時、/, { when: ["oppGraveAdded"], oncePerTurn: true }],
  [/^鬼エンド\s*[:：]\s*このクリーチャーが攻撃する時、シールドが1つもないプレイヤーがいれば、/, { when: ["attack"], condition: "oniEnd" }],
  [/^終極宣言\s*[:：]\s*自分のターンのはじめに、/, { when: ["turnStart"], oncePerGame: "finalDeclaration", optional: true }],
  [/^このG城が表向きで自分のシールドゾーンに置かれた時、/, { when: ["enter"] }],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、?または自分のターンのはじめに、/, { when: ["enter", "turnStart"] }],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、?または攻撃する時、/, { when: ["enter", "attack"] }],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、/, { when: ["enter"] }],
  [/^このクリーチャーをバトルゾーンに出した時、/, { when: ["enter"] }],
  [/^このクリーチャーが攻撃する時、/, { when: ["attack"] }],
  [/^このクリーチャーの攻撃の終わりに、/, { when: ["attackEnd"] }],
  [/^このクリーチャーがブロックした時、/, { when: ["block"] }],
  [/^このクリーチャーが破壊された時、/, { when: ["destroyed"] }],
  [/^カードが自分のシールドゾーンに置かれた時、/, { when: ["shieldAdded"] }],
  [/^自分のターンのはじめに、/, { when: ["turnStart"] }],
  [/^自分のターンの終わりに、/, { when: ["turnEnd"] }],
  [/^相手のターンのはじめに、/, { when: ["oppTurnStart"] }],
  [/^相手のターンの終わりに、/, { when: ["oppTurnEnd"] }],
];

const CONDITION_PREFIXES: [RegExp, Condition][] = [
  [/^相手のタップしているクリーチャーがなければ、/, "oppNoTappedCreatures"],
  [/^自分のシールドが相手より(?:も)?多ければ、/, "moreShieldsThanOpp"],
  [/^そのターン中にクリーチャーが攻撃していなければ、/, "noAttackThisTurn"],
];

export function splitTrigger(line: string): (TriggerMatch & { body: string }) | null {
  for (const [re, meta] of TRIGGER_PREFIXES) {
    const m = line.match(re);
    if (m) {
      let body = line.slice(m[0].length);
      let condition: Condition | undefined = meta.condition;
      let conditionRace: string | undefined = meta.conditionRace;
      if (!condition) {
        const raceCond = body.match(/^自分の他の(.+?)があれば、/);
        if (raceCond) {
          condition = "hasOtherRace";
          conditionRace = raceCond[1]!.trim();
          body = body.slice(raceCond[0].length);
        } else {
          for (const [cre, cond] of CONDITION_PREFIXES) {
            const cm = body.match(cre);
            if (cm) {
              condition = cond;
              body = body.slice(cm[0].length);
              break;
            }
          }
        }
      }
      return { ...meta, body, ...(condition ? { condition } : {}), ...(conditionRace ? { conditionRace } : {}) };
    }
  }
  return null;
}

// ---------------------------------------------------------------- sentences

interface Ctx {
  n: number; // variable counter
  last: string | null; // the most recently selected variable (「その〜」)
  prev: string | null; // the second most recently selected variable (「その2体」)
}
const newVar = (ctx: Ctx) => {
  ctx.prev = ctx.last;
  return (ctx.last = `t${++ctx.n}`);
};

const CIVS: Civ[] = ["光", "水", "闇", "火", "自然"];

/** 「(バトルゾーンにある)(自分|相手)の<条件>クリーチャー/エレメント」 → Selector, and the rest of the sentence. */
function readSelector(s: string): { sel: Selector; rest: string } | null {
  const overMana = s.match(/^相手のマナゾーンにあるカードの枚数よりコストが大きい/);
  let body = overMana ? s.slice(overMana[0].length) : s;
  const lowPower = body.match(/^(自分|相手)の、?パワーが一番小さい/);
  let forcedOwner: "self" | "opponent" | null = null;
  if (lowPower) {
    forcedOwner = lowPower[1] === "自分" ? "self" : "opponent";
    body = body.slice(lowPower[0].length);
  }
  const m = body.match(
    /^(?:バトルゾーンにある)?(?:(自分|相手)の)?((?:(?:パワー\d+以[下上]|コスト\d+以[下上]|アンタップしている|タップしている|光|水|闇|火|自然)の?)*)(?:クリーチャー|エレメント)/,
  );
  if (!m) return null;
  const cond = m[2] ?? "";
  const filter: NonNullable<Selector["filter"]> = {};
  if (overMana) filter.costOverOwnerMana = true;
  if (lowPower) filter.lowestPower = true;
  let x: RegExpMatchArray | null;
  if ((x = cond.match(/パワー(\d+)以下/))) filter.maxPower = Number(x[1]);
  if ((x = cond.match(/パワー(\d+)以上/))) filter.minPower = Number(x[1]);
  if ((x = cond.match(/コスト(\d+)以下/))) filter.maxCost = Number(x[1]);
  if ((x = cond.match(/コスト(\d+)以上/))) filter.minCost = Number(x[1]);
  if (/アンタップしている/.test(cond)) filter.tapped = false;
  else if (/タップしている/.test(cond)) filter.tapped = true;
  const civs = CIVS.filter((c) => cond.includes(c));
  if (civs.length) filter.civs = civs;
  const owner = forcedOwner ?? (m[1] === "自分" ? "self" : m[1] === "相手" ? "opponent" : "any");
  return { sel: { zone: "battle", owner, filter: { type: "creature", ...filter } }, rest: body.slice(m[0].length) };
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
  const s = raw
    .replace(/。$/, "")
    .replace(/^その後、/, "")
    .trim();
  let m: RegExpMatchArray | null;

  // ---- standalone actions
  if (s === "次の自分のターンのはじめまで、相手は呪文を唱えられない") return [{ op: "lockSpells", player: "opponent", until: "nextOwnTurn" }];
  if (s === "このターン、相手は呪文を唱えられない") return [{ op: "lockSpells", player: "opponent", until: "endOfTurn" }];
  if ((m = s.match(/^(?:自分は)?カードを(\d+)枚引く$/))) return [{ op: "draw", n: Number(m[1]) }];
  if ((m = s.match(/^(?:自分は)?カードを(\d+)枚(?:まで)?引いてもよい$|^(?:自分は)?カードを(\d+)枚まで引く$/)))
    return [{ op: "draw", n: Number(m[1] ?? m[2]), optional: true }];
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?を(タップして)?マナゾーンに置(く|いてもよい)$/)))
    return [{ op: "manaFromDeck", n: Number(m[1]), ...(m[2] ? { tapped: true } : {}), ...(m[3] !== "く" ? { optional: true } : {}) }];
  if (s === "自分の手札と同じ枚数のカードを引いてもよい") return [{ op: "drawEqualHand", optional: true }];
  if (s === "自分のマナゾーンにあるカードと同じ枚数、自分の山札の上からマナゾーンに置いてもよい") return [{ op: "manaEqualMana", optional: true }];
  if ((m = s.match(/^(.+?)・メクレイド(\d+)する$/))) {
    const as = newVar(ctx);
    return [{ op: "mekraid", as, race: m[1]!.trim(), maxCost: Number(m[2]) }];
  }
  if ((m = s.match(/^自分の他の(.+?)を1つ、マナゾーンに置いてもよい$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "self", filter: { type: "creature", notSelf: true, race: m[1]!.trim() } }, count: 1, optional: true },
      { op: "toMana", target: as },
    ];
  }
  if ((m = s.match(/^自分の手札を(\d+)枚(まで)?、?(タップして)?マナゾーンに置く$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "hand", owner: "self" }, count: Number(m[1]), ...(m[2] ? { upTo: true } : {}) },
      { op: "toMana", target: as, ...(m[3] ? { tapped: true } : {}) },
    ];
  }
  if (s === "自分の手札を1枚表向きにしてもよい") {
    const as = newVar(ctx);
    return [{ op: "select", as, from: { zone: "hand", owner: "self" }, count: 1, optional: true }];
  }
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?を墓地に置(く|いてもよい)$/)))
    return [{ op: "mill", n: Number(m[1]), ...(m[2] !== "く" ? { optional: true } : {}) }];
  if ((m = s.match(/^相手は自身の山札の上から(\d+)枚(?:目)?を墓地に置く$/)))
    return [{ op: "mill", player: "opponent", n: Number(m[1]) }];
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?をシールド化する$/))) return [{ op: "shieldFromDeck", n: Number(m[1]) }];
  if ((m = s.match(/^自分のシールドを(\d+)つマナゾーンに置く$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "shield", owner: "self" }, count: Number(m[1]) },
      { op: "toMana", target: as },
    ];
  }
  if ((m = s.match(/^自分のシールドを(\d+)つ墓地に置く$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "shield", owner: "self" }, count: Number(m[1]) },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^自分のシールドを(\d+)つ手札に加え(る|てもよい)$/))) {
    const as = newVar(ctx);
    const opt = m[2] === "てもよい";
    return [
      { op: "select", as, from: { zone: "shield", owner: "self" }, count: Number(m[1]), ...(opt ? { optional: true, abortOnDecline: true } : {}) },
      { op: "toHand", target: as },
    ];
  }
  if (/^(?:ただし、)?その「S・トリガー」は使えない$/.test(s)) return [];
  if (/^ただしコストは0以下にならない$/.test(s)) return [];
  if ((m = s.match(/^このターン、次に召喚する自分の(.+?)のクリーチャーのコストを(\d+)少なくする$/))) {
    const civs = CIVS.filter((c) => m![1]!.includes(c));
    return [{ op: "costDiscount", amount: Number(m[2]), ...(civs.length > 0 ? { civs } : {}), until: "endOfTurn", once: true }];
  }
  if (s === "自分の墓地からタップして出してもよい") {
    return [{ op: "toBattle", target: "self", tapped: true, optional: true }];
  }
  if ((m = s.match(/^自分のマナゾーンにあるカードの枚数よりコストが小さい、(?:進化ではない)?クリーチャーを(\d+)体、自分のマナゾーンから出(す|してもよい)$/))) {
    const as = newVar(ctx);
    const upTo = m[2] === "してもよい";
    return [
      {
        op: "select",
        as,
        from: { zone: "mana", owner: "self", filter: { type: "creature", costUnderOwnerMana: true } },
        count: Number(m[1]),
        ...(upTo ? { upTo: true } : {}),
      },
      { op: "toBattle", target: as },
    ];
  }
  if ((m = s.match(/^相手の手札を(\d+)枚見ないで選び、捨てさせる$/))) return [{ op: "discard", player: "opponent", n: Number(m[1]), random: true }];
  if ((m = s.match(/^相手の手札を見て(\d+)枚選び、捨てさせる$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "hand", owner: "opponent" }, count: Number(m[1]), reveal: true },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^相手は自身の手札を(\d+)枚選び、捨てる$/))) return [{ op: "discard", player: "opponent", n: Number(m[1]), random: false }];
  if (
    (m = s.match(
      /^(?:コスト(\d+)以下の、?)?(?:((?:(?:光|水|闇|火|自然)(?:または|、)?)+)の)?(?:([^、の]+?)・)?(?:進化ではない)?クリーチャーを(\d+)体(まで)?、?自分の(手札|墓地|マナゾーン)から出(す|してもよい)$/,
    ))
  ) {
    const as = newVar(ctx);
    const maxCost = m[1] ? Number(m[1]) : undefined;
    const civs = m[2] ? CIVS.filter((c) => m![2]!.includes(c)) : [];
    const race = m[3] ? m[3].trim() : undefined;
    const zone = m[6] === "墓地" ? "graveyard" : m[6] === "マナゾーン" ? "mana" : "hand";
    const upTo = !!m[5] || m[7] === "してもよい";
    return [
      {
        op: "select",
        as,
        from: {
          zone,
          owner: "self",
          filter: {
            type: "creature",
            ...(maxCost !== undefined ? { maxCost } : {}),
            ...(civs.length > 0 ? { civs } : {}),
            ...(race ? { race } : {}),
          },
        },
        count: Number(m[4]),
        ...(upTo ? { upTo: true } : {}),
      },
      { op: "toBattle", target: as },
    ];
  }
  if ((m = s.match(/^自分の(墓地|マナゾーン)にある(クリーチャー|呪文|カード)を(\d+)(?:体|枚)(?:選び、)?(?:自分の)?手札に(?:戻す|加える)$/))) {
    const as = newVar(ctx);
    const type: "creature" | "spell" | undefined = m[2] === "クリーチャー" ? "creature" : m[2] === "呪文" ? "spell" : undefined;
    return [
      { op: "select", as, from: { zone: m[1] === "墓地" ? "graveyard" : "mana", owner: "self", ...(type ? { filter: { type } } : {}) }, count: Number(m[3]) },
      { op: "toHand", target: as },
    ];
  }

  if (
    (m = s.match(
      /^(?:((?:(?:光|水|闇|火|自然)(?:または|、)?)+)の)?(クリーチャー|呪文|カード)を(\d+)(?:体|枚)(まで)?、?自分の(墓地|マナゾーン)から手札に戻(す|してもよい)$/,
    ))
  ) {
    const as = newVar(ctx);
    const civs = m[1] ? CIVS.filter((c) => m![1]!.includes(c)) : [];
    const type: "creature" | "spell" | undefined = m[2] === "クリーチャー" ? "creature" : m[2] === "呪文" ? "spell" : undefined;
    const upTo = !!m[4] || m[6] === "してもよい";
    const filter = { ...(type ? { type } : {}), ...(civs.length > 0 ? { civs } : {}) };
    return [
      {
        op: "select",
        as,
        from: {
          zone: m[5] === "墓地" ? "graveyard" : "mana",
          owner: "self",
          ...(Object.keys(filter).length > 0 ? { filter } : {}),
        },
        count: Number(m[3]),
        ...(upTo ? { upTo: true } : {}),
      },
      { op: "toHand", target: as },
    ];
  }

  // ---- this creature
  if (s === "このクリーチャーをアンタップする" || s === "アンタップする") return [{ op: "untap", target: "self" }];
  if (s === "このクリーチャーをアンタップしてもよい" || s === "アンタップしてもよい") return [{ op: "untap", target: "self", optional: true }];
  if ((m = s.match(/^このターン、このクリーチャーのパワーを([+-]\d+)する$/))) return [{ op: "power", target: "self", plus: Number(m[1]), until: "endOfTurn" }];

  // ---- references to the previous selection
  if (ctx.last) {
    const last = ctx.last;
    if (s === "その2体をバトルさせる" && ctx.prev) return [{ op: "battle", fighter: ctx.prev, target: last }];
    if (/^その(?:選んだ)?クリーチャーとこのクリーチャーをバトルさせる$/.test(s)) return [{ op: "battle", target: last }];
    if ((m = s.match(/^このターン、その(?:選んだ)?クリーチャーのパワーを([+-]\d+)する$/)))
      return [{ op: "power", target: last, plus: Number(m[1]), until: "endOfTurn" }];
    if ((m = s.match(/^次の自分のターンのはじめまで、その(?:選んだ)?クリーチャーは攻撃(もブロックも)?できない$/)))
      return [{ op: "cannotAttack", target: last, until: "nextOwnTurn", ...(m[1] ? { alsoBlock: true } : {}) }];
    if (/^次の自分のターンのはじめまで、(?:それ|その(?:選んだ)?クリーチャー)はアンタップしない$/.test(s))
      return [{ op: "skipUntap", target: last, until: "nextOwnTurn" }];
    if (/^(?:この|その)ターン、その(?:選んだ)?クリーチャーは攻撃できない$/.test(s)) return [{ op: "cannotAttack", target: last, until: "endOfTurn" }];
    if (/^相手はそれを(?:持ち主の)?山札の(?:一番)?下に置く$/.test(s)) return [{ op: "toDeckBottom", target: last }];
    if ((m = s.match(/^このターン、その(?:選んだ)?クリーチャーに「スピードアタッカー」を与え(?:、パワーを([+-]\d+)する|る)$/))) {
      const steps: Step[] = [{ op: "speedAttacker", target: last, until: "endOfTurn" }];
      if (m[1]) steps.push({ op: "power", target: last, plus: Number(m[1]), until: "endOfTurn" });
      return steps;
    }
    if ((m = s.match(/^その(?:捨てた|表向きにした)カードと同じコストの(.+)$/))) {
      const r2 = readSelector(m[1]!);
      if (r2) {
        const sel = { ...r2.sel, filter: { ...r2.sel.filter, sameCostAs: last } };
        const x = r2.rest.match(/^を(\d+)体(まで)?選(び、|んでもよい|ぶ)(.*)$/);
        if (x && x[3] === "び、") {
          const as = newVar(ctx);
          const upTo = !!x[2];
          const op = readOp(x[4]!, as);
          if (op) return [{ op: "select", as, from: sel, count: Number(x[1]), ...(upTo ? { upTo: true } : {}) }, op];
        }
      }
    }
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
    if ((x = rest.match(/^を(\d+)(?:体|つ)(まで)?選(び、|んでもよい|ぶ)(.*)$/))) {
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
  for (let i = 0; i < sentences.length; i++) {
    const cur = sentences[i]!;
    // Multi-sentence pattern: 「自分の山札の上からN枚を見る。その中から、...を出す/手札に加える。残りを山札の下/墓地/マナゾーンに置く。」
    const lookM = cur.match(/^自分の山札の上から(\d+)枚を見る。$/);
    if (lookM && i + 1 < sentences.length) {
      const nextS = sentences[i + 1]!;
      const pickManaM = nextS.match(/^その中から(\d+)枚を手札に加え、もう1枚をマナゾーンに置く。$/);
      if (pickManaM) {
        const as = newVar(ctx);
        out.push({
          op: "lookTop",
          as,
          n: Number(lookM[1]),
          count: Number(pickManaM[1]),
          to: "hand",
          rest: "mana",
        });
        i += 1;
        continue;
      }
      const pickInlineRestM = nextS.match(/^その中から(\d+)枚を手札に加え、残りを(?:好きな順序で)?(山札の下|墓地)に置く。$/);
      if (pickInlineRestM) {
        const as = newVar(ctx);
        out.push({
          op: "lookTop",
          as,
          n: Number(lookM[1]),
          count: Number(pickInlineRestM[1]),
          to: "hand",
          rest: pickInlineRestM[2] === "墓地" ? "graveyard" : "deckBottom",
        });
        i += 1;
        continue;
      }
      const pickM = nextS.match(
        /^その中から、(コスト(\d+)以下の)?(クリーチャー|呪文|カード)を(\d+)(?:体|枚)(まで)?(出す|手札に加える)。$/,
      );
      if (pickM) {
        const as = newVar(ctx);
        const type = pickM[3] === "クリーチャー" ? "creature" : pickM[3] === "呪文" ? "spell" : undefined;
        const maxCost = pickM[2] ? Number(pickM[2]) : undefined;
        let rest: "deckBottom" | "graveyard" = "deckBottom";
        let consumed = 1;
        if (i + 2 < sentences.length) {
          const restM = sentences[i + 2]!.match(/^残りを(?:好きな順序で)?(山札の下|墓地)に置く。$/);
          if (restM) {
            rest = restM[1] === "墓地" ? "graveyard" : "deckBottom";
            consumed = 2;
          }
        }
        out.push({
          op: "lookTop",
          as,
          n: Number(lookM[1]),
          filter: { ...(type ? { type } : {}), ...(maxCost !== undefined ? { maxCost } : {}) },
          count: Number(pickM[4]),
          ...(pickM[5] ? { upTo: true } : {}),
          to: pickM[6] === "出す" ? "battle" : "hand",
          rest,
        });
        i += consumed;
        continue;
      }
    }

    // Multi-sentence pattern: 「自分の山札の上からN枚を墓地に置く。こうして墓地に置いたカードの中から、...を1体出す。」 (百鬼の邪王門)
    const millM = cur.match(/^自分の山札の上から(\d+)枚を墓地に置く。$/);
    if (millM && i + 1 < sentences.length) {
      const revM = sentences[i + 1]!.match(
        /^こうして墓地に置いたカードの中から、(?:((?:(?:光|水|闇|火|自然)(?:または|、)?)+)の、?)?(?:コスト(\d+)以下の、?)?(?:進化ではない)?クリーチャーを(\d+)体(まで)?出(す|してもよい)。$/,
      );
      if (revM) {
        const as = newVar(ctx);
        const civs = revM[1] ? CIVS.filter((c) => revM![1]!.includes(c)) : [];
        const maxCost = revM[2] ? Number(revM[2]) : undefined;
        const upTo = !!revM[4] || revM[5] === "してもよい";
        out.push({
          op: "lookTop",
          as,
          n: Number(millM[1]),
          filter: {
            type: "creature",
            ...(civs.length > 0 ? { civs } : {}),
            ...(maxCost !== undefined ? { maxCost } : {}),
          },
          count: Number(revM[3]),
          ...(upTo ? { upTo: true } : {}),
          to: "battle",
          rest: "graveyard",
          millFirst: true,
        });
        i += 1;
        continue;
      }
    }

    let sentence = cur;
    if (sentence.startsWith("そうしたら、")) {
      // Attach abortOnDecline to the most recent optional step in the previous sentence (e.g. select(optional) + toMana)
      let optIdx = -1;
      for (let k = out.length - 1; k >= Math.max(0, out.length - 2); k--) {
        if (out[k]!.optional) {
          optIdx = k;
          break;
        }
      }
      if (optIdx < 0) return null;
      out[optIdx]!.abortOnDecline = true;
      sentence = sentence.slice("そうしたら、".length);
    }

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
  水晶チャージャー: { kind: "charger" },
  "スーパー・S・トリガー": { kind: "shieldTrigger" },
  パワード・ブレイカー: { kind: "poweredBreaker" },
  "シールド・セイバー": { kind: "shieldSaver" },
  超魂X: { kind: "hyperSoulX" },
  "メガ・ラスト・バースト": { kind: "megaLastBurst" },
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
  const ctx: Ctx = { n: 0, last: null, prev: null };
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
      const initLast = trig.when.includes("oppEnter") ? "__event" : null;
      const steps = parseBody(trig.body, { n: ctx.n, last: initLast, prev: null });
      if (steps)
        for (const when of trig.when)
          abilities.push({
            kind: "triggered",
            when,
            optional: !!trig.optional,
            effect: steps,
            ...(trig.costOverMana ? { costOverMana: true } : {}),
            ...(trig.oppTurnOnly ? { oppTurnOnly: true } : {}),
            ...(trig.nonSummonOnly ? { nonSummonOnly: true } : {}),
            ...(trig.oncePerTurn ? { oncePerTurn: true } : {}),
            ...(trig.oncePerGame ? { oncePerGame: trig.oncePerGame } : {}),
            ...(trig.condition ? { condition: trig.condition } : {}),
            ...(trig.conditionRace ? { conditionRace: trig.conditionRace } : {}),
          });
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
