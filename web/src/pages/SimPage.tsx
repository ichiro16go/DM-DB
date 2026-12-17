import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { api } from "../api";
import { CardModal } from "../components/Card";
import { SimBoard, type Perspective } from "../components/SimBoard";
import { END_REASON_LABEL } from "../../../src/sim/log";
import { analyzePosition, type AnalyzedMove } from "../../../src/sim/agents/ismcts";
import { evaluateState } from "../../../src/sim/eval";
import { resolveDeckPlan } from "../../../src/sim/plan";
import type { GameRecord } from "../../../src/sim/runner";
import { buildTimeline, PHASE_LABEL, type ReplayStep } from "../../../src/sim/timeline";
import type { SimGameMeta, SimRunSummary } from "../../../src/server/sim-api";

const SPEEDS = [
  { label: "0.5x", ms: 1600 },
  { label: "1x", ms: 850 },
  { label: "2x", ms: 420 },
  { label: "4x", ms: 200 },
] as const;

const who = (p: 0 | 1) => (p === 0 ? "A" : "B");

function gameOptionLabel(g: SimGameMeta): string {
  const result = g.winner === null ? "引分" : `${who(g.winner)}勝`;
  const reason = END_REASON_LABEL[g.reason] ?? g.reason;
  return `${g.id} | ${result} · T${g.turns} · ${reason} (${g.actions}手)`;
}

function isGameRecord(x: unknown): x is GameRecord {
  if (!x || typeof x !== "object") return false;
  const r = x as Partial<GameRecord>;
  return r.version === 1 && Array.isArray(r.decks) && r.decks.length === 2 && Array.isArray(r.actions) && typeof r.seed === "number";
}

export function SimPage() {
  const location = useLocation();
  const initialRecord = (location.state as { record?: GameRecord; label?: string } | null)?.record ?? null;
  const initialLabel = (location.state as { record?: GameRecord; label?: string } | null)?.label ?? "";
  const [runs, setRuns] = useState<SimRunSummary[]>([]);
  const [runId, setRunId] = useState<string>("");
  const [runDetail, setRunDetail] = useState<{ summary: SimRunSummary["summary"]; games: SimGameMeta[] } | null>(null);
  const [gameId, setGameId] = useState<string>("");
  const [record, setRecord] = useState<GameRecord | null>(initialRecord);
  const [sourceLabel, setSourceLabel] = useState<string>(initialLabel);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [stepIdx, setStepIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(1);
  const [perspective, setPerspective] = useState<Perspective>("spectator");
  const [majorOnly, setMajorOnly] = useState(false);
  const [showDebug, setShowDebug] = useState(false);
  const [cardModalId, setCardModalId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [analysis, setAnalysis] = useState<{ step: number; moves: AnalyzedMove[]; planName: string | null } | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [useDeckPlan, setUseDeckPlan] = useState(true);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeLogRef = useRef<HTMLLIElement>(null);

  // Load run list on mount
  useEffect(() => {
    api
      .simRuns()
      .then((res) => {
        setRuns(res.runs);
        if (!initialRecord) {
          const firstWithGames = res.runs.find((r) => r.gamesCount > 0) ?? res.runs[0];
          if (firstWithGames) setRunId(firstWithGames.id);
        }
      })
      .catch(() => {
        // Server might not have simDir mounted; local JSON drop still works.
      });
  }, []);

  // Load games list when runId changes
  useEffect(() => {
    if (!runId) return;
    setError(null);
    api
      .simRun(runId)
      .then((res) => {
        setRunDetail({ summary: res.summary, games: res.games });
        if (res.games[0]) setGameId(res.games[0].id);
        else setGameId("");
      })
      .catch((e: Error) => setError(e.message));
  }, [runId]);

  // Load game record when gameId changes
  useEffect(() => {
    if (!runId || !gameId) return;
    setLoading(true);
    setError(null);
    setPlaying(false);
    api
      .simGame(runId, gameId)
      .then((rec) => {
        setRecord(rec);
        setSourceLabel(`${runId} / ${gameId}`);
        setStepIdx(0);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [runId, gameId]);

  const timeline: ReplayStep[] = useMemo(() => {
    if (!record) return [];
    try {
      return buildTimeline(record);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return [];
    }
  }, [record]);

  const maxStep = Math.max(0, timeline.length - 1);
  const current = timeline[Math.min(stepIdx, maxStep)] ?? null;
  const evalSeries = useMemo(() => timeline.map((st) => evaluateState(st.state, 0)), [timeline]);

  const runAnalyze = useCallback(() => {
    if (!current || current.state.phase === "over") return;
    setAnalyzing(true);
    window.setTimeout(() => {
      try {
        const decider = current.state.decider;
        const deckCards = record?.decks[decider]?.map((c) => c.name);
        const plan = useDeckPlan ? resolveDeckPlan(undefined, deckCards) : undefined;
        const moves = analyzePosition(current.state, { budget: 300, seed: (record?.seed ?? 1) + current.index, plan });
        setAnalysis({ step: current.index, moves, planName: plan?.name ?? null });
      } finally {
        setAnalyzing(false);
      }
    }, 10);
  }, [current, record, useDeckPlan]);

  // Turn boundary indices for << / >> navigation
  const turnStarts = useMemo(() => {
    const out: number[] = [];
    let lastTurn = -1;
    let lastActive: 0 | 1 | -1 = -1;
    for (const st of timeline) {
      if (st.turn !== lastTurn || st.active !== lastActive) {
        out.push(st.index);
        lastTurn = st.turn;
        lastActive = st.active;
      }
    }
    return out;
  }, [timeline]);

  const jumpPrevTurn = useCallback(() => {
    setPlaying(false);
    setStepIdx((cur) => {
      for (let i = turnStarts.length - 1; i >= 0; i--) {
        if (turnStarts[i]! < cur) return turnStarts[i]!;
      }
      return 0;
    });
  }, [turnStarts]);

  const jumpNextTurn = useCallback(() => {
    setPlaying(false);
    setStepIdx((cur) => {
      for (let i = 0; i < turnStarts.length; i++) {
        if (turnStarts[i]! > cur) return turnStarts[i]!;
      }
      return maxStep;
    });
  }, [turnStarts, maxStep]);

  const stepBy = useCallback(
    (delta: number) => {
      setPlaying(false);
      setStepIdx((cur) => Math.max(0, Math.min(maxStep, cur + delta)));
    },
    [maxStep],
  );

  // Auto-play timer
  useEffect(() => {
    if (!playing || maxStep === 0) return;
    const ms = SPEEDS[speedIdx]!.ms;
    const id = window.setInterval(() => {
      setStepIdx((cur) => {
        if (cur >= maxStep) {
          setPlaying(false);
          return cur;
        }
        return cur + 1;
      });
    }, ms);
    return () => window.clearInterval(id);
  }, [playing, speedIdx, maxStep]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || cardModalId) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        if (e.shiftKey) jumpNextTurn();
        else stepBy(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (e.shiftKey) jumpPrevTurn();
        else stepBy(-1);
      } else if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => (stepIdx >= maxStep ? false : !p));
      } else if (e.key === "Home") {
        e.preventDefault();
        setPlaying(false);
        setStepIdx(0);
      } else if (e.key === "End") {
        e.preventDefault();
        setPlaying(false);
        setStepIdx(maxStep);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stepBy, jumpNextTurn, jumpPrevTurn, maxStep, stepIdx, cardModalId]);

  // Keep active log item scrolled into view
  useEffect(() => {
    activeLogRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [stepIdx]);

  const loadLocalFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      if (!isGameRecord(parsed)) {
        setError("GameRecord 形式（version: 1）の JSON ではありません。");
        return;
      }
      setError(null);
      setPlaying(false);
      setRecord(parsed);
      setSourceLabel(file.name);
      setStepIdx(0);
    } catch (e) {
      setError(`JSON の読み込みに失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const visibleSteps = useMemo(() => (majorOnly ? timeline.filter((s) => s.major || s.index === stepIdx) : timeline), [timeline, majorOnly, stepIdx]);

  const resultBadge = record
    ? record.winner === null
      ? `引き分け（${END_REASON_LABEL[record.reason]}・${record.turns}T）`
      : `${who(record.winner)}（${record.agents[record.winner]}）勝ち · ${END_REASON_LABEL[record.reason]} · ${record.turns}T`
    : null;

  return (
    <div
      className={`sim-page ${dragOver ? "is-dragover" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const f = e.dataTransfer.files[0];
        if (f) void loadLocalFile(f);
      }}
    >
      <div className="sim-toolbar">
        <div className="sim-toolbar-group">
          <label className="sim-field">
            <span className="muted small">実行</span>
            <select value={runId} onChange={(e) => setRunId(e.target.value)} disabled={runs.length === 0}>
              {runs.length === 0 ? (
                <option value="">（data/sim に結果なし）</option>
              ) : (
                runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.id}
                    {r.summary ? ` (${r.summary.agents[0]} vs ${r.summary.agents[1]}, ${r.summary.games}戦)` : ` (${r.gamesCount}局)`}
                  </option>
                ))
              )}
            </select>
          </label>

          <label className="sim-field">
            <span className="muted small">試合</span>
            <select value={gameId} onChange={(e) => setGameId(e.target.value)} disabled={!runDetail || runDetail.games.length === 0}>
              {!runDetail || runDetail.games.length === 0 ? (
                <option value="">—</option>
              ) : (
                runDetail.games.map((g) => (
                  <option key={g.id} value={g.id}>
                    {gameOptionLabel(g)}
                  </option>
                ))
              )}
            </select>
          </label>

          <button type="button" className="sim-btn" onClick={() => fileInputRef.current?.click()}>
            JSON読込
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void loadLocalFile(f);
              e.target.value = "";
            }}
          />
        </div>

        <div className="sim-toolbar-group">
          {resultBadge && <span className="sim-result-pill">{resultBadge}</span>}
          {record && <span className="muted small">seed={record.seed}</span>}
          <div className="sim-seg" role="group" aria-label="視点切替">
            <button type="button" className={perspective === "spectator" ? "active" : ""} onClick={() => setPerspective("spectator")}>
              観戦
            </button>
            <button type="button" className={perspective === 0 ? "active" : ""} onClick={() => setPerspective(0)}>
              A視点
            </button>
            <button type="button" className={perspective === 1 ? "active" : ""} onClick={() => setPerspective(1)}>
              B視点
            </button>
          </div>
        </div>
      </div>

      {runDetail?.summary && (
        <div className="sim-summary-strip small">
          <span>
            集計: <strong>{runDetail.summary.games}戦</strong>
          </span>
          <span>
            A（{runDetail.summary.agents[0]}） <strong>{runDetail.summary.wins[0]}勝</strong> (
            {((runDetail.summary.wins[0] / Math.max(1, runDetail.summary.games)) * 100).toFixed(1)}%)
          </span>
          <span>
            B（{runDetail.summary.agents[1]}） <strong>{runDetail.summary.wins[1]}勝</strong> (
            {((runDetail.summary.wins[1] / Math.max(1, runDetail.summary.games)) * 100).toFixed(1)}%)
          </span>
          <span>引分 {runDetail.summary.draws}</span>
          <span>平均 {runDetail.summary.avgTurns}T</span>
          <span className="muted">表示中: {sourceLabel}</span>
        </div>
      )}

      {error && <div className="error">{error}</div>}
      {loading && <p className="muted">棋譜を読み込み中…</p>}

      {!loading && !current && (
        <div className="sim-empty">
          <p>
            棋譜がまだ読み込まれていません。<code>npm run sim</code> で生成された <code>data/sim/</code> の結果を選ぶか、
            <code>game-0001.json</code> をここにドラッグ＆ドロップしてください。
          </p>
        </div>
      )}

      {current && record && (
        <>
          {evalSeries.length > 1 && (
            <div className="sim-eval-bar">
              <div className="sim-eval-head small">
                <strong>A 推定勝率推移</strong>
                <span>
                  現在: <strong>{Math.round((evalSeries[current.index] ?? 0.5) * 100)}%</strong>（クリックで任意の手へジャンプ）
                </span>
              </div>
              <svg
                className="sim-eval-svg"
                viewBox="0 0 600 54"
                preserveAspectRatio="none"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                  setPlaying(false);
                  setStepIdx(Math.round(ratio * maxStep));
                }}
              >
                <line x1="0" y1="27" x2="600" y2="27" stroke="#cbd5e1" strokeDasharray="4 4" strokeWidth="1" />
                <polygon
                  fill="rgba(47, 91, 211, 0.14)"
                  points={[
                    "0,54",
                    ...evalSeries.map((v, i) => `${((i / maxStep) * 600).toFixed(1)},${((1 - v) * 50 + 2).toFixed(1)}`),
                    "600,54",
                  ].join(" ")}
                />
                <polyline
                  fill="none"
                  stroke="#2f5bd3"
                  strokeWidth="1.8"
                  points={evalSeries.map((v, i) => `${((i / maxStep) * 600).toFixed(1)},${((1 - v) * 50 + 2).toFixed(1)}`).join(" ")}
                />
                <line
                  x1={(current.index / maxStep) * 600}
                  y1="0"
                  x2={(current.index / maxStep) * 600}
                  y2="54"
                  stroke="#dc2626"
                  strokeWidth="1.5"
                />
                <circle
                  cx={(current.index / maxStep) * 600}
                  cy={(1 - (evalSeries[current.index] ?? 0.5)) * 50 + 2}
                  r="3.2"
                  fill="#dc2626"
                />
              </svg>
            </div>
          )}

          <div className="sim-workspace">
            <div className="sim-board-col">
              <SimBoard step={current} agents={record.agents} perspective={perspective} onSelectCard={setCardModalId} />
            </div>

            <aside className="sim-side-col">
              <section className="sim-panel sim-log-panel">
                <div className="sim-panel-head">
                  <strong>棋譜タイムライン</strong>
                  <label className="sim-check small">
                    <input type="checkbox" checked={majorOnly} onChange={(e) => setMajorOnly(e.target.checked)} />
                    主要行動のみ
                  </label>
                </div>
                <ol className="sim-log-list">
                  {visibleSteps.map((st) => {
                    const isCur = st.index === current.index;
                    const label =
                      st.lines.length > 0
                        ? st.lines
                        : st.decision
                          ? [`[${who(st.decision.player)}] ${st.decision.label}`]
                          : ["開始"];
                    return (
                      <li key={st.index} ref={isCur ? activeLogRef : undefined} className={`sim-log-item ${isCur ? "is-current" : ""}`}>
                        <button
                          type="button"
                          onClick={() => {
                            setPlaying(false);
                            setStepIdx(st.index);
                          }}
                        >
                          <span className="sim-log-step">#{st.index}</span>
                          <span className="sim-log-turn">
                            T{st.turn} {who(st.active)}
                          </span>
                          <span className="sim-log-lines">
                            {label.map((l, i) => (
                              <span key={i} className="sim-log-line">
                                {l}
                              </span>
                            ))}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              </section>

              <section className="sim-panel sim-decision-panel">
                <div className="sim-panel-head">
                  <strong>この手のAI判断</strong>
                  {current.decision && (
                    <span className="muted small">
                      {who(current.decision.player)} · {PHASE_LABEL[current.decision.phase]}（候補 {current.decision.legal.length}）
                    </span>
                  )}
                </div>
                {!current.decision ? (
                  <p className="muted small">初期盤面です。次の手へ進むと AI の選択肢が表示されます。</p>
                ) : (
                  <ul className="sim-legal-list">
                    {current.decision.legal.map((opt, idx) => (
                      <li key={idx} className={opt.chosen ? "is-chosen" : ""}>
                        <span className="sim-choice-mark">{opt.chosen ? "★" : "·"}</span>
                        <span className="sim-choice-label">{opt.label}</span>
                        {opt.winRate !== undefined && (
                          <span className="sim-choice-score" title={`${opt.trials ?? 0}回シミュレーション`}>
                            <span className="sim-score-bar">
                              <span style={{ width: `${Math.round(opt.winRate * 100)}%` }} />
                            </span>
                            <span className="sim-score-num">
                              {(opt.winRate * 100).toFixed(0)}% ({opt.trials})
                            </span>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="sim-analyze-box">
                  <div className="sim-panel-head">
                    <strong>局面検討（ISMCTS）</strong>
                    <div className="sim-toolbar-group">
                      <label className="small muted" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <input
                          type="checkbox"
                          checked={useDeckPlan}
                          onChange={(e) => setUseDeckPlan(e.target.checked)}
                        />
                        大局観
                      </label>
                      <button
                        type="button"
                        className="sim-btn"
                        onClick={runAnalyze}
                        disabled={analyzing || current.state.phase === "over"}
                      >
                        {analyzing ? "探索中…" : "この局面を検討 (300回)"}
                      </button>
                    </div>
                  </div>
                  {analysis && analysis.step === current.index && (
                    <div className="muted small" style={{ marginBottom: 4 }}>
                      適用プラン：{analysis.planName ?? "なし（汎用探索）"}
                    </div>
                  )}
                  {analysis && analysis.step === current.index && (
                    <ul className="sim-pv-list">
                      {analysis.moves.slice(0, 5).map((m, idx) => (
                        <li key={idx}>
                          <div className="sim-pv-head">
                            <span className="sim-choice-label">
                              {idx === 0 ? "★ " : ""}
                              {m.label}
                            </span>
                            <span className="sim-choice-score">
                              <span className="sim-score-bar">
                                <span style={{ width: `${Math.round(m.winRate * 100)}%` }} />
                              </span>
                              <span className="sim-score-num">
                                {(m.winRate * 100).toFixed(0)}% ({m.trials})
                              </span>
                            </span>
                          </div>
                          {m.pv.length > 1 && <div className="sim-pv-line muted small">読み筋: {m.pv.join(" → ")}</div>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <details className="sim-debug" open={showDebug} onToggle={(e) => setShowDebug(e.currentTarget.open)}>
                  <summary className="small muted">デバッグ詳細（Event / Queue / Modifiers）</summary>
                  <div className="sim-debug-body">
                    <div className="small muted">
                      phase={current.state.phase} / decider={who(current.state.decider)} / chain={current.state.chain}
                    </div>
                    <pre className="sim-pre">
                      {JSON.stringify(
                        {
                          action: current.decision?.action ?? null,
                          events: current.events,
                          queue: current.state.queue.map((q) => ({ id: q.id, controller: q.controller, source: q.source, spell: q.spell })),
                          prompt: current.state.prompt,
                          modifiers: current.state.modifiers,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </div>
                </details>
              </section>
            </aside>
          </div>

          <div className="sim-controls">
            <div className="sim-controls-btns">
              <button
                type="button"
                className="sim-btn"
                onClick={() => {
                  setPlaying(false);
                  setStepIdx(0);
                }}
                disabled={stepIdx === 0}
                title="最初 (Home)"
              >
                |&lt;
              </button>
              <button type="button" className="sim-btn" onClick={jumpPrevTurn} disabled={stepIdx === 0} title="前のターン (Shift+←)">
                &lt;&lt;ターン
              </button>
              <button type="button" className="sim-btn" onClick={() => stepBy(-1)} disabled={stepIdx === 0} title="1手戻る (←)">
                &lt;戻る
              </button>
              <button
                type="button"
                className="sim-btn sim-btn-primary"
                onClick={() => {
                  if (stepIdx >= maxStep) setStepIdx(0);
                  setPlaying((p) => !p);
                }}
                title="再生 / 停止 (Space)"
              >
                {playing ? "⏸ 停止" : "▶ 再生"}
              </button>
              <button type="button" className="sim-btn" onClick={() => stepBy(1)} disabled={stepIdx >= maxStep} title="1手進む (→)">
                進む&gt;
              </button>
              <button type="button" className="sim-btn" onClick={jumpNextTurn} disabled={stepIdx >= maxStep} title="次のターン (Shift+→)">
                ターン&gt;&gt;
              </button>
              <button
                type="button"
                className="sim-btn"
                onClick={() => {
                  setPlaying(false);
                  setStepIdx(maxStep);
                }}
                disabled={stepIdx >= maxStep}
                title="最後 (End)"
              >
                &gt;|
              </button>
              <select
                aria-label="再生速度"
                className="sim-speed"
                value={speedIdx}
                onChange={(e) => setSpeedIdx(Number(e.target.value))}
              >
                {SPEEDS.map((s, i) => (
                  <option key={s.label} value={i}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="sim-slider-wrap">
              <input
                type="range"
                min={0}
                max={maxStep}
                value={stepIdx}
                onChange={(e) => {
                  setPlaying(false);
                  setStepIdx(Number(e.target.value));
                }}
              />
              <span className="sim-step-counter small">
                {stepIdx} / {maxStep}
              </span>
            </div>
          </div>
        </>
      )}

      {cardModalId && <CardModal id={cardModalId} onClose={() => setCardModalId(null)} />}
    </div>
  );
}
