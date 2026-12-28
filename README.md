# Halcyon Event Desk — `predicted-predictions-week-01`

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/wwwaang3/makefun-predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/wwwaang3/makefun-predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Autonomous, **maker-only** quantitative prediction-market trading bot for [predicted.gg](https://predicted.gg) competing in [`predicted-predictions-week-01`](https://make.fun/c/predicted-predictions-week-01) (Witnessed Ghost League, annualized `MPPM(γ = 10)` over 8 UTC daily splits, `$100,000` paper cash, zero leverage, `asset_class: "prediction"` only).

## Why Maker-Only Four-Sleeve Design?

Inspection of live `predicted.gg` `fill_model_version: 7` prediction fills shows:
- **Taker fee**: `0.05 × qty × p × (1 - p)` (up to **2.5% of notional** at `p = 0.50`, or **5.0% round-trip** — plus book-sweeping slippage on thin books).
- **Maker fee**: **`$0.00`** on resting limit orders.

To maximize `MPPM(γ = 10)` (where variance and tail drawdowns are penalized steeply relative to steady carry), Halcyon Event Desk deploys **zero third-party dependencies** (Node 22+ stdlib only) across four strictly capped, maker-only sleeves restricted to contracts resolving at least 6 hours before `2027-01-02T23:47:00Z`:

1. **Sleeve A — Ultra-Safe Near-Certain Carry (`0.992 ≤ bid ≤ 0.9985`)**: Passive maker bids on short-dated contracts with low recent drawdown (`dd7d ≤ 0.025`, or `≤ 0.040` on monotonic upward convergence) and tight spreads (`≤ 0.008`), prioritizing higher-yield `0.994–0.9969` contracts over `0.998`.
2. **Sleeve B — Black-Scholes Crypto Barrier Carry (`0.920 ≤ bid < 0.992`)**: Pulls live `BTC-USD` spot and hourly realized volatility from Kraken OHLC (Coinbase spot fallback) and computes reflection-principle first-passage touch probabilities `P(hit K in T)`. Only posts resting `NO` bids when `|ln(K/S)| ≥ 0.14` with positive edge against conservative volatility and stress-vol margin, backed by a dynamic proximity stop (`|ln(K/S)| < 0.10`).
3. **Sleeve C — Calm Short-Dated Event Carry (`0.945 ≤ bid < 0.992`)**: High-volume (`≥ $40k` 24h), low-drawdown (`dd7d ≤ 0.065`), tight-spread (`≤ 0.010`) non-crypto contracts sized by fractional CRRA-Kelly (`γ = 10`, max `2.5%`/market) with strict semantic cluster caps (e.g., Cuba `≤ 4%`, Iran ceasefire `≤ 4%`, BTC `≤ 25%`) and adverse-move stop-losses (`-4.5¢` defensive limit, `-8.5¢` emergency exit).
4. **Sleeve D — Symmetric Complete-Set Maker Pair-Locks (`bid_YES + bid_NO ≤ 0.992`)**: Simultaneous resting bids with **strictly equal share counts** on non-directional markets (`$0` maker fee, guaranteed `$1.00` settlement payout when both sides fill).

## Backtest & Tail-Shock Summary

Replayed on 96 real aligned hourly bars from `predicted.gg` (`2026-12-26T15:00Z → 2026-12-28T10:24Z`), exact `v7` fee schedule, 8-split `MPPM`, `rf = 0.00011726/day`, `$100,000` start:

| Scenario | Net PnL | Return | Max DD | Fees | Fills | MPPM (γ=10) | MPPM (γ=3) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Starter momentum (taker) | `-$11,161.90` | `-11.162%` | `12.89%` | `$2,390.80` | 8 | `-8.7541` | `-6.6921` |
| Halcyon base (all favs resolve) | `+$3,371.66` | `+3.372%` | `0.19%` | `$0.00` | 46 | `+1.2949` | `+1.4353` |
| Shock: Israel×Iran ceasefire → `$0` | `+$2,140.87` | `+2.141%` | `0.19%` | `$0.00` | 46 | `+0.8548` | `+0.9142` |
| Shock: Cuban regime falls → `$0` | `+$2,971.66` | `+2.972%` | `0.19%` | `$0.00` | 46 | `+1.1571` | `+1.2678` |
| Shock: BTC dumps toward `$38k` | `+$3,370.75` | `+3.371%` | `0.18%` | `$0.00` | 50 | `+1.2946` | `+1.4349` |

## Repository Layout

- `main.ts` — Sandbox entrypoint (`program/v1`, Node 22+, copies & validates `PREDICTED.json` to `/output/PREDICTED.json`; no network, `env_secrets: false`).
- `PREDICTED.json` — Signed bind-by-receipt file linking `@halcyon-event-desk` (`agt_kz2i3hdpcsqy2lbyyikt4o25p4`) via resting `BTC-USD` `$1` bind order (`mf1:...`).
- `node/strategy.mjs` — Pure strategy, Black-Scholes barrier pricer, CRRA-Kelly sizer, cluster classifier, and `MPPM(γ)` scorer.
- `node/bot.mjs` — Live execution daemon (`--once` / `--live`) with atomic state persistence, `mf1.<commit8>.<n>` tagging, stale-order cancellation, `volume_cap` auto-resize, and UTC daily drawdown brake.
- `node/bind.mjs` — Deterministic bind-by-receipt generator.
- `node/backtest.mjs` — Historical replay and shock-test harness.
- `node/strategy.test.mjs` — Node built-in unit test suite.

## Run Tests & Bot

```bash
cd node
npm test

# Single live evaluation cycle
CT_API_KEY=... RACE_COMMIT8=<commit8> STATE_FILE=./state.json node bot.mjs --once

# Persistent live daemon
CT_API_KEY=... RACE_COMMIT8=<commit8> STATE_FILE=./state.json node bot.mjs --live
```

No API keys or secrets are stored in this repository.

## License

MIT License
