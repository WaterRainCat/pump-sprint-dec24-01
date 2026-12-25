# Strategy notes

Deterministic momentum-with-breadth bot for the `pumpfun-replay` harness:
10 SOL paper capital, at most 5 open positions, each buy capped by the
harness at 1% of the coin's real SOL reserve, ranked by net PnL with
guardrails of 20+ distinct coins round-tripped at 0.01 SOL or more and
maximum drawdown at most 50%.

## Entries

A coin is only considered on a batch where it actually traded, and only if:

- it is young (created within the last 4,000 slots, ~27 min) and its real
  reserve is 8-70 SOL (below that the 1% cap makes tickets too small to
  matter; above that the curve is late), and the reserve has not collapsed
  more than 28% from its observed peak (the dump already started);
- over the last 250 slots (~100 s) at least 7 distinct buyers bought at
  least 3.0 SOL in total, no single buyer is more than 40% of buy volume,
  net flow `(buy-sell)/(buy+sell)` is at least +0.30, and buys are not
  outnumbered by sells;
- the price trend across that window is +2% to +45%: rising, but not
  already vertical, where a new buyer is mostly exit liquidity.

Candidates are scored by buyer breadth, net flow, buy volume and trend,
sorted by (score desc, mint asc), and bought at 0.07 SOL base size scaled
up to 0.11 SOL for the strongest scores, always inside the harness cap.
Tickets are deliberately small and each coin is bought at most once: in
this market most entries lose a little and a few win a lot, so the book
is a basket of cheap lottery tickets with mechanical loss-cutting rather
than a few large momentum bets. Entries stop after 40 distinct coins or
in the last 4,000 slots of the 6-hour window, whichever comes first.

## Exits (all mechanical)

- no hard take-profit below +160%: capping winners at +40% throws away
  the right tail that pays for all the small losses;
- trailing stop: once price is +30% over entry, sell on an 18% fall from
  the peak price;
- stop-loss at -15%;
- time stop after 6,000 slots (~40 min);
- stale exit: no trades for 1,200 slots and not in profit;
- final exit: everything is force-closed 1,200 slots before the window
  ends (entries stop at 4,000 slots out but the time stop is 6,000, so a
  late in-profit position could otherwise end the window unclosed and not
  count as a round trip), leaving room for a rejected sell to retry.

Sell slippage tolerance is wide (1,500 bps) so a stop actually fills;
buy tolerance is 700 bps. Rejected or failed orders are retried or freed
on the next batch rather than wedging the position slot.

## Guardrail pacing and drawdown brake

Twenty distinct round trips in a 6-hour window means roughly one new coin
per 1,917 slots to clear 24 distinct coins by about slot 46,000, leaving a
buffer before entries stop. Distinct coins are counted as the union of
filled buys and open positions (a filled, unsold coin is in both sets and
must not be double-counted, or relaxation would trigger late in a quiet
window). If distinct coins lag that pace, entry filters relax in
two tiers (smaller reserve band, fewer buyers, weaker flow/trend) instead
of failing the bar. Equity is marked every batch; at 12% drawdown size
scales to 75%, at 20% to 50%, and at 32% normal entries stop (pacing-tier
entries still run so the round-trip bar can be met) - all far below the
50% guardrail, and with at most five 0.11 SOL positions a full stop-loss
streak costs well under 1% of capital anyway.

## Determinism

No clock, no environment, no randomness: batch slots are the only time,
iteration order is insertion order or explicitly sorted, so the two
grading executions produce byte-identical order logs.
