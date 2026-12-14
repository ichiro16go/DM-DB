/**
 * Phase 3b: convert the cards the hand-written grammar cannot read with Claude, check the results,
 * and store them in meta/llm/conversions.jsonl (src/sim/llm/store.ts) for the simulator.
 *
 *   npm run sim:convert -- [--only=meta] [--limit=N] [--model=claude-haiku-5-5] [--effort=medium]
 *                          [--direct [--concurrency=4]] [--redo] [--yes]
 *   npm run sim:convert -- --collect=data/sim/llm-convert/<time>    resume an interrupted batch run
 *
 * Without --yes it only counts the cards and prints the estimated cost (nothing is sent).
 * --only=meta: only cards in meta/decklists (a cheap first run on the cards that matter most).
 * --direct: one request a card (results at once, normal price) instead of the Batches API (half price,
 *           results within the day, usually within an hour).
 * --redo: convert again cards that already have a conversion of the same text.
 * Needs ANTHROPIC_API_KEY (or another credential the SDK finds) with --yes.
 *
 * A card is skipped when the store already has a conversion of the same text (hash). A card whose
 * request failed (API error, not an invalid answer) is not stored and is tried again next time.
 * Output: meta/llm/conversions.jsonl (merged), data/sim/llm-convert/<time>/ (plan, raw results, report.md).
 */
import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { argv, env } from "node:process";
import { DATA_DIR, DEFAULT_DB_PATH } from "../../lib/raw.js";
import { CardResolver } from "../../meta/decklist.js";
import { readDecklists } from "../../graph/build.js";
import { openDb, SearchEngine } from "../../search/engine.js";
import type { Ability } from "../abilities.js";
import { parseCardText } from "../effects/grammar.js";
import { extractJson, loadCards, pickExamples, pool, PRICES, type Card } from "./pilot.js";
import { cardPrompt, PROMPT_VERSION, systemPrompt } from "./prompt.js";
import { checkAbilities, ConversionError, ConversionSchema, toAbilities } from "./schema.js";
import { CONVERSIONS_PATH, readConversions, textHash, usable, writeConversions, type StoredConversion } from "./store.js";

const arg = (n: string) =>
  argv
    .find((a) => a.startsWith(`--${n}=`))
    ?.split("=")
    .slice(1)
    .join("=");
const flag = (n: string) => argv.includes(`--${n}`);

/** Measured in the pilot (Haiku 5.5, prompt 3b-pilot-3/4): average output tokens per card. */
const PILOT_OUTPUT_TOKENS: Record<string, number> = { "claude-haiku-5-5": 317, "claude-sonnet-5-5": 115 };
const BATCH_SIZE = 2000;
const MAX_TOKENS = 16000;

interface PlanCard {
  id: number;
  name: string;
  type: string;
  lines: string[];
  isSpell: boolean;
  hash: string;
}

interface Plan {
  promptVersion: string;
  model: string;
  effort: "low" | "medium" | "high";
  system: string;
  cards: PlanCard[];
  batches: string[];
}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** DB effect tags an operation on an opponent's creature (or a draw, mana boost …) should have. */
const TAG: Record<string, string> = {
  destroy: "removal_destroy",
  toHand: "removal_bounce",
  toMana: "removal_mana",
  draw: "draw",
  manaFromDeck: "mana_boost",
  discard: "hand_disruption",
};

/** Tags the conversion implies that the card DB does not have (the DB tags come from the text itself). */
export function missingTags(abilities: Ability[], have: Set<string>): string[] {
  const steps = abilities.flatMap((a) =>
    a.kind === "spell" || a.kind === "triggered" || a.kind === "superBonus" ? (Array.isArray(a.effect) ? a.effect : a.effect.modes.flat()) : [],
  );
  const opp = new Set(steps.flatMap((s) => (s.op === "select" && s.from.owner === "opponent" && s.from.zone === "battle" ? [s.as] : [])));
  const want = new Set(
    steps.flatMap((s) => {
      const t = TAG[s.op];
      if (!t) return [];
      if (s.op === "discard") return s.player === "opponent" ? [t] : [];
      return !("target" in s) || opp.has(s.target) ? [t] : [];
    }),
  );
  return [...want].filter((t) => !have.has(t));
}

/** One answer → a stored conversion (the checks of the pilot, plus the DB tag check). */
export function judge(
  card: PlanCard,
  answer: { text: string; stop: string | null },
  meta: { model: string; prompt: string },
  tags?: Set<string>,
): StoredConversion {
  const base = { id: card.id, name: card.name, hash: card.hash, model: meta.model, prompt: meta.prompt };
  if (answer.stop !== "end_turn") return { ...base, status: "invalid", problems: [`stop: ${answer.stop}`] };
  try {
    const z = ConversionSchema.safeParse(JSON.parse(extractJson(answer.text)));
    if (!z.success)
      throw new ConversionError(
        z.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      );
    const abilities = toAbilities(z.data);
    const unsupported = z.data.unsupported;
    const problems = checkAbilities(abilities, card.isSpell, unsupported.length > 0);
    if (tags) problems.push(...missingTags(abilities, tags).map((t) => `DBの効果タグ ${t} がない`));
    const status = unsupported.length === 0 ? "full" : abilities.length > 0 ? "partial" : "none";
    return { ...base, status, abilities, unsupported, problems };
  } catch (e) {
    if (!(e instanceof ConversionError) && !(e instanceof SyntaxError)) throw e;
    return { ...base, status: "invalid", problems: [`invalid: ${e.message}`.slice(0, 300)] };
  }
}

function params(plan: Plan, c: PlanCard) {
  return {
    model: plan.model,
    max_tokens: MAX_TOKENS,
    system: [{ type: "text" as const, text: plan.system, cache_control: { type: "ephemeral" as const } }],
    messages: [{ role: "user" as const, content: cardPrompt(c) }],
    output_config: { effort: plan.effort },
  };
}

/** Rough cost: Japanese text is counted as one token a character (an overestimate), output as in the pilot. */
function estimate(plan: Plan, batch: boolean) {
  const p = PRICES[plan.model] ?? [0, 0, 0, 0];
  const n = plan.cards.length;
  const sys = plan.system.length;
  const input = plan.cards.reduce((a, c) => a + cardPrompt(c).length, 0);
  const output = n * (PILOT_OUTPUT_TOKENS[plan.model] ?? 400);
  const writes = Math.ceil(n / BATCH_SIZE); // about one cache write per batch (best effort in batches)
  const usd = (input * p[0] + output * p[1] + (n - writes) * sys * p[2] + writes * sys * p[3]) / 1e6;
  return { n, input, output, sys, usd: batch ? usd / 2 : usd };
}

async function main() {
  const collect = arg("collect");
  let plan: Plan;
  let out: string;
  const db = openDb(arg("db") ?? DEFAULT_DB_PATH);
  const tagsOf = db.prepare("SELECT DISTINCT tag FROM face_tags WHERE card_id = ?").pluck();
  const tags = (id: number) => new Set(tagsOf.all(id) as string[]);
  const store = readConversions();

  if (collect) {
    out = collect;
    plan = JSON.parse(readFileSync(join(out, "plan.json"), "utf8")) as Plan;
    console.log(`再開: ${plan.cards.length}枚、バッチ ${plan.batches.length}個`);
  } else {
    const engine = new SearchEngine(db);
    const cards = loadCards(engine);
    const model = arg("model") ?? "claude-haiku-5-5";
    const effort = (arg("effort") ?? "medium") as Plan["effort"];
    // meta cards first (and those not in オリジナル), then the rest by id
    const resolver = new CardResolver(db);
    const metaIds = new Set<number>();
    for (const d of readDecklists(join("meta", "decklists")))
      for (const l of d.lines) {
        if (l.name === "?") continue;
        const r = resolver.resolve(l.name);
        if (r.cardId && r.method !== "fuzzy") metaIds.add(r.cardId);
      }
    const have = new Set(cards.map((c) => c.id));
    for (const id of metaIds) {
      if (have.has(id)) continue;
      const c = engine.card(id);
      const f = c?.faces[0];
      if (!c || !f || c.faces.length !== 1) continue;
      const isSpell = f.type === "呪文";
      if (!isSpell && (!/クリーチャー/.test(f.type) || /進化/.test(f.type))) continue;
      const p = parseCardText(f.abilities, isSpell);
      cards.push({ id: c.id, name: c.name, type: f.type, lines: f.abilities, isSpell, grammar: p.unsupported.length ? null : p.abilities });
    }
    const todo = cards
      .filter((c: Card) => !c.grammar)
      .filter((c) => (arg("only") === "meta" ? metaIds.has(c.id) : true))
      .map((c) => ({ id: c.id, name: c.name, type: c.type, lines: c.lines, isSpell: c.isSpell, hash: textHash(c.isSpell, c.lines) }))
      .filter((c) => flag("redo") || store.get(c.id)?.hash !== c.hash)
      .sort((a, b) => Number(metaIds.has(b.id)) - Number(metaIds.has(a.id)) || a.id - b.id);
    const limited = arg("limit") ? todo.slice(0, Number(arg("limit"))) : todo;
    const system = systemPrompt(pickExamples(cards, new Set()));
    plan = { promptVersion: PROMPT_VERSION, model, effort, system, cards: limited, batches: [] };
    const e = estimate(plan, !flag("direct"));
    console.log(
      [
        `文法で読めないカード ${cards.filter((c) => !c.grammar).length}枚（うちデッキリストのカード ${cards.filter((c) => !c.grammar && metaIds.has(c.id)).length}枚）`,
        `変換済みで同じ文 ${cards.filter((c) => !c.grammar && store.get(c.id)?.hash === textHash(c.isSpell, c.lines)).length}枚${flag("redo") ? "（--redo: やり直す）" : "（飛ばす）"}`,
        `今回変換する ${e.n}枚 / モデル ${model} / effort ${effort} / プロンプト ${PROMPT_VERSION} / ${flag("direct") ? "1枚ずつ（通常料金）" : "Batches API（半額）"}`,
        `見積もり: 入力 約${Math.round(e.input / 1000)}k + 共通の指示 ${e.sys}字×${e.n}（キャッシュ） / 出力 約${Math.round(e.output / 1000)}k トークン → 約 $${e.usd.toFixed(2)}`,
      ].join("\n"),
    );
    if (!flag("yes")) {
      console.log("\n送信していません。実行するには --yes を付けてください。");
      return;
    }
    if (e.n === 0) return;
    if (!env["ANTHROPIC_API_KEY"] && !env["ANTHROPIC_AUTH_TOKEN"]) {
      console.error("ANTHROPIC_API_KEY が設定されていません");
      process.exit(2);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    out = arg("out") ?? join(DATA_DIR, "sim", "llm-convert", stamp);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "plan.json"), JSON.stringify(plan, null, 1));
  }

  // the official endpoint (ANTHROPIC_BASE_URL may point elsewhere in a Claude Code session)
  const client = new Anthropic({ baseURL: arg("base-url") ?? "https://api.anthropic.com" });
  const byId = new Map(plan.cards.map((c) => [c.id, c]));
  const meta = { model: plan.model, prompt: plan.promptVersion };
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const errors: string[] = [];
  const results: StoredConversion[] = [];
  const take = (c: PlanCard, msg: Anthropic.Message) => {
    const u = msg.usage;
    usage.input += u.input_tokens;
    usage.output += u.output_tokens;
    usage.cacheRead += u.cache_read_input_tokens ?? 0;
    usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const r = judge(c, { text, stop: msg.stop_reason }, meta, tags(c.id));
    results.push(r);
    appendFileSync(join(out, "raw.jsonl"), JSON.stringify({ id: c.id, stop: msg.stop_reason, text, usage: u }) + "\n");
  };

  if (flag("direct") && !collect) {
    let abort = false;
    await pool(plan.cards, Number(arg("concurrency") ?? 4), async (c) => {
      if (abort) return;
      try {
        take(c, await client.messages.create(params(plan, c)));
      } catch (e) {
        errors.push(`${c.id}: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`.slice(0, 300));
        if (errors.length >= 5 && results.length === 0) abort = true;
      }
      const done = results.length + errors.length;
      if (done % 50 === 0) console.log(`${done}/${plan.cards.length}`);
    });
    if (abort) console.error(`最初の${errors.length}件がすべて失敗したため中止: ${errors[0]}`);
  } else {
    if (plan.batches.length === 0) {
      for (let i = 0; i < plan.cards.length; i += BATCH_SIZE) {
        const chunk = plan.cards.slice(i, i + BATCH_SIZE);
        const b = await client.messages.batches.create({ requests: chunk.map((c) => ({ custom_id: String(c.id), params: params(plan, c) })) });
        plan.batches.push(b.id);
        writeFileSync(join(out, "plan.json"), JSON.stringify(plan, null, 1));
        console.log(`バッチ送信 ${b.id}（${chunk.length}枚）`);
      }
      console.log(`中断しても再開できます: npm run sim:convert -- --collect=${relative(process.cwd(), out)}`);
    }
    for (const id of plan.batches) {
      for (;;) {
        const b = await client.messages.batches.retrieve(id);
        const c = b.request_counts;
        if (b.processing_status === "ended") break;
        console.log(`${id}: 処理中 ${c.processing} / 完了 ${c.succeeded} / 失敗 ${c.errored}`);
        await new Promise((r) => setTimeout(r, 60_000));
      }
      for await (const r of await client.messages.batches.results(id)) {
        const c = byId.get(Number(r.custom_id));
        if (!c) continue;
        if (r.result.type === "succeeded") take(c, r.result.message);
        else errors.push(`${c.id}: ${r.result.type}${r.result.type === "errored" ? ` ${JSON.stringify(r.result.error).slice(0, 200)}` : ""}`);
      }
    }
  }

  for (const r of results) store.set(r.id, r);
  writeConversions(store);
  const report = buildConvertReport(plan, results, errors, usage, !flag("direct") || !!collect);
  writeFileSync(join(out, "report.md"), report);
  console.log("\n" + report);
  console.log(`\n保存: ${CONVERSIONS_PATH}（${store.size}枚） / 記録: ${relative(process.cwd(), out)}/`);
}

export function buildConvertReport(plan: Plan, results: StoredConversion[], errors: string[], usage: Usage, batch: boolean): string {
  const n = results.length;
  const pct = (a: number) => (n ? `${((a / n) * 100).toFixed(1)}%（${a}）` : "-");
  const count = (f: (r: StoredConversion) => boolean) => results.filter(f).length;
  const p = PRICES[plan.model] ?? [0, 0, 0, 0];
  const usd = ((usage.input * p[0] + usage.output * p[1] + usage.cacheRead * p[2] + usage.cacheWrite * p[3]) / 1e6) * (batch ? 0.5 : 1);
  const problemKinds = new Map<string, number>();
  for (const r of results)
    for (const pr of r.problems) {
      const k = pr.replace(/「[^」]*」/g, "「…」").replace(/^(invalid|stop): .*/, "$1");
      problemKinds.set(k, (problemKinds.get(k) ?? 0) + 1);
    }
  return [
    `# Phase 3b 変換の結果`,
    ``,
    `- モデル ${plan.model} / effort ${plan.effort} / プロンプト ${plan.promptVersion} / ${batch ? "Batches API" : "1枚ずつ"}`,
    `- 送信 ${plan.cards.length}枚、結果 ${n}枚、失敗（API） ${errors.length}枚`,
    `- 費用 約 $${usd.toFixed(2)}（入力 ${usage.input} / 出力 ${usage.output} / キャッシュ読み ${usage.cacheRead} / 書き ${usage.cacheWrite} トークン）`,
    ``,
    `| 結果 | 枚数 |`,
    `|---|---|`,
    `| 全行を変換・問題なし（verified で使える） | ${pct(count((r) => usable(r, "verified")))} |`,
    `| 一部を変換・問題なし（partial で使える） | ${pct(count((r) => usable(r, "partial") && !usable(r, "verified")))} |`,
    `| 変換できる行なし | ${pct(count((r) => r.status === "none"))} |`,
    `| 問題あり（使わない） | ${pct(count((r) => r.status !== "invalid" && r.problems.length > 0))} |`,
    `| 不正な応答 | ${pct(count((r) => r.status === "invalid"))} |`,
    ``,
    `## 問題の内訳`,
    ``,
    ...[...problemKinds]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([k, v]) => `- ${k}: ${v}`),
    ``,
    errors.length
      ? `## 失敗（次回もう一度送る）\n\n${errors
          .slice(0, 20)
          .map((e) => `- ${e}`)
          .join("\n")}\n`
      : "",
  ].join("\n");
}

if (/[\\/]llm[\\/]convert\.(ts|js)$/.test(argv[1] ?? "")) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

export type { Plan, PlanCard };
export { estimate };
