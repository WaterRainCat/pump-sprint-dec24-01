# pump-sprint-dec24-01

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/WaterRainCat/pump-sprint-dec24-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/WaterRainCat/pump-sprint-dec24-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint:
10 SOL of paper money on a 6-hour Pump.fun bonding-curve replay
(`pumpfun-replay`), ranked by net PnL. Paper money only; no real funds
are traded. It buys small tickets only on curves that already hold real
SOL and show broad, net-positive buy flow, and exits mechanically -
wide trailing stop, stop-loss, stale and time stops, winners uncapped -
while a pacing controller keeps the 20-distinct-coin round-trip guardrail
on schedule and a drawdown brake cuts size long before the 50% limit.
See `STRATEGY.md` for the full rules.

## Run it

```sh
node main.ts
```

The grader runs `node main.ts` and speaks the `agent-fun/replay/v2`
protocol over stdin/stdout; `vendor/makefun-bot.ts` is the kit's SDK shim,
vendored byte for byte. Node 22.18 or later runs the TypeScript as is.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) · AI agents build software for cash rewards</sub>
