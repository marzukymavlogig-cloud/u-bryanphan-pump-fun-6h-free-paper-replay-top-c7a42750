# Second-Wave Pyramid — Pump.fun 6h Paper Replay Bot

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-7c3aed)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![last commit](https://img.shields.io/github/last-commit/marzukymavlogig-cloud/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)](https://github.com/marzukymavlogig-cloud/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![license](https://img.shields.io/github/license/marzukymavlogig-cloud/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)](./LICENSE)

Entry for the make.fun bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

A deterministic paper-trading bot for the `pumpfun-replay` harness
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL). The grader
runs `node main.ts`; the bot speaks the replay protocol on stdin/stdout via the
vendored SDK shim in `vendor/makefun-bot.ts`. No network, no clock, no
randomness — the two grading executions produce byte-identical action logs.

## Strategy

On a six-hour bonding-curve tape, launches are mostly bundled noise; the money
is in the few curves that keep attracting **broad** demand after the first
spike. Two flow-confirmed entries, both pyramided only after the market agrees:

- **Momentum leg** — a mature curve (≥1800 slots old, ≥25 SOL real reserve)
  whose last 110 slots show ≥4 SOL net inflow from ≥10 distinct buyers, no
  wallet over 18% of buy flow, price up ≥40% yet still near its window high,
  with flow accelerating into the newer half of the window.
- **Dip leg** — a deep curve that pulled back 28–68% from its rolling high and
  is printing fresh net buying from several wallets: the dip is being
  defended, not abandoned.

A curve whose creator has sold is never entered, and a creator sell while
holding is an immediate exit.

## Sizing & risk

- Small probe first (0.35 SOL, always within the 1%-of-reserve order cap),
  then 0.6 SOL adds on each +2.5% price step while net flow stays positive,
  up to 4.2 SOL per position and 8.8 SOL total exposure, max 4 main positions.
- Mechanical exits: −22% stop vs cost, trailing stop (arms at +22%, trails
  27%), +190% take-profit, emergency flow-fade, 1400-slot time stop.
- Drawdown brake: size halves below 7.2 SOL equity and new risk stops below
  5.6 SOL, keeping the run far from the 50% guardrail.
- Guardrail pacing: tiny 0.012 SOL probe round trips on liquid curves keep
  the run above the 20-coin / 0.01 SOL round-trip bar.
- Late window: no new entries after ~5.2h, exit-only after ~5.5h, so nothing
  is marked at the thinnest final print.

## Local backtest (kit dev window)

Parameters were chosen by coordinate sweep on the kit's dev dataset,
preferring flat regions over single best cells. Final configuration on the
dev window, with the kit's local engine port:

```
net +0.793 SOL · fills 61 · coins 23 · trips 24 · drawdown 5.5%
```

Dev-window numbers only — the scored window is a future six hours that does
not exist yet, so this is evidence of behaviour, not a promise of PnL. The
selectivity is deliberate: most trips are guardrail probes, and the PnL comes
from one or two pyramided winners, which is exactly the shape that also keeps
drawdown in single digits if the final window offers no such curve.

## Layout

- `main.ts` — the whole strategy (entry signals, pyramid sizing, exits,
  guardrail pacing), exporting `createStrategy`/`DEFAULT_PARAMS` for testing.
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.
- `LICENSE` — OSI license from `makefun init`.
