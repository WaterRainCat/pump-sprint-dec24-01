// pump-sprint-dec24-01: deterministic paper-trading bot for the pumpfun-replay
// harness (agent-fun/replay/v2). 10 SOL paper capital, ranked by net PnL,
// guardrails: >=20 distinct coins with a >=0.01 SOL round trip each, max
// drawdown <= 50%, <=5 open positions, each buy <=1% of real reserve.
//
// Idea in one line: only trade young curves that already hold real SOL and
// show broad, net-positive buy flow over the last ~250 slots, in small
// size, one ticket per coin, and leave mechanically (wide trailing stop /
// stop-loss / time). Most pump.fun coins go to zero and a few moon: the
// book is a basket of cheap tickets, losers cut fast, winners never capped
// early, and total turnover kept low so curve fees cannot eat the tail.
//
// Determinism: no clock, no environment, no randomness. Batch slots are the
// only time; candidates are sorted by (score desc, mint asc) so two runs of
// the same window produce byte-identical order logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing / risk knobs -------------------------------------------------
const BASE_TICKET_SOL = 0.07; // per entry, before score scaling
const MAX_TICKET_SOL = 0.11;
const WINDOW_SLOTS = 54_000; // the scored window is 6 hours
const MAX_DISTINCT_ENTRIES = 40;
const MIN_TICKET_SOL = 0.03; // never below 3x the 0.01 round-trip floor
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1500; // exits must fill; a rejected stop is worse

// ---- entry filters --------------------------------------------------------
const RESERVE_MIN_SOL = 8; // 1% cap => >=0.08 SOL ticket possible
const RESERVE_MAX_SOL = 70; // past this the curve is late / near migration
const FLOW_WINDOW_SLOTS = 250; // ~100 seconds of flow
const MIN_DISTINCT_BUYERS = 7;
const MAX_TOP_BUYER_SHARE = 0.4;
const MIN_BUY_VOLUME_SOL = 3.0;
const MIN_NET_FLOW_RATIO = 0.3; // (buy-sell)/(buy+sell)
const TREND_MIN = 0.02; // price change across the flow window
const TREND_MAX = 0.45; // already vertical: we would be exit liquidity
const MAX_AGE_SLOTS = 4_000; // ignore coins created long before we look

// ---- exit rules -----------------------------------------------------------
const TAKE_PROFIT = 1.6;
const TRAIL_ARM = 0.3; // arm trailing stop once up this much
const TRAIL_DROP = 0.18; // sell if price falls this far from its peak
const STOP_LOSS = -0.15;
const TIME_STOP_SLOTS = 6_000; // ~40 min
const STALE_SLOTS = 1_200; // no trades for this long and not in profit: leave
const FINAL_EXIT_LEAD_SLOTS = 1_200; // force-close this long before window end
const REBUY_COOLDOWN_SLOTS = 1_500;
const MAX_ENTRIES_PER_MINT = 1;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number | null;
  firstSeenSlot: number;
  ticks: TradeTick[]; // recent trades, pruned to a few flow windows
  priceTrail: { slot: number; price: number }[];
  peakReserveSol: number;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  sold: boolean; // a sell order is in flight / done for this holding
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const roundTripped = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot = -1;
let peakEquitySol = 10;

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Approximate SOL a full sell would return right now, curve fees included. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  // Constant-product out, less ~1.25% protocol+creator fees.
  return ((vq * t) / (vt + t)) * 0.9875 / SOL;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    eq += sellValueSol(state, mint, pos.token_amount);
  }
  return eq;
}

function watchOf(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = {
      createdSlot: null,
      firstSeenSlot: slot,
      ticks: [],
      priceTrail: [],
      peakReserveSol: 0,
      lastTradeSlot: slot,
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    watch.set(mint, w);
  }
  return w;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const e of batch.events) {
    const w = watchOf(e.mint, batch.slot);
    if (e.event === 'CreateEvent') {
      w.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      traded.add(e.mint);
      w.lastTradeSlot = e.slot;
      w.ticks.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
      });
      const p = priceOf(state, e.mint);
      if (p !== null && p > 0) w.priceTrail.push({ slot: e.slot, price: p });
      const curve = state.curves.get(e.mint);
      if (curve) {
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve > w.peakReserveSol) w.peakReserveSol = reserve;
      }
    }
    // Prune history we no longer need (keep a margin past the flow window).
    const cutoff = batch.slot - FLOW_WINDOW_SLOTS * 3;
    while (w.ticks.length > 0 && w.ticks[0]!.slot < cutoff) w.ticks.shift();
    while (w.priceTrail.length > 0 && w.priceTrail[0]!.slot < cutoff) {
      w.priceTrail.shift();
    }
  }
  // Fills: remember which mints have a qualifying buy, and stamp exits so the
  // rebuy cooldown starts when the sell actually resolves.
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A buy that never filled frees the slot again; a sell that never
      // filled must be retried, so clear the in-flight mark.
      if (f.side === 'buy' && !state.positions.has(f.mint)) {
        open.delete(f.mint);
        const w = watch.get(f.mint);
        if (w && w.entries > 0) w.entries -= 1;
      }
      if (f.side === 'sell') {
        const trade = open.get(f.mint);
        if (trade) trade.sold = false;
      }
      continue;
    }
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
      roundTripped.add(f.mint);
    }
    if (f.side === 'sell') {
      const w = watch.get(f.mint);
      if (w) w.lastExitSlot = batch.slot;
      open.delete(f.mint);
    }
  }
  return traded;
}

interface Flow {
  buyVol: number;
  sellVol: number;
  buys: number;
  sells: number;
  distinctBuyers: number;
  topBuyerShare: number;
  trend: number | null;
}

function flowOf(w: CoinWatch, slot: number): Flow {
  const from = slot - FLOW_WINDOW_SLOTS;
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let sells = 0;
  const byBuyer = new Map<string, number>();
  for (const t of w.ticks) {
    if (t.slot < from) continue;
    if (t.isBuy) {
      buyVol += t.sol;
      buys += 1;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
      sells += 1;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  let trend: number | null = null;
  const trail = w.priceTrail;
  if (trail.length >= 2) {
    const last = trail[trail.length - 1]!;
    // Earliest price inside (or just before) the window.
    let base = trail[0]!;
    for (const pt of trail) {
      if (pt.slot >= from) break;
      base = pt;
    }
    if (base.price > 0 && last.slot > base.slot) {
      trend = last.price / base.price - 1;
    }
  }
  return {
    buyVol,
    sellVol,
    buys,
    sells,
    distinctBuyers: byBuyer.size,
    topBuyerShare: buyVol > 0 ? top / buyVol : 1,
    trend,
  };
}

/**
 * Pacing: the guardrail needs 20 distinct round trips. In a 6h window
 * (~54k slots) that is one new coin per ~2.7k slots; if we lag that pace,
 * relax the entry filters in tiers instead of failing the bar outright.
 * Returns 0 (strict), 1 (relaxed) or 2 (desperate).
 */
function distinctCount(): number {
  // Union, not sum: a filled buy sits in both sets until it sells, and
  // double-counting open positions would delay filter relaxation in a
  // quiet final window exactly when the 20-coin bar is at risk.
  const all = new Set(roundTripped);
  for (const mint of open.keys()) all.add(mint);
  return all.size;
}

function pacingTier(slot: number): number {
  const elapsed = slot - firstSlot;
  const distinct = distinctCount();
  if (distinct >= 24) return 0;
  // Aim to clear 24 distinct coins by ~46k slots, leaving a buffer
  // before entries stop at WINDOW_SLOTS - 4_000.
  const expected = Math.min(24, elapsed / 1_917);
  if (distinct >= expected) return 0;
  if (distinct >= expected * 0.55) return 1;
  return 2;
}

function entryScore(
  state: BotState,
  mint: string,
  slot: number,
  tier: number,
): number | null {
  const curve = state.curves.get(mint);
  const w = watch.get(mint);
  if (!curve || !w || curve.complete) return null;
  if (state.positions.has(mint) || open.has(mint)) return null;
  if (w.entries >= MAX_ENTRIES_PER_MINT) return null;
  if (slot - w.lastExitSlot < REBUY_COOLDOWN_SLOTS) return null;
  // Prefer fresh coins until the distinct-coin bar is safely cleared.
  if (roundTripped.size < 24 && w.entries > 0) return null;
  const ageBase = w.createdSlot ?? w.firstSeenSlot;
  if (slot - ageBase > MAX_AGE_SLOTS) return null;

  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  const reserveMin = tier === 2 ? 4 : tier === 1 ? 7 : RESERVE_MIN_SOL;
  if (reserveSol < reserveMin || reserveSol > RESERVE_MAX_SOL) return null;
  // Reserve collapsing from its peak means the dump already started.
  if (w.peakReserveSol > 0 && reserveSol < w.peakReserveSol * 0.72) return null;

  const f = flowOf(w, slot);
  const minBuyers = tier === 2 ? 3 : tier === 1 ? 4 : MIN_DISTINCT_BUYERS;
  const minBuyVol = tier === 2 ? 0.5 : tier === 1 ? 0.8 : MIN_BUY_VOLUME_SOL;
  const minNet = tier === 2 ? -0.05 : tier === 1 ? 0.05 : MIN_NET_FLOW_RATIO;
  if (f.distinctBuyers < minBuyers) return null;
  if (f.buyVol < minBuyVol) return null;
  if (f.topBuyerShare > (tier === 2 ? 0.6 : MAX_TOP_BUYER_SHARE)) return null;
  const total = f.buyVol + f.sellVol;
  if (total <= 0) return null;
  const netRatio = (f.buyVol - f.sellVol) / total;
  if (netRatio < minNet) return null;
  if (f.buys < f.sells && tier === 0) return null;
  if (f.trend === null) return null;
  const trendMin = tier === 2 ? -0.08 : tier === 1 ? -0.02 : TREND_MIN;
  if (f.trend < trendMin || f.trend > TREND_MAX) return null;

  // Score: breadth and net flow first, trend as a mild kicker. Deterministic.
  return (
    f.distinctBuyers * 2 +
    netRatio * 10 +
    Math.min(f.buyVol, 8) +
    Math.min(f.trend, 0.4) * 6 -
    f.topBuyerShare * 4
  );
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const trade = open.get(mint);
    if (trade?.sold) continue;
    // A sell already in flight for this mint: wait for it to resolve.
    let sellPending = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
    }
    if (sellPending) continue;

    const price = priceOf(state, mint);
    const costSol = Number(pos.cost_lamports) / SOL;
    const valueSol = sellValueSol(state, mint, pos.token_amount);
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    const w = watch.get(mint);
    const heldSlots = trade ? slot - trade.entrySlot : 0;
    if (trade && price !== null && price > trade.peakPrice) {
      trade.peakPrice = price;
    }
    const peakPnl =
      trade && price !== null && trade.peakPrice > 0
        ? price / trade.peakPrice - 1
        : 0;
    const peakGain =
      trade && trade.entryPrice > 0
        ? trade.peakPrice / trade.entryPrice - 1
        : 0;

    let sell = false;
    // Entries stop 4,000 slots before the end but the time stop is 6,000,
    // so a late, still-trading, in-profit position could otherwise ride
    // past the window unclosed and not count as a round trip. Force-close
    // with enough lead for a rejected sell to retry on later batches.
    if (slot - firstSlot >= WINDOW_SLOTS - FINAL_EXIT_LEAD_SLOTS) sell = true;
    else if (pnl >= TAKE_PROFIT) sell = true;
    else if (pnl <= STOP_LOSS) sell = true;
    else if (peakGain >= TRAIL_ARM && peakPnl <= -TRAIL_DROP) sell = true;
    else if (heldSlots >= TIME_STOP_SLOTS) sell = true;
    else if (w && slot - w.lastTradeSlot >= STALE_SLOTS && pnl < 0.02) {
      sell = true;
    }
    if (!sell) continue;
    if (trade) trade.sold = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const traded = ingest(state, batch);
    const slot = batch.slot;
    const caps = state.hello.caps;

    // Drawdown brake: shrink, then stop, long before the 50% guardrail.
    const eq = equitySol(state);
    if (eq > peakEquitySol) peakEquitySol = eq;
    const drawdown = peakEquitySol > 0 ? 1 - eq / peakEquitySol : 0;

    const orders: OrderInput[] = exitOrders(state, slot);

    const tier = pacingTier(slot);
    const windowOver = slot - firstSlot > WINDOW_SLOTS - 4_000;
    const enoughCoins = distinctCount() >= MAX_DISTINCT_ENTRIES;
    const brakeStops =
      (drawdown >= 0.32 && tier === 0) || windowOver || enoughCoins;
    if (!brakeStops && orders.length < caps.max_orders_per_batch) {
      const sizeScale = drawdown >= 0.2 ? 0.5 : drawdown >= 0.12 ? 0.75 : 1;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();

      const candidates: { mint: string; score: number }[] = [];
      for (const mint of traded) {
        const score = entryScore(state, mint, slot, tier);
        if (score !== null) candidates.push({ mint, score });
      }
      candidates.sort(
        (a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1),
      );

      for (const { mint, score } of candidates) {
        if (slotsFree <= 0) break;
        if (orders.length >= caps.max_orders_per_batch) break;
        const capLamports = state.maxBuyLamports(mint);
        const wantedSol = Math.min(
          MAX_TICKET_SOL,
          BASE_TICKET_SOL * sizeScale * (score > 22 ? 1.4 : score > 16 ? 1.15 : 1),
        );
        let amount = BigInt(Math.floor(wantedSol * SOL));
        if (amount > capLamports) amount = capLamports;
        if (amount < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;
        if (freeCash < amount + txFee) continue;
        const price = priceOf(state, mint) ?? 0;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const w = watchOf(mint, slot);
        w.entries += 1;
        open.set(mint, {
          entrySlot: slot,
          entryPrice: price,
          peakPrice: price,
          sold: false,
        });
        freeCash -= amount + txFee;
        slotsFree -= 1;
      }
    }
    return orders.slice(0, caps.max_orders_per_batch);
  },
});
