// Selective short-hold momentum bot for pump.fun bonding curves (paper).
//
// Idea: curve fees (~1.25% each side) plus latency punish churn, and most
// pump.fun coins fade within a few hundred slots of a pump, so this bot
// only buys coins that already show broad buying (meaningful real SOL
// reserves, price rising over a few hundred slots without being a vertical
// blow-off, buy volume dominating sell volume, several distinct buyers, no
// recent creator selling) and then holds briefly: a hard stop-loss, a
// trailing stop, a modest take-profit and a short time stop. It never
// re-enters a coin it has traded. A pacing rule relaxes entry thresholds
// only if the bot is behind the pace needed for the 20-distinct-mints
// guardrail, so selectivity does not forfeit qualification on a quiet
// final window. Deterministic: no clock, environment, or randomness.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunable parameters -------------------------------------------------
const P = {
  maxPositions: 4, // concurrent, under the harness cap of 5
  minRealSol: 10, // real quote reserve floor for a first buy
  maxRealSol: 78, // near graduation (85) the curve life is almost over
  minBuySol: 0.12, // below this the round trip cannot matter
  firstBuySol: 0.4, // first tranche (still capped by 1% of real reserve)
  addBuySol: 0.45, // pyramid tranche
  maxPositionSol: 0.45, // total cost cap per coin
  addCooldownSlots: 150, // minimum spacing between tranches
  addMinGain: 0.07, // only pyramid a position already up this much
  momWindow: 300, // slots for the fast momentum read
  slowWindow: 1500, // slots for the context read
  minMom: 0.03, // fast price change floor (+6%)
  maxMom: 0.4, // fast price change ceiling (avoid blow-offs)
  minSlow: -0.12, // slow price change floor
  maxSlow: 2.6, // slow price change ceiling
  minBuyShare: 0.68, // buy volume share in the fast window
  minBuyers: 5, // distinct buyers in the fast window
  minBuyVolSol: 2.5, // buy volume in the fast window
  minTradesSeen: 25, // trades observed on the curve before buying
  stopLoss: 0.88, // exit when value/cost falls to this
  trailArm: 1.18, // trailing stop arms once value/cost reaches this
  trailGiveBack: 0.9, // exit at this fraction of the peak ratio
  takeProfit: 1.25, // bank a near-double outright
  timeStopSlots: 800, // exit a position held this long without profit
  hardTimeStopSlots: 2000, // exit regardless after this
  buySlippageBps: 300,
  sellSlippageBps: 600,
  stopSlippageBps: 1200,
  quotaTarget: 24, // distinct round trips aimed for (guardrail is 20)
  quotaHorizonSlots: 60000, // assumed final-window length for pacing
};

interface Snap { slot: number; price: number; real: number }
interface RecentTrade { slot: number; buy: boolean; sol: number; user: string; creatorSell: boolean }
interface Coin {
  snaps: Snap[];
  recent: RecentTrade[];
  creator: string;
  firstSeen: number;
  lastTrade: number;
}
interface PosMeta {
  firstBuySlot: number;
  lastBuySlot: number;
  peakRatio: number;
  buys: number;
}

const coins = new Map<string, Coin>();
const posMeta = new Map<string, PosMeta>();
const everBought = new Set<string>();
const exited = new Set<string>();
let firstSlot = -1;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { snaps: [], recent: [], creator: '', firstSeen: slot, lastTrade: slot };
    coins.set(mint, c);
  }
  return c;
}

// Price change between the snapshot nearest `window` slots ago and now.
// Returns null when there is not enough history to judge.
function changeOver(c: Coin, slot: number, window: number, price: number): number | null {
  const target = slot - window;
  let best: Snap | null = null;
  for (let i = c.snaps.length - 1; i >= 0; i--) {
    const s = c.snaps[i];
    if (s.slot <= target) { best = s; break; }
    best = s;
  }
  if (!best || best.slot > target + window * 0.6 || best.price <= 0) return null;
  if (slot - best.slot < window * 0.4) return null;
  return price / best.price - 1;
}

interface Flow { buyVol: number; sellVol: number; buyers: number; creatorSell: boolean; trades: number }
function flow(c: Coin, slot: number, window: number): Flow {
  let buyVol = 0, sellVol = 0, trades = 0, creatorSell = false;
  const buyers = new Set<string>();
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const t = c.recent[i];
    if (t.slot < slot - window) break;
    trades++;
    if (t.buy) { buyVol += t.sol; buyers.add(t.user); }
    else { sellVol += t.sol; if (t.creatorSell) creatorSell = true; }
  }
  return { buyVol, sellVol, buyers: buyers.size, creatorSell, trades };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coin(e.mint, e.slot);
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const c = coin(e.mint, e.slot);
      if (!c.creator) c.creator = e.creator;
      c.lastTrade = e.slot;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.recent.push({
        slot: e.slot, buy: e.is_buy, sol, user: e.user,
        creatorSell: !e.is_buy && e.user === e.creator,
      });
      while (c.recent.length > 0 && c.recent[0].slot < e.slot - 4000) c.recent.shift();
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vq > 0 && vt > 0) {
        const price = vq / vt;
        const last = c.snaps[c.snaps.length - 1];
        if (!last || e.slot - last.slot >= 8 || Math.abs(price / last.price - 1) > 0.03) {
          c.snaps.push({ slot: e.slot, price, real: Number(BigInt(e.real_quote_reserves)) / SOL });
          while (c.snaps.length > 0 && c.snaps[0].slot < e.slot - 20000) c.snaps.shift();
        }
      }
      touched.add(e.mint);
    }
  }
  return touched;
}

// Estimated net value of a holding at current reserves, over its cost.
// Gross mark is tokens * virtual_quote/virtual_token; curve fees on the
// eventual sell take roughly 1.25%, folded in here.
function valueRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports <= 0n) return null;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vq <= 0 || vt <= 0) return null;
  const gross = Number(pos.token_amount) * (vq / vt);
  return (gross * 0.9875) / Number(pos.cost_lamports);
}

interface Candidate { mint: string; score: number; maxBuySol: number }

function evaluate(
  state: BotState, mint: string, slot: number, relax: number,
): Candidate | null {
  const curve = state.curves.get(mint);
  const c = coins.get(mint);
  if (!curve || !c || curve.complete) return null;
  const real = Number(curve.real_quote_reserves) / SOL;
  if (real < P.minRealSol * (1 - 0.35 * relax) || real > P.maxRealSol) return null;
  if (curve.trades < P.minTradesSeen) return null;
  const maxBuySol = Number(state.maxBuyLamports(mint)) / SOL;
  if (maxBuySol < P.minBuySol) return null;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vq <= 0 || vt <= 0) return null;
  const price = vq / vt;
  const mom = changeOver(c, slot, P.momWindow, price);
  if (mom === null) return null;
  if (mom < P.minMom * (1 - 0.7 * relax) || mom > P.maxMom) return null;
  const slow = changeOver(c, slot, P.slowWindow, price);
  if (slow !== null && (slow < P.minSlow || slow > P.maxSlow)) return null;
  const f = flow(c, slot, P.momWindow);
  const total = f.buyVol + f.sellVol;
  if (total <= 0) return null;
  if (f.buyVol / total < P.minBuyShare - 0.14 * relax) return null;
  if (f.buyers < Math.max(3, P.minBuyers - Math.round(2 * relax))) return null;
  if (f.buyVol < P.minBuyVolSol * (1 - 0.55 * relax)) return null;
  if (flow(c, slot, P.slowWindow).creatorSell) return null;
  // Prefer broad flow and moderate momentum; penalise vertical moves.
  const score =
    Math.log1p(f.buyVol) * 1.4 +
    Math.min(mom, 0.45) * 2.2 -
    Math.max(0, mom - 0.45) * 1.5 +
    Math.min(f.buyers, 20) * 0.05 +
    Math.min(real, 60) * 0.004;
  return { mint, score, maxBuySol };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = ingest(batch);
  const orders: OrderInput[] = [];

  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      everBought.add(f.mint);
      const m = posMeta.get(f.mint);
      if (!m) posMeta.set(f.mint, { firstBuySlot: slot, lastBuySlot: slot, peakRatio: 1, buys: 1 });
      else { m.lastBuySlot = slot; m.buys++; }
    }
    if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
      exited.add(f.mint);
      posMeta.delete(f.mint);
    }
  }

  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // ---- exits first -------------------------------------------------------
  const sellingNow = new Set<string>();
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const meta = posMeta.get(mint) ?? { firstBuySlot: slot, lastBuySlot: slot, peakRatio: 1, buys: 1 };
    posMeta.set(mint, meta);
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const held = slot - meta.firstBuySlot;
    const c = coins.get(mint);
    const f = c ? flow(c, slot, P.momWindow) : null;
    const sellShare = f && f.buyVol + f.sellVol > 0 ? f.sellVol / (f.buyVol + f.sellVol) : 0;
    let exit = false;
    let urgent = false;
    if (ratio <= P.stopLoss) { exit = true; urgent = true; }
    else if (ratio >= P.takeProfit) exit = true;
    else if (meta.peakRatio >= P.trailArm && ratio <= meta.peakRatio * P.trailGiveBack) exit = true;
    else if (held >= P.hardTimeStopSlots) exit = true;
    else if (held >= P.timeStopSlots && ratio < 1.04) exit = true;
    else if (f?.creatorSell && ratio < 1.15) { exit = true; urgent = true; }
    else if (sellShare > 0.6 && f !== null && f.sellVol > 1 && ratio < 1.1) exit = true;
    if (exit) {
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: urgent ? P.stopSlippageBps : P.sellSlippageBps,
      });
      sellingNow.add(mint);
    }
  }

  // ---- pacing for the distinct-mints guardrail ---------------------------
  const elapsed = slot - firstSlot;
  const paceNeeded = (P.quotaTarget * Math.min(elapsed, P.quotaHorizonSlots)) / P.quotaHorizonSlots;
  const behind = paceNeeded - everBought.size;
  const relax = behind <= 0 ? 0 : Math.min(1, behind / 6);

  // ---- pyramid winners ---------------------------------------------------
  let committed = state.committedPositionCount();
  for (const [mint, pos] of state.positions) {
    if (orders.length >= 12) break;
    if (pendingBuy.has(mint) || pendingSell.has(mint) || sellingNow.has(mint)) continue;
    const meta = posMeta.get(mint);
    if (!meta || slot - meta.lastBuySlot < P.addCooldownSlots) continue;
    const costSol = Number(pos.cost_lamports) / SOL;
    if (costSol >= P.maxPositionSol) continue;
    const ratio = valueRatio(state, mint);
    if (ratio === null || ratio < 1 + P.addMinGain) continue;
    const cand = evaluate(state, mint, slot, 0);
    if (!cand) continue;
    const size = Math.min(P.addBuySol, cand.maxBuySol * 0.98, P.maxPositionSol - costSol);
    if (size < P.minBuySol) continue;
    if (state.freeCashLamports() < BigInt(Math.round(size * SOL)) + state.txFeeLamports()) continue;
    orders.push({
      side: 'buy', mint, quote_lamports: BigInt(Math.round(size * SOL)),
      max_slippage_bps: P.buySlippageBps,
    });
    meta.lastBuySlot = slot;
  }

  // ---- new entries -------------------------------------------------------
  if (committed < P.maxPositions) {
    const cands: Candidate[] = [];
    for (const mint of touched) {
      if (everBought.has(mint) || exited.has(mint)) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const cand = evaluate(state, mint, slot, relax);
      if (cand) cands.push(cand);
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (committed >= P.maxPositions || orders.length >= 12) break;
      // Behind pace, take smaller first tranches: qualification first.
      const target = relax > 0.5 ? P.firstBuySol * 0.55 : P.firstBuySol;
      const size = Math.min(target, cand.maxBuySol * 0.98);
      if (size < P.minBuySol) continue;
      if (state.freeCashLamports() < BigInt(Math.round(size * SOL)) + state.txFeeLamports()) break;
      orders.push({
        side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.round(size * SOL)),
        max_slippage_bps: P.buySlippageBps,
      });
      everBought.add(cand.mint);
      committed++;
    }
  }
  return orders;
}

await runBot({ onBatch });
