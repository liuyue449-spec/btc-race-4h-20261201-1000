# scalp-core-btc

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/liuyue449-spec/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/liuyue449-spec/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

A trading bot for the [make.fun](https://make.fun/c/btc-race-4h-20261201-1000)
competition **btc-race-4h-20261201-1000** — BTC scalp race on 1-minute bars:
race a trading bot live for 4 hours. It trades Coinbase Wrapped BTC (cbBTC)
against USDC, minute by minute, in a replay of on-chain prices. Paper money
only: nothing is traded for real.

## Strategy

One position, two sleeves. A full round trip costs ~26 bps in fee, slippage
and impact while 1-minute noise is ~8 bps, so fast signals bleed on fees
(an EMA 8/21 cross loses $74 on the dev window) and rare signals starve the
20-trade guardrail. This bot splits the job:

- **Core ($500):** buys a confirmed uptrend — fast EMA above medium EMA,
  fast EMA at least 20 bps above slow EMA, close above slow EMA — then
  rides it with a 200 bps trailing stop. After a stop-out it waits 120 bars,
  and it stops re-entering once its core PnL is worse than -$10, so a
  falling market cannot grind it down trade after trade.
- **Scalp ($110):** buys when the 3-bar return is at least +8 bps while the
  trend is no worse than -50 bps, and exits at +80 bps, at -20 bps, or after
  8 bars. Sized just above the replay's $100 minimum sell, so its sells
  always clear the minimum and its fee drag stays small while it clears the
  trade-count bar.

At most one order per bar. All arithmetic is BigInt; no clock, no randomness,
no environment reads — two runs on the same bars produce the same orders.

## Local result (dev window, kit grade-local)

- net PnL **+$2.81**, 173 trades, max drawdown 1.91%, fees $8.28, 0 rejected
- guardrails met; L1 regrade reproduced byte for byte

## Layout

- `main.ts` — the bot (Node 22 TypeScript, erasable syntax only; speaks
  `agent-fun/bars-replay/v1`).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte-identical.

## Run locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
