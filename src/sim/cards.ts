/**
 * Card definition used by the simulator. Independent of the card DB: one conversion function
 * (fromCardItem) connects them, so the engine can also run with made-up cards in tests.
 * Supports single-face non-evolution creatures, spells, and twinpact (creature / spell) cards.
 */
import type { Ability } from "./abilities.js";
import { parseCardText } from "./effects/grammar.js";

export type Civ = "光" | "水" | "闇" | "火" | "自然";
export const CIVS: Civ[] = ["光", "水", "闇", "火", "自然"];

export interface SimSpellFace {
  name: string;
  civs: Civ[];
  cost: number;
  abilities: Ability[];
  races?: string[];
  text?: string[];
}

export interface SimHyperFace {
  power: number;
  abilities: Ability[];
  text?: string[];
}

export interface SimCard {
  id: string; // stable id (DB card id, or a test id)
  name: string;
  /** Full card civilizations (union of both faces for twinpact; used in mana zone / multicolor tap-in). */
  civs: Civ[]; // empty = 無色 (no civ needed to pay)
  cost: number;
  power: number;
  type: "creature" | "spell" | "gCastle" | "field" | "tamaseed"; // spells, gCastles, fields, tamaseeds have power 0; twinpact has type "creature" | "tamaseed" + spellFace
  abilities: Ability[];
  /** the printed ability lines (for records) */
  text?: string[];
  /** Civilizations of the creature face when different from `civs` (multicolor twinpact). */
  creatureCivs?: Civ[];
  /** Spell face of a twinpact card (playable as a spell from hand or S・トリガー). */
  spellFace?: SimSpellFace;
  /** Hyper mode face of a 超化獣 (Zラッシュ / ハイパー化). */
  hyperFace?: SimHyperFace;
  /** Races on the primary face (optional, for race-based mechanics like ジャイアント / ササゲール). */
  races?: string[];
  /** ドリーム・クリーチャー: only one of the same name may be in its owner's battle zone */
  dream?: true;
  /** "llm": abilities from Claude's conversion (Phase 3b), not the grammar */
  effects?: "llm";
}

export const isCiv = (c: string): c is Civ => (CIVS as string[]).includes(c);

/** Duel Masters race check: matches when any race string contains `race` (e.g. "ジャイアント・スノーフェアリー" matches "ジャイアント"). */
export const hasRace = (races: readonly string[] | undefined, race: string): boolean => !!races?.some((r) => r.includes(race));

/** Payment requirement (cost + civilizations) for playing a card face. */
export interface FacePayment {
  cost: number;
  civs: Civ[];
}

/** Payment requirement for summoning `c` as a creature. */
export const creaturePayment = (c: SimCard): FacePayment => ({ cost: c.cost, civs: c.creatureCivs ?? c.civs });

/** Spell face of `c` (either a single-face spell or the spell half of a twinpact), or null. */
export function spellFaceOf(c: SimCard): SimSpellFace | null {
  if (c.type === "spell") return { name: c.name, civs: c.civs, cost: c.cost, abilities: c.abilities, races: c.races, text: c.text };
  return c.spellFace ?? null;
}

/** Minimal shape of a search result / card DB item needed here. */
export interface CardItemLike {
  id: number;
  name: string;
  civs: string[];
  minCost: number | null;
  faces: { name?: string; type: string; civs?: string[]; cost?: number | null; power: number | null; abilities: string[]; races?: string[] }[];
}

export class UnsupportedCardError extends Error {}

/** Effects converted outside the grammar (Phase 3b, src/sim/llm/store.ts): abilities for a card the grammar cannot read, or null. */
export interface ConvertedEffects {
  mode: string;
  lookup(id: number, isSpell: boolean, lines: string[]): Ability[] | null;
}

/**
 * DB card → SimCard. Supports:
 *   - single-face non-evolution creatures and spells
 *   - 2-face twinpact cards (non-evolution creature + spell)
 * Throws UnsupportedCardError for other layouts or any ability line the grammar does not know
 * (unless `ignoreAbilities`, which keeps the known abilities and drops the rest). With `converted`,
 * a single-face card the grammar cannot read is played with Claude's conversion when there is a usable one.
 */
export function fromCardItem(c: CardItemLike, opts: { ignoreAbilities?: boolean; converted?: ConvertedEffects } = {}): SimCard {
  const card = fromCardItemFaces(c, opts);
  return c.faces.some((f) => /ドリーム・クリーチャー/.test(f.type)) ? { ...card, dream: true } : card;
}

function fromCardItemFaces(c: CardItemLike, opts: { ignoreAbilities?: boolean; converted?: ConvertedEffects }): SimCard {
  // 2-face cards: twinpact (creature + spell) or 超化獣 hyper-mode (normal creature + hyper creature)
  if (c.faces.length === 2) {
    const [f0, f1] = c.faces;
    const isC0 = !!f0 && /クリーチャー/.test(f0.type) && !/進化/.test(f0.type);
    const isT0 = !!f0 && f0.type === "タマシード";
    const isS1 = !!f1 && f1.type === "呪文";
    const isC1 = !!f1 && /クリーチャー/.test(f1.type) && !/進化/.test(f1.type);
    if (isC0 && isC1 && f0.name && f0.name === f1.name) {
      const p0 = parseCardText(f0.abilities, false);
      const p1 = parseCardText(f1.abilities, false);
      const unsupported = [...p0.unsupported, ...p1.unsupported];
      if (unsupported.length > 0 && !opts.ignoreAbilities) {
        throw new UnsupportedCardError(`《${c.name}》は未対応の能力を持ちます: ${unsupported.join(" / ")}`);
      }
      const cost = f0.cost ?? c.minCost;
      if (cost === null || f0.power === null || f1.power === null) {
        throw new UnsupportedCardError(`《${c.name}》はコストかパワーが不明です`);
      }
      return {
        id: String(c.id),
        name: c.name,
        civs: c.civs.filter(isCiv),
        cost,
        power: f0.power,
        type: "creature",
        abilities: p0.abilities,
        ...(f0.races?.length ? { races: f0.races } : {}),
        text: [...f0.abilities, "— ハイパーモード —", ...f1.abilities],
        hyperFace: {
          power: f1.power,
          abilities: p1.abilities,
          text: f1.abilities,
        },
      };
    }
    if ((!isC0 && !isT0) || !isS1) {
      throw new UnsupportedCardError(`《${c.name}》は使えません（通常のクリーチャー・タマシード・呪文・ツインパクト・超化獣のみ）`);
    }
    const p0 = parseCardText(f0.abilities, false);
    const p1 = parseCardText(f1.abilities, true);
    const unsupported = [...p0.unsupported, ...p1.unsupported];
    if (unsupported.length > 0 && !opts.ignoreAbilities) {
      throw new UnsupportedCardError(`《${c.name}》は未対応の能力を持ちます: ${unsupported.join(" / ")}`);
    }
    const cCost = f0.cost ?? c.minCost;
    const sCost = f1.cost ?? null;
    if (cCost === null || sCost === null || (isC0 && f0.power === null)) {
      throw new UnsupportedCardError(`《${c.name}》はコストかパワーが不明です`);
    }
    const allCivs = c.civs.filter(isCiv);
    const cCivs = (f0.civs ?? c.civs).filter(isCiv);
    const sCivs = (f1.civs ?? c.civs).filter(isCiv);
    const creatureCivsDiff = cCivs.length !== allCivs.length || cCivs.some((x, i) => x !== allCivs[i]);
    return {
      id: String(c.id),
      name: c.name,
      civs: allCivs,
      cost: cCost,
      power: isT0 ? 0 : f0.power!,
      type: isT0 ? "tamaseed" : "creature",
      abilities: p0.abilities,
      ...(f0.races?.length ? { races: f0.races } : {}),
      text: [...f0.abilities, "— 呪文面 —", ...f1.abilities],
      ...(creatureCivsDiff ? { creatureCivs: cCivs } : {}),
      spellFace: {
        name: f1.name ?? c.name.split(" / ")[1] ?? c.name,
        civs: sCivs,
        cost: sCost,
        abilities: p1.abilities,
        ...(f1.races?.length ? { races: f1.races } : {}),
        text: f1.abilities,
      },
    };
  }

  const f = c.faces[0];
  const isSpell = !!f && f.type === "呪文";
  const isGCastle = !!f && f.type === "G城";
  const isField = !!f && /フィールド/.test(f.type);
  const isTamaseed = !!f && f.type === "タマシード";
  const isEvo = !!f && /進化/.test(f.type) && /クリーチャー/.test(f.type);
  const isCreature = !!f && /クリーチャー/.test(f.type);
  if (!f || c.faces.length !== 1 || (!isSpell && !isGCastle && !isField && !isTamaseed && !isCreature))
    throw new UnsupportedCardError(
      `《${c.name}》は使えません（通常のクリーチャー・進化クリーチャー・タマシード・フィールド・呪文・G城・ツインパクト・超化獣のみ）`,
    );
  const parsed = parseCardText(f.abilities, isSpell);
  let abilities = parsed.abilities;
  let effects: SimCard["effects"];
  if (parsed.unsupported.length > 0) {
    const llm = opts.converted?.lookup(c.id, isSpell, f.abilities);
    if (llm) {
      abilities = llm;
      effects = "llm";
    } else if (!opts.ignoreAbilities) throw new UnsupportedCardError(`《${c.name}》は未対応の能力を持ちます: ${parsed.unsupported.join(" / ")}`);
  }
  if (isEvo && !abilities.some((a) => a.kind === "evo") && !opts.ignoreAbilities)
    throw new UnsupportedCardError(`《${c.name}》は未対応の進化条件を持ちます`);
  const isNonPower = isSpell || isGCastle || isField || isTamaseed;
  if (c.minCost === null || (!isNonPower && f.power === null)) throw new UnsupportedCardError(`《${c.name}》はコストかパワーが不明です`);
  return {
    id: String(c.id),
    name: c.name,
    civs: c.civs.filter(isCiv),
    cost: c.minCost,
    power: isNonPower ? 0 : f.power!,
    type: isSpell ? "spell" : isGCastle ? "gCastle" : isField ? "field" : isTamaseed ? "tamaseed" : "creature",
    abilities,
    ...(f.races?.length ? { races: f.races } : {}),
    text: f.abilities,
    ...(effects ? { effects } : {}),
  };
}
