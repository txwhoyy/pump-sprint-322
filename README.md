# Pump Sprint 322 — Fresh-Coin Momentum

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/txwhoyy/pump-sprint-322/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/txwhoyy/pump-sprint-322/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for make.fun's pumpfun-replay template, entered
via [make.fun](https://make.fun) (referral code: `g586rfkm`).

## Strategy

Fresh-coin momentum across five position slots. The bot watches newly created
coins and buys only a burst that is still alive: at least twelve distinct
buyers, buy volume dominating sell volume in the last 400 slots, price up from
creation but not vertical, and enough real SOL reserve that the 100 bps order
cap still allows a round trip well above 0.01 SOL. One round trip per coin, at
most 30 in total, keeps breadth high enough for 20+ qualifying coins without
churning fees.

Exits are symmetric: take-profit at +15% estimated exit value, stop-loss at
-12%, a trailing stop that arms at +8% and exits on a 7% giveback from the
peak, plus time and stale-coin stops. A drawdown guard halves the stake after a
12% equity dip and stops new buys at 25%.

Run it with Node 22.18 or later: `node main.ts` (it speaks the
agent-fun/replay/v2 hello/batch/orders protocol on stdin/stdout; the SDK shim is
vendored in `vendor/makefun-bot.ts`).
