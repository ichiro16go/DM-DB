/**
 * Abilities the simulator understands, and the table that turns ability text into them.
 * Rules come from the official reminder texts (see docs/sim-phase2-design.md).
 *
 * A card is playable only if EVERY ability line matches this table; unknown lines are reported,
 * never silently ignored. Phase 3 (effects) extends the same table.
 */
import type { Civ } from "./cards.js";
import type { Condition, Effect, Trigger } from "./effects/types.js";

export type GrantedKeyword = "speedAttacker" | "slayer" | "blocker" | "wBreaker";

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
      oncePerTurn?: boolean;
      oncePerGame?: "finalDeclaration";
      condition?: Condition;
      conditionRace?: string;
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
    }
  /** 条件付きスピードアタッカー (鬼星の絆 フウジン天＆ライジン天) */
  | { kind: "conditionalSa"; when: "oppNoShields" }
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
  /** 常在呪文ロック: opponent cannot cast spells (optionally cost <= maxCost) */
  | { kind: "lockOppSpells"; maxCost?: number }
  /** 鬼タイム：自分と相手のシールドの数が合計6つ以下なら発揮する常在能力 */
  | { kind: "oniTime"; scope: "self" | "ownCivs"; civs?: Civ[]; power?: number; grants?: GrantedKeyword[]; sasageru?: number }
  /** 鬼エンド：シールドが1つもないプレイヤーがいれば発揮する常在能力 */
  | { kind: "oniEndStatic"; grants: GrantedKeyword[] }
  /** 鬼エンド：攻撃時、手札からコストを支払わずに唱える呪文 (百鬼の邪王門) */
  | { kind: "oniEndCast"; requiredManaCivs: Civ[] }
  /** S・バック：指定文明のカードをシールドから手札に加える時、それを捨ててコストを支払わずに実行 */
  | { kind: "sBack"; civs: Civ[] }
  /** 相手のカードがマナゾーンやバトルゾーンにタップして置かれる・出る */
  | { kind: "oppEntersTapped"; mana?: boolean; battle?: boolean }
  /** 離れる時、かわりに自分の他のクリーチャーを1体破壊してもよい (アーテル・ゴルギーニ) */
  | { kind: "leaveReplaceSacrifice" }
  /** バトルゾーンにある間、指定文明のカードのS・トリガーを誰も使えない (ギガボルバ) */
  | { kind: "lockShieldTrigger"; civs: Civ[] }
  /** 通常進化: must evolve onto a matching creature on board */
  | { kind: "evo"; race?: string; civs?: Civ[] }
  /** G・ゼロ: free summon when condition on board is met */
  | { kind: "gZero"; race: string; count: number }
  /** 常在コスト軽減 (アシステスト・シネラリア / クロカミ等) */
  | { kind: "costReduce"; amount: number; race?: string; cardType: "any" | "spell" | "creature" }
  /** 革命チェンジ: on attack of matching creature, swap with this card from hand */
  | { kind: "revChange"; race?: string; minCost?: number }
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
  | { kind: "oppLimit"; what: "spell" | "creature"; max: number; requiresEvo?: boolean };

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
    re: /^相手のシールドがなければ、このクリーチャーに「スピードアタッカー」を与える。$/,
    make: () => ({ kind: "conditionalSa", when: "oppNoShields" }),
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
    re: /^鬼エンド\s*[:：]\s*クリーチャーが攻撃する時、シールドが1つもないプレイヤーがいて、自分のマナゾーンに(.+?)文明があれば、この呪文を自分の手札からコストを支払わずに唱えてもよい。$/,
    make: (m) => ({ kind: "oniEndCast", requiredManaCivs: parseCivList(m[1]!) }),
  },
  {
    re: /^S・バック\s*[:：]\s*(.+)$/,
    make: (m) => ({ kind: "sBack", civs: parseCivList(m[1]!) }),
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
    re: /^進化\s*[:：]\s*(.+?)・クリーチャー1体の上に置く。$/,
    make: (m) => ({ kind: "evo", race: m[1]!.trim() }),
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
  oppEnter: "相手が出た時",
  attack: "攻撃する時",
  attackEnd: "攻撃の終わり",
  block: "ブロックした時",
  destroyed: "破壊された時",
  shieldAdded: "シールド追加時",
  oppGraveAdded: "相手墓地追加時",
  turnStart: "ターンのはじめ",
  turnEnd: "ターンの終わり",
  oppTurnStart: "相手のターンのはじめ",
  oppTurnEnd: "相手のターンの終わり",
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
      return a.maxCost !== undefined ? `コスト${a.maxCost}以下呪文ロック` : "呪文ロック";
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
      return `進化(${a.race ?? a.civs?.join("/") ?? ""})`;
    case "gZero":
      return `G・ゼロ(${a.race}${a.count})`;
    case "costReduce":
      return `${a.race ?? (a.cardType === "spell" ? "呪文" : "")}軽減-${a.amount}`;
    case "revChange":
      return `革命チェンジ(${a.minCost ? `${a.minCost}+` : ""}${a.race ?? ""})`;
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
  }
}

/** Abilities granted by a card underneath an evolution creature via 超魂X (every ability after the 超魂X marker). */
export function hyperSoulAbilities(card: { abilities: Ability[] }): Ability[] {
  const idx = card.abilities.findIndex((a) => a.kind === "hyperSoulX");
  return idx >= 0 ? card.abilities.slice(idx + 1) : [];
}
