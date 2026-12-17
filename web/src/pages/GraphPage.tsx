import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { CardModal, CivDots } from "../components/Card";
import { useAsync } from "../lib/hooks";
import type { Format } from "../types";
import type { GraphSuggestResponse } from "../../../src/server/lab-api";

const CIVS = ["光", "水", "闇", "火", "自然"];
const pct = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(0)}%`);

/** Synergy graph: cards that go with the given cards, with the reasons (paths in the graph). */
export function GraphPage() {
  const [params, setParams] = useSearchParams();
  const cards = params.getAll("card");
  const civs = params.get("civs") ?? "";
  const format = (params.get("format") as Format) || "original";
  const sim = params.get("sim") === "1";
  const limit = Number(params.get("limit") ?? 20);
  const [draft, setDraft] = useState("");
  const [modalId, setModalId] = useState<number | null>(null);
  const [profileId, setProfileId] = useState<number | null>(null);

  const status = useAsync(() => api.graphStatus(), []);
  const result = useAsync<GraphSuggestResponse | null>(
    () => (cards.length ? api.graphSuggest({ cards, civs, format, limit, sim }) : Promise.resolve(null)),
    [cards.join("|"), civs, format, limit, sim],
  );
  const profile = useAsync(() => (profileId ? api.graphProfile(profileId) : Promise.resolve(null)), [profileId]);

  const update = (f: (p: URLSearchParams) => void) => {
    const next = new URLSearchParams(params);
    f(next);
    setParams(next);
  };
  const setCards = (list: string[]) =>
    update((p) => {
      p.delete("card");
      for (const c of [...new Set(list)]) p.append("card", c);
    });
  const addDraft = () => {
    const names = draft
      .split(/[\n、,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.length) setCards([...cards, ...names]);
    setDraft("");
  };
  const toggleCiv = (c: string) => update((p) => p.set("civs", civs.includes(c) ? civs.replace(c, "") : civs + c));

  if (status.data && !status.data.available)
    return (
      <section>
        <div className="page-head">
          <h1>シナジー</h1>
        </div>
        <div className="panel">
          シナジーグラフがまだありません。<code>npm run graph:build</code> で作成してから、サーバーを再起動してください。
        </div>
      </section>
    );

  return (
    <section className="lab">
      <div className="page-head">
        <h1>シナジー</h1>
        <span className="muted small">
          軸のカードからグラフをたどり、一緒に使うとよいカードを理由つきで出します
          {status.data?.learned?.cards ? `（シミュレーションで学習済み: ${status.data.learned.cards}種・${status.data.learned.pairs}組）` : ""}
        </span>
      </div>

      <div className="panel">
        <div className="chip-input">
          <input
            value={draft}
            placeholder="軸のカード名（複数は「、」区切り）"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) addDraft();
            }}
          />
          <button onClick={addDraft}>追加</button>
        </div>
        {cards.length > 0 && (
          <div className="chips">
            {cards.map((c) => (
              <span key={c} className="chip">
                {c}
                <button title="外す" onClick={() => setCards(cards.filter((x) => x !== c))}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="toolbar lab-options">
          <span className="seg">
            {CIVS.map((c) => (
              <button key={c} className={civs.includes(c) ? "active" : ""} onClick={() => toggleCiv(c)}>
                {c}
              </button>
            ))}
          </span>
          <span className="seg">
            {(
              [
                ["original", "オリジナル"],
                ["advance", "アドバンス"],
              ] as const
            ).map(([v, l]) => (
              <button key={v} className={format === v ? "active" : ""} onClick={() => update((p) => p.set("format", v))}>
                {l}
              </button>
            ))}
          </span>
          <label>
            <input type="checkbox" checked={sim} onChange={(e) => update((p) => (e.target.checked ? p.set("sim", "1") : p.delete("sim")))} />{" "}
            シミュレーター対応のカードだけ
          </label>
          <label>
            表示{" "}
            <select value={limit} onChange={(e) => update((p) => p.set("limit", e.target.value))}>
              {[10, 20, 40, 60].map((n) => (
                <option key={n} value={n}>
                  {n}件
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="muted small">文明を選ぶと、その文明だけでできたカード（と無色）に絞ります。</p>
      </div>

      {result.error && <div className="error">{result.error.message}</div>}
      {result.data?.missing.length ? <div className="error">見つからないカード: {result.data.missing.join("、")}</div> : null}
      {!cards.length && <p className="muted">軸にするカードを入れてください（例：ボルシャック・ドラゴン）。</p>}
      {result.loading && cards.length > 0 && <p className="muted">計算中…</p>}

      {result.data && result.data.items.length > 0 && (
        <div className="lab-layout">
          <div className="panel">
            <table className="data lab-suggest">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>カード</th>
                  <th className="num">スコア</th>
                  <th className="num" title="シミュレーションでこのカードを使った試合の勝率（平滑化）">
                    使用時勝率
                  </th>
                  <th>理由</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {result.data.items.map((s, i) => (
                  <tr key={s.cardId} className={profileId === s.cardId ? "lab-selected" : ""}>
                    <td className="num">{i + 1}</td>
                    <td className="lab-card">
                      <CivDots civs={s.civs} />{" "}
                      <a
                        href="#"
                        onClick={(e) => {
                          e.preventDefault();
                          setModalId(s.cardId);
                        }}
                      >
                        {s.name}
                      </a>
                      <div className="muted small">
                        コスト{s.cost ?? "-"} · {s.type}
                      </div>
                    </td>
                    <td className="num">{s.score.toFixed(2)}</td>
                    <td className="num">{pct(s.winRate)}</td>
                    <td>
                      <ul className="lab-reasons">
                        {s.reasons.map((r, j) => (
                          <li key={j}>{r}</li>
                        ))}
                      </ul>
                    </td>
                    <td className="lab-actions">
                      <button className="small-btn" title="軸に加えて計算し直す" onClick={() => setCards([...cards, s.name])}>
                        ＋軸
                      </button>
                      <button className="small-btn" onClick={() => setProfileId(profileId === s.cardId ? null : s.cardId)}>
                        つながり
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted small">
              スコアは1位を1としたときの近さ。理由は軸のカードからの経路（種族・能力・カード名の参照、テーマ、大会デッキでの同時採用、シミュレーションでの相性）。
            </p>
          </div>
          {profileId && (
            <aside className="panel lab-profile">
              <div className="page-head">
                <strong>{profile.data ? `《${profile.data.card.name}》のつながり` : "読み込み中…"}</strong>
                <span className="spacer" />
                <button className="small-btn" onClick={() => setProfileId(null)}>
                  閉じる
                </button>
              </div>
              {profile.data && (
                <>
                  {profile.data.winRate !== null && <p className="small">使用時勝率（シミュレーション）: {pct(profile.data.winRate)}</p>}
                  <table className="data">
                    <tbody>
                      {profile.data.edges.map((e, i) => (
                        <tr key={i}>
                          <td className="muted small">{e.label}</td>
                          <td>
                            {e.target}
                            {e.evidence && <div className="muted small">「{e.evidence}」</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
            </aside>
          )}
        </div>
      )}
      {result.data && result.data.items.length === 0 && cards.length > 0 && !result.data.missing.length && (
        <p className="muted">条件に合う候補がありません。文明の絞り込みを外してみてください。</p>
      )}
      {modalId !== null && <CardModal id={modalId} onClose={() => setModalId(null)} />}
    </section>
  );
}
