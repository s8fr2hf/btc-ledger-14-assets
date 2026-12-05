# Strategy: slow-trend rider

## The market, as the dev window shows it

The bot trades ETH, SOL and RAY quoted in BTC, on 15-minute candles, starting
with 1 BTC of paper money. The score is final BTC × (1 − worst drawdown), so
growing the balance and keeping the drawdown shallow matter equally, and an
entry needs at least one filled trade to take any prize.

On the practice window (2026-12-01 to 2026-12-04, 288 steps) all three alts
drifted up against BTC (ETH +9.5%, SOL +7.1%, RAY +9.9%), but 15-minute
returns mean-revert (lag-1 autocorrelation about −0.13 to −0.16) and every
order fills one candle late, at the next candle's open. Fast rules lose to
that combination: the kit's momentum baseline (buy 20% on an up candle, sell
100% on a down candle) scores 0.62 on the dev window, and every fast
EMA-crossover variant I simulated scores under 0.78, because a 0.6%
round-trip fee plus the one-step fill lag eats each whipsaw. Dip-buying
scores under 0.98 too. Simply buying the alts and holding scores 1.05.

## The rules

- **Buy** an asset only when its 30-hour return (120 candles) is at least
  +1.5% **and** its 6-hour return (24 candles) is not negative. Both must
  agree: the long window says the trend is real, the short window says it
  has not already turned.
- **Size** is fixed at 33% of total holdings per asset. With three assets
  that is at most ~99% invested, and a buy is only issued when the BTC
  balance covers its spend after the buys still waiting to fill for the
  other assets.
- **Sell** the whole position (100%) when the 30-hour return turns to −1.5%
  or worse, or when total equity has fallen 4% from its peak (the drawdown
  guard). After any exit the asset sits out for 8 steps before it may buy
  again, so a whipsaw cannot re-enter immediately.
- **No new buys** in the last 8 steps of the window: an order that late has
  no time to earn back its fee. Positions still held at the end are sold by
  the ledger itself at the latest close, with the same fee.
- **Nothing else trades.** No take-profit (the drift is the profit), no
  trailing stop on price (the equity drawdown guard does that job), no
  dip-buying, no shorting — the bot is long-only and quiet by design.

## Fill model

The bot tracks its own ledger exactly as the rules describe, in BigInt pBTC:
an order fills at the open of the asset's next candle and only when that next
line arrives exactly one step (15 minutes) later — a later line means the
order was rejected and nothing changed; the BTC balance falls by the spend
only at a buy's fill, and a sell's proceeds arrive only at its fill, both
after the 0.3% fee. It never sells more than it holds and never buys more
than the balance allows after pending buys. Every line is answered, a
malformed one with a hold, and the bot exits cleanly at end of input.

## Determinism

Every decision comes from the candles seen so far and the account only. No
clock, no environment, no randomness, no network, no imports. The same
candles always produce the same answers.

## Dev-window results (kit grade-local, practice window)

| entry | final BTC | worst drawdown | score | filled trades |
| --- | --- | --- | --- | --- |
| this bot | 1.061 | 2.2% | **1.0385** | 5 |
| buy-and-hold (33% each) | 1.081 | 2.5% | 1.0544 | 3 |
| momentum baseline | 0.788 | 21.2% | 0.6209 | 440 |

On a stress test — the same window with every return sign-flipped, so the
alts fall ~8% against BTC instead of rising — this bot scores 0.9664 with 4
trades and a 1.7% drawdown, while buy-and-hold falls to 0.8208. The bot gives
up a little of the pure uptrend to keep most of its score when the trend
runs the other way, which is the trade this score rewards: the parameters
are deliberately slow and the nearby values (96–120 candle window,
+100–200 bps entry, −100–−200 bps exit) all score within about a point on
both windows, so the result does not hang on one magic threshold.
