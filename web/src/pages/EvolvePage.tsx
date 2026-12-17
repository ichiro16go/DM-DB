import { useMemo, useState, type ReactElement } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { CardModal, CivDots } from "../components/Card";
import { useAsync } from "../lib/hooks";
import type { CardBrief, EvolveRunDetail } from "../../../src/server/lab-api";

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (d: number) => `${d >= 0 ? "+" : "−"}${Math.abs(d * 100).toFixed(1)}`;

function Delta({ from, to }: { from: number; to: number }) {
  const d = to - from;
  return <span className={d > 0 ? "lab-up" : d < 0 ? "lab-down" : "muted"}>{pts(d)}</span>;
}

/** Deck improvement runs (npm run evolve): win rates, the deck before and after, and each round's swaps. */
export function EvolvePage() {
  const [params, setParams] = useSearchParams();
  const runs = useAsync(() => api.evolveRuns(), []);
  const id = params.get("run") ?? runs.data?.runs[0]?.id ?? "";
  const detail = useAsync(() => (id ? api.evolveRun(id) : Promise.resolve(null)), [id]);

  return (
    <section className="lab">
      <div className="page-head">
        <h1>デッキ改良</h1>
        <span className="muted small">
          <code>npm run evolve</code> の結果。仮想敵と対戦し、1種類ずつ入れ替えて勝率が上がったものを残したデッキです
        </span>
      </div>
      {runs.error && <div className="error">{runs.error.message}</div>}
      {runs.data && runs.data.runs.length === 0 && (
        <div className="panel">
          まだ結果がありません。例：<code>npm run evolve -- ボルシャック・ドラゴン --civs=火</code>（結果は <code>data/evolve/</code>）
        </div>
      )}
      {runs.data && runs.data.runs.length > 0 && (
        <div className="panel">
          <table className="data">
            <thead>
              <tr>
                <th>日時・場所</th>
                <th>軸</th>
                <th>仮想敵</th>
                <th className="num" title="選ぶのに使っていない別の対戦での勝率">
                  勝率（別の対戦）
                </th>
                <th className="num">ラウンド</th>
              </tr>
            </thead>
            <tbody>
              {runs.data.runs.map((r) => (
                <tr key={r.id} className={r.id === id ? "lab-selected" : ""}>
                  <td>
                    <a
                      href="#"
                      onClick={(e) => {
                        e.preventDefault();
                        setParams({ run: r.id });
                      }}
                    >
                      {r.time.slice(0, 16).replace("T", " ")}
                    </a>
                    <div className="muted small">{r.id}</div>
                  </td>
                  <td>
                    {r.seeds.map((s) => `《${s}》`).join("")}
                    {r.effects !== "grammar" && <span className="badge">{r.effects}</span>}
                  </td>
                  <td className="small">{r.opponents.join(" / ")}</td>
                  <td className="num">
                    {pct(r.holdout.initial)} → <b>{pct(r.holdout.final)}</b> <Delta from={r.holdout.initial} to={r.holdout.final} />
                  </td>
                  <td className="num">
                    {r.accepted}/{r.rounds}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {detail.error && <div className="error">{detail.error.message}</div>}
      {detail.data && <RunDetail run={detail.data} />}
    </section>
  );
}

function RunDetail({ run }: { run: EvolveRunDetail }) {
  const [modalId, setModalId] = useState<string | null>(null);
  const card = (id: string) => run.cards[id];
  const name = (id: string) => card(id)?.name ?? id;
  const CardLink = ({ id }: { id: string }) => (
    <a
      href="#"
      onClick={(e) => {
        e.preventDefault();
        setModalId(id);
      }}
    >
      {name(id)}
    </a>
  );
  const graphLink = `/graph?${new URLSearchParams([...run.seeds.map((s) => ["card", s]), ["sim", "1"]])}`;

  return (
    <>
      <div className="lab-tiles">
        <div className="panel lab-tile">
          <div className="muted small">勝率（選ぶのに使っていない別の{run.holdout.games}戦）</div>
          <div className="lab-big">
            {pct(run.holdout.initial)} → {pct(run.holdout.final)}
          </div>
          <Delta from={run.holdout.initial} to={run.holdout.final} /> <span className="muted small">ポイント</span>
        </div>
        <div className="panel lab-tile">
          <div className="muted small">勝率（入れ替えを選んだ対戦）</div>
          <div className="lab-big">
            {pct(run.selected.initial)} → {pct(run.selected.final)}
          </div>
          <span className="muted small">選んだ対戦では伸びが大きく出やすいので、左の数字が本当の伸びの目安です</span>
        </div>
        <div className="panel lab-tile">
          <div className="muted small">軸</div>
          <div>
            {run.seedIds.map((id) => (
              <span key={id}>
                《<CardLink id={id} />》
              </span>
            ))}
          </div>
          <div className="muted small">
            採用した入れ替え {run.accepted}/{run.rounds}ラウンド · シード {run.seed}
            {run.effects !== "grammar" ? ` · 効果 ${run.effects}` : ""}
          </div>
          <Link className="small" to={graphLink}>
            グラフで候補を見る
          </Link>
        </div>
      </div>

      {run.final.byOpponent && (
        <div className="panel">
          <strong>仮想敵ごとの勝率（入れ替えを選んだ対戦）</strong>
          <table className="data">
            <thead>
              <tr>
                <th>仮想敵</th>
                <th className="num">初期デッキ</th>
                <th className="num">最終デッキ</th>
                <th className="num">差</th>
              </tr>
            </thead>
            <tbody>
              {run.final.byOpponent.map((b, i) => {
                const before = run.initial.byOpponent?.[i]?.winRate;
                return (
                  <tr key={b.name}>
                    <td>{b.name}</td>
                    <td className="num">{before === undefined ? "-" : pct(before)}</td>
                    <td className="num">{pct(b.winRate)}</td>
                    <td className="num">{before === undefined ? "" : <Delta from={before} to={b.winRate} />}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="panel">
        <strong>デッキの変化</strong>
        <DeckDiff initial={run.initial.deck} final={run.final.deck} cards={run.cards} CardLink={CardLink} />
      </div>

      <div className="panel">
        <strong>ラウンドごとの入れ替え</strong>
        <table className="data">
          <thead>
            <tr>
              <th className="num">#</th>
              <th>試した入れ替え（抜く → 入れる：その勝率）</th>
              <th>採用</th>
              <th className="num">勝率</th>
            </tr>
          </thead>
          <tbody>
            {run.roundList.map((r) => (
              <tr key={r.round}>
                <td className="num">{r.round}</td>
                <td>
                  <ul className="lab-reasons">
                    {r.tried.map((t, i) => (
                      <li key={i} className={r.accepted && t.out === r.accepted.out && t.in === r.accepted.in ? "lab-accepted" : ""}>
                        <CardLink id={t.out} /> → <CardLink id={t.in} />：{pct(t.winRate)}
                        {t.source === "random" && <span className="muted small">（ランダム）</span>}
                      </li>
                    ))}
                  </ul>
                </td>
                <td>{r.accepted ? `${name(r.accepted.out)} → ${name(r.accepted.in)}` : <span className="muted">なし</span>}</td>
                <td className="num">{pct(r.winRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <strong>仮想敵のデッキ</strong>
        {run.opponentDecks.map((o) => {
          const counts = new Map<string, number>();
          for (const id of o.deck) counts.set(id, (counts.get(id) ?? 0) + 1);
          return (
            <details key={o.name}>
              <summary>
                {o.name}（{o.deck.length}枚）
              </summary>
              <ul className="lab-deck">
                {[...counts]
                  .sort((a, b) => (card(a[0])?.cost ?? 99) - (card(b[0])?.cost ?? 99))
                  .map(([cid, n]) => (
                    <li key={cid}>
                      {n} <CivDots civs={card(cid)?.civs ?? []} /> <CardLink id={cid} />
                    </li>
                  ))}
              </ul>
            </details>
          );
        })}
      </div>
      {modalId !== null && <CardModal id={modalId} onClose={() => setModalId(null)} />}
    </>
  );
}

function DeckDiff({
  initial,
  final,
  cards,
  CardLink,
}: {
  initial: Record<string, number>;
  final: Record<string, number>;
  cards: Record<string, CardBrief>;
  CardLink: (p: { id: string }) => ReactElement;
}) {
  const rows = useMemo(
    () =>
      [...new Set([...Object.keys(initial), ...Object.keys(final)])]
        .map((id) => ({ id, c: cards[id], a: initial[id] ?? 0, b: final[id] ?? 0 }))
        .sort((x, y) => (x.c?.cost ?? 99) - (y.c?.cost ?? 99) || (x.c?.name ?? "").localeCompare(y.c?.name ?? "", "ja")),
    [initial, final, cards],
  );
  return (
    <table className="data">
      <thead>
        <tr>
          <th>カード</th>
          <th className="num">コスト</th>
          <th>種類</th>
          <th className="num">初期</th>
          <th className="num">最終</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ id, c, a, b }) => (
          <tr key={id} className={b > a ? "lab-added" : b < a ? "lab-removed" : ""}>
            <td>
              <CivDots civs={c?.civs ?? []} /> <CardLink id={id} />
            </td>
            <td className="num">{c?.cost ?? "-"}</td>
            <td className="small">
              {c?.type}
              {c?.power ? ` ${c.power}` : ""}
            </td>
            <td className="num">{a || ""}</td>
            <td className="num">
              {b || ""}
              {b !== a && (
                <span className={b > a ? "lab-up" : "lab-down"}>
                  {" "}
                  ({b > a ? "+" : "−"}
                  {Math.abs(b - a)})
                </span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
