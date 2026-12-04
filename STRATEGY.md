# Strategy — BTC Ledger bot

The bot trades ETH, SOL, and RAY priced in BTC over 288 fifteen-minute
steps, starting from 1.0 BTC. It keeps its own ledger that mirrors the
harness exactly: cash, per-asset position, and pending orders that fill
at the next open of that asset with the 0.3% fee applied. On every input
line it first fills that asset's pending order at the line's open, then
updates the close history, recomputes total equity
`E = cash + Σ position × last close`, tracks the equity peak, and only
then decides. Because sizing is computed from the same `E` the harness
uses, the bot's internal state never drifts from the real ledger.

## Indicators (per asset, from closes)

- EMA12 and EMA40 for trend direction.
- `mom16` and `mom48`: 16- and 48-candle momentum.
- `vol`: standard deviation of the last 24 log returns.
- Signal strength = `mom16 / vol` (momentum per unit of noise).

Entries require at least 49 candles of history so every indicator is
defined.

## Entry

Only one position at a time. An asset qualifies when it is in a clear
uptrend: close above EMA40, EMA12 above EMA40, `mom16 > 0.008`, and
`mom48 > 0`. If several assets qualify, the bot buys the strongest one
(highest `mom16 / vol`) on that asset's own line. Position size scales
with signal strength from 25% to 50% of equity. After any exit there is
an 8-step cooldown before the next entry, and no new buys are opened
after step 276 so late positions are not force-liquidated at a loss.

Eligibility guarantee: if no trade has filled by step 200, the bot buys
20% of the strongest asset with `mom16 > 0.003` and close above EMA40,
so the run always contains at least one filled trade.

## Exit (always full close, sell 100)

A position is closed when any of these triggers on the held asset:

- close falls below EMA12 (short-term trend break);
- trailing stop: close drops below the highest close since entry by
  more than `max(2%, 2.2 × vol)`;
- `mom16 < -0.004` (momentum turned negative);
- the position has been held for 96 steps (time stop).

## Drawdown brake

If equity falls below 95% of its peak, the bot sells the open position
in full and halts permanently — no further buys. Since the score is
final BTC multiplied by one minus the worst drawdown, protecting the
equity curve matters as much as growing it.

## Tuning

Thresholds were tuned on the practice dataset with a harness-faithful
simulator (next-open fills, 0.3% fees, equity-based sizing, forced
liquidation at the final close, score = F × (1 − drawdown)). Variants
with looser/tighter momentum gates and steeper/flatter sizing all landed
within a narrow band, so the shipped parameters favour the robust
middle: the spec's entry gate with a gentler sizing slope, which kept
the same score at the lowest drawdown. Practice result: score 0.9877,
final BTC 1.0060, worst drawdown 1.82%, 14 filled trades.
