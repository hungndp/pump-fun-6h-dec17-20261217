# Probe, Prove, Press — Pump.fun 6H Paper Sprint (Dec 17)

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/hungndp/pump-fun-6h-dec17-20261217/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/hungndp/pump-fun-6h-dec17-20261217/reward.svg)](https://make.fun)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL), built for the
[competition on make.fun](https://make.fun).

## Strategy

Paid places in this template go to sizing, not signal cleanliness: the
Dec 13 running of this sprint was won at +28 SOL / 46% drawdown by a
pyramid bot while careful single-ticket bots clustered near zero. So:

1. **Probe** a proven runner — big run off its create price, a healthy
   12–35% pullback from a peak no more than 40 slots old, buy-heavy
   last-12-trade flow, creator not sold — with a moderate ticket under
   the 1%-of-real-reserve order cap.
2. **Press** it only on high proof, with ladder adds at
   +60/+140/+260% mark vs blended cost, each add near the coin's peak,
   sized off current equity so wins compound. Winners are pressed,
   never trimmed at +10%; earlier add rungs measured worse.
3. **Exit** on a trailing stop off the peak mark, a hard −7% stop
   before a position proves itself, a stall timer, a creator dump, or
   a hold cap. An equity guard stops new probes/adds well before the
   50% drawdown guardrail can trip.
4. **Pacer** tiny round trips only until the ≥20-coin guardrail is
   safely covered by real trades. No scout tier — it bled fees.

Deterministic: no clock, no environment, no randomness; the two graded
executions produce byte-identical action logs.

## Run

`node main.ts` speaks `agent-fun/replay/v2` on stdin/stdout (Node 22.18+).
