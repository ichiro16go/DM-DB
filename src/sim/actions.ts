import { battlePower, breaks, cannotAttackAny, cannotAttackPlayer, has, type GrantedKeyword } from "./abilities.js";
import { creaturePayment, hasRace, spellFaceOf, type FacePayment, type SimCard, type SimSpellFace } from "./cards.js";
import {
  activeCard,
  cardOf,
  isCreatureOnBoard,
  isElementActive,
  isSealed,
  other,
  type Creature,
  type GameState,
  type ManaSlot,
  type PlayerId,
} from "./state.js";

/** Everything a player can decide. `target` "player" = attack the opponent directly. */
export type Action =
  | { type: "charge"; iid: number }
  | { type: "skipCharge" }
  | { type: "summon"; iid: number; mana?: number[]; on?: number; bad?: boolean; sacrifices?: number[]; shields?: number }
  | { type: "summonFromMana"; iid: number; source: number; mana?: number[]; on?: number }
  | { type: "summonFromHyperspatial"; iid: number; mana?: number[]; on?: number }
  | { type: "abyssRush"; iid: number; mana?: number[] }
  | { type: "pandoraShift"; iid: number; mana?: number[] }
  | { type: "cast"; iid: number; mana?: number[]; bads?: boolean }
  | { type: "playCastle"; iid: number; mana?: number[] }
  | { type: "playElement"; iid: number; mana?: number[] }
  | { type: "endMain" }
  | { type: "attack"; attacker: number; target: "player" | number }
  | { type: "endAttack" }
  | { type: "revChange"; iid: number }
  | { type: "noRevChange" }
  | { type: "invade"; iid: number }
  | { type: "doneInvasion" }
  | { type: "useDdd"; iid: number; mana?: number[]; on?: number }
  | { type: "doneDdd" }
  | { type: "useCounter"; iid: number }
  | { type: "doneCounter" }
  | { type: "block"; blocker: number }
  | { type: "noBlock" }
  | { type: "redirectBattle"; iid: number }
  | { type: "noRedirectBattle" }
  | { type: "breakShield"; index: number }
  | { type: "save"; iid: number } // シールド・セイバー: destroy it instead of the shield
  | { type: "noSave" }
  | { type: "useSBack"; iid: number; discard: number }
  | { type: "noSBack" }
  | { type: "leaveSave"; sacrifice: number }
  | { type: "noLeaveSave" }
  | { type: "pickEvoBase"; on: number }
  | { type: "noEvoBase" }
  | { type: "fieldUnder"; field: number }
  | { type: "noFieldUnder" }
  | { type: "useMugetsu"; iid: number }
  | { type: "doneMugetsu" }
  | { type: "useTrigger"; iid: number; as?: "creature" | "spell" }
  | { type: "doneTriggers" }
  // while resolving effects (phase "effect")
  | { type: "resolve"; id: number }
  | { type: "yes" }
  | { type: "no" }
  | { type: "mode"; index: number }
  | { type: "chooseNumber"; n: number }
  | { type: "pick"; iid: number }
  | { type: "donePicking" };

/**
 * Choose untapped mana to pay for `card`: `cost` cards, with at least one card of each of the
 * card's civilizations. Returns the mana iids, or null if it cannot be paid.
 * Civ requirements are matched with backtracking (a multi-colored mana card covers one civ);
 * the rest is filled with the cards least useful for paying other civs later.
 */
export function planPayment(s: GameState, mana: ManaSlot[], card: FacePayment): number[] | null {
  if (card.cost <= 0) return [];
  const free = mana.filter((m) => !m.tapped).map((m) => ({ iid: m.iid, civs: cardOf(s, m.iid).civs as string[] }));
  if (free.length < card.cost) return null;
  const need = [...new Set(card.civs)];
  const needCount = Math.min(need.length, card.cost);
  const used = new Set<number>();
  // Prefer mana cards with fewer civilizations for requirements (keep flexible ones).
  const byFlex = [...free].sort((a, b) => a.civs.length - b.civs.length);
  const assign = (i: number, matched: number): boolean => {
    if (matched === needCount) return true;
    if (need.length - i < needCount - matched) return false;
    // Try assigning need[i] to an unused mana card
    for (const m of byFlex) {
      if (used.has(m.iid) || !m.civs.includes(need[i]!)) continue;
      used.add(m.iid);
      if (assign(i + 1, matched + 1)) return true;
      used.delete(m.iid);
    }
    // If cost < need.length (cost-reduced multicolor), allow skipping need[i] as long as enough civs remain
    if (needCount < need.length && assign(i + 1, matched)) return true;
    return false;
  };
  if (!assign(0, 0)) return null;
  // Fill the remaining cost: tap the civs we have most of first.
  const civCount = new Map<string, number>();
  for (const m of free) for (const c of m.civs) civCount.set(c, (civCount.get(c) ?? 0) + 1);
  const score = (civs: string[]) => (civs.length === 0 ? Infinity : Math.min(...civs.map((c) => civCount.get(c) ?? 0)));
  const rest = free.filter((m) => !used.has(m.iid)).sort((a, b) => score(b.civs) - score(a.civs) || a.iid - b.iid);
  for (const m of rest) {
    if (used.size >= card.cost) break;
    used.add(m.iid);
  }
  return used.size === card.cost ? [...used] : null;
}

function staticCostReduction(
  s: GameState,
  p: PlayerId,
  races: readonly string[] | undefined,
  cardType: "creature" | "spell" | "any",
  cost?: number,
): number {
  let total = 0;
  for (const c of s.players[p].battle) {
    if (isSealed(c)) continue;
    for (const a of activeCard(s, c.iid).abilities) {
      if (a.kind !== "costReduce") continue;
      if (a.cardType !== "any" && a.cardType !== cardType) continue;
      if (a.race && !hasRace(races, a.race)) continue;
      if (a.minCost !== undefined && (cost ?? 0) < a.minCost) continue;
      total += a.amount;
    }
  }
  return total;
}

/** Active (unsealed) abilities of `kind` on `p`'s battle-zone elements. */
function ownStatic<K extends import("./abilities.js").AbilityKind>(
  s: GameState,
  p: PlayerId,
  kind: K,
): Extract<import("./abilities.js").Ability, { kind: K }>[] {
  const out: Extract<import("./abilities.js").Ability, { kind: K }>[] = [];
  for (const c of s.players[p].battle) {
    if (!isElementActive(c)) continue;
    for (const a of activeCard(s, c.iid).abilities) if (a.kind === kind) out.push(a as Extract<import("./abilities.js").Ability, { kind: K }>);
  }
  return out;
}

/**
 * 流星アーシュ: シンパシー granted to `card` in `p`'s hand — 1 less per own `per` (e.g. ドラゴン) creature.
 * Every source grants its own シンパシー and they add up: 2 アーシュ (both ドラゴン) make a card cost 2 × 2 = 4 less.
 */
function grantedSympathy(s: GameState, p: PlayerId, races: readonly string[] | undefined): number {
  const grants = ownStatic(s, p, "grantSympathy").filter((a) => hasRace(races, a.race));
  let total = 0;
  for (const { per } of grants) {
    total += s.players[p].battle.filter((c) => isCreatureOnBoard(s, c) && hasRace(activeCard(s, c.iid).races, per)).length;
  }
  return total;
}

/** 地封院ギャイ: `p` may tap mana as if it had every civilization when playing a card of these races. */
export const rainbowManaFor = (s: GameState, p: PlayerId, races: readonly string[] | undefined) =>
  ownStatic(s, p, "rainbowManaFor").some((a) => hasRace(races, a.race));

/** Total ササゲール value on a battle-zone element `iid` (including 鬼タイム ササゲール when active). */
export function sasageruValue(s: GameState, iid: number): number {
  const owner = s.instances[iid]!.owner;
  const c = s.players[owner].battle.find((x) => x.iid === iid);
  if (!c || isSealed(c)) return 0;
  let total = 0;
  for (const a of activeCard(s, iid).abilities) {
    if (a.kind === "sasageru") total += a.amount;
    if (a.kind === "oniTime" && a.sasageru && isOniTime(s)) total += a.sasageru;
  }
  return total;
}

/** Cards in `p`'s hand other than `card` (G・G・G counts the hand without the card being played). */
function otherHandCards(s: GameState, p: PlayerId, card: SimCard): number {
  const hand = s.players[p].hand;
  return hand.length - (hand.some((iid) => cardOf(s, iid) === card) ? 1 : 0);
}

/** Summon payment for `card` by `p` after G・ゼロ, B・A・D, ササゲール, and active/static cost discounts (minimum cost 1 when discounted). */
export function effectiveCreaturePayment(
  s: GameState,
  p: PlayerId,
  card: SimCard,
  opts?: { bad?: boolean; sacrifices?: number[]; shields?: number },
): FacePayment {
  for (const a of card.abilities) {
    if (a.kind === "gZero") {
      if (a.handOnlySelf) {
        if (otherHandCards(s, p, card) === 0 && s.players[p].hand.some((iid) => cardOf(s, iid) === card)) return { cost: 0, civs: [] };
        continue;
      }
      const cnt = s.players[p].battle.filter((c) => {
        if (!isElementActive(c)) return false;
        const ac = activeCard(s, c.iid);
        if (a.civ) return isCreatureOnBoard(s, c) && ac.civs.includes(a.civ);
        return a.race !== undefined && hasRace(ac.races, a.race);
      }).length;
      if (cnt >= a.count) return { cost: 0, civs: [] };
    }
  }
  const base = creaturePayment(card);
  let discount = staticCostReduction(s, p, card.races, "creature", base.cost);
  for (const a of card.abilities) {
    if (a.kind === "selfCostReduce") {
      if (a.when === "graveNonCreatureCount") {
        const nonC = s.players[p].graveyard.filter((gid) => cardOf(s, gid).type !== "creature").length;
        if (nonC >= (a.count ?? 0)) discount += a.amount;
      } else if (a.when === "perOwnElement") {
        const elems = s.players[p].battle.filter((c) => isElementActive(c)).length;
        discount += elems * a.amount;
      } else if (a.when === "handAtMost") {
        if (otherHandCards(s, p, card) <= (a.count ?? 0)) discount += a.amount;
      } else if (a.when === "perAttackedCreature") {
        // attacks declared this turn (a creature attacking twice counts twice; rare enough to ignore)
        if (s.active === p) discount += s.attacksThisTurn[p] * a.amount;
      }
    }
    if (opts?.bad && a.kind === "bad") discount += a.amount;
    if (opts?.shields && a.kind === "shieldCostReduce") discount += Math.min(opts.shields, a.max, s.players[p].shields.length);
  }
  if (opts?.sacrifices?.length && hasRace(card.races, "ディスペクター")) {
    for (const sid of opts.sacrifices) discount += sasageruValue(s, sid);
  }
  for (const d of s.costDiscounts) {
    if (d.player !== p) continue;
    if (d.civs && !d.civs.some((c) => base.civs.includes(c))) continue;
    discount += d.amount;
  }
  if (s.players[p].hand.some((iid) => cardOf(s, iid) === card)) discount += grantedSympathy(s, p, card.races);
  // 地封院ギャイ: every mana card counts as every civilization, so no civilization is required
  const civs = rainbowManaFor(s, p, card.races) ? [] : base.civs;
  if (discount <= 0) return { cost: base.cost, civs };
  return { cost: Math.max(1, base.cost - discount), civs };
}

/** Spell payment for `sf` by `p` after static cost reductions and optional B・A・D・S (minimum cost 1). */
export function effectiveSpellPayment(s: GameState, p: PlayerId, sf: SimSpellFace, opts?: { bads?: boolean }): FacePayment {
  let discount = staticCostReduction(s, p, sf.races, "spell", sf.cost);
  if (opts?.bads) {
    for (const a of sf.abilities) if (a.kind === "bads") discount += a.amount;
  }
  const civs = rainbowManaFor(s, p, sf.races) ? [] : sf.civs;
  if (discount <= 0) return { cost: sf.cost, civs };
  return { cost: Math.max(1, sf.cost - discount), civs };
}

/** Payment for playing a G城 / field / tamaseed `card` by `p`. */
export function effectiveCastlePayment(s: GameState, p: PlayerId, card: SimCard): FacePayment {
  const discount = staticCostReduction(s, p, card.races, "any", card.cost);
  const civs = card.creatureCivs ?? card.civs;
  if (discount <= 0) return { cost: card.cost, civs };
  return { cost: Math.max(1, card.cost - discount), civs };
}

/** Eligible 無月の門 (夢幻無月の門 / 無月の門・絶) cards in `p`'s hand or graveyard. */
export function mugetsuCandidates(s: GameState, p: PlayerId, trigger: "madoguPlay" | "eachTurnEnd", used: number[] = []): number[] {
  if (creatureLimitReached(s, p)) return [];
  const pl = s.players[p];
  const boardMadogu = pl.battle.filter((c) => isElementActive(c) && hasRace(activeCard(s, c.iid).races, "魔導具")).length;
  const graveMadogu = pl.graveyard.filter((iid) => {
    const c = cardOf(s, iid);
    return hasRace(c.races, "魔導具") || hasRace(c.spellFace?.races, "魔導具");
  });
  const seen = new Set<string>();
  const out: number[] = [];
  for (const iid of [...pl.hand, ...pl.graveyard]) {
    if (used.includes(iid)) continue;
    const c = cardOf(s, iid);
    if (c.type !== "creature" || seen.has(c.id) || dreamDuplicate(s, p, c)) continue;
    const mg = c.abilities.find((a) => a.kind === "mugetsu" && a.trigger === trigger);
    if (!mg || mg.kind !== "mugetsu") continue;
    const graveCount = graveMadogu.filter((g) => g !== iid).length;
    if (boardMadogu + graveCount < mg.count) continue;
    seen.add(c.id);
    out.push(iid);
  }
  return out;
}

export const isEvolutionCreature = (c: Creature) => !!(c.under && c.under.length > 0);
export const mustEvolve = (card: SimCard) => card.abilities.some((a) => a.kind === "evo" && !a.noBase);
/** 進化クリーチャー (including スター進化 / 禁断スター進化 / S-MAX進化; not NEO) */
export const isEvolutionCard = (card: SimCard) => card.type === "creature" && card.abilities.some((a) => a.kind === "evo");

/** Battle-zone elements an evolution creature may go on: creatures, and tamaseeds with シンカライズ. */
function evoBaseOk(s: GameState, c: Creature): boolean {
  if (isCreatureOnBoard(s, c)) return true;
  const ac = activeCard(s, c.iid);
  return isElementActive(c) && ac.type === "tamaseed" && has(ac, "sinkalize");
}

/** モモキングダムX: fewer cards in it than required → cannot attack and cannot be chosen by the opponent. */
export function lacksCards(card: SimCard, c: Creature): boolean {
  const need = card.abilities.find((a) => a.kind === "needsCards");
  return !!need && need.kind === "needsCards" && 1 + (c.under?.length ?? 0) < need.n;
}

/** カレイコの黒像: cards put from a deck into a zone other than the hand go to the graveyard instead. */
export const deckToGraveyardActive = (s: GameState) =>
  ([0, 1] as PlayerId[]).some((p) => s.players[p].battle.some((c) => isElementActive(c) && has(activeCard(s, c.iid), "deckToGraveyard")));

/** ドリーム・クリーチャー: `p` already has a creature of the same name in the battle zone, so `card` cannot enter. */
export function dreamDuplicate(s: GameState, p: PlayerId, card: SimCard): boolean {
  return !!card.dream && s.players[p].battle.some((c) => isCreatureOnBoard(s, c) && activeCard(s, c.iid).name === card.name);
}

/** True when opponent's per-turn creature entry limit (一音の妖精 / クリン・ラビィ等) prevents `p` from putting more creatures into battle. */
export function creatureLimitReached(s: GameState, p: PlayerId): boolean {
  const opp = other(p);
  // キャンベロ: 「次の相手のターン中、相手はクリーチャーを1体までしか出せない」 (active once that turn has started)
  for (const l of s.playerLocks) {
    if (l.player === p && l.kind === "creatureLimit" && !l.pending && s.creaturesEnteredThisTurn[p] >= (l.max ?? 1)) return true;
  }
  for (const c of s.players[opp].battle) {
    for (const a of activeCard(s, c.iid).abilities) {
      if (a.kind === "oppLimit" && a.what === "creature" && (!a.requiresEvo || isEvolutionCreature(c))) {
        if (s.creaturesEnteredThisTurn[p] >= a.max) return true;
      }
    }
  }
  return false;
}

/** Cards in `p`'s hand that can 革命チェンジ with attacking creature `attackerIid` (deduplicated by card id). */
export function revChangeCandidates(s: GameState, p: PlayerId, attackerIid: number): number[] {
  if (creatureLimitReached(s, p)) return [];
  if (!s.pendingAttack || !s.players[p].battle.some((c) => c.iid === attackerIid)) return [];
  const declaredHand = s.pendingAttack.handAtDeclare[p];
  const atk = activeCard(s, attackerIid);
  const seen = new Set<string>();
  const out: number[] = [];
  for (const iid of s.players[p].hand) {
    if (!declaredHand.includes(iid)) continue;
    const c = cardOf(s, iid);
    if (seen.has(c.id) || dreamDuplicate(s, p, c)) continue;
    const rc = c.abilities.find((a) => a.kind === "revChange");
    if (!rc || rc.kind !== "revChange") continue;
    if (rc.minCost !== undefined && atk.cost < rc.minCost) continue;
    if (rc.race && !hasRace(atk.races, rc.race)) continue;
    if (rc.civs && !rc.civs.some((civ) => atk.civs.includes(civ))) continue;
    if (rc.minPower !== undefined && currentPower(s, attackerIid, false) < rc.minPower) continue;
    seen.add(c.id);
    out.push(iid);
  }
  return out;
}

/** Cards eligible to 侵略 / S級侵略 onto attacking creature `attackerIid` (deduplicated by card id). */
export function invasionCandidates(s: GameState, p: PlayerId, attackerIid: number): number[] {
  if (creatureLimitReached(s, p)) return [];
  const pa = s.pendingAttack;
  if (!pa || !s.players[p].battle.some((c) => c.iid === attackerIid && isCreatureOnBoard(s, c))) return [];
  const atk = activeCard(s, attackerIid);
  const pl = s.players[p];
  const used = pa.invasionUsed ?? [];
  const declaredHand = pa.handAtDeclare[p];
  const seen = new Set<string>();
  const out: number[] = [];
  const checkZone = (zone: "hand" | "graveyard" | "hyperspatial", list: number[]) => {
    for (const iid of list) {
      if (used.includes(iid)) continue;
      if (zone === "hand" && !declaredHand.includes(iid)) continue;
      const c = cardOf(s, iid);
      if (c.type !== "creature" || seen.has(c.id) || dreamDuplicate(s, p, c)) continue;
      const inv = c.abilities.find((a) => a.kind === "invasion");
      if (!inv || inv.kind !== "invasion" || !inv.zones.includes(zone)) continue;
      if (!atk.civs.some((civ) => inv.civs.includes(civ))) continue;
      // 「侵略：火のクリーチャー」: any creature of the civilization
      if (inv.race !== "クリーチャー" && !hasRace(atk.races, inv.race)) continue;
      if (inv.minCost !== undefined && atk.cost < inv.minCost) continue;
      seen.add(c.id);
      out.push(iid);
    }
  };
  checkZone("hand", pl.hand);
  checkZone("graveyard", pl.graveyard);
  checkZone("hyperspatial", pl.hyperspatial);
  return out;
}

/** Payment spec for パンドラ・シフト on `card`, or null. */
export function pandoraShiftPayment(card: SimCard): FacePayment | null {
  const ps = card.abilities.find((a) => a.kind === "pandoraShift");
  return ps && ps.kind === "pandoraShift" ? { cost: ps.cost, civs: ps.civs } : null;
}

/** Cards in `p`'s hand (present at attack declaration) that can be played via D・D・D right now (deduplicated by card id). */
export function dddCandidates(s: GameState, p: PlayerId): number[] {
  if (creatureLimitReached(s, p) || !s.pendingAttack) return [];
  const me = s.players[p];
  const declaredHand = s.pendingAttack.handAtDeclare[p];
  const seen = new Set<string>();
  const out: number[] = [];
  for (const iid of me.hand) {
    if (!declaredHand.includes(iid)) continue;
    const c = cardOf(s, iid);
    if (c.type !== "creature" || seen.has(c.id) || dreamDuplicate(s, p, c)) continue;
    const pay = dddPayment(c);
    if (!pay || planPayment(s, me.mana, pay) === null) continue;
    if (mustEvolve(c) && evoTargets(s, p, c).length === 0) continue;
    seen.add(c.id);
    out.push(iid);
  }
  return out;
}

/** Other creatures on `p`'s board that can be destroyed instead of `leavingIid` leaving (アーテル / ウルトラ・セイバー). */
export function leaveSaveCandidates(s: GameState, p: PlayerId, leavingIid: number): number[] {
  const leavingCard = activeCard(s, leavingIid);
  const selfSac = has(leavingCard, "leaveReplaceSacrifice");
  const out: number[] = [];
  for (const c of s.players[p].battle) {
    if (c.iid === leavingIid) continue;
    if (selfSac) {
      out.push(c.iid);
      continue;
    }
    const oc = activeCard(s, c.iid);
    if (oc.abilities.some((a) => a.kind === "ultraSaver" && hasRace(leavingCard.races, a.race))) {
      out.push(c.iid);
    }
  }
  return out;
}

export const isOniTime = (s: GameState) => s.players[0].shields.length + s.players[1].shields.length <= 6;
export const isOniEnd = (s: GameState) => s.players[0].shields.length === 0 || s.players[1].shields.length === 0;

/** Effective keyword presence for a battle-zone creature `iid` (including 鬼タイム / 鬼エンド / 革命0 / 種族SAオーラ). */
export function effectiveHas(s: GameState, iid: number, kw: GrantedKeyword): boolean {
  const card = activeCard(s, iid);
  if (kw !== "wBreaker" && kw !== "tBreaker" && has(card, kw)) return true;
  if (kw === "wBreaker" && card.abilities.some((a) => a.kind === "breaker" && (a.shields === "all" || a.shields >= 2))) return true;
  if (kw === "tBreaker" && card.abilities.some((a) => a.kind === "breaker" && (a.shields === "all" || a.shields >= 3))) return true;
  const owner = s.instances[iid]!.owner;
  if (kw === "speedAttacker") {
    for (const c of s.players[owner].battle) {
      if (isSealed(c)) continue;
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind !== "auraSpeedAttacker") continue;
        if (a.races?.some((r) => hasRace(card.races, r)) || a.civs?.some((cv) => card.civs.includes(cv))) return true;
      }
    }
  }
  // 熊田すず: 自分の生徒会組すべてに「スレイヤー」を与える
  if (ownStatic(s, owner, "auraGrant").some((a) => a.grants.includes(kw) && a.races.some((r) => hasRace(card.races, r)))) return true;
  if (s.players[owner].shields.length === 0) {
    for (const a of card.abilities) {
      if (a.kind === "rev0Static" && a.grants?.includes(kw)) return true;
    }
  }
  if (isOniTime(s)) {
    for (const a of card.abilities) {
      if (a.kind === "oniTime" && a.scope === "self" && a.grants?.includes(kw)) return true;
    }
    for (const c of s.players[owner].battle) {
      if (isSealed(c)) continue;
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind === "oniTime" && a.scope === "ownCivs" && a.grants?.includes(kw) && (!a.civs || card.civs.some((civ) => a.civs!.includes(civ)))) {
          return true;
        }
      }
    }
  }
  if (isOniEnd(s)) {
    for (const a of card.abilities) {
      if (a.kind === "oniEndStatic" && a.grants.includes(kw)) return true;
    }
  }
  return false;
}

/** Effective shield break count for a battle-zone creature `iid` (including G・ブレイカー / 鬼タイム / 革命0). */
export function effectiveBreaks(s: GameState, iid: number, shieldsLeft: number, power?: number): number {
  const card = activeCard(s, iid);
  if (has(card, "gBreaker") || s.modifiers.some((m) => m.iid === iid && m.kind === "gBreaker")) return shieldsLeft;
  let n = breaks(card, shieldsLeft, power);
  if (effectiveHas(s, iid, "wBreaker")) n = Math.max(n, Math.min(2, shieldsLeft));
  if (effectiveHas(s, iid, "tBreaker")) n = Math.max(n, Math.min(3, shieldsLeft));
  return n;
}

/** True when any creature on either board blocks S・トリガー for `card`'s civilizations (e.g. ギガボルバ). */
export function shieldTriggerLocked(s: GameState, card: SimCard): boolean {
  for (const p of [0, 1] as PlayerId[]) {
    for (const c of s.players[p].battle) {
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind === "lockShieldTrigger" && card.civs.some((civ) => a.civs.includes(civ))) return true;
      }
    }
  }
  return false;
}

/** True when `p` can cast `iid` from hand as a 鬼エンド attack counter (e.g. 百鬼の邪王門). */
export function canUseOniEndCast(s: GameState, p: PlayerId, iid: number): boolean {
  if (!isOniEnd(s)) return false;
  // Must have been in hand (and 鬼エンド met) at the moment the attack was declared
  if (!s.pendingAttack || !s.pendingAttack.oniEndAtDeclare || !s.pendingAttack.handAtDeclare[p].includes(iid)) return false;
  const card = cardOf(s, iid);
  const sf = spellFaceOf(card);
  // 一王二命三眼槍の封: a tamaseed played this way
  const abilities = card.type === "tamaseed" ? card.abilities : sf && !spellsLocked(s, p, sf) ? sf.abilities : [];
  const ab = abilities.find((a) => a.kind === "oniEndCast");
  if (!ab || ab.kind !== "oniEndCast") return false;
  const mana = s.players[p].mana;
  return ab.requiredManaCivs.every((civ) => mana.some((m) => cardOf(s, m.iid).civs.includes(civ)));
}

/** ファイナル革命 (オーパーツ銃): `p` cannot use (実行) cards of this cost now. */
export const costLocked = (s: GameState, p: PlayerId, cost: number) =>
  s.playerLocks.some((l) => l.player === p && l.kind === "cannotPlayCost" && l.cost === cost);

export type CounterKind = "oniEnd" | "gyakuten" | "ninja";

/**
 * How `p` may use hand card `iid` in the counter step of the current attack (it must have been in hand at the declaration):
 *   - oniEnd: 鬼エンド casting (百鬼の邪王門 等), either player
 *   - gyakuten: 逆転撃 — the defender, when the attack targets the player, once per attack
 *   - ninja: ニンジャ・ストライク — the defender with enough mana (and the civilizations for ウラ), once per attack
 */
export function counterKind(s: GameState, p: PlayerId, iid: number): CounterKind | null {
  const pa = s.pendingAttack;
  if (!pa || pa.cancelled || !pa.handAtDeclare[p].includes(iid) || !s.players[p].hand.includes(iid)) return null;
  if (canUseOniEndCast(s, p, iid)) return "oniEnd";
  if (p === s.active) return null;
  const card = cardOf(s, iid);
  const sf = spellFaceOf(card);
  if (!pa.gyakutenUsed && pa.target === "player" && sf && sf.abilities.some((a) => a.kind === "gyakutenCast") && !spellsLocked(s, p, sf)) return "gyakuten";
  const ns = card.type === "creature" ? card.abilities.find((a) => a.kind === "ninjaStrike") : undefined;
  if (!pa.ninjaUsed && ns && ns.kind === "ninjaStrike" && !creatureLimitReached(s, p) && !dreamDuplicate(s, p, card) && !costLocked(s, p, card.cost)) {
    const mana = s.players[p].mana;
    if (mana.length >= ns.mana && ns.civs.every((civ) => mana.some((m) => cardOf(s, m.iid).civs.includes(civ)))) return "ninja";
  }
  return null;
}

/** Cards in `p`'s hand that can S・バック by discarding `shieldIid` (deduplicated by card id). */
export function sBackCandidates(s: GameState, p: PlayerId, shieldIid: number): number[] {
  const shieldCard = cardOf(s, shieldIid);
  const shieldCivs = shieldCard.civs;
  const seen = new Set<string>();
  const out: number[] = [];
  for (const iid of s.players[p].hand) {
    if (iid === shieldIid) continue;
    const c = cardOf(s, iid);
    if (seen.has(c.id)) continue;
    const sb = c.abilities.find((a) => a.kind === "sBack");
    if (!sb || sb.kind !== "sBack") continue;
    if (!shieldCivs.some((civ) => sb.civs.includes(civ)) && !sb.races?.some((r) => hasRace(shieldCard.races, r))) continue;
    const sf = spellFaceOf(c);
    if (c.type === "spell" && sf && spellsLocked(s, p, sf)) continue;
    seen.add(c.id);
    out.push(iid);
  }
  return out;
}

/** Is `mana` (explicit iids) a valid payment for `card`? */
export function validPayment(s: GameState, slots: ManaSlot[], card: FacePayment, mana: number[]): boolean {
  if (new Set(mana).size !== mana.length || mana.length !== card.cost) return false;
  const chosen = mana.map((iid) => slots.find((m) => m.iid === iid));
  if (chosen.some((m) => !m || m.tapped)) return false;
  return planPayment(s, chosen as ManaSlot[], card) !== null;
}

/** What `a` makes the active player pay by tapping mana, or null when the action has no mana payment. */
export function actionPayment(s: GameState, a: Action): FacePayment | null {
  const p = s.active;
  switch (a.type) {
    case "summon":
      return effectiveCreaturePayment(s, p, cardOf(s, a.iid), { bad: a.bad, sacrifices: a.sacrifices, shields: a.shields });
    case "summonFromMana":
    case "summonFromHyperspatial":
    case "abyssRush":
      return effectiveCreaturePayment(s, p, cardOf(s, a.iid));
    case "cast": {
      const sf = spellFaceOf(cardOf(s, a.iid));
      return sf ? effectiveSpellPayment(s, p, sf, { bads: a.bads }) : null;
    }
    case "playCastle":
    case "playElement":
      return effectiveCastlePayment(s, p, cardOf(s, a.iid));
    case "pandoraShift":
      return pandoraShiftPayment(cardOf(s, a.iid));
    case "useDdd":
      return dddPayment(cardOf(s, a.iid));
    default:
      return null;
  }
}

export interface ManaChoice {
  payment: FacePayment;
  /** untapped mana the player may tap */
  candidates: number[];
  /** the payment the engine would make by itself */
  suggested: number[];
}

/**
 * The mana choice `a` offers, or null when there is nothing to choose: no mana to tap, or every valid payment
 * taps the same cards (copies of one card are interchangeable).
 *
 * Checking single swaps from one valid payment is enough: valid payments are the bases of a matroid, so any
 * other valid payment can be reached through valid single swaps.
 */
export function manaChoice(s: GameState, a: Action): ManaChoice | null {
  const payment = actionPayment(s, a);
  if (!payment || payment.cost <= 0) return null;
  const slots = s.players[s.active].mana;
  const suggested = planPayment(s, slots, payment);
  if (!suggested) return null;
  const candidates = slots.filter((m) => !m.tapped).map((m) => m.iid);
  const unused = candidates.filter((iid) => !suggested.includes(iid));
  const hasOther = suggested.some((out) =>
    unused.some(
      (into) =>
        cardOf(s, into).id !== cardOf(s, out).id &&
        validPayment(s, slots, payment, [...suggested.filter((x) => x !== out), into]),
    ),
  );
  return hasOther ? { payment, candidates, suggested } : null;
}

/** Current battle power: printed power, its abilities, and temporary modifiers (「このターン、+N」). */
export function currentPower(s: GameState, iid: number, attacking: boolean): number {
  const card = activeCard(s, iid);
  let p = battlePower(card, attacking);
  const owner = s.instances[iid]!.owner;
  if (s.players[owner].shields.length === 0) {
    for (const a of card.abilities) if (a.kind === "rev0Static" && a.power) p += a.power;
  }
  if (isOniTime(s)) {
    for (const a of card.abilities) if (a.kind === "oniTime" && a.scope === "self" && a.power) p += a.power;
  }
  for (const m of s.modifiers) if (m.iid === iid && m.kind === "power") p += m.plus ?? 0;
  return p;
}

const hasMod = (s: GameState, iid: number, kind: "cannotAttack" | "cannotBlock" | "speedAttacker") => s.modifiers.some((m) => m.iid === iid && m.kind === kind);

export function spellsLocked(s: GameState, p: PlayerId, spellOrCost?: SimSpellFace | number): boolean {
  const sf = typeof spellOrCost === "object" ? spellOrCost : undefined;
  const spellCost = typeof spellOrCost === "number" ? spellOrCost : sf?.cost;
  // 卍 新世壊 卍: ignore spell locks for 魔導具 / ドルスザク spells
  if (sf?.races?.length) {
    for (const c of s.players[p].battle) {
      if (isSealed(c)) continue;
      for (const a of activeCard(s, c.iid).abilities) {
        if (a.kind === "ignoreSpellLocks" && a.races.some((r) => hasRace(sf.races, r))) return false;
      }
    }
  }
  if (s.playerLocks.some((l) => l.player === p && l.kind === "cannotCastSpells")) return true;
  if (spellCost !== undefined && costLocked(s, p, spellCost)) return true;
  const opp = other(p);
  for (const c of s.players[opp].battle) {
    if (isSealed(c)) continue;
    for (const a of activeCard(s, c.iid).abilities) {
      if (a.kind === "lockOppSpells") {
        if (a.excludeCiv) {
          if (!sf || !sf.civs.includes(a.excludeCiv)) return true;
        } else if (a.maxCost === undefined || spellCost === undefined || spellCost <= a.maxCost) {
          return true;
        }
      }
      if (a.kind === "oppLimit" && a.what === "spell" && (!a.requiresEvo || isEvolutionCreature(c))) {
        if (s.spellsCastThisTurn[p] >= a.max) return true;
      }
    }
  }
  return false;
}

/** Entered the battle zone this turn (summoning sickness; evolution creatures with cards underneath are never sick). */
export const isSick = (s: GameState, c: Creature) => !(c.under && c.under.length > 0) && c.enteredTurn >= s.turn;

/** Eligible evolution bases on `p`'s board for a regular 進化 or NEO / G-NEO evolution card. */
export function evoTargets(s: GameState, p: PlayerId, card: { abilities: import("./abilities.js").Ability[] }): number[] {
  const evo = card.abilities.find((a) => a.kind === "evo");
  if (evo && evo.kind === "evo") {
    if (evo.noBase) return [];
    return s.players[p].battle
      .filter((c) => {
        if (!evoBaseOk(s, c)) return false;
        const bc = activeCard(s, c.iid);
        if (evo.race && !hasRace(bc.races, evo.race)) return false;
        if (evo.civs && !bc.civs.some((civ) => evo.civs!.includes(civ))) return false;
        if (evo.anyRaces || evo.anyCivs) {
          const raceOk = !!evo.anyRaces?.some((r) => hasRace(bc.races, r));
          const civOk = !!evo.anyCivs?.some((cv) => bc.civs.includes(cv));
          if (!raceOk && !civOk) return false;
        }
        return true;
      })
      .map((c) => c.iid);
  }
  const neo = card.abilities.find((a) => a.kind === "neoEvo");
  if (!neo || neo.kind !== "neoEvo") return [];
  return s.players[p].battle.filter((c) => evoBaseOk(s, c) && activeCard(s, c.iid).civs.some((civ) => neo.civs.includes(civ))).map((c) => c.iid);
}

/** D・D・D payment spec of a card, or null. */
export function dddPayment(card: { abilities: import("./abilities.js").Ability[] }): FacePayment | null {
  const d = card.abilities.find((a) => a.kind === "ddd");
  return d && d.kind === "ddd" ? { cost: d.cost, civs: d.civs } : null;
}

/** ジャストダイバー protection still active (cannot be attacked). */
export const isProtected = (s: GameState, c: Creature) => (c.protectedUntilTurn ?? 0) > s.turn;

/**
 * What `c` (the active player's creature) may attack now:
 *   - untapped, and not sick unless スピードアタッカー (or マッハファイター against creatures)
 *   - the opponent (unless it cannot attack players), or a tapped opponent creature;
 *     マッハファイター on the turn it entered: untapped creatures too
 *   - never a creature protected by ジャストダイバー; nothing at all with 攻撃できない
 */
export function attackTargets(s: GameState, c: Creature): ("player" | number)[] {
  if (!isCreatureOnBoard(s, c)) return [];
  for (const l of s.playerLocks) {
    if (l.player === s.active && l.kind === "attackBlockLimit" && s.attacksThisTurn[s.active] >= (l.max ?? 1)) return [];
  }
  const card = activeCard(s, c.iid);
  if (lacksCards(card, c)) return [];
  const ignoreLock = s.players[s.active].battle.some((b) => isElementActive(b) && has(activeCard(s, b.iid), "ignoreCannotAttack"));
  if (c.tapped || cannotAttackAny(card) || (!ignoreLock && hasMod(s, c.iid, "cannotAttack"))) return [];
  // ミラクルステラ: 「このターン、相手のクリーチャーは攻撃できない」 (a lock from the opponent's card)
  if (!ignoreLock && s.playerLocks.some((l) => l.player === s.active && l.kind === "cannotAttack")) return [];
  // ～進封せし大悪魔～: 相手のクリーチャーは出たターン、攻撃できない
  if (
    !ignoreLock &&
    c.enteredTurn === s.turn &&
    s.players[other(s.active)].battle.some((b) => isElementActive(b) && has(activeCard(s, b.iid), "oppCannotAttackEnteredTurn"))
  ) {
    return [];
  }
  // 流星アーシュ: ドラゴンではないクリーチャーは、出たターンに攻撃できない (both players; own source is not ignored)
  if (c.enteredTurn === s.turn) {
    const locks = ([s.active, other(s.active)] as PlayerId[]).flatMap((p) =>
      p !== s.active && ignoreLock ? [] : ownStatic(s, p, "enteredCannotAttackUnlessRace"),
    );
    if (locks.some((a) => !hasRace(card.races, a.race))) return [];
  }
  const sick = isSick(s, c);
  const condSa = card.abilities.some((a) => {
    if (a.kind !== "conditionalSa") return false;
    if (a.when === "oppNoShields") return s.players[other(s.active)].shields.length === 0;
    if (a.when === "handAtMost") return s.players[s.active].hand.length <= (a.count ?? 0);
    if (a.when === "manaCivCount" && a.civ) {
      return s.players[s.active].mana.filter((m) => cardOf(s, m.iid).civs.includes(a.civ!)).length >= (a.count ?? 0);
    }
    return false;
  });
  const speed = effectiveHas(s, c.iid, "speedAttacker") || condSa || hasMod(s, c.iid, "speedAttacker");
  const mach = has(card, "machFighter") && sick;
  if (sick && !speed && !mach) return [];
  const out: ("player" | number)[] = [];
  // 流星のガイアッシュ・カイザー: 相手のクリーチャーは、出たターンに自分を攻撃できない
  const noPlayerThisTurn = !ignoreLock && c.enteredTurn === s.turn && ownStatic(s, other(s.active), "oppCannotAttackPlayerEnteredTurn").length > 0;
  if ((!sick || speed) && !cannotAttackPlayer(card) && !noPlayerThisTurn) out.push("player");
  const untappedOk = mach || (has(card, "canAttackUntapped") && !sick);
  for (const t of s.players[other(s.active)].battle) {
    if (!isCreatureOnBoard(s, t)) continue;
    if (isProtected(s, t) || has(activeCard(s, t.iid), "cannotBeAttacked")) continue;
    if (t.tapped || untappedOk) out.push(t.iid);
  }
  return out;
}

/** 「コストの合計がN以下になるように」: whether picking `iid` keeps the picked cards' total cost within the budget. */
export function pickFitsBudget(s: GameState, pr: { picked: number[]; totalCostMax?: number }, iid: number): boolean {
  if (pr.totalCostMax === undefined) return true;
  const used = pr.picked.reduce((sum, x) => sum + cardOf(s, x).cost, 0);
  return used + cardOf(s, iid).cost <= pr.totalCostMax;
}

/** Creatures of `defender` that may block the attack (blocker: any attack; guardman: attacks on its other creatures). */
export function blockersFor(s: GameState, defender: PlayerId, attacker: number, target: "player" | number): number[] {
  for (const l of s.playerLocks) {
    if (l.player === defender && l.kind === "attackBlockLimit" && s.blocksThisTurn[defender] >= (l.max ?? 1)) return [];
  }
  const atkCard = activeCard(s, attacker);
  if (has(atkCard, "unblockable")) return [];
  const atkOwner = s.instances[attacker]!.owner;
  if (
    s.players[atkOwner].battle.some(
      (c) => isElementActive(c) && activeCard(s, c.iid).abilities.some((a) => a.kind === "auraUnblockable" && hasRace(atkCard.races, a.race)),
    )
  ) {
    return [];
  }
  return s.players[defender].battle
    .filter((c) => isCreatureOnBoard(s, c) && !c.tapped && c.iid !== target && !hasMod(s, c.iid, "cannotBlock"))
    .filter((c) => effectiveHas(s, c.iid, "blocker") || (target !== "player" && has(activeCard(s, c.iid), "guardman")))
    .map((c) => c.iid);
}

/** 「可能なら毎ターン攻撃する」: one of these can still attack, so the attack step cannot end yet. */
export const mustStillAttack = (s: GameState) =>
  s.players[s.active].battle.some((c) => isCreatureOnBoard(s, c) && has(cardOf(s, c.iid), "mustAttack") && attackTargets(s, c).length > 0);

/** シールド・セイバー creatures of `p` (any may be destroyed instead of a shield). */
export const shieldSavers = (s: GameState, p: PlayerId) =>
  s.players[p].battle.filter((c) => isCreatureOnBoard(s, c) && has(cardOf(s, c.iid), "shieldSaver")).map((c) => c.iid);

/**
 * Legal actions for the player who decides now (state.decider). Never empty while the game is running (every phase has a
 * way to move on). Identical cards in hand are listed once (same card id → same outcome).
 */
export function legalActions(s: GameState): Action[] {
  const me = s.players[s.active];
  const opp = s.players[other(s.active)];
  const sameCardOnce = (iids: number[]) => {
    const seen = new Set<string>();
    return iids.filter((iid) => {
      const id = cardOf(s, iid).id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };
  switch (s.phase) {
    case "charge":
      return [...sameCardOnce(me.hand).map((iid): Action => ({ type: "charge", iid })), { type: "skipCharge" }];
    case "main": {
      const out: Action[] = [];
      const limitCreatures = creatureLimitReached(s, s.active);
      const sasageruElems = me.battle
        .map((c) => ({ iid: c.iid, val: sasageruValue(s, c.iid) }))
        .filter((x) => x.val > 0)
        .sort((a, b) => b.val - a.val);
      for (const iid of sameCardOnce(me.hand)) {
        const c = cardOf(s, iid);
        if (!limitCreatures && c.type === "creature" && !costLocked(s, s.active, c.cost) && !dreamDuplicate(s, s.active, c)) {
          const basePay = effectiveCreaturePayment(s, s.active, c);
          const evos = evoTargets(s, s.active, c);
          const pushSummon = (opts?: { bad?: boolean; sacrifices?: number[]; shields?: number }) => {
            if (!mustEvolve(c)) out.push({ type: "summon", iid, ...opts });
            for (const on of evos) out.push({ type: "summon", iid, on, ...opts });
          };
          if (planPayment(s, me.mana, basePay) !== null) pushSummon();
          // グレイテスト・ジャオウガ: choose own shields to reduce the cost (they go to hand when it enters)
          const scr = c.abilities.find((x) => x.kind === "shieldCostReduce");
          if (scr && scr.kind === "shieldCostReduce") {
            for (let k = 1; k <= Math.min(scr.max, me.shields.length); k++) {
              const pay = effectiveCreaturePayment(s, s.active, c, { shields: k });
              if (pay.cost < basePay.cost && planPayment(s, me.mana, pay) !== null) pushSummon({ shields: k });
            }
          }
          // B・A・D summon
          if (has(c, "bad")) {
            const badPay = effectiveCreaturePayment(s, s.active, c, { bad: true });
            if (badPay.cost < basePay.cost && planPayment(s, me.mana, badPay) !== null) {
              pushSummon({ bad: true });
            }
          }
          // ササゲール summon for ディスペクター
          if (hasRace(c.races, "ディスペクター") && sasageruElems.length > 0) {
            const sacs: number[] = [];
            let prevCost = basePay.cost;
            for (const se of sasageruElems) {
              sacs.push(se.iid);
              const sacPay = effectiveCreaturePayment(s, s.active, c, { sacrifices: sacs });
              if (sacPay.cost < prevCost && planPayment(s, me.mana, sacPay) !== null) {
                pushSummon({ sacrifices: sacs.slice() });
                prevCost = sacPay.cost;
              }
              if (has(c, "bad")) {
                const sacBadPay = effectiveCreaturePayment(s, s.active, c, { bad: true, sacrifices: sacs });
                if (sacBadPay.cost < sacPay.cost && planPayment(s, me.mana, sacBadPay) !== null) {
                  pushSummon({ bad: true, sacrifices: sacs.slice() });
                }
              }
            }
          }
        }
        if (c.type === "gCastle" && !costLocked(s, s.active, c.cost) && planPayment(s, me.mana, effectiveCastlePayment(s, s.active, c)) !== null) {
          out.push({ type: "playCastle", iid });
        }
        if ((c.type === "field" || c.type === "tamaseed") && !costLocked(s, s.active, c.cost) && planPayment(s, me.mana, effectiveCastlePayment(s, s.active, c)) !== null) {
          out.push({ type: "playElement", iid });
        }
        const sf = spellFaceOf(c);
        if (sf && !spellsLocked(s, s.active, sf)) {
          const baseSpellPay = effectiveSpellPayment(s, s.active, sf);
          if (planPayment(s, me.mana, baseSpellPay) !== null) out.push({ type: "cast", iid });
          if (sf.abilities.some((a) => a.kind === "bads") && me.hand.length >= 2) {
            const badsPay = effectiveSpellPayment(s, s.active, sf, { bads: true });
            if (badsPay.cost < baseSpellPay.cost && planPayment(s, me.mana, badsPay) !== null) {
              out.push({ type: "cast", iid, bads: true });
            }
          }
        }
        const psPay = pandoraShiftPayment(c);
        if (psPay && planPayment(s, me.mana, psPay) !== null) {
          out.push({ type: "pandoraShift", iid });
        }
      }
      // アビスラッシュ: summon from the graveyard (邪幽 ジャヴェール)
      if (!limitCreatures) {
        for (const iid of sameCardOnce(me.graveyard)) {
          const c = cardOf(s, iid);
          if (c.type !== "creature" || !has(c, "abyssRush") || costLocked(s, s.active, c.cost) || mustEvolve(c)) continue;
          if (planPayment(s, me.mana, effectiveCreaturePayment(s, s.active, c)) !== null) out.push({ type: "abyssRush", iid });
        }
      }
      // Summon from hyperspatial zone (e.g. 超次元の王家)
      if (!limitCreatures) {
        for (const iid of sameCardOnce(me.hyperspatial)) {
          const c = cardOf(s, iid);
          if (c.type !== "creature" || !has(c, "summonFromHyperspatial")) continue;
          if (planPayment(s, me.mana, effectiveCreaturePayment(s, s.active, c)) === null) continue;
          const evos = evoTargets(s, s.active, c);
          if (!mustEvolve(c)) out.push({ type: "summonFromHyperspatial", iid });
          for (const on of evos) out.push({ type: "summonFromHyperspatial", iid, on });
        }
      }
      // Once-per-turn mana summon (e.g. チアスカーレット アカネ)
      if (!limitCreatures) {
        const seenRace = new Set<string>();
        for (const src of me.battle) {
          if (s.manaSummonUsedThisTurn.includes(src.iid)) continue;
          const ms = activeCard(s, src.iid).abilities.find((a) => a.kind === "manaSummonOnce");
          if (!ms || ms.kind !== "manaSummonOnce" || seenRace.has(ms.race)) continue;
          seenRace.add(ms.race);
          const manaIids = sameCardOnce(me.mana.map((m) => m.iid));
          for (const iid of manaIids) {
            const c = cardOf(s, iid);
            if (c.type !== "creature" || !hasRace(c.races, ms.race)) continue;
            // In DM rules, a creature being summoned from mana may tap itself to pay its own cost/civilization.
            if (planPayment(s, me.mana, effectiveCreaturePayment(s, s.active, c)) === null) continue;
            const evos = evoTargets(s, s.active, c);
            if (!mustEvolve(c)) out.push({ type: "summonFromMana", iid, source: src.iid });
            for (const on of evos) out.push({ type: "summonFromMana", iid, source: src.iid, on });
          }
        }
      }
      out.push({ type: "endMain" });
      return out;
    }
    case "attack": {
      const out: Action[] = [];
      for (const c of me.battle) for (const target of attackTargets(s, c)) out.push({ type: "attack", attacker: c.iid, target });
      if (!mustStillAttack(s)) out.push({ type: "endAttack" });
      return out;
    }
    case "revChange": {
      const pa = s.pendingAttack;
      const cands = pa ? revChangeCandidates(s, s.active, pa.attacker) : [];
      return [...cands.map((iid): Action => ({ type: "revChange", iid })), { type: "noRevChange" }];
    }
    case "invasion": {
      const pa = s.pendingAttack;
      const cands = pa ? invasionCandidates(s, s.active, pa.attacker) : [];
      return [...cands.map((iid): Action => ({ type: "invade", iid })), { type: "doneInvasion" }];
    }
    case "ddd": {
      const out: Action[] = [];
      for (const iid of dddCandidates(s, s.active)) {
        const c = cardOf(s, iid);
        if (!mustEvolve(c)) out.push({ type: "useDdd", iid });
        for (const on of evoTargets(s, s.active, c)) out.push({ type: "useDdd", iid, on });
      }
      out.push({ type: "doneDdd" });
      return out;
    }
    case "counter": {
      const dec = s.players[s.decider];
      const declaredHand = s.pendingAttack?.handAtDeclare[s.decider] ?? [];
      const out: Action[] = [];
      for (const iid of sameCardOnce(dec.hand.filter((x) => declaredHand.includes(x)))) {
        if (counterKind(s, s.decider, iid)) out.push({ type: "useCounter", iid });
      }
      out.push({ type: "doneCounter" });
      return out;
    }
    case "sBack": {
      const pending = s.pendingSBacks[0];
      if (!pending) return [{ type: "noSBack" }];
      const limitCreatures = creatureLimitReached(s, pending.player);
      const cands = sBackCandidates(s, pending.player, pending.shield).filter((iid) => !limitCreatures || cardOf(s, iid).type !== "creature");
      return [...cands.map((iid): Action => ({ type: "useSBack", iid, discard: pending.shield })), { type: "noSBack" }];
    }
    case "leaveSave": {
      const pending = s.pendingLeaveSaves[0];
      if (!pending) return [{ type: "noLeaveSave" }];
      const others = leaveSaveCandidates(s, pending.player, pending.iid);
      return [...others.map((sacrifice): Action => ({ type: "leaveSave", sacrifice })), { type: "noLeaveSave" }];
    }
    case "evoBase": {
      const pe = s.pendingEvos[0];
      if (!pe) return [{ type: "noEvoBase" }];
      const card = cardOf(s, pe.iid);
      const bases = evoTargets(s, pe.player, card);
      const out: Action[] = bases.map((on): Action => ({ type: "pickEvoBase", on }));
      if (!mustEvolve(card) || out.length === 0) out.push({ type: "noEvoBase" });
      return out;
    }
    case "fieldUnder": {
      const pf = s.pendingFieldUnder[0];
      if (!pf) return [];
      const alive = pf.fields.filter((fid) => s.players[pf.player].battle.some((c) => c.iid === fid));
      return [...alive.map((field): Action => ({ type: "fieldUnder", field })), { type: "noFieldUnder" }];
    }
    case "mugetsu": {
      const pm = s.pendingMugetsu;
      if (!pm) return [{ type: "doneMugetsu" }];
      const cands = mugetsuCandidates(s, pm.player, pm.trigger, pm.used);
      return [...cands.map((iid): Action => ({ type: "useMugetsu", iid })), { type: "doneMugetsu" }];
    }
    case "battleRedirect": {
      const pb = s.pendingBattle;
      if (!pb) return [{ type: "noRedirectBattle" }];
      return [...pb.candidates.map((iid): Action => ({ type: "redirectBattle", iid })), { type: "noRedirectBattle" }];
    }
    case "block": {
      const pa = s.pendingAttack!;
      return [...blockersFor(s, s.decider, pa.attacker, pa.target).map((blocker): Action => ({ type: "block", blocker })), { type: "noBlock" }];
    }
    case "breakShield":
      return opp.shields.map((_, index): Action => ({ type: "breakShield", index }));
    case "save":
      return [...shieldSavers(s, s.decider).map((iid): Action => ({ type: "save", iid })), { type: "noSave" }];
    case "trigger": {
      const out: Action[] = [];
      const limitCreatures = creatureLimitReached(s, s.decider);
      const gsBlocked =
        s.pendingAttack !== null &&
        s.players[s.active].battle.some(
          (b) => b.iid === s.pendingAttack!.attacker && isCreatureOnBoard(s, b) && has(activeCard(s, b.iid), "blockGStrikeWhileAttacking"),
        );
      for (const iid of s.pendingTriggers) {
        const c = cardOf(s, iid);
        const stLocked = shieldTriggerLocked(s, c);
        if (c.spellFace) {
          const cSt = !stLocked && !limitCreatures && c.abilities.some((a) => a.kind === "shieldTrigger");
          const sSt = !stLocked && !spellsLocked(s, s.decider, c.spellFace) && c.spellFace.abilities.some((a) => a.kind === "shieldTrigger");
          const hasGs = !gsBlocked && (c.abilities.some((a) => a.kind === "gStrike") || c.spellFace.abilities.some((a) => a.kind === "gStrike"));
          if (cSt && sSt) {
            out.push({ type: "useTrigger", iid, as: "creature" }, { type: "useTrigger", iid, as: "spell" });
          } else if (sSt) {
            out.push({ type: "useTrigger", iid, as: "spell" });
          } else if (cSt || hasGs) {
            out.push({ type: "useTrigger", iid });
          }
        } else {
          const sf = spellFaceOf(c);
          const ownShields = s.players[s.decider].shields.length;
          const hasRev2St = ownShields <= 2 && c.abilities.some((a) => a.kind === "rev2ShieldTrigger");
          const hasRev0Free = ownShields === 0 && !limitCreatures && c.abilities.some((a) => a.kind === "rev0FreeSummon");
          const hasSt =
            !stLocked && (c.abilities.some((a) => a.kind === "shieldTrigger") || hasRev2St) && (sf ? !spellsLocked(s, s.decider, sf) : !limitCreatures);
          const hasGs = !gsBlocked && c.abilities.some((a) => a.kind === "gStrike");
          if (hasSt || hasRev0Free || hasGs) out.push({ type: "useTrigger", iid });
        }
      }
      out.push({ type: "doneTriggers" });
      return out;
    }
    case "effect": {
      const pr = s.prompt!;
      switch (pr.type) {
        case "order":
          return pr.options.map((id): Action => ({ type: "resolve", id }));
        case "optional":
          return [{ type: "yes" }, { type: "no" }];
        case "mode":
          return Array.from({ length: pr.options }, (_, index): Action => ({ type: "mode", index }));
        case "choosePlayer":
          return [
            { type: "mode", index: 0 },
            { type: "mode", index: 1 },
          ];
        case "chooseNumber":
          return pr.options.map((n): Action => ({ type: "chooseNumber", n }));
        case "pick": {
          const left = pr.candidates.filter((iid) => !pr.picked.includes(iid) && pickFitsBudget(s, pr, iid));
          const out: Action[] = pr.picked.length < pr.max ? left.map((iid): Action => ({ type: "pick", iid })) : [];
          if (pr.picked.length >= pr.min || left.length === 0) out.push({ type: "donePicking" });
          return out;
        }
      }
      break;
    }
    case "over":
      return [];
  }
}

export const sameAction = (a: Action, b: Action) => JSON.stringify(a) === JSON.stringify(b);
