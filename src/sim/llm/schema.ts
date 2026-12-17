/**
 * Phase 3b: the JSON shape Claude must return for one card (structured outputs), and its conversion
 * to the simulator's abilities.
 *
 * The shape is deliberately FLAT: one object type for every ability and one for every step, with the
 * fields a kind does not use set to null. (A union per kind compiles into a grammar the API rejects
 * as too large.) Which fields each kind needs is checked here after the response arrives, so a
 * malformed answer is reported as invalid instead of being guessed at.
 */
import { z } from "zod";
import type { Ability, AbilityKind } from "../abilities.js";
import type { Civ } from "../cards.js";
import type { Effect, Selector, Step, StepOp, Trigger } from "../effects/types.js";

const int = z.number().int();
const civ = z.enum(["光", "水", "闇", "火", "自然"]);

export const STEP_OPS = [
  "select",
  "destroy",
  "toHand",
  "tap",
  "untap",
  "toMana",
  "toGraveyard",
  "toDeckBottom",
  "toShield",
  "draw",
  "mill",
  "manaFromDeck",
  "shieldFromDeck",
  "discard",
  "battle",
  "power",
  "cannotAttack",
] as const satisfies readonly StepOp[];

const step = z.object({
  op: z.enum(STEP_OPS),
  // select
  as: z.string().nullish(),
  zone: z.enum(["battle", "hand", "mana", "graveyard", "shield", "deck"]).nullish(),
  owner: z.enum(["self", "opponent", "any"]).nullish(),
  cardType: z.enum(["creature", "spell"]).nullish(),
  maxPower: int.nullish(),
  minPower: int.nullish(),
  maxCost: int.nullish(),
  minCost: int.nullish(),
  tapped: z.boolean().nullish(),
  civs: z.array(civ).nullish(),
  count: int.nullish().describe("number to select; -1 = all"),
  chooser: z.enum(["self", "opponent"]).nullish(),
  upTo: z.boolean().nullish(),
  random: z.boolean().nullish(),
  // operations on selected cards
  target: z.string().nullish().describe('variable from a select, or "self"'),
  // draw / mill / manaFromDeck / shieldFromDeck / discard
  n: int.nullish(),
  player: z.enum(["self", "opponent"]).nullish(),
  // power / cannotAttack
  plus: int.nullish(),
  until: z.enum(["endOfTurn", "nextOwnTurn"]).nullish(),
  alsoBlock: z.boolean().nullish(),
  optional: z.boolean().nullish().describe("「〜してもよい」"),
});

export const ABILITY_KINDS = [
  "blocker",
  "guardman",
  "speedAttacker",
  "machFighter",
  "justDiver",
  "slayer",
  "shieldTrigger",
  "unblockable",
  "manaTapped",
  "cannotBeAttacked",
  "canAttackUntapped",
  "mustAttack",
  "gStrike",
  "exLife",
  "charger",
  "poweredBreaker",
  "shieldSaver",
  "breaker",
  "powerAttacker",
  "battlePower",
  "cannotAttack",
  "destroyedTo",
  "spell",
  "triggered",
  "superBonus",
] as const satisfies readonly AbilityKind[];

const ability = z.object({
  kind: z.enum(ABILITY_KINDS),
  shields: int.nullish().describe("breaker: 2, 3, 4, or -1 = all"),
  plus: int.nullish().describe("powerAttacker / battlePower"),
  target: z.enum(["any", "player"]).nullish().describe("cannotAttack"),
  zone: z.enum(["mana", "hand"]).nullish().describe("destroyedTo"),
  when: z.enum(["enter", "attack", "block", "destroyed", "turnStart", "turnEnd"]).nullish().describe("triggered"),
  // spell / triggered / superBonus: either steps, or chooseModes + modes
  steps: z.array(step).nullish(),
  chooseModes: int.nullish(),
  repeat: z.boolean().nullish(),
  modes: z.array(z.array(step)).nullish(),
});

export const ConversionSchema = z.object({
  abilities: z.array(ability),
  /** printed lines (as given) that cannot be expressed exactly */
  unsupported: z.array(z.string()),
});
export type Conversion = z.infer<typeof ConversionSchema>;
type FlatStep = z.infer<typeof step>;
type FlatAbility = z.infer<typeof ability>;

// ---------------------------------------------------------------- flat → simulator abilities

export class ConversionError extends Error {}

const need = <T>(v: T | null | undefined, what: string): T => {
  if (v === null || v === undefined) throw new ConversionError(`${what} がない`);
  return v;
};
const opt = <K extends string, V>(k: K, v: V | null | undefined) => (v === null || v === undefined || v === false ? {} : ({ [k]: v } as Record<K, V>));

function toStep(s: FlatStep): Step {
  const o = opt("optional", s.optional);
  switch (s.op) {
    case "select": {
      const filter: NonNullable<Selector["filter"]> = {
        ...opt("type", s.cardType),
        ...opt("maxPower", s.maxPower),
        ...opt("minPower", s.minPower),
        ...opt("maxCost", s.maxCost),
        ...opt("minCost", s.minCost),
        ...(s.tapped == null ? {} : { tapped: s.tapped }),
        ...(s.civs && s.civs.length ? { civs: s.civs as Civ[] } : {}),
      };
      const count = need(s.count, "select の count");
      return {
        op: "select",
        as: need(s.as, "select の as"),
        from: { zone: need(s.zone, "select の zone"), owner: need(s.owner, "select の owner"), ...(Object.keys(filter).length ? { filter } : {}) },
        count: count < 0 ? "all" : count,
        ...opt("chooser", s.chooser),
        ...opt("upTo", s.upTo),
        ...opt("random", s.random),
        ...o,
      };
    }
    case "draw":
    case "mill":
    case "manaFromDeck":
    case "shieldFromDeck":
      return { op: s.op, n: need(s.n, `${s.op} の n`), ...o };
    case "discard":
      return { op: "discard", player: need(s.player, "discard の player"), n: need(s.n, "discard の n"), random: !!s.random, ...o };
    case "battle":
      return { op: "battle", target: need(s.target, "battle の target"), ...o };
    case "power":
      return { op: "power", target: need(s.target, "power の target"), plus: need(s.plus, "power の plus"), until: need(s.until, "power の until"), ...o };
    case "cannotAttack":
      return {
        op: "cannotAttack",
        target: need(s.target, "cannotAttack の target"),
        until: need(s.until, "cannotAttack の until"),
        ...opt("alsoBlock", s.alsoBlock),
        ...o,
      };
    default:
      return { op: s.op, target: need(s.target, `${s.op} の target`), ...o };
  }
}

function toEffect(a: FlatAbility): Effect {
  if (a.modes && a.modes.length)
    return { chooseModes: need(a.chooseModes, "chooseModes"), ...opt("repeat", a.repeat), modes: a.modes.map((m) => m.map(toStep)) };
  return need(a.steps, `${a.kind} の steps`).map(toStep);
}

/** Flat answer → abilities. Throws ConversionError when a kind lacks a field it needs. */
export function toAbilities(c: Conversion): Ability[] {
  return c.abilities.map((a): Ability => {
    switch (a.kind) {
      case "spell":
      case "superBonus":
        return { kind: a.kind, effect: toEffect(a) };
      case "triggered":
        return { kind: "triggered", when: need(a.when, "triggered の when") as Trigger, optional: false, effect: toEffect(a) };
      case "breaker": {
        const n = need(a.shields, "breaker の shields");
        return { kind: "breaker", shields: n < 0 ? "all" : n };
      }
      case "powerAttacker":
      case "battlePower":
        return { kind: a.kind, plus: need(a.plus, `${a.kind} の plus`) };
      case "cannotAttack":
        return { kind: "cannotAttack", target: need(a.target, "cannotAttack の target") };
      case "destroyedTo":
        return { kind: "destroyedTo", zone: need(a.zone, "destroyedTo の zone") };
      default:
        return { kind: a.kind } as Ability;
    }
  });
}

// ---------------------------------------------------------------- abilities → flat (worked examples, tests)

const NULL_STEP: Omit<FlatStep, "op"> = {
  as: null,
  zone: null,
  owner: null,
  cardType: null,
  maxPower: null,
  minPower: null,
  maxCost: null,
  minCost: null,
  tapped: null,
  civs: null,
  count: null,
  chooser: null,
  upTo: null,
  random: null,
  target: null,
  n: null,
  player: null,
  plus: null,
  until: null,
  alsoBlock: null,
  optional: null,
};

const LLM_OPS = new Set<string>(STEP_OPS);
const LLM_KINDS = new Set<string>(ABILITY_KINDS);
const LLM_ZONES = new Set<string>(["battle", "hand", "mana", "graveyard", "shield", "deck"]);
const LLM_TRIGGERS = new Set<string>(["enter", "attack", "block", "destroyed", "turnStart", "turnEnd"]);
const LLM_UNTILS = new Set<string>(["endOfTurn", "nextOwnTurn"]);
type LlmStep = Extract<Step, { op: (typeof STEP_OPS)[number] }>;

const stepsOf = (e: Effect): Step[] => (Array.isArray(e) ? e : e.modes.flat());

/**
 * Whether abilities use only what the conversion schema can express. The simulator's DSL grew
 * past it (lookTop, mekraid, oppEnter …); those cards are read by the grammar only, and
 * toOutputShape refuses them.
 */
export function expressible(abilities: Ability[]): boolean {
  return abilities.every((a) => {
    if (!LLM_KINDS.has(a.kind)) return false;
    if (a.kind === "triggered" && (!LLM_TRIGGERS.has(a.when) || a.optional)) return false;
    const keys = new Set(["kind", ...(ABILITY_KEYS[a.kind] ?? [])]);
    if (Object.entries(a).some(([k, v]) => v !== undefined && !keys.has(k))) return false;
    if (a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus") return stepsOf(a.effect).every(stepExpressible);
    return true;
  });
}

/** Fields of an ability (beyond kind) that the shape keeps. */
const ABILITY_KEYS: Record<string, string[]> = {
  spell: ["effect"],
  superBonus: ["effect"],
  triggered: ["when", "optional", "effect"],
  breaker: ["shields"],
  powerAttacker: ["plus"],
  battlePower: ["plus"],
  cannotAttack: ["target"],
  destroyedTo: ["zone"],
};

/** Fields of a step (beyond op and optional) and of a selector filter that the shape keeps. */
const FILTER_KEYS = new Set(["type", "maxPower", "minPower", "maxCost", "minCost", "tapped", "civs"]);
const STEP_KEYS: Record<string, string[]> = {
  select: ["as", "from", "count", "chooser", "upTo", "random"],
  draw: ["n"],
  mill: ["n"],
  manaFromDeck: ["n"],
  shieldFromDeck: ["n"],
  discard: ["player", "n", "random"],
  power: ["target", "plus", "until"],
  cannotAttack: ["target", "until", "alsoBlock"],
};

function stepExpressible(st: Step): boolean {
  if (!LLM_OPS.has(st.op)) return false;
  const keys = new Set(["op", "optional", ...(STEP_KEYS[st.op] ?? ["target"])]);
  if (Object.entries(st).some(([k, v]) => v !== undefined && !keys.has(k))) return false;
  if (st.op === "select")
    return LLM_ZONES.has(st.from.zone) && Object.entries(st.from.filter ?? {}).every(([k, v]) => v === undefined || FILTER_KEYS.has(k));
  if (st.op === "power" || st.op === "cannotAttack") return LLM_UNTILS.has(st.until);
  return true;
}

function fromStep(step: Step): FlatStep {
  if (!LLM_OPS.has(step.op)) throw new ConversionError(`変換の形で表せない操作: ${step.op}`);
  const st = step as LlmStep;
  const f: FlatStep = { ...NULL_STEP, op: st.op, optional: st.optional ?? null };
  switch (st.op) {
    case "select": {
      if (!LLM_ZONES.has(st.from.zone)) throw new ConversionError(`変換の形で表せないゾーン: ${st.from.zone}`);
      const x = st.from.filter ?? {};
      return {
        ...f,
        as: st.as,
        zone: st.from.zone as FlatStep["zone"],
        owner: st.from.owner,
        cardType: x.type ?? null,
        maxPower: x.maxPower ?? null,
        minPower: x.minPower ?? null,
        maxCost: x.maxCost ?? null,
        minCost: x.minCost ?? null,
        tapped: x.tapped ?? null,
        civs: x.civs ?? null,
        count: st.count === "all" ? -1 : st.count,
        chooser: st.chooser ?? null,
        upTo: st.upTo ?? null,
        random: st.random ?? null,
      };
    }
    case "draw":
    case "mill":
    case "manaFromDeck":
    case "shieldFromDeck":
      return { ...f, n: st.n };
    case "discard":
      return { ...f, player: st.player, n: st.n, random: st.random };
    case "power":
      if (!LLM_UNTILS.has(st.until)) throw new ConversionError(`変換の形で表せない期限: ${st.until}`);
      return { ...f, target: st.target, plus: st.plus, until: st.until as FlatStep["until"] };
    case "cannotAttack":
      if (!LLM_UNTILS.has(st.until)) throw new ConversionError(`変換の形で表せない期限: ${st.until}`);
      return { ...f, target: st.target, until: st.until as FlatStep["until"], alsoBlock: st.alsoBlock ?? null };
    default:
      return { ...f, target: st.target };
  }
}

const NULL_ABILITY: Omit<FlatAbility, "kind"> = {
  shields: null,
  plus: null,
  target: null,
  zone: null,
  when: null,
  steps: null,
  chooseModes: null,
  repeat: null,
  modes: null,
};

/** Simulator abilities → the conversion shape (for the prompt's examples). Throws ConversionError for what the shape cannot express (see expressible). */
export function toOutputShape(abilities: Ability[], unsupported: string[] = []): Conversion {
  return {
    abilities: abilities.map((a): FlatAbility => {
      if (!LLM_KINDS.has(a.kind)) throw new ConversionError(`変換の形で表せない能力: ${a.kind}`);
      const base: FlatAbility = { ...NULL_ABILITY, kind: a.kind as FlatAbility["kind"] };
      const eff = (e: Effect) =>
        Array.isArray(e) ? { steps: e.map(fromStep) } : { chooseModes: e.chooseModes, repeat: !!e.repeat, modes: e.modes.map((m) => m.map(fromStep)) };
      switch (a.kind) {
        case "spell":
        case "superBonus":
          return { ...base, ...eff(a.effect) };
        case "triggered":
          if (!LLM_TRIGGERS.has(a.when)) throw new ConversionError(`変換の形で表せない誘発: ${a.when}`);
          return { ...base, when: a.when as FlatAbility["when"], ...eff(a.effect) };
        case "breaker":
          return { ...base, shields: a.shields === "all" ? -1 : a.shields };
        case "powerAttacker":
        case "battlePower":
          return { ...base, plus: a.plus };
        case "cannotAttack":
          return { ...base, target: a.target };
        case "destroyedTo":
          return { ...base, zone: a.zone };
        default:
          return base;
      }
    }),
    unsupported,
  };
}

// ---------------------------------------------------------------- checks and comparison

/** Problems the schema cannot catch: variables used before they are selected, etc. */
/** `someUnsupported`: lines were left out, so a spell may legitimately have no body. */
export function checkAbilities(abilities: Ability[], isSpell: boolean, someUnsupported = false): string[] {
  const problems: string[] = [];
  const checkSteps = (steps: Step[], where: string) => {
    const vars = new Set<string>();
    for (const st of steps) {
      if (st.op === "select") vars.add(st.as);
      else if ("target" in st && st.target !== "self" && !vars.has(st.target)) problems.push(`${where}: 「${st.target}」が選ばれる前に使われている`);
      if ("target" in st && st.target === "self" && isSpell) problems.push(`${where}: 呪文で self を使っている`);
    }
  };
  for (const a of abilities) {
    if (a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus") {
      if (a.kind === "spell" && !isSpell) problems.push("クリーチャーに呪文の効果がある");
      if (a.kind === "triggered" && isSpell) problems.push("呪文に誘発する能力がある");
      if (Array.isArray(a.effect)) checkSteps(a.effect, a.kind);
      else a.effect.modes.forEach((m, i) => checkSteps(m, `${a.kind} モード${i + 1}`));
    }
  }
  if (isSpell && !someUnsupported && !abilities.some((a) => a.kind === "spell")) problems.push("呪文なのに呪文の効果がない");
  return problems;
}

/** Variable names renamed by first use (v1, v2 …) and a redundant 「クリーチャー」 filter dropped, so equal effects compare equal. */
function canonEffect(e: Effect): Effect {
  const rename = (steps: Step[]) => {
    const map = new Map<string, string>();
    return steps.map((st) => {
      const s = { ...st } as Record<string, unknown>;
      if (st.op === "select") {
        map.set(st.as, `v${map.size + 1}`);
        s.as = map.get(st.as);
        // in the battle zone everything is a creature: 「クリーチャー」 adds nothing; empty filter {} also adds nothing
        if (st.from.filter) {
          const rest = { ...st.from.filter };
          if (st.from.zone === "battle" && rest.type === "creature") delete rest.type;
          s.from = Object.keys(rest).length ? { ...st.from, filter: rest } : { zone: st.from.zone, owner: st.from.owner };
        }
      } else if ("target" in st && st.target !== "self") s.target = map.get(st.target) ?? st.target;
      return s as Step;
    });
  };
  return Array.isArray(e) ? rename(e) : { ...e, modes: e.modes.map(rename) };
}

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, sortKeys(x)]),
        )
      : v;

export function canonical(abilities: Ability[]): string[] {
  return abilities
    .map((a) => (a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus" ? { ...a, effect: canonEffect(a.effect) } : a))
    .map((a) => JSON.stringify(sortKeys(a)))
    .sort();
}

export const sameAbilities = (a: Ability[], b: Ability[]) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
