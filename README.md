# stocks-race-bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/LN0X8/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/LN0X8/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the [make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400)
bounty **Race a tokenized stock trading bot live for 24 hours**
(`stocks-race-24h-20261202-0400`). It trades four tokenized US stocks/ETFs
(NVDAx, QQQx, SPYx, TSLAx) on 1-minute on-chain prices with $1,000 of paper
money, long only.

## Strategy

Slow absolute-momentum trend rider with a trailing stop (see `main.ts` for the
full reasoning):

- Every 30 bars, check each symbol's trailing 270-bar (4.5h) return.
- Buy a symbol not held whose 270-bar return is above +15 bps, in 3 equal
  tranches over 3 bars (TWAP-style entry: smaller fills, less impact).
- Sell a held symbol whose 270-bar return falls below −15 bps, in 3 tranches.
- Trailing stop: a held symbol that falls 1% below its peak close since entry
  is sold in 3 tranches and not re-bought for the next 120 bars.
- Sells are always sent before buys (a sell's proceeds never fund a buy of
  the same reply). Cash is split evenly over the symbols bought on one signal
  bar; each buy is capped by the 50%-of-equity weight cap. Orders carry 300 bps
  max slippage against the latest close.
- No clock, no environment, no randomness: every decision is a pure function
  of the closes seen so far and the account state, so two runs on the same
  data produce identical orders. Return comparisons are exact bigint math.

Why this shape: on the dev window the four stocks move in slow, hourly-scale
trends (NVDA +1.9% in one hour, TSLA +1.3% over the day) while 1-minute moves
average 1–6 bps, far below the ~42 bps round-trip cost, so fast trading only
bleeds fees — every kit baseline that trades often loses $30–65 on dev.

## Local results (dev window, `grade-local`, process driver)

| | |
|---|---|
| net PnL | **+$16.93** (dev gate: > $0 ✓) |
| trades | 29 (race guardrail: ≥ 20 ✓) |
| max drawdown | 0.98% (guardrail: ≤ 25% ✓) |
| fees | $4.06 |
| per symbol | TSLAX +$10.47, NVDAX +$5.96, QQQX +$0.91, SPYX −$0.40 |

Kit baselines on the same window for comparison: momentum −$36.40,
ema-cross −$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51,
buy-and-hold +$1.96 (only 4 trades, fails the trade guardrail), hold-cash $0.

## Run

```sh
# from the kit directory (kit not included in this repo)
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
node cli/makefun.mjs check --kit <kit-dir> --repo .
```

The bot is `main.ts` (Node 22, standard library only) plus the kit's
`vendor/makefun-bars.ts` shim, copied byte-for-byte.
