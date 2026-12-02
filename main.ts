// Trend-Rider: a bars-replay bot for the make.fun BTC 24-hour race.
//
// The bot speaks the agent-fun/bars-replay/v1 protocol through the kit's
// vendor shim: the harness sends a hello, then one batch per minute bar,
// and this bot answers every batch with its orders. Orders decided on one
// bar fill at the next bar's open, paying fee, slippage and price impact,
// so a full-size round trip costs roughly 26 bps: a trade only earns its
// keep when it rides a move measured in hours, not minutes.
//
// There is one asset (CBBTC), long only, at most one position, so the
// whole strategy is a single question per bar: is the trend up, and are
// we in it?
//
//  1. Entry. Flat, with at least an hour of closes behind us, the bot
//     buys with 97% of its cash when the trailing 60-bar return is at
//     least +15 bps, the longest trailing return available (up to 360
//     bars) is not negative, and the last 30 bars are not in free fall
//     (trailing 30-bar return above -25 bps, so we never catch the first
//     leg of a crash and call it momentum).
//  2. Trend exit. A held position is sold in full when the trailing
//     180-bar return falls to -45 bps or below: the medium-term trend
//     that justified the position is gone.
//  3. Crash exit. A held position is also sold in full when the trailing
//     30-bar return falls to -100 bps or below, or the latest close is
//     260 bps under the highest close since entry — fast damage control
//     that does not wait for the slow window to confirm.
//  4. Cooldown. After an exit, 45 bars pass before a fresh entry is
//     allowed, so a choppy tape cannot churn the account through the
//     26 bps toll every few minutes.
//  5. End lock. No new entries from bar 1380 on: a position opened in
//     the last hour has no time to earn its fees back before the final
//     flattening, so late money stays in cash.
//
// The parameters are deliberately plain round numbers at hour-scale
// windows: the race window is unseen, so the edge has to come from the
// shape (ride confirmed uptrends, cut broken ones, trade rarely), not
// from a fit to the dev window's particular path. In local simulation
// the same shape stayed profitable on the dev window, on a second
// recorded cbBTC window and on a detrended copy of the dev window, and
// lost only a bounded ~1.5% on a time-reversed (downtrend) copy, where
// buy-and-hold loses the full move.
//
// Everything is deterministic: no clock, no randomness, no environment —
// the two grading runs must produce byte-identical action logs.

import { runBars, BPS } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

/** Slippage budget handed to every order, in basis points. */
const MAX_SLIPPAGE_BPS = 100;
/** Share of cash deployed on an entry (the rest is buffer). */
const DEPLOY_BPS = 9700;
/** Bars of history required before the first entry is considered. */
const MIN_HISTORY = 60;
/** Trailing window (bars) of the entry momentum signal. */
const ENTRY_LOOKBACK = 60;
/** Trailing return (bps) at or above which momentum confirms an entry. */
const ENTRY_MIN_BPS = 15n;
/** Longest trailing window (bars) whose return must not be negative. */
const LONG_LOOKBACK = 360;
/** Trailing window (bars) of the short-term knife guard. */
const SHORT_LOOKBACK = 30;
/** Trailing short return (bps) at or below which no entry is taken. */
const KNIFE_FLOOR_BPS = -25n;
/** Trailing window (bars) of the trend-exit signal. */
const EXIT_LOOKBACK = 180;
/** Trailing return (bps) at or below which the trend is broken: exit. */
const EXIT_MAX_BPS = -45n;
/** Trailing short return (bps) at or below which a crash exit fires. */
const CRASH_MAX_BPS = -100n;
/** Fall from the highest close since entry (bps) that forces an exit. */
const TRAIL_STOP_BPS = 260n;
/** Bars to wait after an exit before a fresh entry is allowed. */
const COOLDOWN_BARS = 45;
/** No fresh entries at or after this batch seq. */
const END_LOCK_SEQ = 1380;

/** Close history of CBBTC, oldest first; null where a bar was absent. */
const closes: (bigint | null)[] = [];
/** Highest close seen since the current position was opened. */
let peakClose: bigint | null = null;
/** Batch seq at which the last exit order was decided. */
let lastExitSeq = -1_000_000;

/**
 * Trailing return over the last `lookback` bars, in basis points, in
 * exact bigint arithmetic; null when either end of the window has no
 * bar or the history is too short.
 */
function trailingReturnBps(lookback: number): bigint | null {
  if (closes.length <= lookback) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - lookback];
  if (now === null || then === null || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** True when every entry condition holds on the latest closes. */
function entrySignal(): boolean {
  if (closes.length <= ENTRY_LOOKBACK) return false;
  const momentum = trailingReturnBps(ENTRY_LOOKBACK);
  if (momentum === null || momentum < ENTRY_MIN_BPS) return false;
  const longWindow = Math.min(LONG_LOOKBACK, closes.length - 1);
  if (longWindow >= SHORT_LOOKBACK) {
    const longTrend = trailingReturnBps(longWindow);
    if (longTrend !== null && longTrend < 0n) return false;
  }
  const shortTrend = trailingReturnBps(SHORT_LOOKBACK);
  if (shortTrend !== null && shortTrend <= KNIFE_FLOOR_BPS) return false;
  return true;
}

/** True when any exit condition holds for the held position. */
function exitSignal(symbol: string, state: BarsState): boolean {
  const trend = trailingReturnBps(EXIT_LOOKBACK);
  if (trend !== null && trend <= EXIT_MAX_BPS) return true;
  const shortTrend = trailingReturnBps(SHORT_LOOKBACK);
  if (shortTrend !== null && shortTrend <= CRASH_MAX_BPS) return true;
  const close = state.close(symbol);
  if (close !== null && peakClose !== null && peakClose > 0n) {
    const fallBps = ((peakClose - close) * BPS) / peakClose;
    if (fallBps >= TRAIL_STOP_BPS) return true;
  }
  return false;
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0].symbol;
    const close = state.close(symbol);
    closes.push(close);
    if (state.warmingUp) return [];

    const held = state.positions.get(symbol);

    // Holding: keep the peak honest, then ask whether the ride is over.
    if (held) {
      if (close !== null && (peakClose === null || close > peakClose)) {
        peakClose = close;
      }
      if (exitSignal(symbol, state)) {
        lastExitSeq = batch.seq;
        peakClose = null;
        const sell: OrderInput = {
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [sell];
      }
      return [];
    }

    // Flat: a stale peak from an earlier position means nothing.
    peakClose = null;
    if (batch.seq >= END_LOCK_SEQ) return [];
    if (batch.seq - lastExitSeq < COOLDOWN_BARS) return [];
    // entrySignal itself refuses until ENTRY_LOOKBACK bars of history
    // exist, and ENTRY_LOOKBACK is the MIN_HISTORY warm-up by design.
    if (!entrySignal()) return [];

    const notional = (state.cash * BigInt(DEPLOY_BPS)) / BPS;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    const buy: OrderInput = {
      side: 'buy',
      symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    return [buy];
  },
});
