# sol-hourly-bot-1220

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/sanqiy/sol-hourly-bot-1220/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/sanqiy/sol-hourly-bot-1220/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly Solana paper-trading bot for the make.fun bars-replay harness: cross-sectional momentum with a volatility penalty across the seven Solana assets, concentrating in the top qualifiers and sitting in cash when nothing has positive absolute momentum.

## Strategy

- Score = blended 3h/6h/12h returns divided by recent hourly volatility, so steady climbs outrank single spikes.
- Only assets with positive absolute momentum and price above their 12h EMA are eligible; the second pick must be at least 55% as strong as the leader.
- Exposure scales with the broad market (median 6h return across the universe) and signal strength; a falling tape means mostly cash, which is how it tries to beat buy-and-hold.
- Rebalances every 4 bars with hysteresis (a challenger must beat a holding's score by 1.6x to evict it) and ignores target changes under 10% of equity, keeping fees and pool impact low.
- Risk exits: -4.5% from cost or -6% from the peak since entry sells the position and benches the asset for 8 bars.
- Buys are skipped when estimated pool impact exceeds 160 bps; sells use a wide slippage bound for exit certainty.

Deterministic (no clock, randomness, network, or keys) and paper-only: it speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored kit shim in `vendor/makefun-bars.ts`.

## How to run

Node 22.18+ (stdlib only):

```sh
node main.ts
```

The harness feeds `hello`/`batch`/`done` JSON lines on stdin and reads one `reply` line per batch on stdout.

## Test notes

Replayed locally against the kit's dev dataset (136 hourly bars, all seven assets) with an approximate fill model (next-bar open, 25 bps fee, 10 bps slippage plus constant-product impact): final equity $9,216 (-7.84%) versus equal-weight buy-and-hold $9,137 (-8.63%), 32 filled trades, 0 rejections, max drawdown 9.55%. An earlier faster-rebalancing version churned (83 trades, -18.76%) and was slowed down; results were identical across repeated runs.
