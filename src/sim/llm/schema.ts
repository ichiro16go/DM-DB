/**
 * Phase 3b: the JSON shape Claude must return for one card (structured outputs), and its conversion
 * to the simulator's abilities. Structured outputs need every property listed and no recursion, so
 * optional fields are `nullable` here and dropped when converting.
 */
import { z } from "zod";
import type { Ability } from "../abilities.js";
import type { Effect, Step } from "../effects/types.js";

const int = z.number().int();
const civ = z.enum(["光", "水", "闇", "火", "自然"]);
const optional = z.boolean().nullable().describe("「〜してもよい」: ask the controller first");

const selector = z.object({
  zone: z.enum(["battle", "hand", "mana", "graveyard", "shield", "deck"]),
  owner: z.enum(["self", "opponent", "any"]),
  filter: z
    .object({
      type: z.enum(["creature", "spell"]).nullable(),
      maxPower: int.nullable(),
      minPower: int.nullable(),
      maxCost: int.nullable(),
      minCost: int.nullable(),
      tapped: z.boolean().nullable(),
      civs: z.array(civ).nullable(),
      notSelf: z.boolean().nullable(),
    })
    .nullable(),
});

const step = z.union([
  z.object({
    op: z.literal("select"),
    as: z.string(),
    from: selector,
    count: z.union([int, z.literal("all")]),
    chooser: z.enum(["self", "opponent"]).nullable(),
    upTo: z.boolean().nullable(),
    random: z.boolean().nullable(),
    optional,
  }),
  z.object({ op: z.enum(["destroy", "toHand", "tap", "untap", "toMana", "toGraveyard", "toDeckBottom", "toShield"]), target: z.string(), optional }),
  z.object({ op: z.enum(["draw", "mill", "manaFromDeck", "shieldFromDeck"]), n: int, optional }),
  z.object({ op: z.literal("discard"), player: z.enum(["self", "opponent"]), n: int, random: z.boolean(), optional }),
  z.object({ op: z.literal("battle"), target: z.string(), optional }),
  z.object({ op: z.literal("power"), target: z.string(), plus: int, until: z.enum(["endOfTurn", "nextOwnTurn"]), optional }),
  z.object({ op: z.literal("cannotAttack"), target: z.string(), until: z.enum(["endOfTurn", "nextOwnTurn"]), alsoBlock: z.boolean().nullable(), optional }),
]);

const effect = z.union([z.object({ steps: z.array(step) }), z.object({ chooseModes: int, repeat: z.boolean(), modes: z.array(z.array(step)) })]);

export const SIMPLE_KINDS = [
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
] as const;

const ability = z.union([
  z.object({ kind: z.enum(SIMPLE_KINDS) }),
  z.object({ kind: z.literal("breaker"), shields: z.union([int, z.literal("all")]) }),
  z.object({ kind: z.enum(["powerAttacker", "battlePower"]), plus: int }),
  z.object({ kind: z.literal("cannotAttack"), target: z.enum(["any", "player"]) }),
  z.object({ kind: z.literal("destroyedTo"), zone: z.enum(["mana", "hand"]) }),
  z.object({ kind: z.literal("spell"), effect }),
  z.object({ kind: z.literal("triggered"), when: z.enum(["enter", "attack", "block", "destroyed", "turnStart", "turnEnd"]), effect }),
  z.object({ kind: z.literal("superBonus"), effect }),
]);

export const ConversionSchema = z.object({
  abilities: z.array(ability),
  /** printed lines (as given) that cannot be expressed exactly */
  unsupported: z.array(z.string()),
});
export type Conversion = z.infer<typeof ConversionSchema>;

// ---------------------------------------------------------------- → simulator abilities

/** Drop null fields (structured outputs' "absent"). */
function clean<T>(o: T): T {
  if (Array.isArray(o)) return o.map(clean) as T;
  if (o && typeof o === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined && !(k === "optional" && v === false)) out[k] = clean(v);
    // an empty filter means no filter
    if ("filter" in out && out.filter && Object.keys(out.filter as object).length === 0) delete out.filter;
    return out as T;
  }
  return o;
}

const toEffect = (e: z.infer<typeof effect>): Effect =>
  "steps" in e ? (clean(e.steps) as Step[]) : { chooseModes: e.chooseModes, ...(e.repeat ? { repeat: true } : {}), modes: clean(e.modes) as Step[][] };

export function toAbilities(c: Conversion): Ability[] {
  return c.abilities.map((a): Ability => {
    switch (a.kind) {
      case "spell":
      case "superBonus":
        return { kind: a.kind, effect: toEffect(a.effect) };
      case "triggered":
        return { kind: "triggered", when: a.when, optional: false, effect: toEffect(a.effect) };
      default:
        return clean(a) as Ability;
    }
  });
}

/** Problems the schema cannot catch: variables used before they are selected, etc. */
export function checkAbilities(abilities: Ability[], isSpell: boolean): string[] {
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
  if (isSpell && !abilities.some((a) => a.kind === "spell")) problems.push("呪文なのに呪文の効果がない");
  return problems;
}

// ---------------------------------------------------------------- comparison

/** Variable names renamed by first use (t1, t2 …) so equal effects compare equal. */
function canonEffect(e: Effect): Effect {
  const rename = (steps: Step[]) => {
    const map = new Map<string, string>();
    return steps.map((st) => {
      const s = { ...st } as Record<string, unknown>;
      if (st.op === "select") {
        map.set(st.as, `v${map.size + 1}`);
        s.as = map.get(st.as);
        // in the battle zone everything is a creature: 「クリーチャー」 adds nothing
        if (st.from.zone === "battle" && st.from.filter?.type === "creature") {
          const { type: _t, ...rest } = st.from.filter;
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
