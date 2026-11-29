// Slow trend-follower for cbBTC/USDC on agent-fun/bars-replay/v1.
//
// Idea: the 1-minute bars are mostly flat or choppy (per-bar noise ~7 bps
// against a ~26 bps round-trip cost), so fast signals churn money away.
// This bot only trades a confirmed multi-hour trend: it buys when the fast
// EMA (60 bars) is above the slow EMA (180 bars), the close is above its
// 120-bar average, and the 60-bar return clears +0.35%. It rides the trend
// with no take-profit, exiting on a 1.2% trailing stop from the peak close,
// a 2% stop-loss versus cost, or the fast EMA crossing back under the slow
// one. Full equity per trade, at most one open position, long only.
//
// Deterministic: pure float64 arithmetic over the closes seen, no clock,
// no environment, no randomness. Every decision is a function of the
// hello and the batches received so far.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 60;
const SLOW_SPAN = 180;
const SMA_SPAN = 120;
const MOM_BARS = 60;
/** Entry needs a 60-bar return above this (0.35%). */
const MOM_THRESHOLD = 0.0035;
/** Re-entry while already above needs twice the momentum. */
const MOM_STRONG = 0.007;
/** Trailing stop: exit 1.2% below the highest close since entry. */
const TRAIL = 0.012;
/** Stop-loss: exit 2% under cost. */
const STOP_LOSS = 0.02;
/** Minimum bars held before any exit rule may fire. */
const MIN_HOLD_BARS = 30;
/** Bars to wait after an exit before a new entry. */
const COOLDOWN_BARS = 30;
/** Slippage cap per order, 1% past the close the decision was made on. */
const MAX_SLIPPAGE_BPS = 100;
/** Guardrail hedge: if no trade has been sent by this bar, a small probe
 *  trade may still be taken so a flat race window does not end with zero
 *  trades (zero trades fails the guardrails outright). */
const PROBE_AFTER_SEQ = 1080;
/** Probe entry needs a 30-bar return above this (0.1%). */
const PROBE_MOM_THRESHOLD = 0.001;
/** Probe size: half the cash. */
const PROBE_FRACTION_NUM = 1n;
const PROBE_FRACTION_DEN = 2n;
/** Probe exits: +0.8% take-profit, 0.6% trailing stop, -1% stop-loss. */
const PROBE_TP = 0.008;
const PROBE_TRAIL = 0.006;
const PROBE_STOP = 0.01;
const PROBE_MIN_HOLD_BARS = 15;

const SYMBOL = 'CBBTC';

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

interface Trend {
  fast: Ema;
  slow: Ema;
  closes: number[];
  smaSum: number;
  smaCount: number;
  /** fast - slow after the previous bar, null until both EMAs exist. */
  prevGap: number | null;
  /** Highest close seen since the current entry (0 when flat). */
  peak: number;
  /** Seq of the bar on which the current position was first seen. */
  entrySeq: number;
  /** Seq of the bar on which the last exit was decided. */
  lastExitSeq: number;
  /** Whether an exit was decided and is waiting to be filled. */
  exitPending: boolean;
  /** Buys sent so far this run (decisions, not fills). */
  buysSent: number;
  /** Whether the open position came from the probe entry. */
  probePosition: boolean;
}

const trend: Trend = {
  fast: { span: FAST_SPAN, warm: [], value: null },
  slow: { span: SLOW_SPAN, warm: [], value: null },
  closes: [],
  smaSum: 0,
  smaCount: 0,
  prevGap: null,
  peak: 0,
  entrySeq: -1,
  lastExitSeq: -1000000,
  exitPending: false,
  buysSent: 0,
  probePosition: false,
};

/** Close of a bar in USDC (price_scale 5 for CBBTC). */
function closeUsd(bar: Bar): number {
  return Number(bar.c) / 100000;
}

function pushBar(bar: Bar): void {
  const c = closeUsd(bar);
  trend.closes.push(c);
  if (trend.closes.length > SMA_SPAN) {
    trend.smaSum += c - trend.closes[trend.closes.length - 1 - SMA_SPAN];
  } else {
    trend.smaSum += c;
  }
  trend.smaCount = Math.min(trend.closes.length, SMA_SPAN);
  const prevFast = trend.fast.value;
  const prevSlow = trend.slow.value;
  emaStep(trend.fast, c);
  emaStep(trend.slow, c);
  if (prevFast !== null && prevSlow !== null) trend.prevGap = prevFast - prevSlow;
}

function sma(): number | null {
  if (trend.smaCount < SMA_SPAN) return null;
  return trend.smaSum / SMA_SPAN;
}

function momentum(): number | null {
  return momentumN(MOM_BARS);
}

function momentumN(bars: number): number | null {
  const n = trend.closes.length;
  if (n <= bars) return null;
  const old = trend.closes[n - 1 - bars];
  const now = trend.closes[n - 1];
  if (old <= 0) return null;
  return now / old - 1;
}

await runBars({
  onBatch(state: BarsState, batch) {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      pushBar(bar);
      fresh = true;
    }
    if (!fresh || state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const fast = trend.fast.value;
    const slow = trend.slow.value;
    const avg = sma();
    const mom = momentum();
    const n = trend.closes.length;
    const close = trend.closes[n - 1];
    if (fast === null || slow === null || avg === null || mom === null) return [];

    const gap = fast - slow;
    const crossedUp = trend.prevGap !== null && gap > 0 && trend.prevGap <= 0;
    const crossedDown = trend.prevGap !== null && gap < 0 && trend.prevGap >= 0;
    trend.prevGap = gap;

    if (held !== undefined) {
      // A sell decided on the previous bar fills at this bar's open; if the
      // position is still here, that sell was rejected, so clear the flag
      // and re-evaluate the exit rules below instead of going silent.
      if (trend.exitPending) trend.exitPending = false;
      // Track the peak close since entry; the entry bar is the first batch
      // whose account already shows the position.
      if (trend.entrySeq < 0) {
        trend.entrySeq = state.seq;
        trend.peak = close;
      }
      if (close > trend.peak) trend.peak = close;
      const value = state.value(SYMBOL, held.qty);
      const cost = held.cost;
      if (trend.probePosition) {
        const heldBars = state.seq - trend.entrySeq;
        if (heldBars < PROBE_MIN_HOLD_BARS) return [];
        const ret = cost > 0n ? Number(value * 10000n / cost) / 10000 - 1 : 0;
        const trendDown = crossedDown || gap < 0;
        if (ret >= PROBE_TP || close <= trend.peak * (1 - PROBE_TRAIL) || ret <= -PROBE_STOP || trendDown) {
          trend.exitPending = true;
          trend.lastExitSeq = state.seq;
          const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [sell];
        }
        return [];
      }
      const heldBars = state.seq - trend.entrySeq;
      if (heldBars < MIN_HOLD_BARS) return [];
      // Stop-loss versus cost, in whole percent from STOP_LOSS.
      const stopNum = BigInt(Math.round((1 - STOP_LOSS) * 100));
      const underCost = cost > 0n && value * 100n <= cost * stopNum; // -2% stop-loss
      const trailedOff = close <= trend.peak * (1 - TRAIL);
      const trendDown = crossedDown || gap < 0;
      if (underCost || trailedOff || trendDown) {
        trend.exitPending = true;
        trend.lastExitSeq = state.seq;
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    // Flat: a fill of the exit lands here, clear the exit state.
    if (trend.exitPending) {
      trend.exitPending = false;
      trend.entrySeq = -1;
      trend.peak = 0;
      trend.probePosition = false;
    }
    if (state.seq - trend.lastExitSeq < COOLDOWN_BARS) return [];

    const aboveTrend = close > avg;
    const strong = gap > 0 && mom > MOM_STRONG;
    if ((crossedUp || strong) && aboveTrend && mom > MOM_THRESHOLD) {
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let notional = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (room < notional) notional = room;
      if (notional < minNotional) return [];
      trend.buysSent++;
      trend.probePosition = false;
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }

    // Guardrail probe: late in the window with no trade sent yet, take a
    // half-size position on a mild uptrend so the run does not end with
    // zero trades. Tight exits cap the cost of the hedge.
    const mom30 = momentumN(30);
    if (
      state.seq >= PROBE_AFTER_SEQ &&
      trend.buysSent === 0 &&
      gap > 0 &&
      aboveTrend &&
      mom30 !== null &&
      mom30 > PROBE_MOM_THRESHOLD
    ) {
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let notional = (state.cash * PROBE_FRACTION_NUM) / PROBE_FRACTION_DEN;
      const room = state.weightRoom(SYMBOL);
      if (room < notional) notional = room;
      if (notional < minNotional) return [];
      trend.buysSent++;
      trend.probePosition = true;
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }
    return [];
  },
});
