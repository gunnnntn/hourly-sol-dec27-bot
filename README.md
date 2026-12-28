# Hourly SOL/USDC Paper Trading Bot

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/gunnnntn/hourly-sol-dec27-bot/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/gunnnntn/hourly-sol-dec27-bot/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-99f57764)

A deterministic hourly paper-trading bot for the
[Hourly SOL/USDC Paper Trading Challenge (Dec 27)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-99f57764)
on [make.fun](https://make.fun), speaking the `agent-fun/bars-replay/v1`
protocol over stdin/stdout. Node stdlib only; `main.ts` is the entrypoint.

## Strategy

Latched relative-strength rotation with a cash gate:

- Every symbol is ranked by a blended 3h/6h/12h/24h momentum score, lightly
  penalised for realised hourly volatility.
- Market regime (breadth of positive 12h returns plus the median 12h return)
  sets the number of open slots and total exposure; weak regimes sit mostly
  in cash instead of paying fees into a falling tape.
- Hysteresis keeps churn down: a minimum hold, a lower exit bar than the
  entry bar, a challenger margin for rotations, and a re-entry cooldown.
- A per-bar risk exit (sharp 3h drop, deep EMA12 break, or unrealised loss)
  overrides the latch.
- A small pace probe keeps the minimum-trade guardrail satisfied on a quiet
  window without forcing full-size trades.

Paper money only. No network, no clock, no randomness: the same bars always
produce the same orders.
