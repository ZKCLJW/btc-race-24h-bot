# Trend-Rider — BTC 24h race bot

A trading bot for the make.fun competition
[btc-race-24h-20261201-1800](https://make.fun/bounty/btc-race-24h-20261201-1800)
("Race a BTC trading bot live for 24 hours").

The bot trades one asset, CBBTC (Coinbase Wrapped BTC) against USDC, in
the `agent-fun/bars-replay/v1` replay: the harness sends one batch per
minute bar and the bot answers each batch with its orders. It is paper
money only — no real funds ever move.

## Strategy

A full-size round trip costs roughly 26 bps in fees, slippage and price
impact, so the bot trades rarely and rides hour-scale trends:

1. **Entry** — flat with at least an hour of history, it deploys 97% of
   cash when the trailing 60-bar return is at least +15 bps, the longest
   available trailing return (up to 360 bars) is not negative, and the
   trailing 30-bar return is above −25 bps (no catching a falling knife).
2. **Trend exit** — the whole position is sold when the trailing 180-bar
   return falls to −45 bps or below.
3. **Crash exit** — the whole position is also sold when the trailing
   30-bar return falls to −100 bps or below, or the close falls 260 bps
   under the highest close since entry.
4. **Cooldown** — 45 quiet bars after an exit before any re-entry.
5. **End lock** — no new entries from bar 1380 on.

The bot is fully deterministic (no clock, no randomness, no environment
reads), so the grader's two executions produce identical action logs.

## Layout

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — the kit's protocol shim, unchanged.

## Local grade

From the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result: see STATUS.md in the project directory.

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/ZKCLJW/btc-race-24h-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/ZKCLJW/btc-race-24h-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
