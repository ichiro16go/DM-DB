/**
 * Phase 3b pilot: convert the same sample of cards with several Claude models and measure accuracy.
 *
 *   npm run sim:llm-pilot -- [--models=claude-sonnet-5-5,claude-haiku-5-5] [--n=200] [--seed=1]
 *                            [--effort=medium] [--concurrency=4] [--dry-run]
 *                            [--export=meta/llm/pilot-sample.json]   write the sample + prompt (needs the card DB)
 *                            [--from=meta/llm/pilot-sample.json]     run from that file (no card DB needed)
 *                            [--limit=N]                              only the first N cards (a cheap check run)
 *
 * Sample: half cards the hand-written grammar reads (their grammar output is the answer key), half
 * cards it does not (checked for validity, consistency with the DB's effect tags, and for review).
 * Needs ANTHROPIC_API_KEY (or another credential the SDK finds) unless --dry-run.
 *
 * Output: data/sim/llm-pilot/<time>/ — <model>.jsonl (every result), report.md (comparison),
 * review.md (cards the grammar cannot read, side by side, for a human check).
 */
import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { argv, env } from "node:process";
import { DATA_DIR, DEFAULT_DB_PATH } from "../../lib/raw.js";
import { openDb, SearchEngine, type CardSummary } from "../../search/engine.js";
import type { Ability } from "../abilities.js";
import { parseCardText } from "../effects/grammar.js";
import { Rng } from "../rng.js";
import { cardPrompt, PROMPT_VERSION, systemPrompt, type ExampleCard } from "./prompt.js";
import { canonical, checkAbilities, ConversionError, expressible, ConversionSchema, type Conversion, sameAbilities, toAbilities } from "./schema.js";

const arg = (n: string) =>
  argv
    .find((a) => a.startsWith(`--${n}=`))
    ?.split("=")
    .slice(1)
    .join("=");

/** $ per 1M tokens: input, output, cache read, cache write (5 min). Estimates for the report; the bill follows Anthropic's pricing. */
export const PRICES: Record<string, [number, number, number, number]> = {
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
  "claude-opus-5-5": [4, 20, 0.2, 5],
};

export interface Card {
  id: number;
  name: string;
  type: string;
  lines: string[];
  isSpell: boolean;
  grammar: Ability[] | null; // null: the grammar cannot read it
}

const hasEffect = (as: Ability[]) =>
  as.some((a) => !["blocker", "breaker", "speedAttacker", "powerAttacker", "slayer", "guardman", "shieldTrigger"].includes(a.kind));

export function loadCards(engine: SearchEngine): Card[] {
  const out: Card[] = [];
  for (const q of ["is:creature f:original", "is:spell f:original"])
    for (let page = 1; ; page++) {
      const r = engine.search(q, { pageSize: 500, page, unique: "cards" });
      for (const c of r.items as CardSummary[]) {
        const f = c.faces[0];
        if (!f || c.faces.length !== 1) continue;
        const isSpell = f.type === "呪文";
        if (!isSpell && (!/クリーチャー/.test(f.type) || /進化/.test(f.type))) continue;
        const p = parseCardText(f.abilities, isSpell);
        out.push({ id: c.id, name: c.name, type: f.type, lines: f.abilities, isSpell, grammar: p.unsupported.length ? null : p.abilities });
      }
      if (page * 500 >= r.total) break;
    }
  return out;
}

/** Worked examples covering the main shapes, taken from grammar-readable cards (never from the sample). */
export function pickExamples(cards: Card[], exclude: Set<number>): ExampleCard[] {
  // examples must be expressible in the conversion shape (the grammar also reads things it cannot hold)
  const readable = cards.filter((c) => c.grammar && expressible(c.grammar) && !exclude.has(c.id));
  const kinds = (c: Card) => c.grammar!.map((a) => a.kind);
  const steps = (c: Card) =>
    c.grammar!.flatMap((a) =>
      a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus" ? (Array.isArray(a.effect) ? a.effect : a.effect.modes.flat()) : [],
    );
  const picks: ((c: Card) => boolean)[] = [
    (c) => c.isSpell && kinds(c).includes("shieldTrigger") && steps(c).some((s) => s.op === "destroy"),
    (c) => c.isSpell && steps(c).some((s) => s.op === "toMana"),
    (c) => c.isSpell && steps(c).some((s) => s.op === "draw") && kinds(c).includes("charger"),
    (c) => c.isSpell && c.grammar!.some((a) => a.kind === "spell" && !Array.isArray(a.effect)),
    (c) => c.isSpell && kinds(c).includes("superBonus"),
    (c) => !c.isSpell && steps(c).some((s) => s.op === "battle"),
    (c) => !c.isSpell && c.grammar!.some((a) => a.kind === "triggered" && a.when === "destroyed"),
    (c) => !c.isSpell && c.grammar!.some((a) => a.kind === "triggered" && a.when === "attack") && kinds(c).includes("breaker"),
    (c) => !c.isSpell && steps(c).some((s) => s.op === "discard"),
    (c) => !c.isSpell && steps(c).some((s) => s.op === "cannotAttack"),
    (c) => !c.isSpell && kinds(c).includes("blocker") && kinds(c).includes("cannotAttack"),
    (c) => !c.isSpell && kinds(c).includes("gStrike"),
    (c) => !c.isSpell && kinds(c).includes("exLife"),
    (c) => !c.isSpell && steps(c).some((s) => s.op === "select" && s.from.zone === "graveyard"),
    (c) => !c.isSpell && steps(c).some((s) => s.optional),
  ];
  const out: ExampleCard[] = [];
  for (const p of picks) {
    const c = readable.find((x) => p(x) && !out.some((o) => o.name === x.name));
    if (c) out.push({ name: c.name, type: c.type, lines: c.lines, abilities: c.grammar! });
  }
  // an example of a line that must stay unsupported
  out.push({
    name: "（例）",
    type: "クリーチャー",
    lines: ["W・ブレイカー", "このクリーチャーが出た時、GR召喚する。", "このクリーチャーが攻撃する時、自分の山札の上から1枚目を墓地に置く。"],
    abilities: [
      { kind: "breaker", shields: 2 },
      { kind: "triggered", when: "attack", optional: false, effect: [{ op: "mill", n: 1 }] },
    ],
    unsupported: ["このクリーチャーが出た時、GR召喚する。"],
  });
  return out;
}

export async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

interface Result {
  model: string;
  card: { id: number; name: string; type: string; lines: string[]; readable: boolean };
  ok: boolean;
  stop?: string | null;
  error?: string;
  output?: Conversion;
  raw?: string;
  abilities?: Ability[];
  problems?: string[];
  agrees?: boolean; // readable cards: same as the grammar
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  ms: number;
}

async function main() {
  const models = (arg("models") ?? "claude-sonnet-5-5,claude-haiku-5-5").split(",");
  const n = Number(arg("n") ?? 200);
  const effort = (arg("effort") ?? "medium") as "low" | "medium" | "high";
  const concurrency = Number(arg("concurrency") ?? 4);
  const dry = argv.includes("--dry-run");
  const from = arg("from");
  let sample: Card[];
  let system: string;
  let db: import("better-sqlite3").Database | undefined;
  if (from) {
    // a sample exported earlier: no card DB needed (a fresh cloud session does not have data/dm.sqlite)
    const f = JSON.parse(readFileSync(from, "utf8")) as { promptVersion: string; sample: Card[]; system: string };
    if (f.promptVersion !== PROMPT_VERSION) console.log(`注意: サンプルのプロンプトの版 ${f.promptVersion} ≠ 現在 ${PROMPT_VERSION}`);
    sample = arg("limit") ? f.sample.slice(0, Number(arg("limit"))) : f.sample;
    system = f.system;
    if (existsSync(arg("db") ?? DEFAULT_DB_PATH)) db = openDb(arg("db") ?? DEFAULT_DB_PATH);
    console.log(`sample ${sample.length}（${from}）/ system prompt ${system.length} 字`);
  } else {
    db = openDb(arg("db") ?? DEFAULT_DB_PATH);
    const cards = loadCards(new SearchEngine(db));
    // sample: half readable (with real effects), half not
    const rng = new Rng(Number(arg("seed") ?? 1));
    const readable = rng.shuffle(cards.filter((c) => c.grammar && hasEffect(c.grammar)));
    const unreadable = rng.shuffle(cards.filter((c) => !c.grammar));
    sample = [...readable.slice(0, Math.floor(n / 2)), ...unreadable.slice(0, n - Math.floor(n / 2))];
    const examples = pickExamples(cards, new Set(sample.map((c) => c.id)));
    system = systemPrompt(examples);
    console.log(
      `cards: ${cards.length}（文法で読める ${cards.filter((c) => c.grammar).length}）/ sample ${sample.length} / examples ${examples.length} / system prompt ${system.length} 字 / prompt ${PROMPT_VERSION}`,
    );
    const exp = arg("export");
    if (exp) {
      mkdirSync(dirname(exp), { recursive: true });
      writeFileSync(exp, JSON.stringify({ promptVersion: PROMPT_VERSION, seed: Number(arg("seed") ?? 1), sample, system }, null, 1));
      console.log(`書き出し: ${exp}`);
      return;
    }
  }
  if (dry) {
    console.log("\n--- system prompt (先頭) ---\n" + system.slice(0, 1500) + "\n…");
    console.log("\n--- 1枚目の入力 ---\n" + cardPrompt(sample[0]!));
    console.log("\n--- 出力スキーマ ---\n" + "（構造化出力は使わず、JSON をコード側で検証）");
    return;
  }
  // refuse to start without a credential (do not fire hundreds of requests that all fail)
  if (!env["ANTHROPIC_API_KEY"] && !env["ANTHROPIC_AUTH_TOKEN"] && !argv.includes("--use-profile")) {
    console.error("ANTHROPIC_API_KEY が設定されていません（ant auth login のプロファイルを使う場合は --use-profile）");
    process.exit(2);
  }

  const client = new Anthropic();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = arg("out") ?? join(DATA_DIR, "sim", "llm-pilot", stamp);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "sample.json"), JSON.stringify({ promptVersion: PROMPT_VERSION, effort, models, sample: sample.map((c) => c.id), system }, null, 1));
  const all: Record<string, Result[]> = {};

  for (const model of models) {
    const results: Result[] = [];
    all[model] = results;
    let abort = false;
    await pool(sample, concurrency, async (c) => {
      if (abort) return;
      const t0 = Date.now();
      const card = { id: c.id, name: c.name, type: c.type, lines: c.lines, readable: !!c.grammar };
      let r: Result;
      try {
        const res = await client.messages.create({
          model,
          max_tokens: 16000,
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: cardPrompt(c) }],
          output_config: { effort },
        });
        const u = res.usage;
        const usage = {
          input: u.input_tokens,
          output: u.output_tokens,
          cacheRead: u.cache_read_input_tokens ?? 0,
          cacheWrite: u.cache_creation_input_tokens ?? 0,
        };
        const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        const fail = (error: string): Result => ({ model, card, ok: false, stop: res.stop_reason, error, raw: text, usage, ms: Date.now() - t0 });
        if (res.stop_reason !== "end_turn") {
          r = fail(`stop: ${res.stop_reason}`);
        } else {
          // structured outputs reject this schema ("compiled grammar is too large"), so the JSON is validated here instead
          let parsed: Conversion;
          let abilities: Ability[];
          try {
            const json = JSON.parse(extractJson(text));
            const z = ConversionSchema.safeParse(json);
            if (!z.success)
              throw new ConversionError(
                z.error.issues
                  .slice(0, 3)
                  .map((i) => `${i.path.join(".")}: ${i.message}`)
                  .join("; "),
              );
            parsed = z.data;
            abilities = toAbilities(parsed);
          } catch (e) {
            if (!(e instanceof ConversionError) && !(e instanceof SyntaxError)) throw e;
            results.push(fail(`invalid: ${e.message}`.slice(0, 300)));
            appendFileSync(join(out, `${model}.jsonl`), JSON.stringify(results.at(-1)) + "\n");
            return;
          }
          const problems = checkAbilities(abilities, c.isSpell, parsed.unsupported.length > 0);
          const agrees = c.grammar ? parsed.unsupported.length === 0 && sameAbilities(abilities, c.grammar) : undefined;
          r = { model, card, ok: true, stop: res.stop_reason, output: parsed, abilities, problems, agrees, usage, ms: Date.now() - t0 };
        }
      } catch (e) {
        r = { model, card, ok: false, error: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : String(e), ms: Date.now() - t0 };
      }
      results.push(r);
      appendFileSync(join(out, `${model}.jsonl`), JSON.stringify(r) + "\n");
      // the same request error on every one of the first results: stop instead of sending the rest
      if (results.length >= 5 && results.every((x) => x.error && !x.error.startsWith("invalid") && x.error === results[0]!.error)) {
        console.error(`${model}: 最初の${results.length}件がすべて同じエラーのため中止: ${results[0]!.error}`);
        abort = true;
      }
      if (results.length % 20 === 0) console.log(`${model}: ${results.length}/${sample.length}`);
    });
    if (abort) process.exit(1);
  }
  const report = buildReport(all, sample, db);
  writeFileSync(join(out, "report.md"), report.text);
  writeFileSync(join(out, "review.md"), report.review);
  console.log(report.text);
  console.log(`\n結果: ${out}`);
}

/** Accuracy, validity, tag consistency, cost per model; side-by-side review of unreadable cards. */
export function buildReport(
  all: Record<string, Result[]>,
  sample: { id: number; name: string; lines: string[]; grammar: Ability[] | null }[],
  db?: import("better-sqlite3").Database,
) {
  const tagsOf = db?.prepare("SELECT DISTINCT tag FROM face_tags WHERE card_id = ?").pluck();
  const TAG: Record<string, string> = {
    destroy: "removal_destroy",
    toHand: "removal_bounce",
    toMana: "removal_mana",
    draw: "draw",
    manaFromDeck: "mana_boost",
    discard: "hand_disruption",
  };
  const lines: string[] = ["# Phase 3b 試験運転：モデルごとの正確さ", ""];
  const rows: string[] = [
    "| | " + Object.keys(all).join(" | ") + " |",
    "|---|" +
      Object.keys(all)
        .map(() => "---|")
        .join(""),
  ];
  const metric = (label: string, f: (rs: Result[]) => string) => rows.push(`| ${label} | ${Object.values(all).map(f).join(" | ")} |`);
  const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%（${a}/${b}）` : "-");
  const readable = (rs: Result[]) => rs.filter((r) => r.card.readable);
  const unreadable = (rs: Result[]) => rs.filter((r) => !r.card.readable);
  metric("失敗（エラー・拒否・形の不正）", (rs) => pct(rs.filter((r) => !r.ok).length, rs.length));
  metric("**文法と一致**（文法で読めるカード）", (rs) => pct(readable(rs).filter((r) => r.agrees).length, readable(rs).length));
  metric("文法で読めるのに対応外とした", (rs) => pct(readable(rs).filter((r) => r.ok && r.output!.unsupported.length > 0).length, readable(rs).length));
  metric("全行を変換（文法で読めないカード）", (rs) =>
    pct(unreadable(rs).filter((r) => r.ok && r.output!.unsupported.length === 0).length, unreadable(rs).length),
  );
  metric("変換に矛盾あり（変数の未定義など）", (rs) => pct(rs.filter((r) => r.ok && r.problems!.length > 0).length, rs.filter((r) => r.ok).length));
  if (tagsOf)
    metric("DBの効果タグと一致（相手への除去・ドロー等）", (rs) => {
      let checked = 0;
      let ok = 0;
      for (const r of rs.filter((x) => x.ok && x.output!.unsupported.length === 0)) {
        const steps = r.abilities!.flatMap((a) =>
          a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus" ? (Array.isArray(a.effect) ? a.effect : a.effect.modes.flat()) : [],
        );
        const opp = new Set(steps.flatMap((s) => (s.op === "select" && s.from.owner === "opponent" && s.from.zone === "battle" ? [s.as] : [])));
        const want = new Set(steps.flatMap((s) => (TAG[s.op] && (!("target" in s) || opp.has(s.target)) ? [TAG[s.op]!] : [])));
        if (!want.size) continue;
        checked++;
        const have = new Set(tagsOf.all(r.card.id) as string[]);
        if ([...want].every((t) => have.has(t))) ok++;
      }
      return pct(ok, checked);
    });
  const cost = (model: string, rs: Result[]) => {
    const p = PRICES[model] ?? [0, 0, 0, 0];
    const t = rs.reduce(
      (a, r) => ({
        i: a.i + (r.usage?.input ?? 0),
        o: a.o + (r.usage?.output ?? 0),
        cr: a.cr + (r.usage?.cacheRead ?? 0),
        cw: a.cw + (r.usage?.cacheWrite ?? 0),
      }),
      { i: 0, o: 0, cr: 0, cw: 0 },
    );
    const usd = (t.i * p[0] + t.o * p[1] + t.cr * p[2] + t.cw * p[3]) / 1e6;
    return { t, usd };
  };
  rows.push(
    `| 平均の出力トークン | ${Object.values(all)
      .map((rs) => Math.round(rs.reduce((a, r) => a + (r.usage?.output ?? 0), 0) / Math.max(1, rs.length)))
      .join(" | ")} |`,
  );
  rows.push(
    `| 費用（概算、今回） | ${Object.entries(all)
      .map(([m, rs]) => `$${cost(m, rs).usd.toFixed(2)}`)
      .join(" | ")} |`,
  );
  rows.push(
    `| 全件9,553枚の概算（通常／Batches 半額） | ${Object.entries(all)
      .map(([m, rs]) => {
        const u = (cost(m, rs).usd / Math.max(1, rs.length)) * 9553;
        return `$${u.toFixed(0)}／$${(u / 2).toFixed(0)}`;
      })
      .join(" | ")} |`,
  );
  lines.push(...rows, "");

  // disagreements on readable cards (for the reader to judge which side is right)
  for (const [model, rs] of Object.entries(all)) {
    const bad = readable(rs)
      .filter((r) => r.ok && !r.agrees)
      .slice(0, 15);
    if (!bad.length) continue;
    lines.push(`## ${model}：文法と一致しなかったカード（最大15）`, "");
    for (const r of bad) {
      const g = sample.find((c) => c.id === r.card.id)!.grammar!;
      lines.push(
        `### 《${r.card.name}》`,
        "```",
        ...r.card.lines,
        "```",
        "文法: `" + canonical(g).join(" ") + "`",
        "",
        "モデル: `" + canonical(r.abilities!).join(" ") + "`" + (r.output!.unsupported.length ? `（対応外: ${r.output!.unsupported.join(" / ")}）` : ""),
        "",
      );
    }
  }
  const review: string[] = ["# 文法で読めないカードの変換結果（人の確認用）", ""];
  for (const c of sample.filter((x) => !x.grammar)) {
    review.push(`## 《${c.name}》`, "```", ...c.lines, "```");
    for (const [model, rs] of Object.entries(all)) {
      const r = rs.find((x) => x.card.id === c.id);
      if (!r) continue;
      review.push(
        `- **${model}**：` +
          (!r.ok
            ? `失敗（${r.error ?? r.stop}）`
            : `${r.output!.unsupported.length ? `対応外 ${r.output!.unsupported.length}行` : "全行変換"}${r.problems!.length ? `、矛盾: ${r.problems!.join("; ")}` : ""}\n  \`${canonical(r.abilities!).join(" ")}\``),
      );
    }
    review.push("");
  }
  return { text: lines.join("\n"), review: review.join("\n") };
}

if (/[\\/]llm[\\/]pilot\.(ts|js)$/.test(argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

/**
 * The model is asked for bare JSON; tolerate a ```json fence or surrounding prose. When it writes
 * an answer and then a corrected one ("Wait, …"), the last complete object is taken.
 */
export function extractJson(text: string): string {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"' && depth > 0) inString = true;
    else if (ch === "{") {
      if (depth++ === 0) start = i;
    } else if (ch === "}" && depth > 0 && --depth === 0) objects.push(text.slice(start, i + 1));
  }
  return objects.at(-1) ?? text;
}
