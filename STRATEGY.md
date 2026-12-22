# Strategy — Clean Dips, Small Size

A conservative paper-trading variant for the make.fun bars-replay harness.
It only ever speaks the replay protocol through `vendor/makefun-bars.ts`;
there is no real account, wallet, network, filesystem, clock, environment,
or random input, so every run over the same data decides identically.

## Indicators (per symbol)

- Closes from each batch's bars, deduped per batch (last valid bar per
  symbol wins), malformed or non-positive closes ignored.
- EMA10 and EMA30 (alpha `2/(n+1)`), seeded at the first close and kept in
  exact bigint fixed-point arithmetic on raw prices — no floats, so a
  decision can never flip on rounding between runs.
- Mean closes over the last 24 and last 72 bars, compared by exact
  cross-multiplication rather than division.

## Entry — all conditions required

1. At least 72 closes seen for the symbol (a full 72-bar mean exists).
2. Uptrend: EMA10 > EMA30.
3. Dip: close ≤ 99.2% of the 24-bar mean.
4. Not a breakdown: close > 97% of the 72-bar mean.
5. Symbol not already held, its 6-bar post-exit cooldown over, and no
   pending order blocking it this bar.
6. Caps respected: open positions (held plus buys queued this bar) below
   `max_open_positions`, orders this bar below `max_orders_per_bar`, and
   size within the `max_weight_bps` share of equity.

Size is `min(8% of equity, 20% of remaining cash, max-weight room)` in
bigint quote units, skipped entirely if below `min_notional_quote_units`.
Remaining cash is decremented as each buy queues, so several entries in one
bar share the cash instead of each assuming all of it. A sell decided in the
same bar frees neither cash nor a position slot for entries.

## Exit — first trigger wins, full quantity, decided before entries

- Take profit: position value at the latest close ≥ 103.8% of cost.
- Stop: position value at the latest close ≤ 95.2% of cost.
- Trend break: EMA10 < EMA30 for 3 consecutive bars.
- Time: held more than 48 bars since the position was first seen.

Queuing an exit starts a 6-bar cooldown: the symbol cannot re-enter on any
of the next 6 bars. If the sell is rejected and the position is still held,
the exit is simply re-evaluated on later bars (and a later exit restarts
the cooldown).

## Execution and safety details

- Every order carries `max_slippage_bps: 50`; orders decided on one bar
  fill at the next bar's open under the harness model, so a sharp move can
  still reject an order rather than fill it badly.
- No orders during warm-up (`seq < warmupBars`), but history, EMA state,
  bear streaks, and held-since tracking all update through it.
- Symbols are processed in sorted order, exits before entries, at most one
  order per symbol per bar. A symbol with an order pending is blocked on
  the next bar, which prevents duplicate entries/exits while a fill is in
  flight.
- Only symbols with a fresh valid bar in the current batch can trade;
  stale prices never trigger an order.
- Malformed hello caps, fees, scales, cash/equity, positions, or bars are
  treated conservatively (the affected trade is skipped) instead of
  throwing.

## Why so conservative

The dip must sit inside a confirmed uptrend and above the longer mean, so
the bot is buying pauses, not falling knives. Small fixed-fraction sizing
(8% of equity, further limited by remaining cash and the weight cap) keeps
any single fill, fee, or slippage event from dominating the result, and
the tight profit/stop band plus the 48-bar time exit keep capital from
sitting in a trade that has stopped working. The cost of this caution is
fewer trades and capped upside per trade — by design.

## Limitations

- Decisions use closes only; intrabar extremes and volume are ignored.
- EMA and mean windows are in bars, so their real-time meaning follows the
  harness bar interval.
- Fill prices, fees, and price impact are whatever the harness models at
  the next open; the 50 bps slippage bound can cause rejections in fast
  moves, which the bot accepts rather than chasing.
- No performance is claimed: this is a rules description, not a backtest.

Validated locally before submission.
