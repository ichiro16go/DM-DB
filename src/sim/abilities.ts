/**
 * Abilities the simulator understands, and the table that turns ability text into them.
 * Rules come from the official reminder texts (see docs/sim-phase2-design.md).
 *
 * A card is playable only if EVERY ability line matches this table; unknown lines are reported,
 * never silently ignored. Phase 3 (effects) extends the same table.
 */
import type { Effect, Trigger } from "./effects/types.js";

export type Ability =
  | { kind: "blocker" }
  | { kind: "guardman" }
  | { kind: "breaker"; shields: number | "all" }
  | { kind: "speedAttacker" }
  | { kind: "machFighter" }
  | { kind: "justDiver" }
  | { kind: "powerAttacker"; plus: number }
  | { kind: "battlePower"; plus: number }
  | { kind: "slayer" }
  | { kind: "shieldTrigger" }
  | { kind: "cannotAttack"; target: "any" | "player" }
  | { kind: "unblockable" }
  | { kind: "manaTapped" }
  /** Phase 3: what a spell does when cast */
  | { kind: "spell"; effect: Effect }
  /** Phase 3: an ability that triggers (「出た時」「攻撃する時」…) */
  | { kind: "triggered"; when: Trigger; optional: boolean; effect: Effect };

export type AbilityKind = Ability["kind"];

/** Shields broken by each breaker keyword (rule numbers live here, not in the engine). */
export const BREAKER_SHIELDS: Record<string, number | "all"> = { W: 2, T: 3, Q: 4, ワールド: "all" };

type Rule = { re: RegExp; make: (m: RegExpMatchArray) => Ability };

/** Line patterns, matched against the normalized line (NFKC, reminder text and {..} marks removed). */
export const ABILITY_TABLE: Rule[] = [
  { re: /^ブロッカー$/, make: () => ({ kind: "blocker" }) },
  { re: /^ガードマン$/, make: () => ({ kind: "guardman" }) },
  { re: /^(W|T|Q|ワールド)・ブレイカー$/, make: (m) => ({ kind: "breaker", shields: BREAKER_SHIELDS[m[1]!]! }) },
  { re: /^スピードアタッカー$/, make: () => ({ kind: "speedAttacker" }) },
  { re: /^マッハファイター$/, make: () => ({ kind: "machFighter" }) },
  { re: /^ジャストダイバー$/, make: () => ({ kind: "justDiver" }) },
  { re: /^パワーアタッカー ?\+(\d+)$/, make: (m) => ({ kind: "powerAttacker", plus: Number(m[1]) }) },
  { re: /^バトル中、このクリーチャーのパワーを\+(\d+)する。$/, make: (m) => ({ kind: "battlePower", plus: Number(m[1]) }) },
  { re: /^スレイヤー$/, make: () => ({ kind: "slayer" }) },
  { re: /^S・トリガー$/, make: () => ({ kind: "shieldTrigger" }) },
  { re: /^このクリーチャーは、?相手プレイヤーを攻撃(することが)?できない。$/, make: () => ({ kind: "cannotAttack", target: "player" }) },
  { re: /^このクリーチャーは、?攻撃(することが)?できない。$/, make: () => ({ kind: "cannotAttack", target: "any" }) },
  { re: /^このクリーチャーはブロックされない。$/, make: () => ({ kind: "unblockable" }) },
  { re: /^マナゾーンに置く時、このカードはタップして置く。$/, make: () => ({ kind: "manaTapped" }) },
];

/** NFKC, drop reminder text in parentheses (nested too) and marks like {NW}; trim. */
export function normalizeLine(line: string): string {
  let s = line.normalize("NFKC");
  for (let prev = ""; prev !== s;) {
    prev = s;
    s = s.replace(/\([^()]*\)/g, "");
  }
  return s
    .replace(/\{[^}]*\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseAbilityLine(line: string): Ability | null {
  const n = normalizeLine(line);
  for (const r of ABILITY_TABLE) {
    const m = n.match(r.re);
    if (m) return r.make(m);
  }
  return null;
}

/** All lines → abilities; `unsupported` lists the original lines that matched nothing. */
export function parseAbilities(lines: string[]): { abilities: Ability[]; unsupported: string[] } {
  const abilities: Ability[] = [];
  const unsupported: string[] = [];
  for (const l of lines) {
    if (!normalizeLine(l)) continue;
    const a = parseAbilityLine(l);
    if (a) abilities.push(a);
    else unsupported.push(l);
  }
  return { abilities, unsupported };
}

// ---------------------------------------------------------------- queries used by the engine and agents

type HasAbilities = { abilities: readonly Ability[] };

export const has = (c: HasAbilities, kind: AbilityKind) => c.abilities.some((a) => a.kind === kind);

/** Shields one attack breaks (1 without a breaker; the largest breaker wins). */
export function breaks(c: HasAbilities, shieldsLeft: number): number {
  let n = 1;
  for (const a of c.abilities) if (a.kind === "breaker") n = Math.max(n, a.shields === "all" ? shieldsLeft : a.shields);
  return Math.min(n, shieldsLeft);
}

/** Power in a battle: base + "バトル中 +N" + (when attacking) パワーアタッカー. */
export function battlePower(c: HasAbilities & { power: number }, attacking: boolean): number {
  let p = c.power;
  for (const a of c.abilities) {
    if (a.kind === "battlePower") p += a.plus;
    if (a.kind === "powerAttacker" && attacking) p += a.plus;
  }
  return p;
}

export const cannotAttackAny = (c: HasAbilities) => c.abilities.some((a) => a.kind === "cannotAttack" && a.target === "any");
export const cannotAttackPlayer = (c: HasAbilities) => c.abilities.some((a) => a.kind === "cannotAttack");

export const TRIGGER_LABEL: Record<Trigger, string> = {
  enter: "出た時",
  attack: "攻撃する時",
  block: "ブロックした時",
  destroyed: "破壊された時",
  turnStart: "ターンのはじめ",
  turnEnd: "ターンの終わり",
};

/** Short Japanese label for logs: "W・ブレイカー/ブロッカー". */
export function abilityLabel(a: Ability): string {
  switch (a.kind) {
    case "blocker":
      return "ブロッカー";
    case "guardman":
      return "ガードマン";
    case "breaker":
      return a.shields === "all" ? "ワールド・ブレイカー" : `${{ 2: "W", 3: "T", 4: "Q" }[a.shields] ?? a.shields}・ブレイカー`;
    case "speedAttacker":
      return "スピードアタッカー";
    case "machFighter":
      return "マッハファイター";
    case "justDiver":
      return "ジャストダイバー";
    case "powerAttacker":
      return `パワーアタッカー+${a.plus}`;
    case "battlePower":
      return `バトル中+${a.plus}`;
    case "slayer":
      return "スレイヤー";
    case "shieldTrigger":
      return "S・トリガー";
    case "cannotAttack":
      return a.target === "player" ? "プレイヤーを攻撃できない" : "攻撃できない";
    case "unblockable":
      return "ブロックされない";
    case "manaTapped":
      return "タップしてマナへ";
    case "spell":
      return "呪文の効果";
    case "triggered":
      return `${TRIGGER_LABEL[a.when]}の能力`;
  }
}
