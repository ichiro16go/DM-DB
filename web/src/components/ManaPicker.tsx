import { useState } from "react";
import { validPayment, type ManaChoice } from "../../../src/sim/actions";
import { cardOf, type GameState } from "../../../src/sim/state";
import { CivBar } from "./Card";

interface Props {
  state: GameState;
  label: string;
  choice: ManaChoice;
  onConfirm: (mana: number[]) => void;
  onCancel: () => void;
}

/** Choose which mana cards to tap for a play. Starts from the payment the engine suggests. */
export function ManaPicker({ state, label, choice, onConfirm, onCancel }: Props) {
  const { payment, candidates, suggested } = choice;
  const [selected, setSelected] = useState<number[]>(suggested);
  const left = payment.cost - selected.length;
  const valid = validPayment(state, state.players[state.active].mana, payment, selected);
  const civs = [...new Set(payment.civs)].join("・");

  const toggle = (iid: number) =>
    setSelected((cur) => (cur.includes(iid) ? cur.filter((x) => x !== iid) : [...cur, iid]));

  return (
    <div className="play-mana-pick">
      <div>
        <strong>タップするマナを選択</strong>：{label}
      </div>
      <div className="muted small">
        {payment.cost}枚{civs && `（必要な文明: ${civs}）`}。選び直すときは、選択中のカードを押して外してください。
      </div>
      <div className="play-mana-cards">
        {candidates.map((iid) => {
          const card = cardOf(state, iid);
          const on = selected.includes(iid);
          return (
            <button
              key={iid}
              type="button"
              className={`sim-mana-chip ${on ? "is-picked" : ""}`}
              aria-pressed={on}
              disabled={!on && left <= 0}
              onClick={() => toggle(iid)}
              title={`${card.name}（${card.civs.join("/") || "無色"}）`}
            >
              <CivBar civs={card.civs} />
              <span className="sim-mana-name">{card.name}</span>
              <span className="muted small">{card.civs.join("/") || "無色"}</span>
            </button>
          );
        })}
      </div>
      <div className="play-mana-foot">
        <button type="button" className="sim-btn sim-btn-primary" disabled={!valid} onClick={() => onConfirm(selected)}>
          タップして使用（{selected.length}/{payment.cost}）
        </button>
        <button type="button" className="sim-btn" onClick={onCancel}>
          やめる
        </button>
        {!valid && <span className="small error">{left > 0 ? `あと${left}枚選んでください` : "必要な文明が足りません"}</span>}
      </div>
    </div>
  );
}
