/**
 * Abilities the simulator understands, and the table that turns ability text into them.
 * Rules come from the official reminder texts (see docs/sim-phase2-design.md).
 *
 * A card is playable only if EVERY ability line matches this table; unknown lines are reported,
 * never silently ignored. Phase 3 (effects) extends the same table.
 */
import type { Civ } from "./cards.js";
import type { Condition, Effect, Trigger } from "./effects/types.js";

export type GrantedKeyword = "speedAttacker" | "slayer" | "blocker" | "wBreaker" | "tBreaker";

export type Ability =
  | { kind: "blocker" }
  | { kind: "guardman" }
  | { kind: "breaker"; shields: number | "all" }
  | { kind: "speedAttacker" }
  | { kind: "machFighter" }
  | { kind: "justDiver" }
  | { kind: "powerAttacker"; plus: number }
  | { kind: "battlePower"; plus: number }
  | { kind: "slayer" }
  | { kind: "shieldTrigger" }
  | { kind: "cannotAttack"; target: "any" | "player" }
  | { kind: "unblockable" }
  | { kind: "manaTapped" }
  | { kind: "cannotBeAttacked" }
  | { kind: "canAttackUntapped" }
  /** 可能なら毎ターン攻撃する */
  | { kind: "mustAttack" }
  /** 破壊される時、墓地に置くかわりに…に置く */
  | { kind: "destroyedTo"; zone: "mana" | "hand" }
  /** Phase 3: what a spell does when cast */
  | { kind: "spell"; effect: Effect }
  /** Phase 3: an ability that triggers (「出た時」「攻撃する時」「相手のターンの終わりに」…) */
  | {
      kind: "triggered";
      when: Trigger;
      optional: boolean;
      effect: Effect;
      costOverMana?: boolean;
      oppTurnOnly?: boolean;
      nonSummonOnly?: boolean;
      fromNonHandOnly?: boolean;
      includeNonCreature?: boolean;
      triggerRace?: string;
      /** ownOtherAttack: only when the attacker has this civilization */
      triggerCiv?: Civ;
      /** ownEnter: not when this card itself enters (「自分の他の…が出た時」) */
      otherOnly?: boolean;
      summonOnly?: boolean;
      oncePerTurn?: boolean;
      oncePerGame?: "finalDeclaration" | "mugetsu99" | "finalRevolution" | "finalRevolutionTurn";
      condition?: Condition;
      conditionRace?: string;
      conditionCiv?: Civ;
      conditionCount?: number;
    }
  /** 超魂X: when underneath a creature (evolution), grants its abilities to the top creature */
  | { kind: "hyperSoulX" }
  /** 置換メタ: opponent creature entering battle zone goes to mana/graveyard instead */
  | {
      kind: "enterReplace";
      turn: "ownTurn" | "oppTurn" | "any";
      costOverMana?: boolean;
      nonSummonOnly?: boolean;
      fromNonHandOnly?: boolean;
      to: "mana" | "graveyard";
      /** 自分のターンに1度 (楽蛇の虚 フミガルド) */
      oncePerTurn?: boolean;
      /** only while the replacement card's controller has at most this many cards in hand */
      ownHandAtMost?: number;
    }
  /** 条件付きスピードアタッカー (鬼星の絆 フウジン天＆ライジン天 / キューブリック) */
  | { kind: "conditionalSa"; when: "oppNoShields" | "manaCivCount" | "handAtMost"; civ?: Civ; count?: number }
  /** 相手はシールドゾーンにカードを置けない */
  | { kind: "noOppShieldAdd"; turn: "oppTurn" | "any" }
  /** G・ストライク: when broken, may choose an opponent creature: it cannot attack this turn */
  | { kind: "gStrike" }
  /** EXライフ: on entering, top card of the deck becomes a shield; when leaving, that shield goes instead */
  | { kind: "exLife" }
  /** チャージャー: after casting, goes to the mana zone instead of the graveyard */
  | { kind: "charger" }
  /** パワード・ブレイカー: one more shield per 6000 power */
  | { kind: "poweredBreaker" }
  /** シールド・セイバー: when one of its owner's shields would be broken, may be destroyed instead */
  | { kind: "shieldSaver" }
  /** スーパー・S・トリガー bonus (xB): added when used as a trigger with no shields left */
  | { kind: "superBonus"; effect: Effect }
  /** NEO進化 / G-NEO進化: may evolve onto a matching creature (gNeo: when leaving, under-cards leave instead) */
  | { kind: "neoEvo"; gNeo: boolean; civs: Civ[] }
  /** D・D・D: when one of your creatures attacks, may play this from hand by paying {cost, civs} */
  | { kind: "ddd"; cost: number; civs: Civ[] }
  /** 自分のクリーチャーは相手のカードによる攻撃できない効果を無視して攻撃できる */
  | { kind: "ignoreCannotAttack" }
  /** Zラッシュ: when any shield leaves, enters hyper mode until the start of owner's next turn */
  | { kind: "zRush" }
  /** 常在呪文ロック: opponent cannot cast spells (optionally cost <= maxCost or excluding a civ) */
  | { kind: "lockOppSpells"; maxCost?: number; excludeCiv?: Civ }
  /** 鬼タイム：自分と相手のシールドの数が合計6つ以下なら発揮する常在能力 */
  | { kind: "oniTime"; scope: "self" | "ownCivs"; civs?: Civ[]; power?: number; grants?: GrantedKeyword[]; sasageru?: number }
  /** 鬼エンド：シールドが1つもないプレイヤーがいれば発揮する常在能力 */
  | { kind: "oniEndStatic"; grants: GrantedKeyword[] }
  /** 鬼エンド：攻撃時、手札からコストを支払わずに唱える呪文 (百鬼の邪王門) */
  | { kind: "oniEndCast"; requiredManaCivs: Civ[] }
  /** S・バック：指定文明のカードをシールドから手札に加える時、それを捨ててコストを支払わずに実行 */
  | { kind: "sBack"; civs: Civ[]; races?: string[] }
  /** 相手のカードがマナゾーンやバトルゾーンにタップして置かれる・出る */
  | { kind: "oppEntersTapped"; mana?: boolean; battle?: boolean; oniTime?: boolean }
  /** 離れる時、かわりに自分の他のクリーチャーを1体破壊してもよい (アーテル・ゴルギーニ) */
  | { kind: "leaveReplaceSacrifice" }
  /** バトルゾーンにある間、指定文明のカードのS・トリガーを誰も使えない (ギガボルバ) */
  | { kind: "lockShieldTrigger"; civs: Civ[] }
  /**
   * 進化: onto a matching creature on board (race AND civs). スター進化: onto a creature with any of
   * `anyRaces` / `anyCivs`, and when it leaves only the top card leaves. `noBase`: needs no base
   * (禁断スター進化 / S-MAX進化). `sMax`: only one S-MAX evolution creature per player.
   */
  | { kind: "evo"; race?: string; civs?: Civ[]; anyRaces?: string[]; anyCivs?: Civ[]; star?: boolean; noBase?: boolean; sMax?: boolean }
  /** シンカライズ: this tamaseed can be an evolution base as if it were a creature */
  | { kind: "sinkalize" }
  /** CRY-S-MAX進化: when its owner would lose or it would leave, may destroy 3 own face-up cards or put 1 own shield into the graveyard instead */
  | { kind: "cryMax" }
  /** カレイコの黒像: cards put from any deck into a zone other than the hand go to the graveyard instead */
  | { kind: "deckToGraveyard" }
  /** モモキングダムX: cannot attack and cannot be chosen by the opponent unless it contains `n` cards */
  | { kind: "needsCards"; n: number }
  /** 三眼槍の封: when its owner would lose, may put a hand creature (race, cost <= maxCost) that can evolve from this onto it instead */
  | { kind: "lossReplaceEvolve"; race: string; maxCost: number }
  /** ゴウケン齋: when it would leave the battle zone, may discard 1 card instead */
  | { kind: "leaveReplaceDiscard" }
  /** キャンベロ: when it leaves, untap the creature that was under it */
  | { kind: "untapUnderOnLeave" }
  /** グレイテスト・ジャオウガ: choose up to `max` own shields when summoning: -1 cost each, they go to hand on entering (no S・トリガー) */
  | { kind: "shieldCostReduce"; max: number }
  /** G・ゼロ: free summon when `count` own creatures of the race / civilization are on board; マスターG・G・G: when this is the only card in hand */
  | { kind: "gZero"; race?: string; civ?: Civ; count: number; handOnlySelf?: boolean }
  /** 常在コスト軽減 (アシステスト・シネラリア / クロカミ等。minCost: 「コスト10以上のクリーチャー」) */
  | { kind: "costReduce"; amount: number; race?: string; cardType: "any" | "spell" | "creature"; minCost?: number }
  /** 革命チェンジ: on attack of matching creature, swap with this card from hand (civs: any of; minPower: current power) */
  | { kind: "revChange"; race?: string; minCost?: number; civs?: Civ[]; minPower?: number }
  /** 種族アンブロックオーラ (超重竜 ゴルファンタジスタ) */
  | { kind: "auraUnblockable"; race: string }
  /** ターン1マナ召喚 (チアスカーレット アカネ) */
  | { kind: "manaSummonOnce"; race: string; bonusManaFromDeck?: number }
  /** 対象誘導: opponent must choose this creature if able (同期の妖精) */
  | { kind: "mustBeChosen" }
  /** メガ・ラスト・バースト: when leaving to hand/mana/graveyard, may cast spell face for free */
  | { kind: "megaLastBurst" }
  /** ウルトラ・セイバー: when own matching race creature leaves, may destroy this instead */
  | { kind: "ultraSaver"; race: string }
  /** バトル肩代わり (銀河竜 ゴルファンタジスタ) */
  | { kind: "battleRedirect"; race: string }
  /** 各ターン回数制限ロック (一音の妖精 / クリン・ラビィ等) */
  | { kind: "oppLimit"; what: "spell" | "creature"; max: number; requiresEvo?: boolean }
  /** 卍 新世壊 卍: 自分の魔導具呪文を唱えた後、墓地のかわりにこのフィールドの下に置いて1ドロー */
  | { kind: "fieldUnderOnCast"; race: string }
  /** 卍 新世壊 卍: 呪文ロックを無視して魔導具・ドルスザク呪文を唱えられる */
  | { kind: "ignoreSpellLocks"; races: string[] }
  /** 無月の門系 (夢幻無月の門 / 無月の門・絶) */
  | { kind: "mugetsu"; trigger: "madoguPlay" | "eachTurnEnd"; count: number }
  /** このクリーチャーは呪文によって相手に選ばれない (ガル・ラガンザーク) */
  | { kind: "untargetableByOppSpell" }
  /** 山札の最後の1枚を引いて負ける時、かわりに勝つ (シャコガイル) */
  | { kind: "winOnDeckOut" }
  /** 相手のターンのはじめに、相手はマナをmax枚までしかアンタップできない (ガ・リュザーク) */
  | { kind: "oppManaUntapLimit"; max: number }
  /** 自己コスト軽減 (モモミーズ'22: 墓地に非クリーチャー4枚以上で-90 / ジョランド: 自分のエレメント1つにつき-1) */
  | {
      kind: "selfCostReduce";
      amount: number;
      /** handAtMost: G・G・G (other cards in hand <= count); perAttackedCreature: per attack made this turn (フミガルド) */
      when: "graveNonCreatureCount" | "perOwnElement" | "handAtMost" | "perAttackedCreature";
      count?: number;
    }
  /** 侵略 / S級侵略 (レッドゾーンF / ブラックゾーン / バイオレットゾーン) */
  | { kind: "invasion"; civs: Civ[]; race: string; minCost?: number; zones: ("hand" | "graveyard" | "hyperspatial")[] }
  /** 攻撃中、相手はG・ストライクを使えない (レッドゾーンF) */
  | { kind: "blockGStrikeWhileAttacking" }
  /** パンドラ・シフト (超次元の王家) */
  | { kind: "pandoraShift"; cost: number; civs: Civ[] }
  /** 超次元ゾーンから召喚可能 (超次元の王家) */
  | { kind: "summonFromHyperspatial" }
  /** 龍装者 バルチュリス: 2度目の攻撃宣言時に手札にあれば攻撃後にタダ出し */
  | { kind: "balchuris" }
  /** ササゲールN: ディスペクター召喚時に破壊してコストN軽減 */
  | { kind: "sasageru"; amount: number }
  /** B・A・D N: コストN軽減して召喚、ターン終了時に破壊 */
  | { kind: "bad"; amount: number }
  /** B・A・D・S N: 呪文コストN軽減して詠唱、手札1枚捨て */
  | { kind: "bads"; amount: number }
  /** 指定種族 (ジョランド) / 文明 (レッドアウト) のクリーチャーにスピードアタッカー付与 */
  | { kind: "auraSpeedAttacker"; races?: string[]; civs?: Civ[] }
  /** 自分のターンのはじめにアンタップしない (ブンブン・チュリス) */
  | { kind: "noUntap" }
  /** G・ブレイカー: 相手盾全ブレイク＋攻撃後に自盾全ブレイク */
  | { kind: "gBreaker" }
  /** 相手のクリーチャーは出たターン、攻撃できない (進封せし大悪魔) */
  | { kind: "oppCannotAttackEnteredTurn" }
  /** 革命2: 自盾2以下ならシールドから手札に加える時S・トリガー付与 (カツキング) */
  | { kind: "rev2ShieldTrigger" }
  /** 革命0: 自盾0なら常在パワー+＆キーワード付与 (カツキング) */
  | { kind: "rev0Static"; power?: number; grants?: GrantedKeyword[] }
  /** 革命0: シールドから手札に加えた時、自盾0ならコストを支払わずに召喚 (ライバック) */
  | { kind: "rev0FreeSummon" }
  /**
   * 流星アーシュ: 自分の手札にある<race>カードすべてに「シンパシー：自分の<per>」を与える
   * (実行コストを自分の<per>1つにつき1少なくする。0以下にはならない)
   */
  | { kind: "grantSympathy"; race: string; per: string }
  /** 流星アーシュ: <race>ではないクリーチャーは、出たターンに攻撃できない (敵味方すべて) */
  | { kind: "enteredCannotAttackUnlessRace"; race: string }
  /** 熊田すず: 自分の<race>すべてに<grants>を与える */
  | { kind: "auraGrant"; races: string[]; grants: GrantedKeyword[] }
  /** 地封院ギャイ: 自分の<race>カードを実行する時、マナゾーンのカードをすべての文明を持つかのようにタップしてもよい */
  | { kind: "rainbowManaFor"; race: string }
  /**
   * 逆転撃 [cost]: when a creature attacks this spell's owner, may cast it from hand for free (once per attack);
   * then pay {cost, civs} at the start of the owner's next turn, or lose the game
   */
  | { kind: "gyakutenCast"; cost: number; civs: Civ[] }
  /**
   * ニンジャ・ストライク N / ウラ・ニンジャ・ストライク N（文明）: when an opponent's creature attacks, with N+ mana
   * (and those civilizations in mana for ウラ), may summon this シノビ for free (once per attack); it goes to the deck bottom at the end of the turn
   */
  | { kind: "ninjaStrike"; mana: number; civs: Civ[] }
  /**
   * 流星のガイアッシュ・カイザー: at the end of the opponent's turn, if they put out a creature or cast a spell without tapping mana
   * that turn and its owner has no 《name》, may summon this from hand for free
   */
  | { kind: "oppFreePlaySummon"; name: string }
  /** 流星のガイアッシュ・カイザー: 相手のクリーチャーは、出たターンに自分 (this card's controller) を攻撃できない */
  | { kind: "oppCannotAttackPlayerEnteredTurn" }
  /** アビスラッシュ: may be summoned from the graveyard; then it can attack players this turn and goes to the deck bottom at the end of the turn */
  | { kind: "abyssRush" };

export type AbilityKind = Ability["kind"];

/** Shields broken by each breaker keyword (rule numbers live here, not in the engine). */
export const BREAKER_SHIELDS: Record<string, number | "all"> = { W: 2, T: 3, Q: 4, ワールド: "all" };

type Rule = { re: RegExp; make: (m: RegExpMatchArray) => Ability };

const CIV_MAP: Record<string, Civ> = { l: "光", w: "水", d: "闇", f: "火", n: "自然" };
const ALL_CIVS: Civ[] = ["光", "水", "闇", "火", "自然"];

function parseCivList(s: string): Civ[] {
  const out = ALL_CIVS.filter((c) => s.includes(c));
  return out.length > 0 ? out : ALL_CIVS;
}

function parseDddCode(code: string): { cost: number; civs: Civ[] } | null {
  const m = /^([lwdfn]+)(\d+)$/i.exec(code.trim());
  if (!m) return null;
  const civs: Civ[] = [];
  for (const ch of m[1]!.toLowerCase()) {
    const c = CIV_MAP[ch];
    if (c && !civs.includes(c)) civs.push(c);
  }
  return { cost: Number(m[2]), civs };
}

/** Line patterns, matched against the normalized line (NFKC, reminder text and {..} marks removed). */
export const ABILITY_TABLE: Rule[] = [
  { re: /^ブロッカー$/, make: () => ({ kind: "blocker" }) },
  { re: /^ガードマン$/, make: () => ({ kind: "guardman" }) },
  { re: /^(W|T|Q|ワールド)・ブレイカー$/, make: (m) => ({ kind: "breaker", shields: BREAKER_SHIELDS[m[1]!]! }) },
  { re: /^スピードアタッカー$/, make: () => ({ kind: "speedAttacker" }) },
  { re: /^マッハファイター$/, make: () => ({ kind: "machFighter" }) },
  { re: /^ジャストダイバー$/, make: () => ({ kind: "justDiver" }) },
  { re: /^パワーアタッカー ?\+(\d+)$/, make: (m) => ({ kind: "powerAttacker", plus: Number(m[1]) }) },
  { re: /^バトル中、このクリーチャーのパワーを\+(\d+)する。$/, make: (m) => ({ kind: "battlePower", plus: Number(m[1]) }) },
  { re: /^スレイヤー$/, make: () => ({ kind: "slayer" }) },
  { re: /^S・トリガー$/, make: () => ({ kind: "shieldTrigger" }) },
  { re: /^このクリーチャーは、?相手プレイヤーを攻撃(することが)?できない。$/, make: () => ({ kind: "cannotAttack", target: "player" }) },
  { re: /^このクリーチャーは、?攻撃(することが)?できない。$/, make: () => ({ kind: "cannotAttack", target: "any" }) },
  { re: /^このクリーチャーはブロックされない。$/, make: () => ({ kind: "unblockable" }) },
  { re: /^マナゾーンに置く時、このカードはタップして置く。$/, make: () => ({ kind: "manaTapped" }) },
  { re: /^このクリーチャーは攻撃されない。$/, make: () => ({ kind: "cannotBeAttacked" }) },
  { re: /^このクリーチャーは、?タップされていないクリーチャーを攻撃できる。$/, make: () => ({ kind: "canAttackUntapped" }) },
  { re: /^このクリーチャーは、?可能(?:なら|であれば)毎ターン攻撃する。$/, make: () => ({ kind: "mustAttack" }) },
  {
    re: /^このクリーチャーが破壊される時、墓地(?:に置く|の)かわりに(?:自分の)?(マナゾーン|手札)に(?:置く|戻す)。$/,
    make: (m) => ({ kind: "destroyedTo", zone: m[1] === "手札" ? "hand" : "mana" }),
  },
  {
    re: /^相手のターン中に、相手のマナゾーンのカードの枚数よりコストが大きい相手のクリーチャーが出る時、(相手は)?かわりに(そのクリーチャーを)?マナゾーンに置く。$/,
    make: () => ({ kind: "enterReplace", turn: "oppTurn", costOverMana: true, to: "mana" }),
  },
  {
    re: /^相手のマナゾーンにあるカードの枚数よりコストが大きい相手のクリーチャーが出る時、(相手は)?かわりに(そのクリーチャーを)?マナゾーンに置く。$/,
    make: () => ({ kind: "enterReplace", turn: "any", costOverMana: true, to: "mana" }),
  },
  {
    re: /^自分のターンに相手のクリーチャーが出る時、かわりにそのクリーチャーを墓地に置く。$/,
    make: () => ({ kind: "enterReplace", turn: "ownTurn", to: "graveyard" }),
  },
  {
    re: /^相手のクリーチャーが召喚以外の方法で出る時、かわりにマナゾーンに置く。$/,
    make: () => ({ kind: "enterReplace", turn: "any", nonSummonOnly: true, to: "mana" }),
  },
  {
    re: /^相手が自身の手札以外からカードを出す時、かわりにマナゾーンに置く。$/,
    make: () => ({ kind: "enterReplace", turn: "any", fromNonHandOnly: true, to: "mana" }),
  },
  {
    re: /^相手のターンに相手のクリーチャーが召喚以外の方法で出る時、かわりにそのクリーチャーを墓地に置く。$/,
    make: () => ({ kind: "enterReplace", turn: "oppTurn", nonSummonOnly: true, to: "graveyard" }),
  },
  {
    re: /^自分のターンに1度、相手のクリーチャーが出る時、自分の手札が(\d+)枚以下なら、かわりにそのクリーチャーを墓地に置いてもよい。$/,
    make: (m) => ({ kind: "enterReplace", turn: "ownTurn", to: "graveyard", oncePerTurn: true, ownHandAtMost: Number(m[1]) }),
  },
  {
    re: /^G・G・G\s*[:：]\s*自分の手札が(\d+)枚以下なら、このクリーチャーに「スピードアタッカー」を与える。$/,
    make: (m) => ({ kind: "conditionalSa", when: "handAtMost", count: Number(m[1]) }),
  },
  {
    re: /^G・G・G\s*[:：]\s*自分の手札が(\d+)枚以下なら、このクリーチャーの召喚コストを(\d+)少なくする。$/,
    make: (m) => ({ kind: "selfCostReduce", amount: Number(m[2]), when: "handAtMost", count: Number(m[1]) }),
  },
  {
    re: /^マスターG・G・G\s*[:：]\s*自分の手札がこのカードだけなら、このクリーチャーをコストを支払わずに召喚してもよい。$/,
    make: () => ({ kind: "gZero", count: 0, handOnlySelf: true }),
  },
  {
    re: /^このターン攻撃したクリーチャー1体につき、このクリーチャーの召喚コストを(\d+)少なくする。(?:ただし、?コストは0以下にはならない。)?$/,
    make: (m) => ({ kind: "selfCostReduce", amount: Number(m[1]), when: "perAttackedCreature" }),
  },
  {
    re: /^このクリーチャーは、?自分のターンのはじめにアンタップしない。$/,
    make: () => ({ kind: "noUntap" }),
  },
  {
    re: /^相手のシールドがなければ、このクリーチャーに「スピードアタッカー」を与える。$/,
    make: () => ({ kind: "conditionalSa", when: "oppNoShields" }),
  },
  {
    re: /^自分のマナゾーンに(光|水|闇|火|自然)のカードが(\d+)枚以上あれば、このクリーチャーに「スピードアタッカー」を与える。$/,
    make: (m) => ({ kind: "conditionalSa", when: "manaCivCount", civ: m[1] as Civ, count: Number(m[2]) }),
  },
  {
    re: /^相手のターン中、相手はシールドゾーンにカードを置けない。$/,
    make: () => ({ kind: "noOppShieldAdd", turn: "oppTurn" }),
  },
  {
    re: /^(G-)?NEO進化[:：](.+?)のクリーチャー1体の上に置いてもよい。$/,
    make: (m) => ({ kind: "neoEvo", gNeo: !!m[1], civs: parseCivList(m[2]!) }),
  },
  {
    re: /^D・D・D\s*\[([lwdfn]+\d+)\]$/i,
    make: (m) => {
      const p = parseDddCode(m[1]!)!;
      return { kind: "ddd", cost: p.cost, civs: p.civs };
    },
  },
  {
    re: /^自分のクリーチャーは、相手のカードによる攻撃できない効果を無視して攻撃できる。$/,
    make: () => ({ kind: "ignoreCannotAttack" }),
  },
  {
    re: /^Zラッシュ$/,
    make: () => ({ kind: "zRush" }),
  },
  {
    re: /^相手はコスト(\d+)以下の呪文を唱えられない。$/,
    make: (m) => ({ kind: "lockOppSpells", maxCost: Number(m[1]) }),
  },
  {
    re: /^相手は(光|水|闇|火|自然)ではない呪文を唱えられない。$/,
    make: (m) => ({ kind: "lockOppSpells", excludeCiv: m[1] as Civ }),
  },
  {
    re: /^鬼タイム\s*[:：]\s*自分と相手のシールドの数が合計6つ以下なら、このクリーチャーのパワーを\s*\+(\d+)する。$/,
    make: (m) => ({ kind: "oniTime", scope: "self", power: Number(m[1]) }),
  },
  {
    re: /^鬼タイム\s*[:：]\s*自分と相手のシールドの数が合計6つ以下なら、このクリーチャーのパワーを\s*\+(\d+)し、「W・ブレイカー」を与える。$/,
    make: (m) => ({ kind: "oniTime", scope: "self", power: Number(m[1]), grants: ["wBreaker"] }),
  },
  {
    re: /^鬼タイム\s*[:：]\s*自分と相手のシールドの数が合計6つ以下なら、自分の(.+?)のクリーチャーすべてに「スピードアタッカー」と「スレイヤー」を与える。$/,
    make: (m) => ({ kind: "oniTime", scope: "ownCivs", civs: parseCivList(m[1]!), grants: ["speedAttacker", "slayer"] }),
  },
  {
    re: /^鬼タイム\s*[:：]\s*自分と相手のシールド(?:の数が|が)合計6つ以下なら、このクリーチャーに「ササゲール(\d+)」を与える。$/,
    make: (m) => ({ kind: "oniTime", scope: "self", sasageru: Number(m[1]) }),
  },
  {
    re: /^鬼エンド\s*[:：]\s*シールドが1つもないプレイヤーがいれば、このクリーチャーに「ブロッカー」と「スレイヤー」を与える。$/,
    make: () => ({ kind: "oniEndStatic", grants: ["blocker", "slayer"] }),
  },
  {
    re: /^鬼エンド\s*[:：]\s*クリーチャーが攻撃する時、シールドが1つもないプレイヤーがいて、自分のマナゾーンに(.+?)文明があれば、この(?:呪文|タマシード)を自分の手札からコストを支払わずに(?:唱え|実行し)てもよい。$/,
    make: (m) => ({ kind: "oniEndCast", requiredManaCivs: parseCivList(m[1]!) }),
  },
  {
    re: /^S・バック\s*[:：]\s*(.+)$/,
    // 「S・バック：闇」 = civilization; 「S・バック：デモニオ」 = race
    make: (m) => (ALL_CIVS.some((c) => m[1]!.includes(c)) ? { kind: "sBack", civs: parseCivList(m[1]!) } : { kind: "sBack", civs: [], races: [m[1]!.trim()] }),
  },
  {
    re: /^相手のカードは、マナゾーンにタップして置かれ、バトルゾーンにタップして出る。$/,
    make: () => ({ kind: "oppEntersTapped", mana: true, battle: true }),
  },
  {
    re: /^相手のカードはマナゾーンにタップして置かれる。$/,
    make: () => ({ kind: "oppEntersTapped", mana: true }),
  },
  {
    re: /^このクリーチャーが離れる時、かわりに自分の他のクリーチャーを1体破壊してもよい。$/,
    make: () => ({ kind: "leaveReplaceSacrifice" }),
  },
  {
    re: /^このクリーチャーがバトルゾーンにある間、誰も(.+?)のカードの「S・トリガー」を使えない。$/,
    make: (m) => ({ kind: "lockShieldTrigger", civs: parseCivList(m[1]!) }),
  },
  {
    re: /^スター進化\s*[:：]\s*(.+?)の、クリーチャー1体の上に置く。$/,
    make: (m) => {
      const words = m[1]!
        .split(/、|または/)
        .map((w) => w.trim())
        .filter(Boolean);
      const anyCivs = words.filter((w): w is Civ => (ALL_CIVS as string[]).includes(w));
      const anyRaces = words.filter((w) => !(ALL_CIVS as string[]).includes(w));
      return { kind: "evo", star: true, ...(anyRaces.length ? { anyRaces } : {}), ...(anyCivs.length ? { anyCivs } : {}) };
    },
  },
  { re: /^シンカライズ$/, make: () => ({ kind: "sinkalize" }) },
  {
    re: /^いずれかのプレイヤーの山札から、手札以外のゾーンにカードが置かれる時、かわりにそのプレイヤーはそのカードを墓地に置く。$/,
    make: () => ({ kind: "deckToGraveyard" }),
  },
  {
    re: /^このクリーチャーは、カードが(\d+)枚以上含まれていなければ、攻撃できず、相手に選ばれない。$/,
    make: (m) => ({ kind: "needsCards", n: Number(m[1]) }),
  },
  {
    re: /^自分がゲームに負ける時、かわりにこのタマシードから進化できるコスト(\d+)以下の(.+?)・クリーチャーを1体、自分の手札からこの上に置いてもよい。$/,
    make: (m) => ({ kind: "lossReplaceEvolve", maxCost: Number(m[1]), race: m[2]!.trim() }),
  },
  {
    re: /^このクリーチャーがバトルゾーンを離れる時、かわりに自分の手札を1枚捨ててもよい。$/,
    make: () => ({ kind: "leaveReplaceDiscard" }),
  },
  {
    re: /^鬼タイム\s*[:：]\s*自分と相手のシールドの数が合計6つ以下なら、相手のクリーチャーはタップしてバトルゾーンに出る。$/,
    make: () => ({ kind: "oppEntersTapped", battle: true, oniTime: true }),
  },
  {
    re: /^このクリーチャーが離れた時、その下にあったクリーチャーをアンタップする。$/,
    make: () => ({ kind: "untapUnderOnLeave" }),
  },
  {
    re: /^このクリーチャーを召喚する時、自分のシールドを(\d+)つまで選ぶ。選んだシールド1つにつき、このクリーチャーの召喚コストを1少なくする。このクリーチャーが出た時、選んだシールドを手札に加える。その「S・トリガー」は使えない。$/,
    make: (m) => ({ kind: "shieldCostReduce", max: Number(m[1]) }),
  },
  {
    re: /^進化\s*[:：]\s*(.+?)・クリーチャー1体の上に置く。$/,
    make: (m) => ({ kind: "evo", race: m[1]!.trim() }),
  },
  {
    re: /^進化\s*[:：]\s*(.+?)のクリーチャー1体の上に置く。$/,
    make: (m) => ({ kind: "evo", civs: parseCivList(m[1]!) }),
  },
  {
    re: /^侵略\s*[:：]\s*(光|水|闇|火|自然)のコスト(\d+)以上の(.+)$/,
    make: (m) => ({ kind: "invasion", civs: [m[1] as Civ], race: m[3]!.trim(), minCost: Number(m[2]), zones: ["hand"] }),
  },
  {
    re: /^侵略\s*[:：]\s*(.+?)の(.+)$/,
    make: (m) => ({ kind: "invasion", civs: parseCivList(m[1]!), race: m[2]!.trim(), zones: ["hand"] }),
  },
  {
    re: /^S級侵略\s*\[轟速\]\s*[:：]\s*(.+?)の(.+)$/,
    make: (m) => ({ kind: "invasion", civs: parseCivList(m[1]!), race: m[2]!.trim(), zones: ["hand", "graveyard"] }),
  },
  {
    re: /^S級侵略\s*\[超轟速\]\s*[:：]\s*(.+?)の(.+)$/,
    make: (m) => ({ kind: "invasion", civs: parseCivList(m[1]!), race: m[2]!.trim(), zones: ["hand", "graveyard", "hyperspatial"] }),
  },
  {
    re: /^このクリーチャーの攻撃中、相手は「G・ストライク」を使えない。$/,
    make: () => ({ kind: "blockGStrikeWhileAttacking" }),
  },
  {
    re: /^パンドラ・シフト\s*[:：]\s*このカードを実行するコストのかわりに、\[([lwdfn]+\d+)\]を支払ってこのカードを自分の超次元ゾーンに置いてもよい。$/i,
    make: (m) => {
      const p = parseDddCode(m[1]!)!;
      return { kind: "pandoraShift", cost: p.cost, civs: p.civs };
    },
  },
  {
    re: /^このクリーチャーを自分の超次元ゾーンから召喚してもよい。$/,
    make: () => ({ kind: "summonFromHyperspatial" }),
  },
  {
    re: /^自分のクリーチャーが攻撃する時、このクリーチャーが自分の手札にあり、それがこのターン2度目の攻撃であれば、攻撃の後、このターン自分の《龍装者 バルチュリス》が出ていなければ、このクリーチャーを出してもよい。$/,
    make: () => ({ kind: "balchuris" }),
  },
  {
    re: /^G・ゼロ\s*[:：]\s*自分の(光|水|闇|火|自然)のクリーチャーが(\d+)体以上あれば、このクリーチャーをコストを支払わずに召喚してもよい。$/,
    make: (m) => ({ kind: "gZero", civ: m[1] as Civ, count: Number(m[2]) }),
  },
  {
    re: /^G・ゼロ\s*[:：]\s*自分の(.+?)が(\d+)つ以上あれば、このクリーチャーをコストを支払わずに召喚してもよい。$/,
    make: (m) => ({ kind: "gZero", race: m[1]!.trim(), count: Number(m[2]) }),
  },
  {
    re: /^自分の(.+?)・カードを実行するコストを(\d+)少なくする。(?:ただしコストは0以下にならない。)?$/,
    make: (m) => ({ kind: "costReduce", amount: Number(m[2]), race: m[1]!.trim(), cardType: "any" }),
  },
  {
    re: /^自分の呪文を唱えるコストを(\d+)少なくする。(?:ただしコストは0以下にならない。)?$/,
    make: (m) => ({ kind: "costReduce", amount: Number(m[1]), cardType: "spell" }),
  },
  {
    // 「光または自然の、パワー8000以上のクリーチャー」「光または水の、コスト5以上のドラゴン」
    re: /^革命チェンジ\s*[:：]\s*((?:光|水|闇|火|自然)(?:または(?:光|水|闇|火|自然))*)の、?(?:(コスト|パワー)(\d+)以上の)?(.+)$/,
    make: (m) => {
      const noun = m[4]!.trim();
      return {
        kind: "revChange",
        civs: parseCivList(m[1]!),
        ...(m[2] === "コスト" ? { minCost: Number(m[3]) } : {}),
        ...(m[2] === "パワー" ? { minPower: Number(m[3]) } : {}),
        ...(noun === "クリーチャー" ? {} : { race: noun }),
      };
    },
  },
  {
    re: /^革命チェンジ\s*[:：]\s*(?:コスト(\d+)以上の)?(.+)$/,
    make: (m) => ({ kind: "revChange", ...(m[1] ? { minCost: Number(m[1]) } : {}), race: m[2]!.trim() }),
  },
  {
    re: /^自分の(.+?)はブロックされない。$/,
    make: (m) => ({ kind: "auraUnblockable", race: m[1]!.trim() }),
  },
  {
    re: /^自分のターン中、(.+?)・クリーチャーを1体、自分のマナゾーンから召喚してもよい。そうしたら、自分の山札の上から(\d+)枚をマナゾーンに置く。$/,
    make: (m) => ({ kind: "manaSummonOnce", race: m[1]!.trim(), bonusManaFromDeck: Number(m[2]) }),
  },
  {
    re: /^相手がクリーチャーを選ぶなら、可能ならこのクリーチャーを選ぶ。$/,
    make: () => ({ kind: "mustBeChosen" }),
  },
  {
    re: /^ウルトラ・セイバー\s*[:：]\s*(.+)$/,
    make: (m) => ({ kind: "ultraSaver", race: m[1]!.trim() }),
  },
  {
    re: /^自分の他の(.+?)が相手のクリーチャーとバトルする時、かわりにこのクリーチャーがバトルしてもよい。$/,
    make: (m) => ({ kind: "battleRedirect", race: m[1]!.trim() }),
  },
  {
    re: /^相手は各ターン(\d+)回しか呪文を唱えられない。$/,
    make: (m) => ({ kind: "oppLimit", what: "spell", max: Number(m[1]) }),
  },
  {
    re: /^これが進化クリーチャーなら、相手は各ターン(\d+)体しかクリーチャーを出せない。$/,
    make: (m) => ({ kind: "oppLimit", what: "creature", max: Number(m[1]), requiresEvo: true }),
  },
  {
    re: /^各ターン、相手はクリーチャーを(\d+)体までしか出せない。$/,
    make: (m) => ({ kind: "oppLimit", what: "creature", max: Number(m[1]) }),
  },
  {
    re: /^自分の(.+?)呪文を唱えた後、墓地のかわりにこのフィールドの下に置いて、カードを1枚引いてもよい。$/,
    make: (m) => ({ kind: "fieldUnderOnCast", race: m[1]!.trim() }),
  },
  {
    re: /^自分は呪文を唱えられなくする効果を無視して、(.+?)呪文または(.+?)呪文を唱えてもよい。$/,
    make: (m) => ({ kind: "ignoreSpellLocks", races: [m[1]!.trim(), m[2]!.trim()] }),
  },
  {
    re: /^夢幻無月の門\s*[:：]\s*自分の魔導具クリーチャーが出た時または自分の魔導具呪文を唱えた時、自分の、魔導具と墓地にある魔導具カードを合計(\d+)つ選び、その上にこのクリーチャーを、自分の、手札または墓地からコストを支払わずに召喚してもよい。$/,
    make: (m) => ({ kind: "mugetsu", trigger: "madoguPlay", count: Number(m[1]) }),
  },
  {
    re: /^無月の門・絶\s*[:：]\s*各ターンの終わりに、自分の、魔導具と墓地にある魔導具カードを合計(\d+)つ選び、その上にこのクリーチャーを、自分の手札または墓地からコストを支払わずに召喚してもよい。$/,
    make: (m) => ({ kind: "mugetsu", trigger: "eachTurnEnd", count: Number(m[1]) }),
  },
  {
    re: /^このクリーチャーは、呪文によって相手に選ばれない。$/,
    make: () => ({ kind: "untargetableByOppSpell" }),
  },
  {
    re: /^自分の山札の最後の1枚を引いたことによって自分がゲームに負ける時、かわりに勝つ。$/,
    make: () => ({ kind: "winOnDeckOut" }),
  },
  {
    re: /^相手のターンのはじめに、相手は自身のマナゾーンにあるカードを(\d+)枚までしかアンタップできない。$/,
    make: (m) => ({ kind: "oppManaUntapLimit", max: Number(m[1]) }),
  },
  {
    re: /^自分の墓地にクリーチャーではないカードが(\d+)枚以上あれば、このクリーチャーの召喚コストを(\d+)少なくする。$/,
    make: (m) => ({ kind: "selfCostReduce", amount: Number(m[2]), when: "graveNonCreatureCount", count: Number(m[1]) }),
  },
  {
    re: /^このクリーチャーの召喚コストを、自分のエレメント1つにつき(\d+)少なくする。(?:ただしコストは0以下にならない。)?$/,
    make: (m) => ({ kind: "selfCostReduce", amount: Number(m[1]), when: "perOwnElement" }),
  },
  {
    re: /^ササゲール(\d+)$/,
    make: (m) => ({ kind: "sasageru", amount: Number(m[1]) }),
  },
  {
    re: /^B・A・D\s*(\d+)$/,
    make: (m) => ({ kind: "bad", amount: Number(m[1]) }),
  },
  {
    re: /^B・A・D・S\s*(\d+)$/,
    make: (m) => ({ kind: "bads", amount: Number(m[1]) }),
  },
  {
    re: /^自分の(光|水|闇|火|自然)のクリーチャーすべてに「スピードアタッカー」を与える。$/,
    make: (m) => ({ kind: "auraSpeedAttacker", civs: [m[1] as Civ] }),
  },
  {
    re: /^自分の(.+?)または(.+?)すべてに「スピードアタッカー」を与える。$/,
    make: (m) => ({ kind: "auraSpeedAttacker", races: [m[1]!.trim(), m[2]!.trim()] }),
  },
  {
    re: /^G・ブレイカー$/,
    make: () => ({ kind: "gBreaker" }),
  },
  {
    re: /^相手のクリーチャーは出たターン、攻撃できない。$/,
    make: () => ({ kind: "oppCannotAttackEnteredTurn" }),
  },
  {
    re: /^革命2\s*[:：]\s*自分のシールドが2つ以下なら、自分のシールドゾーンから手札に加えるこのクリーチャーに「S・トリガー」を与える。$/,
    make: () => ({ kind: "rev2ShieldTrigger" }),
  },
  {
    re: /^革命0\s*[:：]\s*自分のシールドが1つもなければ、このクリーチャーのパワーを\s*\+(\d+)し、「スピードアタッカー」と「T・ブレイカー」を与える。$/,
    make: (m) => ({ kind: "rev0Static", power: Number(m[1]), grants: ["speedAttacker", "tBreaker"] }),
  },
  {
    re: /^革命0\s*[:：]\s*このクリーチャーを自分のシールドゾーンから手札に加えた時、自分のシールドが1つもなければ、このクリーチャーを自分の手札からコストを支払わずに召喚してもよい。$/,
    make: () => ({ kind: "rev0FreeSummon" }),
  },
  {
    re: /^自分の手札にある(.+?)カードすべてに「シンパシー\s*[:：]\s*自分の(.+?)」を与える。$/,
    make: (m) => ({ kind: "grantSympathy", race: m[1]!.trim(), per: m[2]!.trim() }),
  },
  {
    re: /^(.+?)ではないクリーチャーは、出たターンに攻撃できない。$/,
    make: (m) => ({ kind: "enteredCannotAttackUnlessRace", race: m[1]!.trim() }),
  },
  {
    re: /^自分の(.+?)すべてに「(スレイヤー|ブロッカー)」を与える。$/,
    make: (m) => ({ kind: "auraGrant", races: [m[1]!.trim()], grants: [m[2] === "スレイヤー" ? "slayer" : "blocker"] }),
  },
  {
    re: /^自分の(.+?)カードを実行する時、自分のマナゾーンにあるカードをすべての文明を持つかのようにタップしてもよい。$/,
    make: (m) => ({ kind: "rainbowManaFor", race: m[1]!.trim() }),
  },
  {
    re: /^逆転撃\s*\[([lwdfn]+\d+)\]\s*[:：]\s*クリーチャーが自分を攻撃する時、その攻撃中に「逆転撃」を使っていなければ、この呪文を自分の手札からコストを支払わずに唱えてもよい。そうしたら、次の自分のターンのはじめに\s*\[\1\]\s*を支払う。支払えなければ、自分はゲームに負ける。$/i,
    make: (m) => {
      const p = parseDddCode(m[1]!)!;
      return { kind: "gyakutenCast", cost: p.cost, civs: p.civs };
    },
  },
  {
    re: /^相手のターンの終わりに、相手がそのターン中、マナゾーンのカードをタップせずに、クリーチャーを出すか呪文を唱えていて、自分の\s*《(.+?)》がなければ、このクリーチャーをコストを支払わずに召喚してもよい。$/,
    make: (m) => ({ kind: "oppFreePlaySummon", name: m[1]!.trim() }),
  },
  {
    re: /^自分のコスト(\d+)以上のクリーチャーの召喚コストを(\d+)少なくする。(?:ただし、?コストは0以下にならない。)?$/,
    make: (m) => ({ kind: "costReduce", amount: Number(m[2]), cardType: "creature", minCost: Number(m[1]) }),
  },
  { re: /^相手のクリーチャーは、出たターンに自分を攻撃できない。$/, make: () => ({ kind: "oppCannotAttackPlayerEnteredTurn" }) },
  { re: /^アビスラッシュ$/, make: () => ({ kind: "abyssRush" }) },
  // ニンジャ・ストライク without a civilization requirement (ウラ・… is read from the raw line in parseCardText: its civilizations are in parentheses)
  { re: /^ニンジャ・ストライク\s*(\d+)$/, make: (m) => ({ kind: "ninjaStrike", mana: Number(m[1]), civs: [] }) },
];

/** NFKC, drop reminder text in parentheses (nested too) and marks like {NW}; trim. */
export function normalizeLine(line: string): string {
  let s = line.normalize("NFKC");
  for (let prev = ""; prev !== s;) {
    prev = s;
    s = s.replace(/\([^()]*\)/g, "");
  }
  return s
    .replace(/\{[^}]*\}/g, "")
    // 「−2000」: the minus sign (U+2212) is not folded by NFKC
    .replace(/\u2212/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseAbilityLine(line: string): Ability | null {
  const n = normalizeLine(line);
  for (const r of ABILITY_TABLE) {
    const m = n.match(r.re);
    if (m) return r.make(m);
  }
  return null;
}

/** All lines → abilities; `unsupported` lists the original lines that matched nothing. */
export function parseAbilities(lines: string[]): { abilities: Ability[]; unsupported: string[] } {
  const abilities: Ability[] = [];
  const unsupported: string[] = [];
  for (const l of lines) {
    if (!normalizeLine(l)) continue;
    const a = parseAbilityLine(l);
    if (a) abilities.push(a);
    else unsupported.push(l);
  }
  return { abilities, unsupported };
}

// ---------------------------------------------------------------- queries used by the engine and agents

type HasAbilities = { abilities: readonly Ability[] };

export const has = (c: HasAbilities, kind: AbilityKind) => c.abilities.some((a) => a.kind === kind);

/** パワード・ブレイカー: one more shield per this much power (rule value). */
export const POWERED_BREAKER_STEP = 6000;

/** Shields one attack breaks (1 without a breaker; the largest breaker wins). `power`: current power, for パワード・ブレイカー. */
export function breaks(c: HasAbilities & { power?: number }, shieldsLeft: number, power?: number): number {
  let n = 1;
  if (has(c, "poweredBreaker")) n = 1 + Math.floor((power ?? c.power ?? 0) / POWERED_BREAKER_STEP);
  for (const a of c.abilities) if (a.kind === "breaker") n = Math.max(n, a.shields === "all" ? shieldsLeft : a.shields);
  return Math.min(n, shieldsLeft);
}

/** Power in a battle: base + "バトル中 +N" + (when attacking) パワーアタッカー. */
export function battlePower(c: HasAbilities & { power: number }, attacking: boolean): number {
  let p = c.power;
  for (const a of c.abilities) {
    if (a.kind === "battlePower") p += a.plus;
    if (a.kind === "powerAttacker" && attacking) p += a.plus;
  }
  return p;
}

export const cannotAttackAny = (c: HasAbilities) => c.abilities.some((a) => a.kind === "cannotAttack" && a.target === "any");
export const cannotAttackPlayer = (c: HasAbilities) => c.abilities.some((a) => a.kind === "cannotAttack");

export const TRIGGER_LABEL: Record<Trigger, string> = {
  enter: "出た時",
  ownEnter: "自分が出た時",
  oppEnter: "相手が出た時",
  ownSpellCast: "呪文詠唱時",
  toGraveyard: "墓地に置かれた時",
  toHyperspatial: "超次元移動時",
  ownGraveLeft: "自墓地離脱時",
  attack: "攻撃する時",
  ownOtherAttack: "自分の他が攻撃する時",
  attackEnd: "攻撃の終わり",
  stackReached: "カードがN枚になった時",
  block: "ブロックした時",
  destroyed: "破壊された時",
  shieldAdded: "シールド追加時",
  exLifeLeft: "EXライフ離脱時",
  oppGraveAdded: "相手墓地追加時",
  turnStart: "ターンのはじめ",
  turnEnd: "ターンの終わり",
  oppTurnStart: "相手のターンのはじめ",
  oppTurnEnd: "相手のターンの終わり",
  oppAttack: "相手が攻撃する時",
  oppCardPlayed: "相手がカードを実行した時",
  revChangeEnter: "革命チェンジで出た時",
  ownLeave: "自分が離れた時",
};

/** Short Japanese label for logs: "W・ブレイカー/ブロッカー". */
export function abilityLabel(a: Ability): string {
  switch (a.kind) {
    case "blocker":
      return "ブロッカー";
    case "guardman":
      return "ガードマン";
    case "breaker":
      return a.shields === "all" ? "ワールド・ブレイカー" : `${{ 2: "W", 3: "T", 4: "Q" }[a.shields] ?? a.shields}・ブレイカー`;
    case "speedAttacker":
      return "スピードアタッカー";
    case "machFighter":
      return "マッハファイター";
    case "justDiver":
      return "ジャストダイバー";
    case "powerAttacker":
      return `パワーアタッカー+${a.plus}`;
    case "battlePower":
      return `バトル中+${a.plus}`;
    case "slayer":
      return "スレイヤー";
    case "shieldTrigger":
      return "S・トリガー";
    case "cannotAttack":
      return a.target === "player" ? "プレイヤーを攻撃できない" : "攻撃できない";
    case "unblockable":
      return "ブロックされない";
    case "manaTapped":
      return "タップしてマナへ";
    case "spell":
      return "呪文の効果";
    case "triggered":
      return `${TRIGGER_LABEL[a.when]}の能力`;
    case "gStrike":
      return "G・ストライク";
    case "cannotBeAttacked":
      return "攻撃されない";
    case "canAttackUntapped":
      return "アンタップを攻撃できる";
    case "mustAttack":
      return "可能なら毎ターン攻撃";
    case "destroyedTo":
      return `破壊時${a.zone === "mana" ? "マナ" : "手札"}へ`;
    case "exLife":
      return "EXライフ";
    case "charger":
      return "チャージャー";
    case "poweredBreaker":
      return "パワード・ブレイカー";
    case "shieldSaver":
      return "シールド・セイバー";
    case "superBonus":
      return "スーパーボーナス";
    case "enterReplace":
      return a.to === "mana" ? "置換メタ(マナ)" : "置換メタ(墓地)";
    case "conditionalSa":
      return "条件SA";
    case "noOppShieldAdd":
      return "盾追加不可";
    case "hyperSoulX":
      return "超魂X";
    case "neoEvo":
      return a.gNeo ? "G-NEO進化" : "NEO進化";
    case "ddd":
      return `D・D・D(${a.cost})`;
    case "ignoreCannotAttack":
      return "攻撃不可無視";
    case "zRush":
      return "Zラッシュ";
    case "lockOppSpells":
      return a.maxCost !== undefined ? `コスト${a.maxCost}以下呪文ロック` : a.excludeCiv ? `${a.excludeCiv}以外呪文ロック` : "呪文ロック";
    case "oniTime":
      return a.power ? `鬼タイム+${a.power}` : a.sasageru ? `鬼タイム(ササゲール${a.sasageru})` : "鬼タイム";
    case "oniEndStatic":
      return "鬼エンド";
    case "oniEndCast":
      return "鬼エンド詠唱";
    case "sBack":
      return `S・バック(${a.civs.join("/")})`;
    case "oppEntersTapped":
      return a.battle ? "相手マナ/場タップイン" : "相手マナタップイン";
    case "leaveReplaceSacrifice":
      return "離れる時身代わり";
    case "lockShieldTrigger":
      return `${a.civs.join("/")}ST封じ`;
    case "evo":
      if (a.sMax) return "S-MAX進化";
      if (a.noBase) return "禁断スター進化";
      if (a.star) return `スター進化(${[...(a.anyRaces ?? []), ...(a.anyCivs ?? [])].join("/")})`;
      return `進化(${a.race ?? a.civs?.join("/") ?? ""})`;
    case "gZero":
      return a.handOnlySelf ? "マスターG・G・G" : `G・ゼロ(${a.race ?? a.civ}${a.count})`;
    case "costReduce":
      return `${a.minCost ? `コスト${a.minCost}以上` : ""}${a.race ?? (a.cardType === "spell" ? "呪文" : "")}軽減-${a.amount}`;
    case "revChange":
      return `革命チェンジ(${a.civs ? a.civs.join("/") : ""}${a.minPower ? `パワー${a.minPower}+` : ""}${a.minCost ? `${a.minCost}+` : ""}${a.race ?? ""})`;
    case "auraUnblockable":
      return `${a.race}アンブロック`;
    case "manaSummonOnce":
      return `マナ召喚(${a.race})`;
    case "mustBeChosen":
      return "対象誘導";
    case "megaLastBurst":
      return "メガ・ラスト・バースト";
    case "ultraSaver":
      return `ウルトラ・セイバー(${a.race})`;
    case "battleRedirect":
      return `バトル肩代わり(${a.race})`;
    case "oppLimit":
      return `${a.requiresEvo ? "進化時" : ""}相手${a.what === "spell" ? "呪文" : "召喚"}${a.max}回制限`;
    case "fieldUnderOnCast":
      return `${a.race}下敷き+1ドロー`;
    case "ignoreSpellLocks":
      return `${a.races.join("/")}呪文ロック無視`;
    case "mugetsu":
      return a.trigger === "madoguPlay" ? `夢幻無月の門(${a.count})` : `無月の門・絶(${a.count})`;
    case "untargetableByOppSpell":
      return "呪文アンタッチャブル";
    case "winOnDeckOut":
      return "山札切れ特殊勝利";
    case "oppManaUntapLimit":
      return `相手マナアンタップ${a.max}制限`;
    case "selfCostReduce":
      return {
        perOwnElement: `自エレメント軽減-${a.amount}`,
        graveNonCreatureCount: `墓地非C軽減-${a.amount}`,
        handAtMost: `G・G・G軽減-${a.amount}`,
        perAttackedCreature: `攻撃数軽減-${a.amount}`,
      }[a.when];
    case "invasion":
      return `侵略(${a.civs.join("/")}${a.race})`;
    case "blockGStrikeWhileAttacking":
      return "攻撃中GS封じ";
    case "pandoraShift":
      return `パンドラ・シフト(${a.cost})`;
    case "summonFromHyperspatial":
      return "超次元召喚";
    case "balchuris":
      return "バルチュリス宣言";
    case "sasageru":
      return `ササゲール${a.amount}`;
    case "bad":
      return `B・A・D ${a.amount}`;
    case "bads":
      return `B・A・D・S ${a.amount}`;
    case "auraSpeedAttacker":
      return `${[...(a.races ?? []), ...(a.civs ?? [])].join("/")}SA付与`;
    case "noUntap":
      return "アンタップしない";
    case "sinkalize":
      return "シンカライズ";
    case "cryMax":
      return "CRY-S-MAX";
    case "deckToGraveyard":
      return "山札→墓地置換";
    case "needsCards":
      return `${a.n}枚未満で攻撃不可`;
    case "lossReplaceEvolve":
      return "敗北時進化置換";
    case "leaveReplaceDiscard":
      return "離れる時手札捨て";
    case "untapUnderOnLeave":
      return "離れた時下をアンタップ";
    case "shieldCostReduce":
      return `盾選択軽減(${a.max})`;
    case "gBreaker":
      return "G・ブレイカー";
    case "oppCannotAttackEnteredTurn":
      return "相手召喚酔い強制";
    case "rev2ShieldTrigger":
      return "革命2(ST)";
    case "rev0Static":
      return "革命0(強化)";
    case "rev0FreeSummon":
      return "革命0(タダ召喚)";
    case "grantSympathy":
      return `${a.race}にシンパシー(${a.per})付与`;
    case "enteredCannotAttackUnlessRace":
      return `${a.race}以外は出たターン攻撃不可`;
    case "auraGrant":
      return `${a.races.join("/")}に${a.grants.map((g) => (g === "slayer" ? "スレイヤー" : g === "blocker" ? "ブロッカー" : g)).join("/")}付与`;
    case "rainbowManaFor":
      return `${a.race}は全文明マナ`;
    case "gyakutenCast":
      return `逆転撃(${a.civs.join("")}${a.cost})`;
    case "ninjaStrike":
      return `ニンジャ・ストライク${a.mana}${a.civs.length ? `(${a.civs.join("/")})` : ""}`;
    case "oppFreePlaySummon":
      return "相手のタダ出しに反応して召喚";
    case "oppCannotAttackPlayerEnteredTurn":
      return "相手は出たターン自分を攻撃不可";
    case "abyssRush":
      return "アビスラッシュ";
  }
}

/** Abilities granted by a card underneath an evolution creature via 超魂X (every ability after the 超魂X marker). */
export function hyperSoulAbilities(card: { abilities: Ability[] }): Ability[] {
  const idx = card.abilities.findIndex((a) => a.kind === "hyperSoulX");
  return idx >= 0 ? card.abilities.slice(idx + 1) : [];
}
