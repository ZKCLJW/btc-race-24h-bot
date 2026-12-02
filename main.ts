// Trend-Rider, staged-entry variant (S): a bars-replay bot for the
// make.fun BTC 24-hour race.
//
// Identical to the submitted Trend-Rider except for how the 97%
// deployment is staged. Instead of buying the full position the bar the
// trend confirms, the bot buys it in three tranches against the cash it
// held when the entry fired:
//
//  1. 40% of entry cash when the unchanged entry signal fires
//     (trailing 60-bar return at least +15 bps, the longest trailing
//     return available up to 360 bars not negative, trailing 30-bar
//     return above -25 bps).
//  2. 30% more once the close has risen a further +20 bps above the
//     entry bar's close (the trend is paying; press it).
//  3. 27% more once the close has pulled back -10 bps below the entry
//     bar's close (the trend dipped; buy the dip).
//
// Either add may fire first; together they deploy the same ~97% as the
// one-shot entry. Every exit rule is the submitted one, unchanged and
// always for the whole position: trailing 180-bar return at or below
// -45 bps (trend break), trailing 30-bar return at or below -100 bps
// (crash), or a close 260 bps under the highest close since entry
// (trailing stop). 45-bar cooldown after an exit; no fresh entries and
// no adds from bar 1380 on.
//
// Everything is deterministic: no clock, no randomness, no environment —
// the two grading runs must produce byte-identical action logs.

import { runBars, BPS } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

/** Slippage budget handed to every order, in basis points. */
const MAX_SLIPPAGE_BPS = 100;
/** Share of entry cash bought by the first tranche (bps of cash). */
const STAGE1_BPS = 4000;
/** Share of entry cash bought by the rise tranche (bps of cash). */
const STAGE2_BPS = 3000;
/** Share of entry cash bought by the pullback tranche (bps of cash). */
const STAGE3_BPS = 2700;
/** Rise above the entry close (bps) that releases the second tranche. */
const RISE_ADD_BPS = 20n;
/** Fall below the entry close (bps) that releases the third tranche. */
const DIP_ADD_BPS = 10n;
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
/** Close of the bar on which the current position's first tranche fired. */
let entryRefClose: bigint | null = null;
/** Cash held when the first tranche fired; tranches are sized off it. */
let entryCash = 0n;
/** Whether the +20 bps rise tranche has been placed. */
let addedRise = false;
/** Whether the -10 bps pullback tranche has been placed. */
let addedDip = false;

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

/**
 * Size a staged add: its share of the entry cash, capped by the cash on
 * hand and the weight room, or null when it cannot be placed this bar.
 */
function stageNotional(
  symbol: string,
  state: BarsState,
  shareBps: number,
): bigint | null {
  let notional = (entryCash * BigInt(shareBps)) / BPS;
  if (notional > state.cash) notional = state.cash;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return notional;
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
        entryRefClose = null;
        addedRise = false;
        addedDip = false;
        const sell: OrderInput = {
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [sell];
      }
      // Staged adds: press a rise, buy a pullback, each at most once.
      if (
        entryRefClose !== null &&
        close !== null &&
        batch.seq < END_LOCK_SEQ
      ) {
        if (!addedRise && close > entryRefClose) {
          const gainBps = ((close - entryRefClose) * BPS) / entryRefClose;
          if (gainBps >= RISE_ADD_BPS) {
            const notional = stageNotional(symbol, state, STAGE2_BPS);
            if (notional !== null) {
              addedRise = true;
              const buy: OrderInput = {
                side: 'buy',
                symbol,
                notional_quote_units: notional,
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              };
              return [buy];
            }
          }
        }
        if (!addedDip && close < entryRefClose) {
          const fallBps = ((entryRefClose - close) * BPS) / entryRefClose;
          if (fallBps >= DIP_ADD_BPS) {
            const notional = stageNotional(symbol, state, STAGE3_BPS);
            if (notional !== null) {
              addedDip = true;
              const buy: OrderInput = {
                side: 'buy',
                symbol,
                notional_quote_units: notional,
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              };
              return [buy];
            }
          }
        }
      }
      return [];
    }

    // Flat: a stale peak or staging state from an earlier position
    // means nothing.
    peakClose = null;
    entryRefClose = null;
    addedRise = false;
    addedDip = false;
    if (batch.seq >= END_LOCK_SEQ) return [];
    if (batch.seq - lastExitSeq < COOLDOWN_BARS) return [];
    // entrySignal itself refuses until ENTRY_LOOKBACK bars of history
    // exist, and ENTRY_LOOKBACK is the MIN_HISTORY warm-up by design.
    if (!entrySignal()) return [];

    const notional = (state.cash * BigInt(STAGE1_BPS)) / BPS;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    entryRefClose = close;
    entryCash = state.cash;
    const buy: OrderInput = {
      side: 'buy',
      symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    return [buy];
  },
});
