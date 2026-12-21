import { useState } from "react";
import { currentPower, isProtected, isSick } from "../../../src/sim/actions";
import { activeCard, cardOf, isHyper, isSealed, type Creature, type GameState, type ManaSlot, type PlayerId } from "../../../src/sim/state";
import { formatPrompt, PHASE_LABEL, shortAbilityTags, type ReplayStep, type StepDiff } from "../../../src/sim/timeline";
import { CivBar } from "./Card";

export type Perspective = "spectator" | PlayerId;

interface Props {
  step: ReplayStep;
  agents: [string, string];
  perspective: Perspective;
  onSelectCard: (cardId: string) => void;
}

const who = (p: PlayerId) => (p === 0 ? "A" : "B");

function diffClass(iid: number, diff: StepDiff): string {
  if (diff.attacker === iid) return "hl-attack";
  if (diff.target === iid || diff.blocker === iid) return "hl-target";
  if (diff.triggered.includes(iid)) return "hl-trigger";
  if (diff.paidMana.includes(iid)) return "hl-mana";
  if (diff.broken.includes(iid)) return "hl-break";
  if (diff.added.includes(iid) || diff.moved.includes(iid)) return "hl-added";
  if (diff.destroyed.includes(iid)) return "hl-destroyed";
  return "";
}

function BattleCard({
  state,
  creature,
  diff,
  onSelect,
  onInspectUnder,
}: {
  state: GameState;
  creature: Creature;
  diff: StepDiff;
  onSelect: (cardId: string) => void;
  onInspectUnder: (title: string, iids: number[]) => void;
}) {
  const card = activeCard(state, creature.iid);
  const hyper = isHyper(state, creature);
  const powerNow = currentPower(state, creature.iid, diff.attacker === creature.iid);
  const powerDelta = powerNow - card.power;
  const sick = isSick(state, creature);
  const jd = isProtected(state, creature);
  const cannotAttack = state.modifiers.some((m) => m.iid === creature.iid && m.kind === "cannotAttack");
  const cannotBlock = state.modifiers.some((m) => m.iid === creature.iid && m.kind === "cannotBlock");
  const grantedSa = state.modifiers.some((m) => m.iid === creature.iid && m.kind === "speedAttacker");
  const skipUntap = state.modifiers.some((m) => m.iid === creature.iid && m.kind === "skipUntap");
  const tags = shortAbilityTags(card);
  const hl = diffClass(creature.iid, diff);

  // A sealed creature is ignored by the game: no power, abilities or status, only the number of face-down seals
  if (isSealed(creature)) {
    const count = creature.seals!.length;
    return (
      <button
        type="button"
        className={`sim-card sim-card-battle is-sealed ${creature.tapped ? "is-tapped" : ""} ${hl}`}
        onClick={() => onSelect(card.id)}
        title={[
          `封印 ${count}枚：封印がすべて外れるまで無視される（攻撃・ブロック・能力なし）`,
          "同じ文明のコマンドが自分の場に出るたびに1枚外れる",
          "",
          card.name,
          ...(card.text ?? []),
        ].join("\n")}
      >
        <CivBar civs={card.civs} />
        <div className="sim-seal-band">封印 ×{count}</div>
        <div className="sim-card-name">{card.name}</div>
        <div className="sim-card-tags">
          <span className="sim-pill">無視されている</span>
          {creature.tapped && <span className="sim-pill pill-tap">タップ</span>}
        </div>
      </button>
    );
  }

  const under = creature.under ?? [];
  const underLabel = card.type === "creature" ? "進化元" : "下";
  const underNames = under.map((u) => cardOf(state, u).name);

  return (
    <div
      role="button"
      tabIndex={0}
      className={`sim-card sim-card-battle ${creature.tapped ? "is-tapped" : ""} ${hl}`}
      onClick={() => onSelect(card.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(card.id);
        }
      }}
      title={[card.name, ...(underNames.length > 0 ? [`${underLabel}: ${underNames.join(" / ")}`] : []), ...(card.text ?? [])].join("\n")}
    >
      <CivBar civs={card.civs} />
      <div className="sim-card-top">
        <span className="sim-cost">{card.cost}</span>
        <span className="sim-power">
          {powerNow.toLocaleString()}
          {powerDelta !== 0 && (
            <span className={powerDelta > 0 ? "sim-delta-pos" : "sim-delta-neg"}>
              {powerDelta > 0 ? `+${powerDelta}` : powerDelta}
            </span>
          )}
        </span>
      </div>
      <div className="sim-card-name">{card.name}</div>
      <div className="sim-card-tags">
        {creature.tapped && <span className="sim-pill pill-tap">タップ</span>}
        {sick && <span className="sim-pill pill-sick">酔い</span>}
        {jd && <span className="sim-pill pill-jd">JD</span>}
        {creature.exShield !== undefined && <span className="sim-pill pill-ex">EX盾</span>}
        {under.length > 0 && (
          <button
            type="button"
            className="sim-pill pill-ex sim-under-btn"
            title={`${underLabel}を確認: ${underNames.join(" / ")}`}
            onClick={(e) => {
              e.stopPropagation();
              onInspectUnder(`《${card.name}》の${underLabel}`, under);
            }}
          >
            {underLabel}({under.length}) ▸
          </button>
        )}
        {cannotAttack && <span className="sim-pill pill-mod">攻撃不可</span>}
        {cannotBlock && <span className="sim-pill pill-mod">ブロック不可</span>}
        {grantedSa && <span className="sim-pill pill-jd">SA付与</span>}
        {skipUntap && <span className="sim-pill pill-mod">フリーズ</span>}
        {hyper && <span className="sim-pill pill-st">ハイパー</span>}
        {tags.slice(0, 3).map((t) => (
          <span key={t} className="sim-pill">
            {t}
          </span>
        ))}
        {tags.length > 3 && <span className="sim-pill">+{tags.length - 3}</span>}
      </div>
    </div>
  );
}

function HandCard({
  state,
  iid,
  hidden,
  diff,
  onSelect,
}: {
  state: GameState;
  iid: number;
  hidden: boolean;
  diff: StepDiff;
  onSelect: (cardId: string) => void;
}) {
  const card = cardOf(state, iid);
  const hl = diffClass(iid, diff);
  if (hidden) {
    return <div className={`sim-card sim-card-hand sim-card-back ${hl}`}>裏向き</div>;
  }
  const tags = shortAbilityTags(card);
  return (
    <button
      type="button"
      className={`sim-card sim-card-hand ${hl}`}
      onClick={() => onSelect(card.id)}
      title={[card.name, ...(card.text ?? [])].join("\n")}
    >
      <CivBar civs={card.civs} />
      <div className="sim-card-top">
        <span className="sim-cost">{card.spellFace ? `${card.cost}/${card.spellFace.cost}` : card.cost}</span>
        <span className="sim-type">
          {card.type === "spell"
            ? "呪文"
            : card.type === "gCastle"
              ? "G城"
              : card.spellFace
                ? `ツ / ${card.power.toLocaleString()}`
                : card.power.toLocaleString()}
        </span>
      </div>
      <div className="sim-card-name">{card.name}</div>
      {tags.length > 0 && (
        <div className="sim-card-tags">
          {tags.slice(0, 2).map((t) => (
            <span key={t} className="sim-pill">
              {t}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

function ManaChip({
  state,
  slot,
  diff,
  onSelect,
}: {
  state: GameState;
  slot: ManaSlot;
  diff: StepDiff;
  onSelect: (cardId: string) => void;
}) {
  const card = cardOf(state, slot.iid);
  const hl = diffClass(slot.iid, diff);
  return (
    <button
      type="button"
      className={`sim-mana-chip ${slot.tapped ? "is-tapped" : ""} ${hl}`}
      onClick={() => onSelect(card.id)}
      title={`${card.name}（${card.civs.join("/") || "無色"}・コスト${card.cost}${slot.tapped ? "・タップ済" : ""}）`}
    >
      <CivBar civs={card.civs} />
      <span className="sim-mana-name">{card.name}</span>
    </button>
  );
}

function ShieldChip({
  state,
  iid,
  index,
  isExLife,
  reveal,
  diff,
  onSelect,
}: {
  state: GameState;
  iid: number;
  index: number;
  isExLife: boolean;
  reveal: boolean;
  diff: StepDiff;
  onSelect: (cardId: string) => void;
}) {
  const card = cardOf(state, iid);
  const hl = diffClass(iid, diff);
  if (!reveal) {
    return (
      <div className={`sim-shield ${isExLife ? "is-ex" : ""} ${hl}`}>
        <span className="sim-shield-idx">S{index + 1}</span>
        {isExLife && <span className="sim-pill pill-ex">EX</span>}
      </div>
    );
  }
  const hasTrigger =
    card.abilities.some((a) => a.kind === "shieldTrigger" || a.kind === "gStrike") ||
    (card.spellFace?.abilities.some((a) => a.kind === "shieldTrigger" || a.kind === "gStrike") ?? false);
  return (
    <button
      type="button"
      className={`sim-shield is-revealed ${isExLife ? "is-ex" : ""} ${hl}`}
      onClick={() => onSelect(card.id)}
      title={[`シールド #${index + 1}`, card.name, ...(card.text ?? [])].join("\n")}
    >
      <CivBar civs={card.civs} />
      <div className="sim-shield-head">
        <span className="sim-shield-idx">S{index + 1}</span>
        {isExLife && <span className="sim-pill pill-ex">EX</span>}
        {hasTrigger && <span className="sim-pill pill-st">トリガー</span>}
      </div>
      <div className="sim-shield-name">{card.name}</div>
    </button>
  );
}

function ZoneInspector({
  title,
  state,
  iids,
  onClose,
  onSelectCard,
}: {
  title: string;
  state: GameState;
  iids: number[];
  onClose: () => void;
  onSelectCard: (cardId: string) => void;
}) {
  return (
    <div className="sim-overlay" onClick={onClose}>
      <div className="sim-zone-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="sim-zone-dialog-head">
          <strong>
            {title}（{iids.length}枚）
          </strong>
          <button type="button" onClick={onClose}>
            閉じる
          </button>
        </div>
        {iids.length === 0 ? (
          <p className="muted small">カードはありません。</p>
        ) : (
          <ul className="sim-zone-list">
            {iids.map((iid, idx) => {
              const c = cardOf(state, iid);
              return (
                <li key={`${iid}-${idx}`}>
                  <button type="button" className="sim-zone-item" onClick={() => onSelectCard(c.id)}>
                    <span className="muted small">#{idx + 1}</span>
                    <span className="sim-cost">{c.cost}</span>
                    <span className="sim-zone-item-name">{c.name}</span>
                    <span className="muted small">
                      {c.civs.join("/") || "無色"} / {c.type === "spell" ? "呪文" : `P${c.power.toLocaleString()}`}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

export function SimBoard({ step, agents, perspective, onSelectCard }: Props) {
  const { state, diff } = step;
  const [inspect, setInspect] = useState<{ title: string; iids: number[] } | null>(null);

  const bottomPlayer: PlayerId = perspective === 1 ? 1 : 0;
  const topPlayer: PlayerId = bottomPlayer === 0 ? 1 : 0;

  const isHandRevealed = (p: PlayerId) => perspective === "spectator" || perspective === p;
  const isSecretRevealed = perspective === "spectator";

  const renderSide = (p: PlayerId, position: "top" | "bottom") => {
    const ps = state.players[p];
    const handReveal = isHandRevealed(p);
    const secretReveal = isSecretRevealed;
    const untappedMana = ps.mana.filter((m) => !m.tapped).length;
    const exShields = new Set(ps.battle.map((c) => c.exShield).filter((x): x is number => x !== undefined));
    const isActive = state.active === p;
    const isTargetPlayer = diff.target === "player" && state.active !== p;

    const header = (
      <div className={`sim-player-bar ${isActive ? "is-active" : ""} ${isTargetPlayer ? "hl-target" : ""}`}>
        <div className="sim-player-id">
          <strong>
            {who(p)}（{agents[p]}・{p === state.first ? "先攻" : "後攻"}）
          </strong>
          {isActive && state.phase !== "over" && <span className="sim-pill pill-turn">手番</span>}
          {state.decider === p && state.phase !== "over" && state.decider !== state.active && (
            <span className="sim-pill pill-decider">選択中</span>
          )}
        </div>
        <div className="sim-player-counts">
          <span>
            マナ {untappedMana}/{ps.mana.length}
          </span>
          <span>手札 {ps.hand.length}</span>
          <span>盾 {ps.shields.length}</span>
          <button
            type="button"
            className="sim-count-btn"
            onClick={() => setInspect({ title: `${who(p)} の山札（上から順）`, iids: ps.deck })}
            disabled={!secretReveal}
            title={secretReveal ? "山札の中身を見る" : "対戦モードでは非公開"}
          >
            山札 {ps.deck.length}
          </button>
          <button
            type="button"
            className={`sim-count-btn ${ps.graveyard.some((id) => diff.destroyed.includes(id)) ? "hl-destroyed" : ""}`}
            onClick={() => setInspect({ title: `${who(p)} の墓地`, iids: [...ps.graveyard].reverse() })}
          >
            墓地 {ps.graveyard.length}
          </button>
        </div>
      </div>
    );

    const handZone = (
      <div className="sim-zone">
        <div className="sim-zone-label">手札 ({ps.hand.length})</div>
        <div className="sim-zone-cards">
          {ps.hand.length === 0 ? (
            <span className="muted small">なし</span>
          ) : (
            ps.hand.map((iid) => <HandCard key={iid} state={state} iid={iid} hidden={!handReveal} diff={diff} onSelect={onSelectCard} />)
          )}
        </div>
      </div>
    );

    const manaZone = (
      <div className="sim-zone">
        <div className="sim-zone-label">
          マナ ({untappedMana}/{ps.mana.length})
        </div>
        <div className="sim-zone-mana">
          {ps.mana.length === 0 ? (
            <span className="muted small">なし</span>
          ) : (
            ps.mana.map((slot) => <ManaChip key={slot.iid} state={state} slot={slot} diff={diff} onSelect={onSelectCard} />)
          )}
        </div>
      </div>
    );

    const shieldZone = (
      <div className="sim-zone">
        <div className="sim-zone-label">シールド ({ps.shields.length})</div>
        <div className="sim-zone-shields">
          {ps.shields.length === 0 ? (
            <span className="muted small">0枚（ダイレクトアタック圏内）</span>
          ) : (
            ps.shields.map((iid, idx) => (
              <ShieldChip
                key={iid}
                state={state}
                iid={iid}
                index={idx}
                isExLife={exShields.has(iid)}
                reveal={secretReveal || ps.faceUpShields.includes(iid)}
                diff={diff}
                onSelect={onSelectCard}
              />
            ))
          )}
        </div>
      </div>
    );

    const battleZone = (
      <div className="sim-zone sim-zone-battle">
        <div className="sim-zone-label">バトルゾーン ({ps.battle.length})</div>
        <div className="sim-zone-cards">
          {ps.battle.length === 0 ? (
            <span className="muted small">クリーチャーなし</span>
          ) : (
            ps.battle.map((c) => (
              <BattleCard
                key={c.iid}
                state={state}
                creature={c}
                diff={diff}
                onSelect={onSelectCard}
                onInspectUnder={(title, iids) => setInspect({ title, iids })}
              />
            ))
          )}
        </div>
      </div>
    );

    return (
      <section className={`sim-side sim-side-${position}`}>
        {position === "top" ? (
          <>
            {header}
            {handZone}
            {manaZone}
            {shieldZone}
            {battleZone}
          </>
        ) : (
          <>
            {battleZone}
            {shieldZone}
            {manaZone}
            {handZone}
            {header}
          </>
        )}
      </section>
    );
  };

  const resolvingCards = [...state.players[0].resolving, ...state.players[1].resolving];
  const promptText = formatPrompt(state);

  return (
    <div className="sim-board">
      {renderSide(topPlayer, "top")}

      <div className="sim-center-bar">
        <div className="sim-center-main">
          <span className="sim-turn-badge">T{state.turn}</span>
          <span>
            手番: <strong>{who(state.active)}</strong>
          </span>
          <span className="sim-phase-badge">{PHASE_LABEL[state.phase]}</span>
          {state.phase !== "over" && (
            <span className="muted small">
              選択者: <strong>{who(state.decider)}</strong>
            </span>
          )}
          {state.pendingAttack && (
            <span className="sim-status-chip chip-attack">
              攻撃中: 《{cardOf(state, state.pendingAttack.attacker).name}》 →{" "}
              {state.pendingAttack.target === "player" ? "プレイヤー" : `《${cardOf(state, state.pendingAttack.target).name}》`}
            </span>
          )}
          {resolvingCards.map((iid) => (
            <button key={iid} type="button" className="sim-status-chip chip-spell" onClick={() => onSelectCard(cardOf(state, iid).id)}>
              解決中: 《{cardOf(state, iid).name}》
            </button>
          ))}
          {state.pendingTriggers.length > 0 && (
            <span className="sim-status-chip chip-trigger">S・トリガー待機: {state.pendingTriggers.length}件</span>
          )}
          {state.queue.length > 0 && (
            <span className="sim-status-chip chip-queue" title={state.queue.map((q) => cardOf(state, q.source).name).join(" / ")}>
              誘発待機キュー: {state.queue.length}件
            </span>
          )}
          {state.exec && (
            <span className="sim-status-chip chip-exec">
              実行中: 《{cardOf(state, state.exec.ability.source).name}》
            </span>
          )}
          {state.playerLocks.map((l, idx) => (
            <span key={idx} className="sim-status-chip chip-attack">
              {who(l.player)} 呪文ロック中
            </span>
          ))}
          {([0, 1] as PlayerId[]).map((p) => {
            const locks = state.players[p === 0 ? 1 : 0].battle.flatMap((c) =>
              activeCard(state, c.iid).abilities.filter((a) => a.kind === "lockOppSpells"),
            );
            if (locks.length === 0) return null;
            const hasAll = locks.some((a) => a.kind === "lockOppSpells" && a.maxCost === undefined);
            const maxC = Math.max(...locks.map((a) => (a.kind === "lockOppSpells" ? (a.maxCost ?? 99) : 0)));
            return (
              <span key={`cl-${p}`} className="sim-status-chip chip-attack">
                {who(p)} {hasAll ? "呪文不可" : `コスト${maxC}以下呪文不可`}
              </span>
            );
          })}
        </div>
        {promptText && <div className="sim-center-prompt">選択待ち: {promptText}</div>}
      </div>

      {renderSide(bottomPlayer, "bottom")}

      {inspect && (
        <ZoneInspector
          title={inspect.title}
          state={state}
          iids={inspect.iids}
          onClose={() => setInspect(null)}
          onSelectCard={(id) => {
            setInspect(null);
            onSelectCard(id);
          }}
        />
      )}
    </div>
  );
}
