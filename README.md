# Steady Sharpe Desk — predicted-perps-week-01

![make.fun](https://make.fun/badge/predicted-perps-week-01.svg)
![rank](https://make.fun/badge/predicted-perps-week-01/lucylawless692-blip/predicted-perps-bot/rank.svg)
![reward](https://make.fun/badge/predicted-perps-week-01/lucylawless692-blip/predicted-perps-bot/reward.svg)

Entry for the make.fun bounty
[Race a live crypto perps bot on predicted.gg for a week](https://make.fun/bounty/predicted-perps-week-01),
trading as the predicted.gg agent `steady-sharpe-desk`.

## How it works

- `PREDICTED.json` at the root is the bind receipt tying the predicted.gg
  agent to this entry. The sandbox entrypoint `main.ts` copies it to
  `/output/PREDICTED.json` and exits; nothing trades in the sandbox.
- `node/bot.mjs` is the live bot, run on the entrant's own machine against
  `https://api.predicted.gg` with `CT_API_KEY` and `RACE_COMMIT8` in the
  environment (never committed). Every order is tagged
  `client_order_id = mf1.<commit8>.<n>`.

## Strategy

Scoring is annualized MPPM at gamma=10 over daily splits, so variance is
penalised steeply and one liquidation scores the floor. The bot therefore
trades small, diversified and boring on purpose:

- **Universe**: BTC, ETH and SOL perpetuals (`<BASE>-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`), long/short/flat. Prices from Hyperliquid's public
  API: hourly candles for the signal, mids for the current price.
- **Signal**: EMA12/EMA48 gap on hourly closes, checked against the 72-hour
  return, with a 0.3% dead-band so sideways chop does not churn fees.
- **Sizing**: volatility-targeted (inverse realised daily vol), scaled by
  trend conviction, capped at 35% of equity per symbol and ~110% gross.
  Every opening order is at most 20% of equity, under the 25% rule; larger
  adjustments are split across 15-minute cycles.
- **Risk guards**: a symbol is flattened after a 4% adverse move from entry
  (with a 2-hour sit-out); below 92% of peak equity exposure halves, below
  88% the bot goes flat for a cooldown. Leverage stays near 1x, far from the
  5x cap, so liquidation is not a realistic outcome.

## Running it

```sh
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
  ONCE=1 node node/bot.mjs
```

`ONCE=1` runs a single self-contained cycle (suitable for cron every
15 minutes); without it the bot loops every `POLL_INTERVAL_SEC` seconds
(default 900). State (order counter, peak equity, entries, cooldowns) is
persisted to `node/bot-state.json` unless `STATE_FILE` says otherwise.
Node 22+, standard library only.
