[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/afox63375-maker/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/afox63375-maker/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

# Harbourlight Tide

A patient, breadth-first paper-trading bot for the pump.fun 6-hour replay
sprint on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123).
It is scored by net PnL against a hold-cash baseline, so its whole design is
aimed at one modest goal: finish the unseen six hours slightly ahead of doing
nothing, rather than swinging for a moonshot and donating the fees.

## The idea

Most fresh bonding curves are one wallet talking to itself. A curve that is
genuinely going somewhere looks different: many separate buyers arrive over
hundreds of slots, buy volume dwarfs sell volume, and real SOL reserves are
already deep. Harbourlight Tide watches every curve it is shown and only
risks paper SOL when all of that is true at once:

- **Breadth gates** — at least 15 distinct buyers and 22 buy trades inside a
  ~1,050-slot observation window, with no single wallet accounting for more
  than about a third of the buy volume.
- **Flow gates** — buy volume at least 2.6× sell volume, and at least
  1.4 SOL of net inflow that stayed in the curve during the window.
- **Depth gate** — at least 11 SOL of real reserves, so the per-order size
  cap (100 bps of real reserve) still allows a meaningful clip and the exit
  has somewhere to go.
- **Momentum band** — price up between +12% and +190% over the last
  ~650 slots: rising, but not already vertical. Late entries into a parabola
  are how paper accounts go to die.
- **Freshness** — the curve must have traded within the last 45 slots and
  existed long enough (350+ slots of observation) to have proven itself.

Candidates that clear every gate are ranked by a simple quality score
(distinct buyers, reserve depth, buy/sell balance, momentum, minus whale
concentration), and at most **one** new position opens per batch, so a single
euphoric slot cannot fill the book.

## Risk controls

- **Small clips** — each entry is the smallest of 82% of the per-order
  reserve cap, 5.5% of free cash, and 0.45 SOL.
- **Concurrency cap** — at most 3 open positions, deliberately below the
  harness limit of 5, and at most 26 entries across the whole window.
- **Stop-loss** — a hard exit at −21% mark-to-cost; a mint that stops the bot
  out is never re-entered.
- **Take-profit ladder** — bank half at +48%, the rest at +115%.
- **Trailing exit** — once a position has been +34% or better, a 17%
  give-back from its peak mark closes it.
- **Breadth-collapse exit** — if six or more distinct sellers dump more than
  2.2× recent buy volume, the crowd that justified entry is leaving, so the
  bot leaves with it.
- **Time stops** — a hold that has not made +7% after ~4,800 slots is
  recycled; no hold survives ~10,500 slots regardless.
- **Drawdown guard** — if marked equity falls below 93.5% of starting
  capital, no new positions open at all. Sitting on hands beats digging.
- **Cooldowns** — after any full exit, that mint is ignored for ~3,600 slots.

Exits are always planned before entries in each batch, sells carry generous
slippage tolerance (certainty over price), and buys carry tighter tolerance
so a bad fill is rejected rather than chased.

## How it runs

`main.ts` is a dependency-free TypeScript bot speaking the
`agent-fun/replay/v2` protocol through the vendored shim in
`vendor/makefun-bot.ts` (copied unchanged from the competition kit). It runs
directly on Node 22.18+ with no build step and no installs:

```
node main.ts
```

It reads `hello` / `batch` / `done` JSON lines on stdin and answers each
batch with one reply line of orders on stdout; diagnostics go to stderr. The
strategy is fully deterministic — no clock, no randomness, no network, no
external files — so the same slot stream always produces the same orders.
