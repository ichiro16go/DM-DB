/**
 * Synergy extraction from card text: pure functions, no DB access (tested in test/graph.test.ts).
 *
 * Each function answers "what does this card care about?" so the graph builder can link a card to
 * concept nodes (races, keywords, themes) and to other cards (by name). They are heuristics over
 * the templated wording of ability text, like src/parse/tags.ts: good recall for the common
 * wordings, not a substitute for reading the card.
 */
import { nfkc, stripReminder } from "../lib/normalize.js";

const KATA = "ァ-ヶー";
const KATA_RE = new RegExp(`[${KATA}]`);
/** A token must not continue into a longer katakana word or a longer race ("ドラゴン" in "ドラゴン・ギルド"). */
const isWordChar = (ch: string | undefined) => !!ch && (KATA_RE.test(ch) || ch === "・");

/** Ability line as used for matching: NFKC, reminder text removed. */
export const cleanLine = (raw: string) => stripReminder(nfkc(raw));

/** Remove 《card names》 so their words ("…・ドラゴン》") are not read as race references. */
export const stripNames = (line: string) => line.replace(/《[^》]*》/g, "《》");

/**
 * The sentence-part of `line` around `index` mentions only the opponent's cards
 * ("相手のドラゴンを1体破壊する"): a reference there is hate, not synergy.
 */
export function isOpponentOnly(line: string, index: number): boolean {
  // The nearest owner marker before the mention, within its sentence, decides.
  const s = line.slice(line.lastIndexOf("。", index - 1) + 1, index);
  const last = (words: string[]) => Math.max(...words.map((w) => s.lastIndexOf(w)));
  return last(["相手の", "相手は", "相手が"]) > last(["自分の", "自分は", "自分が", "このクリーチャー", "このカード"]);
}

// ---------------------------------------------------------------- races

/** What may follow a race token after "・" without making it a longer word. */
const RACE_SUFFIX = /^・(クリーチャー|エレメント|カード|タマシード|呪文|ギア|フィールド)/;

/** Minimum length (characters) of a race token: shorter words match too much unrelated text. */
const MIN_TOKEN = 3;

/**
 * Race tokens: every full race name plus its "・"-separated parts ("アーマード・ドラゴン" →
 * "アーマード・ドラゴン", "アーマード", "ドラゴン"). Card text refers to families by such parts
 * ("ドラゴンを持つクリーチャー" = any race containing ドラゴン). Returns token → races it covers.
 */
export function raceTokens(races: Iterable<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (t: string, r: string) => {
    if ([...t].length < MIN_TOKEN) return;
    let s = out.get(t);
    if (!s) out.set(t, (s = new Set()));
    s.add(r);
  };
  for (const raw of races) {
    const r = nfkc(raw);
    if (!r) continue;
    add(r, r);
    const parts = r.split("・").filter(Boolean);
    if (parts.length > 1) for (const p of parts) add(p, r);
  }
  return out;
}

/** Tokens a card's own races belong to (the card "is" a ドラゴン if any of its races contains that token). */
export function tokensOfRaces(races: string[], tokens: Map<string, Set<string>>): string[] {
  const own = new Set(races.map(nfkc));
  const out: string[] = [];
  for (const [t, rs] of tokens)
    for (const r of rs)
      if (own.has(r)) {
        out.push(t);
        break;
      }
  return out;
}

export interface Ref {
  key: string; // race token / keyword / theme id / card name
  line: string; // the (clean) ability line that mentions it, for explanations
}

/**
 * Race tokens that an ability line refers to for the card's own benefit. Longest match wins
 * ("アーマード・ドラゴン" is not also counted as "ドラゴン"); mentions inside 《card names》 and
 * opponent-only mentions are ignored.
 */
export function findRaceRefs(rawLine: string, tokens: Map<string, Set<string>>, sortedTokens?: string[]): Ref[] {
  const shown = cleanLine(rawLine); // evidence keeps the card names; matching ignores them
  const line = stripNames(shown);
  const byLength = sortedTokens ?? [...tokens.keys()].sort((a, b) => b.length - a.length);
  const covered = new Uint8Array(line.length);
  const out = new Map<string, Ref>();
  for (const t of byLength) {
    if (line.length < t.length) continue;
    for (let i = line.indexOf(t); i !== -1; i = line.indexOf(t, i + 1)) {
      const end = i + t.length;
      // "ドラゴン・クリーチャー" is the race ドラゴン; "ドラゴン・ギルド" is a longer race name
      const continues = isWordChar(line[end]) && !RACE_SUFFIX.test(line.slice(end));
      if (isWordChar(line[i - 1]) || continues) continue;
      if (covered.subarray(i, end).some((x) => x)) continue;
      covered.fill(1, i, end);
      if (isOpponentOnly(line, i)) continue;
      if (!out.has(t)) out.set(t, { key: t, line: shown });
    }
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- keywords

/**
 * Whether a keyword reference (face_keywords scope "ref") is about the card's own side
 * ("自分のブロッカーを持つクリーチャー…" = synergy) rather than the opponent's ("相手のブロッカーを破壊" = hate).
 */
export function isOwnKeywordRef(rawLine: string, keyword: string): boolean {
  const line = stripNames(cleanLine(rawLine));
  const i = line.indexOf(keyword);
  if (i === -1) return false;
  // "その「S・トリガー」は使えない" forbids the keyword: a drawback or hate, not a reason to play it.
  if (/使えない|使うことはできない|無視/.test(line.slice(i).split("。")[0]!)) return false;
  return !isOpponentOnly(line, i);
}

// ---------------------------------------------------------------- card names

export interface NameRef {
  name: string;
  /** "名前に《X》とある" = every card whose name contains X; otherwise the card named exactly X. */
  partial: boolean;
  /** "名前に《X》とある呪文" / "…とあるドラゴン": only cards of that kind. */
  kind?: "spell" | "creature";
  line: string;
}

/** Card names an ability line mentions in 《》. */
export function findNameRefs(rawLine: string): NameRef[] {
  const line = cleanLine(rawLine);
  const out: NameRef[] = [];
  for (const m of line.matchAll(/《([^》]+)》/g)) {
    const after = line.slice(m.index! + m[0].length, m.index! + m[0].length + 6);
    const before = line.slice(Math.max(0, m.index! - 6), m.index!);
    const partial = /^(と|を)?(ある|含む|名前)/.test(after) || /名前に$/.test(before) || /^とある/.test(after);
    // the noun the name restricts: "とある進化ではないドラゴンを" → ドラゴン (a creature)
    const noun = line.slice(m.index! + m[0].length, m.index! + m[0].length + 24).split(/[を、。]/)[0]!;
    const kind = /呪文/.test(noun) ? "spell" : /クリーチャー|ドラゴン/.test(noun) ? "creature" : undefined;
    out.push({ name: m[1]!.trim(), partial, ...(kind ? { kind } : {}), line });
  }
  return out;
}

// ---------------------------------------------------------------- themes

/**
 * Themes: mechanics where one card enables and another pays off. A card can be both.
 * Structural enablers (every spell enables "spells") are added by the builder.
 */
export interface Theme {
  id: string;
  label: string;
  enabler: RegExp[];
  payoff: RegExp[];
}

export const THEMES: Theme[] = [
  {
    id: "graveyard",
    label: "墓地",
    enabler: [
      /自分の山札の上から\d+枚(目)?(まで)?を.{0,10}墓地に置/,
      /自分の手札を\d+枚(まで)?(捨て|墓地に置)/,
      /(自分の)?(マナゾーン|シールド).{0,20}墓地に置いてもよい/,
    ],
    payoff: [
      /(自分の)?墓地(から|にある).{0,50}(バトルゾーンに出|出す|出してもよい|唱え|手札に(戻|加え))/,
      /墓地に.{0,25}\d+(枚|体)以上/,
      /墓地にある.{0,25}(1枚|1体)につき/,
      /墓地進化/,
      /墓地ソース/,
    ],
  },
  {
    id: "spells",
    label: "呪文",
    enabler: [/呪文を\d+枚.{0,10}(手札に加え|唱え)/],
    payoff: [
      /自分が呪文を唱えた(時|後)/,
      /呪文を唱えた時/,
      /自分の墓地にある呪文/,
      /呪文を唱えるコストを.{0,10}少なく/,
      /手札から呪文を.{0,20}コストを支払わずに唱え/,
    ],
  },
  {
    id: "mana",
    label: "マナ",
    enabler: [/(自分の)?山札の上から\d+枚(目)?を.{0,20}マナゾーンに置/, /自分の山札.{0,30}マナゾーンに置/, /(手札|墓地)から.{0,30}自分のマナゾーンに置/],
    payoff: [
      /自分のマナゾーンに.{0,20}\d+枚以上/,
      /自分のマナゾーンにある.{0,20}(1枚|カード)につき/,
      /マナゾーンから.{0,30}(バトルゾーンに出|手札に)/,
      /マナ武装/,
    ],
  },
  {
    id: "shields",
    label: "シールド",
    enabler: [/自分の山札の上から\d+枚(目)?を.{0,10}シールド化/, /自分の.{0,20}シールド化/, /シールドを\d+つ追加/],
    payoff: [
      /自分のシールドが\d+つ以上/,
      /自分のシールド(ゾーン)?にある.{0,20}(1枚|カード)につき/,
      /シールドから.{0,20}(手札に加え|バトルゾーンに出|唱え)/,
      /S・トリガーを使った/,
    ],
  },
  {
    id: "swarm",
    label: "展開",
    enabler: [/(自分の山札|手札|墓地)から.{0,40}([2-9]体|すべて).{0,20}バトルゾーンに出/, /コストの合計が\d+以下になるよう/],
    payoff: [
      /自分の(他の)?クリーチャー(が|を)\d+体以上/,
      /バトルゾーンにある自分の.{0,20}(1体につき|すべてのクリーチャー)/,
      /自分の(他の)?クリーチャーすべて(のパワーを|に)/,
    ],
  },
  {
    id: "leave",
    label: "離れた時・破壊された時",
    enabler: [/自分のクリーチャーを\d+体(選び|まで).{0,20}破壊/, /自分のクリーチャーを\d+体.{0,10}(手札に戻|墓地に置)/],
    payoff: [/(この|自分の)クリーチャー(が|は).{0,15}(破壊された時|バトルゾーンを離れた時|離れる時)/, /自分の(他の)?クリーチャーが.{0,20}破壊された時/],
  },
  {
    id: "hand",
    label: "手札",
    enabler: [/カードを\d+枚(まで)?引/],
    payoff: [/自分の手札が\d+枚以上/, /自分の手札(の枚数|1枚につき)/, /自分がカードを引いた時/],
  },
  {
    id: "tap",
    label: "タップ",
    enabler: [/相手のクリーチャーを\d+体(選び|まで).{0,10}タップ/],
    payoff: [/タップされている(相手の)?クリーチャー(を|に)攻撃/, /タップされているクリーチャー.{0,20}(破壊|手札に戻)/],
  },
];

export interface ThemeRole {
  theme: string;
  role: "enabler" | "payoff";
  line: string;
}

/** Theme roles from ability lines (opponent-only mentions are not checked: theme wording is self-referencing). */
export function findThemeRoles(rawLines: string[]): ThemeRole[] {
  const out = new Map<string, ThemeRole>();
  for (const raw of rawLines) {
    const shown = cleanLine(raw);
    const line = stripNames(shown);
    if (!line) continue;
    for (const th of THEMES)
      for (const role of ["payoff", "enabler"] as const) {
        const k = `${th.id}:${role}`;
        if (out.has(k)) continue;
        if (th[role].some((r) => r.test(line))) out.set(k, { theme: th.id, role, line: shown });
      }
  }
  return [...out.values()];
}
