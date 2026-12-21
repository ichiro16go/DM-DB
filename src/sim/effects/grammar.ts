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
  fromNonHandOnly?: boolean;
  includeNonCreature?: boolean;
  triggerRace?: string;
  triggerCiv?: Civ;
  otherOnly?: boolean;
  summonOnly?: boolean;
  oncePerTurn?: boolean;
  oncePerGame?: "finalDeclaration" | "mugetsu99" | "finalRevolution" | "finalRevolutionTurn";
  optional?: boolean;
  condition?: Condition;
  conditionRace?: string;
  conditionCiv?: Civ;
  conditionCount?: number;
}

const TRIGGER_PREFIXES: [RegExp, TriggerMatch][] = [
  [/^相手のターンに、相手のクリーチャーが召喚以外の方法で出た時、/, { when: ["oppEnter"], oppTurnOnly: true, nonSummonOnly: true }],
  [/^相手のエレメントが手札以外から出た時、/, { when: ["oppEnter"], fromNonHandOnly: true, includeNonCreature: true }],
  [/^相手のマナゾーンにあるカードの枚数よりコストが大きい相手のクリーチャーが出た時、/, { when: ["oppEnter"], costOverMana: true }],
  [/^相手のマナゾーンのカードの枚数よりコストが大きい相手のクリーチャーが出た時、/, { when: ["oppEnter"], costOverMana: true }],
  [/^相手のクリーチャーが出た時、/, { when: ["oppEnter"] }],
  [/^各ターンに1度、相手のクリーチャーが攻撃する時、/, { when: ["oppAttack"], oncePerTurn: true }],
  [/^相手のクリーチャーが攻撃する時、/, { when: ["oppAttack"] }],
  [/^相手がカードを実行した時、/, { when: ["oppCardPlayed"] }],
  [/^自分が呪文を唱えた時、/, { when: ["ownSpellCast"] }],
  [/^各ターンはじめて、カードがどこからでも相手の墓地に置かれた時、/, { when: ["oppGraveAdded"], oncePerTurn: true }],
  [/^相手の墓地にどこからでもカードが置かれた時、/, { when: ["oppGraveAdded"] }],
  [/^カードがどこからでも相手の墓地に置かれた時、/, { when: ["oppGraveAdded"] }],
  [
    /^ファイナル革命\s*[:：]\s*このクリーチャーが「革命チェンジ」によって出た時、そのターンに他の「ファイナル革命」を使っていなければ、/,
    { when: ["revChangeEnter"], oncePerGame: "finalRevolutionTurn" },
  ],
  [/^各ターン、はじめてカードが自分の墓地から離れた時、/, { when: ["ownGraveLeft"], oncePerTurn: true }],
  [/^このクリーチャーがどこからでも墓地に置かれた時、/, { when: ["toGraveyard"] }],
  [/^鬼エンド\s*[:：]\s*このクリーチャーが攻撃する時、シールドが1つもないプレイヤーがいれば、/, { when: ["attack"], condition: "oniEnd" }],
  [/^終極宣言\s*[:：]\s*自分のターンのはじめに、/, { when: ["turnStart"], oncePerGame: "finalDeclaration", optional: true }],
  [
    /^無月の門99\s*[:：]\s*自分のターンの終わりに、このフィールドの下に4枚以上カードがあれば、ゲーム中に1度、/,
    { when: ["turnEnd"], condition: "fieldUnderAtLeast4", oncePerGame: "mugetsu99", optional: true },
  ],
  [/^このG城が表向きで自分のシールドゾーンに置かれた時、/, { when: ["enter"] }],
  [
    /^極限ファイナル革命\s*[:：]\s*このクリーチャーが出た時、このゲーム中に自分が他の「ファイナル革命」を使っていなければ、/,
    { when: ["enter"], oncePerGame: "finalRevolution" },
  ],
  [/^このタマシードが出た時、/, { when: ["enter"] }],
  [/^このタマシードが破壊された時、/, { when: ["destroyed"] }],
  [
    /^このクリーチャーの「EXライフ」シールドが離れた時、これがタップされていて、追加ターン中でなければ、/,
    { when: ["exLifeLeft"], condition: "selfTappedAndNotExtraTurn" },
  ],
  [/^相手のターンにこのクリーチャーが出た時、/, { when: ["enter"], oppTurnOnly: true }],
  [/^このクリーチャーが召喚によって出た時、?または攻撃する時、/, { when: ["enter", "attack"], summonOnly: true }],
  [/^このクリーチャーが召喚によって出た時、/, { when: ["enter"], summonOnly: true }],
  [/^このクリーチャーが出た時またはこのカードが自分の超次元ゾーンに置かれた時、/, { when: ["enter", "toHyperspatial"] }],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、?または自分のターンのはじめに、/, { when: ["enter", "turnStart"] }],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、?または攻撃する時、/, { when: ["enter", "attack"] }],
  [/^このクリーチャーが(?:バトルゾーンに)?出た時、/, { when: ["enter"] }],
  [/^このクリーチャーをバトルゾーンに出した時、/, { when: ["enter"] }],
  [/^このクリーチャーが攻撃またはブロックした時、/, { when: ["attack", "block"] }],
  [/^このクリーチャーが攻撃する時、/, { when: ["attack"] }],
  [/^自分の他の火のクリーチャーが攻撃する時、/, { when: ["ownOtherAttack"], triggerCiv: "火" }],
  [/^各ターン、このクリーチャーの最初の攻撃の終わりに、/, { when: ["attackEnd"], oncePerTurn: true }],
  [/^このクリーチャーの攻撃の終わりに、/, { when: ["attackEnd"] }],
  [/^鬼エンド\s*[:：]\s*このクリーチャーの攻撃の終わりに、シールドが1つもないプレイヤーがいれば、/, { when: ["attackEnd"], condition: "oniEnd" }],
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
  [/^このターンに2つ以上自分のシールドがブレイクされていなければ、/, "ownShieldsBrokenLessThan2"],
  [/^このクリーチャーがアンタップしていれば、/, "selfUntapped"],
];

export function splitTrigger(line: string): (TriggerMatch & { body: string }) | null {
  // シビルカウントN：the condition below carries the count
  line = line.replace(/^シビルカウント\s*\d+\s*[:：]\s*/, "");
  const otherRaceM = line.match(/^自分の他の(.+?)が出た時、/);
  if (otherRaceM) {
    return { when: ["ownEnter"], triggerRace: otherRaceM[1]!.trim(), otherOnly: true, body: line.slice(otherRaceM[0].length) };
  }
  const stackM = line.match(/^このクリーチャーに含まれるカードが(\d+)枚になった時、/);
  if (stackM) return { when: ["stackReached"], conditionCount: Number(stackM[1]), body: line.slice(stackM[0].length) };
  const ownLeaveM = line.match(/^各ターンに1度、自分の(.+?)が離れた時、/);
  if (ownLeaveM) {
    return { when: ["ownLeave"], oncePerTurn: true, triggerRace: ownLeaveM[1]!.trim(), body: line.slice(ownLeaveM[0].length) };
  }
  const ownRaceM = line.match(/^各ターンに1度、自分の(.+?)が出た時、/);
  if (ownRaceM) {
    return { when: ["ownEnter"], oncePerTurn: true, triggerRace: ownRaceM[1]!.trim(), body: line.slice(ownRaceM[0].length) };
  }
  for (const [re, meta] of TRIGGER_PREFIXES) {
    const m = line.match(re);
    if (m) {
      let body = line.slice(m[0].length);
      let condition: Condition | undefined = meta.condition;
      let conditionRace: string | undefined = meta.conditionRace;
      let conditionCiv: Civ | undefined = meta.conditionCiv;
      let conditionCount: number | undefined = meta.conditionCount;
      if (!condition) {
        const raceCond = body.match(/^自分の他の(.+?)があれば、/);
        const manaCivCond =
          body.match(/^自分のマナゾーンに(光|水|闇|火|自然)のカードが(\d+)枚以上あれば、/) ?? body.match(/^自分のマナゾーンに(光|水|闇|火|自然)文明があれば、/);
        const civElemCond = body.match(/^自分の(光|水|闇|火|自然)のクリーチャーまたは\1のタマシードが合計(\d+)つ以上あれば、/);
        if (raceCond) {
          condition = "hasOtherRace";
          conditionRace = raceCond[1]!.trim();
          body = body.slice(raceCond[0].length);
        } else if (manaCivCond) {
          condition = "manaCivCount";
          conditionCiv = manaCivCond[1] as Civ;
          conditionCount = Number(manaCivCond[2] ?? 1);
          body = body.slice(manaCivCond[0].length);
        } else if (civElemCond) {
          condition = "civElementCount";
          conditionCiv = civElemCond[1] as Civ;
          conditionCount = Number(civElemCond[2]);
          body = body.slice(civElemCond[0].length);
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
      return {
        ...meta,
        body,
        ...(condition ? { condition } : {}),
        ...(conditionRace ? { conditionRace } : {}),
        ...(conditionCiv ? { conditionCiv } : {}),
        ...(conditionCount !== undefined ? { conditionCount } : {}),
      };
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
/** 「−∞」 as a power change (any real power is far smaller) */
export const MINUS_INFINITY = 1_000_000_000;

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
    /^(?:バトルゾーンにある)?(?:(自分|相手)の)?((?:(?:パワー\d+以[下上]|コスト\d+以[下上]|アンタップしている|タップしている|光|水|闇|火|自然)の?)*)(クリーチャー|エレメント|カード)/,
  );
  if (!m) return null;
  const cond = m[2] ?? "";
  const noun = m[3]!;
  // "カード" only matches a battle-zone selector when prefixed with "バトルゾーンにある"
  if (noun === "カード" && !body.startsWith("バトルゾーンにある")) return null;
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
  return {
    sel: {
      zone: "battle",
      owner,
      ...(noun === "カード" ? { includeUnder: true } : {}),
      filter: { ...(noun === "クリーチャー" ? { type: "creature" as const } : {}), ...filter },
    },
    rest: body.slice(m[0].length),
  };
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
  if ((m = s.match(/^次の自分のターンのはじめまで、相手は各ターン(\d+)度までしか、クリーチャーで攻撃もブロックもできない$/)))
    return [{ op: "lockAttackBlock", player: "opponent", max: Number(m[1]), until: "nextOwnTurn" }];
  if (s === "次の相手のターンのはじめまで、相手のクリーチャーは攻撃もブロックもできない") {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: "all" },
      { op: "cannotAttack", target: as, until: "nextOppTurn", alsoBlock: true },
    ];
  }
  if (s === "次の自分のターンのはじめまで、自分はゲームに負けない") return [{ op: "cannotLose", until: "nextOwnTurn" }];
  if (s === "次の自分のターンのはじめまで、自分はゲームに負けず、相手のカードの効果によって、自分のクリーチャーは離れない")
    return [
      { op: "cannotLose", until: "nextOwnTurn" },
      { op: "protectCreatures", until: "nextOwnTurn" },
    ];
  if ((m = s.match(/^コストの合計が(\d+)以下になるように、クリーチャーを(\d+)体まで自分の手札またはマナゾーンから出す$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "handOrMana", owner: "self", filter: { type: "creature" } }, count: Number(m[2]), upTo: true, totalCostMax: Number(m[1]) },
      { op: "toBattle", target: as },
    ];
  }
  if (s === "次の自分のターンのはじめまで、自分のクリーチャー1体は呪文によって相手に選ばれない") {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "self", filter: { type: "creature" } }, count: 1 },
      { op: "untargetableByOppSpell", target: as, until: "nextOwnTurn" },
    ];
  }
  if (s === "このターンに出た相手のクリーチャーをすべて、持ち主の手札に戻す") {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature", enteredThisTurn: true } }, count: "all" },
      { op: "toHand", target: as },
    ];
  }
  if ((m = s.match(/^そのターン、自分のクリーチャー(\d+)体に「G・ブレイカー」を与える$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "self", filter: { type: "creature" } }, count: Number(m[1]) },
      { op: "gBreaker", target: as, until: "endOfTurn" },
    ];
  }
  if (s === "このターン、相手のクリーチャーすべての能力を無視する") {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: "all" },
      { op: "ignoreAbilities", target: as, until: "endOfTurn" },
    ];
  }
  if (s === "このターンの後に自分のターンを追加する") return [{ op: "extraTurn" }];
  if (s === "攻撃を中止する") return [{ op: "cancelAttack" }];
  if ((m = s.match(/^相手のクリーチャーを(\d+)体選び、このターン、そのクリーチャーのパワーを([+-]\d+)する$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: Number(m[1]) },
      { op: "power", target: as, plus: Number(m[2]), until: "endOfTurn" },
    ];
  }
  if ((m = s.match(/^自分のマナゾーンにあるカードがすべて(.+?)・カードなら、(.+)$/))) {
    const rest = parseSentence(m[2]!, ctx);
    return rest ? [{ op: "ifManaAllRace", race: m[1]!.trim() }, ...rest] : null;
  }
  if (s === "このターン、相手のクリーチャーは攻撃できない") return [{ op: "lockAttack", player: "opponent", until: "endOfTurn" }];
  if (s === "ターンの残りをとばす") return [{ op: "skipTurn" }];
  if (s === "自分の墓地を山札に加えてシャッフルする") return [{ op: "shuffleGraveToDeck", player: "self" }];
  if ((m = s.match(/^自分の手札を(\d+)枚捨て、カードを(\d+)枚引く$/)))
    return [
      { op: "discard", player: "self", n: Number(m[1]), random: false },
      { op: "draw", n: Number(m[2]) },
    ];
  if ((m = s.match(/^カードを(\d+)枚引き、自分の手札を(\d+)枚捨てる$/)))
    return [
      { op: "draw", n: Number(m[1]) },
      { op: "discard", player: "self", n: Number(m[2]), random: false },
    ];
  if ((m = s.match(/^このクリーチャーに封印を(\d+)つ付ける$/))) return [{ op: "seal", target: "self", n: Number(m[1]) }];
  if ((m = s.match(/^相手のクリーチャーを(\d+)体選び、相手はそれに封印を(\d+)つ付ける$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: Number(m[1]) },
      { op: "seal", target: as, n: Number(m[2]) },
    ];
  }
  if ((m = s.match(/^相手は自身のパワーが一番小さいクリーチャーすべてに封印を(\d+)つずつ付ける$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature", lowestPower: true } }, count: "all" },
      { op: "seal", target: as, n: Number(m[1]) },
    ];
  }
  if (s === "このクリーチャーをアンタップし、一番上のカードを破壊する") {
    return [
      { op: "untap", target: "self" },
      { op: "destroyTop", target: "self" },
    ];
  }
  if (s === "このクリーチャーを破壊する") return [{ op: "destroy", target: "self" }];
  if ((m = s.match(/^自分の山札の上から進化ではない(.+?)が出るまで表向きにし、それをこのクリーチャーの下に置く$/)))
    return [{ op: "revealUntilUnder", race: m[1]!.trim() }];
  if (s === "山札をシャッフルする") return [{ op: "shuffleDeck" }];
  if (s === "自分の山札の上から1枚目を表向きにしてこのクリーチャーの下に置いてもよい") return [{ op: "deckTopUnder", optional: true }];
  if ((m = s.match(/^このターン、相手のクリーチャーすべてのパワーを-(\d+)する$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: "all" },
      { op: "power", target: as, plus: -Number(m[1]), until: "endOfTurn" },
    ];
  }
  if (s === "このクリーチャーをアンタップする") return [{ op: "untap", target: "self" }];
  if ((m = s.match(/^次の相手のターン中、相手はクリーチャーを(\d+)体までしか出せない$/))) return [{ op: "limitOppCreatures", max: Number(m[1]) }];
  if ((m = s.match(/^カードを(\d+)枚引き、コスト(\d+)以下の(.+?)を1つ、自分の墓地から出す$/))) {
    const as = newVar(ctx);
    return [
      { op: "draw", n: Number(m[1]) },
      {
        op: "select",
        as,
        from: { zone: "graveyard", owner: "self", filter: { maxCost: Number(m[2]), race: m[3]!.trim(), types: ["creature", "tamaseed"] } },
        count: 1,
      },
      { op: "toBattle", target: as },
    ];
  }
  if ((m = s.match(/^自分のシールドゾーンにあるカードを(\d+)枚マナゾーンに置く$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "shield", owner: "self" }, count: Number(m[1]) },
      { op: "toMana", target: as },
    ];
  }
  if ((m = s.match(/^自分のマナゾーンにあるカードの枚数以下のコストの進化(.+?)・クリーチャーを1体、自分のマナゾーンから出す$/))) {
    const as = newVar(ctx);
    return [
      {
        op: "select",
        as,
        from: { zone: "mana", owner: "self", filter: { type: "creature", evolution: true, race: m[1]!.trim(), costAtMostOwnMana: true } },
        count: 1,
      },
      { op: "toBattle", target: as },
    ];
  }
  if (s === "こうして表向きにしたカード以下のコストの相手のクリーチャーまたはタマシードを1つ選び、破壊する") {
    const revealed = ctx.last;
    if (!revealed) return null;
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { types: ["creature", "tamaseed"], maxCostOfRef: revealed } }, count: 1 },
      { op: "destroy", target: as },
    ];
  }
  // object omitted: the source creature (「このクリーチャーがアンタップしていれば、手札に戻す」)
  if (s === "手札に戻す") return [{ op: "toHand", target: "self" }];
  if ((m = s.match(/^自分の手札を(\d+)枚捨ててもよい$/))) return [{ op: "discard", player: "self", n: Number(m[1]), random: false, optional: true }];
  if (s === "自分の手札を好きな数捨ててもよい") {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "hand", owner: "self" }, count: "all", upTo: true },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^カードを(\d+)枚、自分のマナゾーンから自分の墓地に置く$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "mana", owner: "self" }, count: Number(m[1]) },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^相手はカードを(\d+)枚、自分自身のマナゾーンから選び、持ち主の墓地に置く$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "mana", owner: "opponent" }, count: Number(m[1]), chooser: "opponent" },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^相手の手札を(\d+)枚見ないで選び、捨てさせる$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "hand", owner: "opponent" }, count: Number(m[1]), random: true },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^(?:自分は)?カードを(\d+)枚引く$/))) return [{ op: "draw", n: Number(m[1]) }];
  if ((m = s.match(/^(?:自分は)?カードを(\d+)枚(?:まで)?引いてもよい$|^(?:自分は)?カードを(\d+)枚まで引く$/)))
    return [{ op: "draw", n: Number(m[1] ?? m[2]), optional: true }];
  if ((m = s.match(/^自分の山札の上から(\d+)枚(?:目)?を(タップして)?マナゾーンに(タップして)?置(く|いてもよい)$/)))
    return [{ op: "manaFromDeck", n: Number(m[1]), ...(m[2] || m[3] ? { tapped: true } : {}), ...(m[4] !== "く" ? { optional: true } : {}) }];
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
  if ((m = s.match(/^相手は自身の山札の上から(\d+)枚(?:目)?を墓地に置く$/))) return [{ op: "mill", player: "opponent", n: Number(m[1]) }];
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
  if ((m = s.match(/^相手の手札を見て(\d+)枚(まで)?選び、捨てさせる$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "hand", owner: "opponent" }, count: Number(m[1]), reveal: true, ...(m[2] ? { upTo: true } : {}) },
      { op: "toGraveyard", target: as },
    ];
  }
  if ((m = s.match(/^自分の手札を(\d+)枚捨てる$/))) return [{ op: "discard", player: "self", n: Number(m[1]), random: false }];
  if ((m = s.match(/^相手は自身の手札を(\d+)枚選び、捨てる$/))) return [{ op: "discard", player: "opponent", n: Number(m[1]), random: false }];
  if (
    (m = s.match(
      /^(?:((?:(?:光|水|闇|火|自然)(?:または|、)?)+)の)?(?:コスト(\d+)以下の)?呪文を(\d+)枚(まで)?、?自分の(手札または墓地|手札|墓地)からコストを支払わずに唱え(る|てもよい)$/,
    ))
  ) {
    const as = newVar(ctx);
    const civs = m[1] ? CIVS.filter((c) => m![1]!.includes(c)) : [];
    const maxCost = m[2] ? Number(m[2]) : undefined;
    const zone = m[5] === "手札または墓地" ? "handOrGrave" : m[5] === "墓地" ? "graveyard" : "hand";
    const upTo = !!m[4] || m[6] === "てもよい";
    return [
      {
        op: "select",
        as,
        from: {
          zone,
          owner: "self",
          filter: {
            type: "spell",
            ...(civs.length > 0 ? { civs } : {}),
            ...(maxCost !== undefined ? { maxCost } : {}),
          },
        },
        count: Number(m[3]),
        ...(upTo ? { upTo: true } : {}),
      },
      { op: "castFree", target: as },
    ];
  }
  if (
    (m = s.match(
      /^(?:コスト(\d+)以下の、?)?(?:((?:(?:光|水|闇|火|自然)(?:または|、)?)+)の)?(?:([^、の]+?)・)?(?:進化ではない)?クリーチャーを(\d+)体(まで)?、?自分の(手札または墓地|手札|墓地|マナゾーン)から(?:コストを支払わずに)?(召喚|出)(す|してもよい)$/,
    ))
  ) {
    const as = newVar(ctx);
    const maxCost = m[1] ? Number(m[1]) : undefined;
    const civs = m[2] ? CIVS.filter((c) => m![2]!.includes(c)) : [];
    const race = m[3] ? m[3].trim() : undefined;
    const zone = m[6] === "手札または墓地" ? "handOrGrave" : m[6] === "墓地" ? "graveyard" : m[6] === "マナゾーン" ? "mana" : "hand";
    const asSummon = m[7] === "召喚";
    const upTo = !!m[5] || m[8] === "してもよい";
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
      { op: "toBattle", target: as, ...(asSummon ? { asSummon: true } : {}) },
    ];
  }
  if ((m = s.match(/^相手のクリーチャーを(\d+)体選んで破壊し、相手の手札を(\d+)枚見ないで選び、捨てさせる$/))) {
    const as = newVar(ctx);
    return [
      { op: "select", as, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: Number(m[1]) },
      { op: "destroy", target: as },
      { op: "discard", player: "opponent", n: Number(m[2]), random: true },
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
      /^(?:((?:(?:光|水|闇|火|自然)(?:または|、)?)+)の)?(?:([^、の]+?)・)?(クリーチャー|呪文|カード)を(\d+)(?:体|枚)(まで)?、?自分の(墓地|マナゾーン)から手札に戻(す|してもよい)$/,
    ))
  ) {
    const as = newVar(ctx);
    const civs = m[1] ? CIVS.filter((c) => m![1]!.includes(c)) : [];
    const race = m[2]?.trim();
    const type: "creature" | "spell" | undefined = m[3] === "クリーチャー" ? "creature" : m[3] === "呪文" ? "spell" : undefined;
    const upTo = !!m[5] || m[7] === "してもよい";
    const filter = { ...(type ? { type } : {}), ...(civs.length > 0 ? { civs } : {}), ...(race ? { race } : {}) };
    return [
      {
        op: "select",
        as,
        from: {
          zone: m[6] === "墓地" ? "graveyard" : "mana",
          owner: "self",
          ...(Object.keys(filter).length > 0 ? { filter } : {}),
        },
        count: Number(m[4]),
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
    // 「パワーを −∞ する」: a finite stand-in keeps the state JSON-serializable
    if (/^このターン、その(?:選んだ)?クリーチャーのパワーを\s*-∞\s*する$/.test(s)) return [{ op: "power", target: last, plus: -MINUS_INFINITY, until: "endOfTurn" }];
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
    if (s === "それが呪文なら、自分が墓地からコストを支払わずに唱えてもよい") return [{ op: "castIfSpell", target: last, optional: true }];
    if ((m = s.match(/^(?:その(?:選んだ)?(?:クリーチャー|エレメント|\d+体)|それ)を(.+)$/))) {
      const op = readOp(m[1]!, last);
      if (op) return [op];
    }
  }

  // ---- selector (+ operation)
  const r = readSelector(s);
  if (r) {
    const { sel, rest } = r;
    let x: RegExpMatchArray | null;
    if ((x = rest.match(/^を(\d+)(?:体|つ|枚)(まで)?選(び、|んでもよい|ぶ)(.*)$/))) {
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
    // Multi-sentence pattern: 「「…」と言ってもよい。そうしたら、〜」 (めっちゃ！デンヂャラスG3 / ケッシング・ゼロ)
    if (/^「.+」と言ってもよい。$/.test(cur) && i + 1 < sentences.length && sentences[i + 1]!.startsWith("そうしたら、")) {
      const nextSteps = parseSentence(sentences[i + 1]!.slice("そうしたら、".length), ctx);
      if (nextSteps && nextSteps.length > 0) {
        nextSteps[0] = { ...nextSteps[0]!, optional: true, abortOnDecline: true };
        out.push(...nextSteps);
        i += 1;
        continue;
      }
    }
    // Multi-sentence pattern: 「コスト9以下の呪文を1枚、いずれかのプレイヤーの墓地からコストを支払わずに唱える。それを唱えた後、墓地のかわりに持ち主の山札の下に置く。」 (グリモア)
    const castAnyM = cur.match(/^コスト(\d+)以下の呪文を(\d+)枚、いずれかのプレイヤーの墓地からコストを支払わずに唱える。$/);
    if (castAnyM && i + 1 < sentences.length && sentences[i + 1] === "それを唱えた後、墓地のかわりに持ち主の山札の下に置く。") {
      const as = newVar(ctx);
      out.push(
        {
          op: "select",
          as,
          from: { zone: "graveyard", owner: "any", filter: { type: "spell", maxCost: Number(castAnyM[1]) } },
          count: Number(castAnyM[2]),
        },
        { op: "castFree", target: as, toDeckBottom: true },
      );
      i += 1;
      continue;
    }
    // Multi-sentence pattern: “必駆”蛮触礼亞
    const banzM = cur.match(/^(.+?)・クリーチャーを1体、自分の手札から出してもよい。$/);
    if (
      banzM &&
      i + 3 < sentences.length &&
      sentences[i + 1] === "そうしたら、相手のクリーチャーを1体選ぶ。" &&
      sentences[i + 2] === "その2体をバトルさせる。" &&
      /^そのターンの終わりに、その.+を破壊する。$/.test(sentences[i + 3]!)
    ) {
      const a1 = newVar(ctx);
      const a2 = newVar(ctx);
      out.push(
        {
          op: "select",
          as: a1,
          from: { zone: "hand", owner: "self", filter: { type: "creature", race: banzM[1]!.trim() } },
          count: 1,
          optional: true,
          abortOnDecline: true,
        },
        { op: "toBattle", target: a1 },
        { op: "select", as: a2, from: { zone: "battle", owner: "opponent", filter: { type: "creature" } }, count: 1 },
        { op: "battle", fighter: a1, target: a2 },
        { op: "destroyAtEndOfTurn", target: a1 },
      );
      i += 3;
      continue;
    }
    // Multi-sentence pattern: ジョランド (draw 1 + discard 1 + destroy <=9000 + copy CIP if ジョーカーズ/ビートジョッキー)
    if (
      cur === "カードを1枚引き、自分の手札を1枚捨てる。" &&
      i + 2 < sentences.length &&
      /^こうして(.+?)・クリーチャーまたは(.+?)・クリーチャーを捨てたら、そのカードの「このクリーチャーが出た時」で始まる能力を1つ使ってもよい。$/.test(
        sentences[i + 2]!,
      )
    ) {
      const midSteps = parseSentence(sentences[i + 1]!, ctx);
      const copyM = sentences[i + 2]!.match(
        /^こうして(.+?)・クリーチャーまたは(.+?)・クリーチャーを捨てたら、そのカードの「このクリーチャーが出た時」で始まる能力を1つ使ってもよい。$/,
      )!;
      if (midSteps) {
        const discAs = newVar(ctx);
        out.push(
          { op: "draw", n: 1 },
          { op: "select", as: discAs, from: { zone: "hand", owner: "self" }, count: 1 },
          { op: "toGraveyard", target: discAs },
          ...midSteps,
          { op: "copyCipIfRace", target: discAs, races: [copyM[1]!.trim(), copyM[2]!.trim()], optional: true },
        );
        i += 2;
        continue;
      }
    }
    // Multi-sentence pattern: カツキング (lookTop 5, reveal 1 to hand, rest deckBottom; if 火/自然, optional bounce)
    const katsuLookM = cur.match(/^自分の山札の上から(\d+)枚を見る。$/);
    if (katsuLookM && i + 2 < sentences.length && sentences[i + 1] === "その中から1枚を表向きにしてから手札に加え、残りを好きな順序で山札の下に置く。") {
      const condM = sentences[i + 2]!.match(/^こうして表向きにしたカードが(.+?)なら、(.+)$/);
      if (condM) {
        const civs = CIVS.filter((c) => condM[1]!.includes(c));
        const thenSteps = parseSentence(condM[2]!, ctx);
        if (civs.length > 0 && thenSteps) {
          const revAs = newVar(ctx);
          out.push(
            { op: "lookTop", as: revAs, n: Number(katsuLookM[1]), count: 1, to: "hand", rest: "deckBottom" },
            { op: "ifCiv", ref: revAs, civs },
            ...thenSteps,
          );
          i += 2;
          continue;
        }
      }
    }
    // ファイナル革命 (完璧団長 オーパーツ銃)
    if (
      cur === "数字を1つ選ぶ。" &&
      sentences[i + 1] === "その数字と同じコストの相手のエレメントをすべて破壊する。" &&
      sentences[i + 2] === "次の自分のターンのはじめまで、相手はその数字と同じコストのカードを実行できない。"
    ) {
      out.push({ op: "declareCostDestroyLock", until: "nextOwnTurn" });
      i += 2;
      continue;
    }
    // Multi-sentence pattern: 「プレイヤーを1人選ぶ。そのプレイヤーは、自身の墓地を山札に加えてシャッフルする。」
    if (cur === "プレイヤーを1人選ぶ。" && i + 1 < sentences.length && sentences[i + 1] === "そのプレイヤーは、自身の墓地を山札に加えてシャッフルする。") {
      out.push({ op: "shuffleGraveToDeck", player: "choose" });
      i += 1;
      continue;
    }
    // Multi-sentence pattern: 「相手は自身のエレメントを1つ選び、破壊する。そうしなければ、このクリーチャーは相手のシールドを1つブレイクする。」 (ブラックXENARCH)
    if (
      cur === "相手は自身のエレメントを1つ選び、破壊する。" &&
      i + 1 < sentences.length &&
      sentences[i + 1] === "そうしなければ、このクリーチャーは相手のシールドを1つブレイクする。"
    ) {
      out.push({ op: "oppSacrificeOrBreak", target: "self", shields: 1 });
      i += 1;
      continue;
    }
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
      // 「その中から進化クリーチャー(またはタマシード)を1体(1つ)表向きにし(てから)、手札に加えてもよい。」 (ヘルコプ太の心絵 / 終来王鬼 ジャオウガ)
      const pickEvoM = nextS.match(/^その中から進化クリーチャー(またはタマシード)?を(\d+)(?:体|つ)表向きにし(?:てから|、)手札に加えてもよい。$/);
      const restBottom = sentences[i + 2]?.match(/^残りを(?:好きな順序で)?山札の下に置く。$/);
      if (pickEvoM && restBottom) {
        const as = newVar(ctx);
        out.push({
          op: "lookTop",
          as,
          n: Number(lookM[1]),
          filter: pickEvoM[1] ? { evolutionOrTamaseed: true } : { type: "creature", evolution: true },
          count: Number(pickEvoM[2]),
          upTo: true,
          to: "hand",
          rest: "deckBottom",
        });
        i += 2;
        continue;
      }
      const pickM = nextS.match(/^その中から、(コスト(\d+)以下の)?(クリーチャー|呪文|カード)を(\d+)(?:体|枚)(まで)?(出す|手札に加える)。$/);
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

    // 「自分の手札を1枚捨て、カードを2枚引く。こうしてパワー6000以上のクリーチャーを捨てたら、コストの合計が6以下になるように相手のエレメントを好きな数選び、破壊する。」 (ドファドファ叩くナウ)
    const lootM = cur.match(/^自分の手札を(\d+)枚捨て、カードを(\d+)枚引く。$/);
    const ifPowerM = sentences[i + 1]?.match(
      /^こうしてパワー(\d+)以上のクリーチャーを捨てたら、コストの合計が(\d+)以下になるように相手のエレメントを好きな数選び、破壊する。$/,
    );
    if (lootM && ifPowerM) {
      const discarded = newVar(ctx);
      const targets = newVar(ctx);
      out.push(
        { op: "select", as: discarded, from: { zone: "hand", owner: "self" }, count: Number(lootM[1]) },
        { op: "toGraveyard", target: discarded },
        { op: "draw", n: Number(lootM[2]) },
        { op: "ifRef", ref: discarded, filter: { type: "creature", minPower: Number(ifPowerM[1]) } },
        { op: "select", as: targets, from: { zone: "battle", owner: "opponent" }, count: "all", upTo: true, totalCostMax: Number(ifPowerM[2]) },
        { op: "destroy", target: targets },
      );
      i += 1;
      continue;
    }
    // 「自分の手札を1枚捨てる。それができなければ、このクリーチャーを破壊する。」 (クミタテ・チュリス)
    if (cur === "それができなければ、このクリーチャーを破壊する。") {
      const last = out[out.length - 1];
      if (last?.op !== "discard") return null;
      last.orDestroySelf = true;
      continue;
    }
    // 「こうして捨てたカード1枚につき、相手の…クリーチャーを1体選び、破壊する。」 (“轟轟轟”ブランド)
    const perDiscard = cur.match(/^こうして捨てたカード1枚につき、(.+)$/);
    if (perDiscard) {
      const discarded = ctx.last;
      const steps = parseSentence(perDiscard[1]!, ctx);
      const first = steps?.[0];
      if (!discarded || !steps || first?.op !== "select" || first.count !== 1) return null;
      first.countOf = discarded;
      out.push(...steps);
      continue;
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
      if (optIdx >= 0) out[optIdx]!.abortOnDecline = true;
      else {
        // 「…を1枚マナゾーンに置く。そうしたら、」: continue only if something was selected
        const sel = [...out].reverse().find((x) => x.op === "select");
        if (!sel || sel.op !== "select") return null;
        sel.abortIfEmpty = true;
      }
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
  // スマッシュ・バースト: when this creature attacks, may cast its spell side for free while it stays in the battle zone
  "スマッシュ・バースト": { kind: "triggered", when: "attack", optional: true, effect: [{ op: "castSelfSpell", reason: "smash" }] },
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
    let line = normalizeLine(raw);
    if (!line) continue;
    // ウラ・ニンジャ・ストライク N（文明/文明）: the civilizations are in parentheses, which normalizing removes
    const ninja = raw.normalize("NFKC").match(/^ウラ・ニンジャ・ストライク\s*(\d+)\s*\(([^)]*)\)/);
    if (ninja) {
      abilities.push({ kind: "ninjaStrike", mana: Number(ninja[1]), civs: CIVS.filter((c) => ninja[2]!.includes(c)) });
      continue;
    }
    // 禁断スター進化: a star evolution creature that needs no base, with a 「出た時」 ability on the same line
    const forbiddenStar = line.match(/^禁断スター進化\s*[:：]\s*(.+)$/);
    if (forbiddenStar) {
      abilities.push({ kind: "evo", star: true, noBase: true });
      line = forbiddenStar[1]!;
    }
    if (
      /^CRY-S-MAX進化\s*[:：]\s*自分がゲームに負ける時またはこのクリーチャーが離れる時、かわりに自分の表向きのカードを3枚破壊するか、自分のシールドを1つ墓地に置いてもよい。$/.test(
        line,
      )
    ) {
      abilities.push({ kind: "evo", noBase: true, sMax: true }, { kind: "cryMax" });
      continue;
    }
    const named = NAMED[line];
    if (named) {
      if (line === "スーパー・S・トリガー") superTrigger = true;
      abilities.push(named);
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
            ...(trig.fromNonHandOnly ? { fromNonHandOnly: true } : {}),
            ...(trig.includeNonCreature ? { includeNonCreature: true } : {}),
            ...(trig.triggerRace ? { triggerRace: trig.triggerRace } : {}),
            ...(trig.triggerCiv ? { triggerCiv: trig.triggerCiv } : {}),
            ...(trig.otherOnly ? { otherOnly: true } : {}),
            ...(trig.summonOnly && when === "enter" ? { summonOnly: true } : {}),
            ...(trig.oncePerTurn ? { oncePerTurn: true } : {}),
            ...(trig.oncePerGame ? { oncePerGame: trig.oncePerGame } : {}),
            ...(trig.condition ? { condition: trig.condition } : {}),
            ...(trig.conditionRace ? { conditionRace: trig.conditionRace } : {}),
            ...(trig.conditionCiv ? { conditionCiv: trig.conditionCiv } : {}),
            ...(trig.conditionCount !== undefined ? { conditionCount: trig.conditionCount } : {}),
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
