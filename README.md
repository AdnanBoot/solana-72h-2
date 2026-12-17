# solana-72h-2

Free Solana Hourly Bars Sprint II: 72h Net PnL — a long-only momentum
dip bot (MACD + RSI) for the make.fun trading sprint.

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/AdnanBoot/solana-72h-2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/AdnanBoot/solana-72h-2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

## Strategy

`main.ts` runs on Node 22 under the house `agent-fun/bars-replay/v1`
protocol (see `vendor/makefun-bars.ts`). Each hourly bar it updates one
MACD(12, 26, 9) and one Wilder RSI(14) per symbol and buys a dip only
once the turn is confirmed: MACD above its signal line while RSI is at
or under 38. No shorts, no leverage, no momentum chasing — the confirmed
dip is the only entry.

Every position exits on any of: +8% over cost, -3% under cost, a 4%
pullback from its peak close, RSI at or over 72, or 24 bars held.
Sizing splits equity four ways, capped at the 25% weight limit, with a
3% slippage cap. Everything is deterministic: no clock, no environment,
no unseeded randomness.

Parameters were picked by sweeping the kit's dev window (136 hourly bars
x 7 symbols) with a local replay matching the house fill rules. The
chosen point sits on a plateau around +$500–586 dev PnL (11 trades,
~1% max drawdown), versus +$255.84 for the looser RSI <= 40 / +3% /
-2.5% / 5-way variant entered earlier in this competition.

## Run

```sh
node main.ts
```

The bot speaks the bars-replay line protocol on stdin/stdout. Grade it
locally with the competition kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
