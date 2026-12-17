# FlowGate — Pump.fun 6H Paper Sprint bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Mardanyxyz/pump-flowgate-dec17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Mardanyxyz/pump-flowgate-dec17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123),
ranked by net PnL on a forward 6-hour pump.fun replay with 10 SOL of paper money.

## Strategy

Most fresh bonding curves die quietly, and the ones that pay do so in a short burst of broad,
one-sided buying. FlowGate is picky about entries and mechanical about exits:

- **Entry** — a coin must already hold real SOL, and over a trailing 90-second window show
  substantial gross buy volume from many distinct buyers, a lopsided buy/sell split, no single
  dominant seller, and price rising through the window without going fully parabolic.
- **Sizing** — a small probe ticket first (most entries lose; keep them cheap), then pyramid
  adds only while the tape stays one-sided and the position is at least breaking even, capped
  per coin and in total exposure, and always within the harness per-batch size cap.
- **Exits** — scale out half at +35% estimated return, trail the peak (armed at +20%, 15%
  give-back), cut at -14%, leave on a distribution flip, a silent tape, or a time stop.
  Exit orders accept any slippage; entry orders are slippage-capped.
- **Qualification pacing** — turnover clears the 20-distinct-coin bar with margin; if the
  count ever falls behind the pace a 6-hour window needs, the entry bar relaxes.

No clock, no randomness, no network: every decision is a pure function of the event stream,
so repeated grader executions produce identical action logs.

## Layout

- `main.ts` — the bot (entrypoint the grader runs)
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored from the competition kit
- `prompt.txt` — the build instructions this entry was built from

## Local grade

From the unpacked competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result at build time: net PnL +0.628 SOL, max drawdown 6.4%, 86 distinct coins,
239 fills (dev window is a 24h sample; the final is a forward 6h window).

## License

MIT — see `LICENSE`.
