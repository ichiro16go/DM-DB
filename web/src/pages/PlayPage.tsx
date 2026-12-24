import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../api";
import { CardModal } from "../components/Card";
import { ManaPicker } from "../components/ManaPicker";
import { SimBoard } from "../components/SimBoard";
import { isEvolutionCreature, legalActions, manaChoice, type Action, type ManaChoice } from "../../../src/sim/actions";
import type { ActionScore, Agent } from "../../../src/sim/agents/agent";
import { greedyAgent } from "../../../src/sim/agents/greedy";
import { analyzePosition, ismctsAgent, type AnalyzedMove } from "../../../src/sim/agents/ismcts";
import { DEFAULT_CONFIG } from "../../../src/sim/config";
import { determinizeState, Game } from "../../../src/sim/engine";
import { createEventFormatter, END_REASON_LABEL } from "../../../src/sim/log";
import { resolveDeckPlan, type DeckPlan } from "../../../src/sim/plan";
import { Rng } from "../../../src/sim/rng";
import type { GameRecord } from "../../../src/sim/runner";
import { activeCard, cloneState, type GameState, type PlayerId } from "../../../src/sim/state";
import { describeCurrentResolution, formatAction, PHASE_LABEL, type ReplayStep } from "../../../src/sim/timeline";
import { observe } from "../../../src/sim/view";
import type { SimDeckOption, SimDeckSkipped } from "../../../src/server/sim-api";

type AiPreset = "greedy" | "ismcts:150" | "ismcts:400" | "ismcts:800";

const AI_PRESETS: { value: AiPreset; label: string }[] = [
  { value: "greedy", label: "定石 (greedy)" },
  { value: "ismcts:150", label: "探索・標準 (ismcts:150)" },
  { value: "ismcts:400", label: "探索・強め (ismcts:400)" },
  { value: "ismcts:800", label: "探索・本気 (ismcts:800)" },
];

function makeAi(preset: AiPreset, plan?: DeckPlan): Agent {
  if (preset === "greedy") return greedyAgent(plan ? { plan } : {});
  const budget = Number(preset.split(":")[1] ?? 120);
  return ismctsAgent({ budget, plan });
}

function activeLocksFor(s: GameState, p: PlayerId): string[] {
  const out: string[] = [];
  if (s.playerLocks.some((l) => l.player === p && l.kind === "cannotCastSpells")) {
    out.push("呪文を唱えられません（呪文ロック効果中）");
  }
  for (const l of s.playerLocks) {
    if (l.player === p && l.kind === "cannotPlayCost" && l.cost !== undefined) {
      const msg = `コスト${l.cost}のカードを実行できません（ファイナル革命ロック中）`;
      if (!out.includes(msg)) out.push(msg);
    }
  }
  const opp = s.players[p === 0 ? 1 : 0];
  for (const c of opp.battle) {
    const card = activeCard(s, c.iid);
    for (const a of card.abilities) {
      if (a.kind === "lockOppSpells") {
        const msg =
          a.maxCost !== undefined
            ? `コスト${a.maxCost}以下の呪文を唱えられません（《${card.name}》）`
            : `呪文を唱えられません（《${card.name}》）`;
        if (!out.includes(msg)) out.push(msg);
      }
      if (a.kind === "oppLimit" && (!a.requiresEvo || isEvolutionCreature(c))) {
        const used = a.what === "spell" ? s.spellsCastThisTurn[p] : s.creaturesEnteredThisTurn[p];
        if (used >= a.max) {
          const msg =
            a.what === "spell"
              ? `このターンこれ以上呪文を唱えられません（《${card.name}》）`
              : `このターンこれ以上クリーチャーを出せません（《${card.name}》）`;
          if (!out.includes(msg)) out.push(msg);
        }
      }
    }
  }
  return out;
}

const PASS_TYPES = new Set<Action["type"]>([
  "skipCharge",
  "endMain",
  "endAttack",
  "noRevChange",
  "doneDdd",
  "doneCounter",
  "noBlock",
  "noRedirectBattle",
  "noSave",
  "noSBack",
  "noLeaveSave",
  "noEvoBase",
  "noFieldUnder",
  "doneTriggers",
  "donePicking",
  "no",
]);

export function PlayPage() {
  const navigate = useNavigate();
  const [decks, setDecks] = useState<SimDeckOption[]>([]);
  const [skippedDecks, setSkippedDecks] = useState<SimDeckSkipped[]>([]);
  const [myDeckId, setMyDeckId] = useState("");
  const [aiDeckId, setAiDeckId] = useState("");
  const [aiPreset, setAiPreset] = useState<AiPreset>("ismcts:400");
  const [useDeckPlan, setUseDeckPlan] = useState(true);
  const [firstPref, setFirstPref] = useState<"random" | "0" | "1">("random");
  const [loadingDecks, setLoadingDecks] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAddDeck, setShowAddDeck] = useState(false);
  const [newDeckName, setNewDeckName] = useState("");
  const [newDeckText, setNewDeckText] = useState("");
  const [savingDeck, setSavingDeck] = useState(false);
  const [addDeckMsg, setAddDeckMsg] = useState<string | null>(null);

  const gameRef = useRef<Game | null>(null);
  const aiAgentRef = useRef<Agent>(makeAi("ismcts:400"));
  const aiRngRef = useRef<Rng>(new Rng(1));
  const formatterRef = useRef(createEventFormatter());
  const seenEventsRef = useRef(0);
  const actionsLogRef = useRef<{ player: PlayerId; action: Action; scores?: ActionScore[] }[]>([]);
  const seedRef = useRef(1);
  const decksPairRef = useRef<[SimDeckOption, SimDeckOption] | null>(null);

  const [step, setStep] = useState<ReplayStep | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [aiThinking, setAiThinking] = useState(false);
  const [aiFailed, setAiFailed] = useState(false);
  const [hint, setHint] = useState<AnalyzedMove[] | null>(null);
  const [hinting, setHinting] = useState(false);
  /** a play waiting for the player to choose which mana to tap */
  const [manaPick, setManaPick] = useState<{ action: Action; label: string; choice: ManaChoice } | null>(null);
  const [cardModalId, setCardModalId] = useState<string | null>(null);

  const loadDecks = useCallback((selectNewId?: string) => {
    setLoadingDecks(true);
    api
      .simDecks()
      .then((res) => {
        setDecks(res.decks);
        setSkippedDecks(res.skipped ?? []);
        if (selectNewId && res.decks.some((d) => d.id === selectNewId)) {
          setMyDeckId(selectNewId);
        } else {
          setMyDeckId((cur) => (cur && res.decks.some((d) => d.id === cur) ? cur : (res.decks[0]?.id ?? "")));
          setAiDeckId((cur) => (cur && res.decks.some((d) => d.id === cur) ? cur : (res.decks[1]?.id ?? res.decks[0]?.id ?? "")));
        }
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoadingDecks(false));
  }, []);

  useEffect(() => {
    loadDecks();
  }, [loadDecks]);

  const createQuickDeck = async () => {
    const name = newDeckName.trim();
    if (!name || !newDeckText.trim()) return;
    setSavingDeck(true);
    setAddDeckMsg(null);
    try {
      const { cards } = await api.parse(newDeckText);
      const created = await api.createDeck({ name, format: "original", kind: "user", status: "complete", cards });
      setNewDeckName("");
      setNewDeckText("");
      setShowAddDeck(false);
      loadDecks(created.deck.id);
    } catch (e) {
      setAddDeckMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingDeck(false);
    }
  };

  const syncView = useCallback((lastAction?: { player: PlayerId; action: Action }) => {
    const g = gameRef.current;
    if (!g) return;
    const newEvents = g.events.slice(seenEventsRef.current);
    seenEventsRef.current = g.events.length;
    const lines: string[] = [];
    for (const e of newEvents) {
      // Mask hidden opponent/secret information in live human-vs-AI log (full cards remain visible in /sim replay)
      if (e.t === "draw" && e.player === 1) {
        lines.push("ドロー（相手 1枚）");
        continue;
      }
      if (e.t === "move" && e.to === "shield") {
        lines.push("カードを1枚シールドへ（裏向き）");
        continue;
      }
      for (const l of formatterRef.current(g.state, e)) {
        const t = l.trim();
        if (t) lines.push(t);
      }
    }
    if (lines.length > 0) setLogLines((prev) => [...prev, ...lines]);

    const diff = {
      added: [] as number[],
      paidMana: [] as number[],
      attacker: null as number | null,
      target: null as "player" | number | null,
      blocker: null as number | null,
      destroyed: [] as number[],
      broken: [] as number[],
      triggered: [] as number[],
      moved: [] as number[],
    };
    for (const e of newEvents) {
      if (e.t === "draw" || e.t === "charge") diff.added.push(e.iid);
      else if (e.t === "summon" || e.t === "cast" || e.t === "playCastle") {
        diff.added.push(e.iid);
        diff.paidMana.push(...e.mana);
      } else if (e.t === "revChange") {
        diff.added.push(e.to);
      } else if (e.t === "attack") {
        diff.attacker = e.attacker;
        diff.target = e.target;
      } else if (e.t === "block") diff.blocker = e.blocker;
      else if (e.t === "battle") diff.destroyed.push(...e.destroyed, ...e.slain);
      else if (e.t === "break") diff.broken.push(e.iid);
      else if (e.t === "trigger") diff.triggered.push(e.iid);
      else if (e.t === "move") {
        if (e.reason === "destroy") diff.destroyed.push(e.iid);
        else diff.moved.push(e.iid);
      }
    }

    setStep({
      index: actionsLogRef.current.length,
      turn: g.state.turn,
      active: g.state.active,
      state: cloneState(g.state),
      decision: lastAction
        ? { player: lastAction.player, phase: g.state.phase, action: lastAction.action, label: "", legal: [] }
        : null,
      events: newEvents,
      lines,
      major: true,
      diff,
    });
  }, []);

  const startGame = () => {
    const myD = decks.find((d) => d.id === myDeckId);
    const aiD = decks.find((d) => d.id === aiDeckId);
    if (!myD || !aiD) return;
    const seed = Math.floor(Math.random() * 1_000_000) + 1;
    const first: PlayerId | undefined = firstPref === "random" ? undefined : (Number(firstPref) as PlayerId);
    const g = new Game({ decks: [myD.cards, aiD.cards], seed, first });
    const aiPlan = useDeckPlan ? resolveDeckPlan(aiD.archetype ?? aiD.name, aiD.cards.map((c) => c.name)) : undefined;
    gameRef.current = g;
    aiAgentRef.current = makeAi(aiPreset, aiPlan);
    aiRngRef.current = new Rng(seed).fork(2);
    formatterRef.current = createEventFormatter();
    seenEventsRef.current = 0;
    actionsLogRef.current = [];
    seedRef.current = seed;
    decksPairRef.current = [myD, aiD];
    setLogLines([]);
    setHint(null);
    setManaPick(null);
    setError(null);
    setAiFailed(false);
    syncView();
  };

  const applyHumanAction = (action: Action) => {
    const g = gameRef.current;
    if (!g || g.over || g.state.decider !== 0) return;
    setHint(null);
    setManaPick(null);
    g.step(action);
    actionsLogRef.current.push({ player: 0, action });
    syncView({ player: 0, action });
  };

  /** Ask which mana to tap first, unless there is nothing to choose. */
  const chooseHumanAction = (action: Action, label: string) => {
    const g = gameRef.current;
    if (!g || g.over || g.state.decider !== 0) return;
    const choice = manaChoice(g.state, action);
    if (choice) setManaPick({ action, label, choice });
    else applyHumanAction(action);
  };

  // Run AI move whenever decider === 1
  useEffect(() => {
    const g = gameRef.current;
    if (!step || !g || g.over || g.state.decider !== 1) return;
    setAiThinking(true);
    const timer = window.setTimeout(() => {
      try {
        const legal = legalActions(g.state);
        if (legal.length === 0) throw new Error(`選べる行動がありません（${g.state.phase}）`);
        let scores: ActionScore[] | undefined;
        let action: Action;
        try {
          action = aiAgentRef.current.choose(observe(g.state, 1), legal, aiRngRef.current, {
            determinize: (r) => determinizeState(g.state, 1, r),
            recordScores: (s) => {
              scores = s;
            },
          });
        } catch (e) {
          // The search works on copies, so the real game is intact: play this move with the simple policy instead
          console.error("AI search failed; falling back to greedy", { seed: seedRef.current, move: actionsLogRef.current.length }, e);
          action = greedyAgent().choose(observe(g.state, 1), legal, aiRngRef.current);
        }
        g.step(action);
        actionsLogRef.current.push(scores ? { player: 1, action, scores } : { player: 1, action });
        syncView({ player: 1, action });
      } catch (e) {
        console.error("AI move failed", { seed: seedRef.current, move: actionsLogRef.current.length }, e);
        setAiFailed(true);
        setError(
          `AIの手番でエラーが起きたため対戦を続けられません（seed=${seedRef.current}・${actionsLogRef.current.length}手目）: ${e instanceof Error ? e.message : String(e)}`,
        );
      } finally {
        setAiThinking(false);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [step, syncView]);

  const humanLegal = useMemo(() => {
    const g = gameRef.current;
    if (!step || !g || g.over || g.state.decider !== 0) return [];
    return legalActions(g.state).map((a) => ({ action: a, label: formatAction(g.state, a, { hideHiddenFor: 0 }) }));
  }, [step]);

  const requestHint = () => {
    const g = gameRef.current;
    if (!g || g.over || g.state.decider !== 0) return;
    setHinting(true);
    window.setTimeout(() => {
      try {
        const myD = decksPairRef.current?.[0];
        const myPlan =
          useDeckPlan && myD ? resolveDeckPlan(myD.archetype ?? myD.name, myD.cards.map((c) => c.name)) : undefined;
        setHint(analyzePosition(g.state, { budget: 300, seed: seedRef.current + actionsLogRef.current.length, plan: myPlan }));
      } finally {
        setHinting(false);
      }
    }, 10);
  };

  const openInViewer = () => {
    const g = gameRef.current;
    const pair = decksPairRef.current;
    if (!g || !pair) return;
    const rec: GameRecord = {
      version: 1,
      config: { ...DEFAULT_CONFIG },
      seed: seedRef.current,
      decks: [pair[0].cards, pair[1].cards],
      agents: ["あなた", aiAgentRef.current.name],
      first: g.state.first,
      winner: g.state.winner,
      reason: g.state.endReason ?? "turnLimit",
      turns: g.state.turn,
      actions: actionsLogRef.current,
      events: g.events,
    };
    navigate("/sim", { state: { record: rec, label: `人間 vs ${aiAgentRef.current.name} (seed=${seedRef.current})` } });
  };

  return (
    <div className="play-page">
      <div className="sim-toolbar">
        <div className="sim-toolbar-group">
          <label className="sim-field">
            <span className="muted small">自分のデッキ</span>
            <select value={myDeckId} onChange={(e) => setMyDeckId(e.target.value)} disabled={loadingDecks || decks.length === 0}>
              {decks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label className="sim-field">
            <span className="muted small">AIのデッキ</span>
            <select value={aiDeckId} onChange={(e) => setAiDeckId(e.target.value)} disabled={loadingDecks || decks.length === 0}>
              {decks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label className="sim-field">
            <span className="muted small">AIの強さ</span>
            <select value={aiPreset} onChange={(e) => setAiPreset(e.target.value as AiPreset)}>
              {AI_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className="sim-field">
            <span className="muted small">大局観プラン</span>
            <select value={useDeckPlan ? "on" : "off"} onChange={(e) => setUseDeckPlan(e.target.value === "on")}>
              <option value="on">あり（対応デッキ自動適用）</option>
              <option value="off">なし（汎用探索のみ）</option>
            </select>
          </label>
          <label className="sim-field">
            <span className="muted small">先攻</span>
            <select value={firstPref} onChange={(e) => setFirstPref(e.target.value as "random" | "0" | "1")}>
              <option value="random">ランダム</option>
              <option value="0">自分（先攻）</option>
              <option value="1">AI（先攻）</option>
            </select>
          </label>
          <button type="button" className="sim-btn sim-btn-primary" onClick={startGame} disabled={decks.length === 0}>
            {step ? "新しく対戦する" : "対戦開始"}
          </button>
        </div>

        <div className="sim-toolbar-group">
          <button type="button" className="sim-btn" onClick={() => setShowAddDeck((v) => !v)}>
            ＋ デッキ追加
          </button>
          <button type="button" className="sim-btn" onClick={() => loadDecks()} disabled={loadingDecks}>
            再読込
          </button>
          {step && (
            <button type="button" className="sim-btn" onClick={openInViewer}>
              棋譜ビューアで振り返る
            </button>
          )}
        </div>
      </div>

      {showAddDeck && (
        <div className="sim-panel">
          <div className="sim-panel-head">
            <strong>マイデッキを追加</strong>
            <div className="sim-toolbar-group">
              <Link to="/decks/new" className="sim-btn">
                カード検索から作る（デッキ編集画面）
              </Link>
              <button type="button" className="sim-btn" onClick={() => setShowAddDeck(false)}>
                閉じる
              </button>
            </div>
          </div>
          <p className="muted small" style={{ margin: 0 }}>
            テキストリスト（1行に「枚数 カード名」、計40枚）を貼り付けてそのままマイデッキに保存できます。
          </p>
          <input
            type="text"
            placeholder="デッキ名（例: リースバイク調整案）"
            value={newDeckName}
            maxLength={80}
            onChange={(e) => setNewDeckName(e.target.value)}
            style={{ padding: "6px 8px", border: "1px solid var(--line)", borderRadius: 6 }}
          />
          <textarea
            rows={8}
            placeholder={"4 轟く邪道 レッドゾーン\n4 轟腕のR ダグラジャパニカン\n..."}
            value={newDeckText}
            onChange={(e) => setNewDeckText(e.target.value)}
            spellCheck={false}
            style={{ padding: "6px 8px", border: "1px solid var(--line)", borderRadius: 6, fontFamily: "monospace", fontSize: 12 }}
          />
          {addDeckMsg && <div className="error small">{addDeckMsg}</div>}
          <div className="sim-toolbar-group">
            <button
              type="button"
              className="sim-btn sim-btn-primary"
              onClick={() => void createQuickDeck()}
              disabled={savingDeck || !newDeckName.trim() || !newDeckText.trim()}
            >
              {savingDeck ? "保存中…" : "マイデッキに保存して反映"}
            </button>
          </div>
        </div>
      )}

      {skippedDecks.length > 0 && (
        <details className="sim-panel">
          <summary className="small muted" style={{ cursor: "pointer" }}>
            対戦に未対応／40枚未満の保存デッキ（{skippedDecks.length}件）
          </summary>
          <ul className="sim-legal-list" style={{ marginTop: 6 }}>
            {skippedDecks.map((d) => (
              <li key={d.id}>
                <Link to={`/decks/${d.id}`}>
                  <strong>{d.name}</strong>
                </Link>
                <span className="muted small">：{d.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {error && <div className="error">{error}</div>}
      {!loadingDecks && decks.length === 0 && (
        <div className="sim-empty">
          シミュレータ対応済みの保存デッキが見つかりません。デッキ編集画面で40枚デッキを保存してください。
        </div>
      )}

      {!step && decks.length > 0 && (
        <div className="sim-empty">
          <p>デッキと AI の強さを選んで「対戦開始」を押してください。ブラウザ上でそのまま対戦でき、終了後に棋譜ビューアで勝率推移やAIの読み筋を振り返れます。</p>
        </div>
      )}

      {step && (
        <div className="sim-workspace">
          <div className="sim-board-col">
            <SimBoard step={step} agents={["あなた", aiAgentRef.current.name]} perspective={0} onSelectCard={setCardModalId} />

            <div className="play-action-bar">
              {step.state.phase === "over" ? (
                <div className="play-result-banner">
                  <strong>
                    {step.state.winner === 0
                      ? "あなたの勝ち！"
                      : step.state.winner === 1
                        ? `AI（${aiAgentRef.current.name}）の勝ち`
                        : "引き分け"}
                    （{END_REASON_LABEL[step.state.endReason ?? "directAttack"]}・{step.state.turn}ターン）
                  </strong>
                  <div className="sim-toolbar-group">
                    <button type="button" className="sim-btn sim-btn-primary" onClick={openInViewer}>
                      棋譜ビューアで振り返る（勝率グラフ・AI思考）
                    </button>
                    <button type="button" className="sim-btn" onClick={startGame}>
                      もう1戦する
                    </button>
                  </div>
                </div>
              ) : aiFailed ? (
                <div className="play-thinking">エラーで停止しました。「新しく対戦する」からやり直してください。</div>
              ) : aiThinking || step.state.decider === 1 ? (
                <div className="play-thinking">AI（{aiAgentRef.current.name}）が思考中…</div>
              ) : (
                <>
                  <div className="play-action-head">
                    <strong>
                      あなたの選択（{PHASE_LABEL[step.state.phase]}）
                    </strong>
                    <button type="button" className="sim-btn" onClick={requestHint} disabled={hinting}>
                      {hinting ? "計算中…" : "AIヒントを見る"}
                    </button>
                  </div>
                  {(() => {
                    const res = describeCurrentResolution(step.state);
                    if (!res) return null;
                    return (
                      <div className="play-resolve-banner">
                        <div className="play-resolve-title">
                          <strong>{res.title}</strong>
                          {res.queueCount ? <span className="muted small">（他に待機中の能力 {res.queueCount} 件）</span> : null}
                        </div>
                        <div className="play-resolve-detail">{res.detail}</div>
                        {res.cardText && res.cardText.length > 0 && (
                          <div className="play-resolve-text">
                            {res.cardText.map((line, i) => (
                              <div key={i}>{line}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {activeLocksFor(step.state, 0).length > 0 && (
                    <div className="small error" style={{ marginBottom: 4 }}>
                      {activeLocksFor(step.state, 0).map((msg, i) => (
                        <div key={i}>制限中: {msg}</div>
                      ))}
                    </div>
                  )}
                  {manaPick ? (
                    <ManaPicker
                      state={step.state}
                      label={manaPick.label}
                      choice={manaPick.choice}
                      onConfirm={(mana) => applyHumanAction({ ...manaPick.action, mana } as Action)}
                      onCancel={() => setManaPick(null)}
                    />
                  ) : (
                    <div className="play-action-buttons">
                      {humanLegal.map((item, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className={`play-move-btn ${PASS_TYPES.has(item.action.type) ? "is-pass" : ""}`}
                          onClick={() => chooseHumanAction(item.action, item.label)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {hint && (
                    <div className="play-hint-box">
                      <div className="small muted">AI（ISMCTS 300回）のおすすめ：</div>
                      <ul className="sim-pv-list">
                        {hint.slice(0, 3).map((m, i) => (
                          <li key={i}>
                            <div className="sim-pv-head">
                              <span className="sim-choice-label">
                                {i === 0 ? "★ " : ""}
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
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <aside className="sim-side-col">
            <section className="sim-panel play-log-panel">
              <div className="sim-panel-head">
                <strong>対戦ログ</strong>
                <span className="muted small">{actionsLogRef.current.length}手</span>
              </div>
              <ol className="play-log-list">
                {logLines.map((line, i) => (
                  <li key={i} className={/^T\d+/.test(line) ? "play-log-turn" : ""}>
                    {line}
                  </li>
                ))}
              </ol>
            </section>
          </aside>
        </div>
      )}

      {cardModalId && <CardModal id={cardModalId} onClose={() => setCardModalId(null)} />}
    </div>
  );
}
