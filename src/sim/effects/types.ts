/**
 * Effect DSL: what spells and triggered abilities do, as small composable steps.
 * See docs/sim-phase3-design.md. Selected objects are kept in named variables (`as`) that later
 * steps refer to; "self" always means the source creature.
 */
import type { Civ } from "../cards.js";

export type Trigger =
  | "enter"
  | "ownEnter"
  | "oppEnter"
  | "ownSpellCast"
  | "toGraveyard"
  | "toHyperspatial"
  | "ownGraveLeft"
  | "attack"
  /** 自分の他の<文明>のクリーチャーが攻撃する時 (悪名き侵略 レッドアウト) */
  | "ownOtherAttack"
  | "attackEnd"
  /** このクリーチャーに含まれるカードが N 枚になった時 (conditionCount) */
  | "stackReached"
  | "block"
  | "destroyed"
  | "shieldAdded"
  | "exLifeLeft"
  | "oppGraveAdded"
  | "turnStart"
  | "turnEnd"
  | "oppTurnStart"
  | "oppTurnEnd"
  /** 相手のクリーチャーが攻撃する時 (蒼斬丸) */
  | "oppAttack"
  /** 相手がカードを実行した時 (召喚・詠唱・G城/タマシード等の使用。ミラクルステラ) */
  | "oppCardPlayed"
  /** このクリーチャーが「革命チェンジ」によって出た時 (ファイナル革命) */
  | "revChangeEnter"
  /** 自分の<種族>が離れた時 (triggerRace。邪幽 ジャヴェール) */
  | "ownLeave";

/** Condition evaluated when a triggered ability would trigger. */
export type Condition =
  | "oppNoTappedCreatures"
  | "moreShieldsThanOpp"
  | "noAttackThisTurn"
  | "oniEnd"
  | "hasOtherRace"
  | "fieldUnderAtLeast4"
  | "manaCivCount"
  | "ownShieldsBrokenLessThan2"
  | "selfTappedAndNotExtraTurn"
  /** このクリーチャーがアンタップしていれば (グレイト“Ｓ-駆”) */
  | "selfUntapped"
  /** シビルカウント: 自分の<文明>のクリーチャーまたはタマシードが合計N以上 */
  | "civElementCount";

/** A sequence of steps, or "choose N of these modes" (modes may repeat when `repeat`). */
export type Effect = Step[] | { chooseModes: number; repeat?: boolean; modes: Step[][] };

export type Zone = "battle" | "hand" | "mana" | "graveyard" | "handOrGrave" | "handOrMana" | "shield" | "deck";

export interface Selector {
  zone: Zone;
  owner: "self" | "opponent" | "any";
  filter?: {
    type?: "creature" | "spell";
    /** any of these card types (「クリーチャーまたはタマシード」, 「デモニオ」 = creature or tamaseed) */
    types?: ("creature" | "tamaseed")[];
    /** only evolution creatures (「進化クリーチャー」) */
    evolution?: boolean;
    /** only evolution creatures or tamaseeds (終来王鬼 ジャオウガ) */
    evolutionOrTamaseed?: boolean;
    /** cost <= the cost of a previously selected card (「こうして表向きにしたカード以下のコスト」) */
    maxCostOfRef?: Ref;
    /** cost <= the number of cards in its owner's mana zone */
    costAtMostOwnMana?: boolean;
    maxPower?: number;
    minPower?: number;
    maxCost?: number;
    minCost?: number;
    tapped?: boolean;
    civs?: Civ[]; // any of these
    race?: string; // substring match on card.races (e.g. "ジャイアント")
    notSelf?: boolean;
    /** Match the cost of a previously selected card variable (「その捨てたカードと同じコストの…」). */
    sameCostAs?: Ref;
    /** Only cards whose cost is strictly greater than their owner's mana count. */
    costOverOwnerMana?: boolean;
    /** Only cards whose cost is strictly less than their owner's mana count. */
    costUnderOwnerMana?: boolean;
    /** Keep only battle-zone creatures tied for the lowest current power among matches. */
    lowestPower?: boolean;
    /** Only battle-zone creatures that entered the battle zone this turn. */
    enteredThisTurn?: boolean;
  };
}

/** Variable holding selected cards, or the source creature. */
export type Ref = string;

export type Step = (
  | {
      op: "select";
      as: Ref;
      from: Selector;
      count: number | "all";
      /** who chooses (relative to the ability's controller) */
      chooser?: "self" | "opponent";
      /** may choose fewer (「N体まで」「選んでもよい」) */
      upTo?: boolean;
      /** chosen at random (「見ないで選び」) */
      random?: boolean;
      /** chooser may see the candidate cards even in normally hidden zones (「相手の手札を見て」) */
      reveal?: boolean;
      /** pick `count` per card in this variable (「こうして捨てたカード1枚につき、…を1体選び」) */
      countOf?: Ref;
      /** the picked cards' costs may total at most this (「コストの合計が6以下になるように」) */
      totalCostMax?: number;
      /** end the effect when nothing could be selected (「…を1枚マナゾーンに置く。そうしたら、…」) */
      abortIfEmpty?: boolean;
    }
  | {
      op: "lookTop";
      as: Ref;
      n: number;
      filter?: Selector["filter"];
      count: number;
      upTo?: boolean;
      to: "battle" | "hand";
      rest: "deckBottom" | "graveyard" | "mana";
      /** Mill all `n` cards to graveyard first, then put selected card(s) from them into `to` (e.g. 百鬼の邪王門). */
      millFirst?: boolean;
    }
  | { op: "mekraid"; as: Ref; race: string; maxCost: number }
  | { op: "toBattle"; target: Ref; tapped?: boolean; asSummon?: boolean }
  | { op: "toMana"; target: Ref; tapped?: boolean }
  | { op: "destroy" | "toHand" | "tap" | "untap" | "toGraveyard" | "toDeckBottom" | "toShield"; target: Ref }
  | { op: "castFree"; target: Ref; toDeckBottom?: boolean }
  | { op: "castIfSpell"; target: Ref }
  | { op: "shuffleGraveToDeck"; player: "self" | "opponent" | "choose" }
  | { op: "extraTurn" }
  | { op: "skipTurn" }
  | { op: "seal"; target: Ref; n: number }
  | { op: "destroyTop"; target: Ref }
  | { op: "oppSacrificeOrBreak"; target: Ref; shields: number }
  | { op: "untargetableByOppSpell"; target: Ref; until: Until }
  | { op: "destroyAtEndOfTurn"; target: Ref }
  | { op: "copyCipIfRace"; target: Ref; races: string[] }
  | { op: "gBreaker"; target: Ref; until: Until }
  | { op: "ignoreAbilities"; target: Ref; until: Until }
  | { op: "ifCiv"; ref: Ref; civs: Civ[] }
  /** end the effect unless a card in `ref` matches (「こうしてパワー6000以上のクリーチャーを捨てたら」) */
  | { op: "ifRef"; ref: Ref; filter: NonNullable<Selector["filter"]> }
  /** 禁断スター進化: reveal from the top until a non-evolution card of the race, put it under the source; the rest are shuffled back */
  | { op: "revealUntilUnder"; race: string }
  /** put the top card of the deck under the source (モモキングダムX) */
  | { op: "deckTopUnder" }
  | { op: "shuffleDeck" }
  /** 次の相手のターン中、相手はクリーチャーを max 体までしか出せない (キャンベロ) */
  | { op: "limitOppCreatures"; max: number }
  | { op: "cannotLose"; until: Until }
  | { op: "draw" | "shieldFromDeck"; n: number }
  | { op: "manaFromDeck"; n: number; tapped?: boolean }
  | { op: "drawEqualHand" }
  | { op: "manaEqualMana" }
  | { op: "castSelfSpell"; reason?: "smash" }
  | { op: "mill"; n: number; player?: "self" | "opponent" }
  | {
      op: "discard";
      player: "self" | "opponent";
      n: number;
      random: boolean;
      /** 「それができなければ、このクリーチャーを破壊する」 (クミタテ・チュリス) */
      orDestroySelf?: boolean;
    }
  | { op: "battle"; target: Ref; fighter?: Ref }
  | { op: "power"; target: Ref; plus: number; until: Until }
  | { op: "speedAttacker"; target: Ref; until: Until }
  | { op: "cannotAttack"; target: Ref; until: Until; alsoBlock?: boolean }
  | { op: "skipUntap"; target: Ref; until: Until }
  | { op: "lockSpells"; player: "opponent" | "self"; until: Until }
  | { op: "lockAttackBlock"; player: "opponent" | "self"; max: number; until: Until }
  | { op: "costDiscount"; amount: number; civs?: Civ[]; until: Until; once: true }
  /** 攻撃を中止する (蒼斬丸) */
  | { op: "cancelAttack" }
  /** 「このターン、相手のクリーチャーは攻撃できない」 (player-level: creatures that enter later are included) */
  | { op: "lockAttack"; player: "opponent" | "self"; until: Until }
  /** 「相手のカードの効果によって、自分のクリーチャーは離れない」 */
  | { op: "protectCreatures"; until: Until }
  /**
   * ファイナル革命 (オーパーツ銃): 数字を1つ選び、そのコストの相手のエレメントをすべて破壊し、`until` まで相手はそのコストのカードを実行できない.
   * The number is chosen by the engine (AI policy): the cost that destroys the most opponent elements.
   */
  | { op: "declareCostDestroyLock"; until: Until }
  /** 「自分のマナゾーンにあるカードがすべて<race>・カードなら、」: end the effect otherwise */
  | { op: "ifManaAllRace"; race: string }
) & {
  /** ask the controller first (「〜してもよい」) */
  optional?: boolean;
  /** if the controller declines this optional step, abort the rest of the effect (「〜してもよい。そうしたら、…」) */
  abortOnDecline?: boolean;
};

/** endOfTurn: until the end of this turn; nextOwnTurn: until the start of the controller's next turn; nextOppTurn: until the start of the opponent's next turn */
export type Until = "endOfTurn" | "nextOwnTurn" | "nextOppTurn";

export type StepOp = Step["op"];
