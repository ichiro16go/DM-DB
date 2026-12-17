/**
 * Phase 3b: conversions made by Claude, stored in the repo (meta/llm/conversions.jsonl, one card a
 * line, sorted by id) and read back by the simulator.
 *
 * Each entry keeps the hash of the text it was made from, so a card whose text changed is
 * converted again and its old conversion is never used. `--effects` picks what the simulator uses:
 *   grammar   the hand-written grammar only (default)
 *   verified  plus cards Claude converted completely, with no problem found by the checks
 *   partial   plus cards Claude converted in part: the lines it could not express are ignored
 *             (an approximation: a drawback on such a line is lost)
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ability } from "../abilities.js";
import type { ConvertedEffects } from "../cards.js";

export const CONVERSIONS_PATH = join("meta", "llm", "conversions.jsonl");

export type EffectsMode = "grammar" | "verified" | "partial";
export const EFFECTS_MODES: EffectsMode[] = ["grammar", "verified", "partial"];

export interface StoredConversion {
  id: number;
  name: string;
  /** textHash() of the card text the conversion was made from */
  hash: string;
  model: string;
  prompt: string;
  /** full: every line converted / partial: some lines left unsupported / none: nothing converted / invalid: unusable answer */
  status: "full" | "partial" | "none" | "invalid";
  abilities?: Ability[];
  unsupported?: string[];
  /** checkAbilities() problems, a mismatch with the card DB's effect tags, or why the answer is invalid */
  problems: string[];
}

/** Hash of what a conversion depends on: spell or creature, and the ability lines. */
export function textHash(isSpell: boolean, lines: string[]): string {
  return createHash("sha1")
    .update(`${isSpell ? "spell" : "creature"}\n${lines.join("\n")}`)
    .digest("hex")
    .slice(0, 16);
}

export function readConversions(path = CONVERSIONS_PATH): Map<number, StoredConversion> {
  const out = new Map<number, StoredConversion>();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line) as StoredConversion;
    out.set(e.id, e);
  }
  return out;
}

export function writeConversions(entries: Map<number, StoredConversion>, path = CONVERSIONS_PATH): void {
  const sorted = [...entries.values()].sort((a, b) => a.id - b.id);
  writeFileSync(path, sorted.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

/** Whether the simulator may use this entry in a mode. */
export function usable(e: StoredConversion, mode: EffectsMode): boolean {
  if (mode === "grammar" || !e.abilities || e.problems.length > 0) return false;
  if (e.status === "full") return true;
  // partial: something must have been converted, or the card would play as vanilla
  return mode === "partial" && e.status === "partial" && e.abilities.length > 0;
}

/** The converted effects the simulator reads in a mode (undefined for grammar only). */
export function convertedEffects(mode: EffectsMode, path = CONVERSIONS_PATH): ConvertedEffects | undefined {
  if (mode === "grammar") return undefined;
  const entries = readConversions(path);
  return {
    mode,
    lookup(id, isSpell, lines) {
      const e = entries.get(id);
      return e && e.hash === textHash(isSpell, lines) && usable(e, mode) ? e.abilities! : null;
    },
  };
}

/** `--effects=…` from argv (default grammar). */
export function effectsArg(argv: string[]): EffectsMode {
  const v =
    argv.find((a) => a.startsWith("--effects="))?.slice("--effects=".length) ??
    (argv.includes("--effects") ? argv[argv.indexOf("--effects") + 1] : undefined) ??
    "grammar";
  if (!(EFFECTS_MODES as string[]).includes(v)) throw new Error(`--effects は ${EFFECTS_MODES.join(" / ")} のどれか: ${v}`);
  return v as EffectsMode;
}
