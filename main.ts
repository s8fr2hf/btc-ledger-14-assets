// BTC Ledger bot: slow-trend rider for ETH / SOL / RAY quoted in BTC.
//
// What the dev window (2026-12-01 to 2026-12-04, 288 15-minute candles) taught:
//   - Every alt drifted up against BTC for three days (ETH +9.5%, SOL +7.1%,
//     RAY +9.9%), but 15-minute returns mean-revert (lag-1 autocorrelation
//     about -0.13 to -0.16) and every fill lands one candle late, at the next
//     candle's open. Fast trend rules and dip-buying both churn: the kit's
//     momentum baseline scores 0.62 and every fast EMA variant I simulated
//     scores under 0.78, because a 0.6% round-trip fee plus the one-step lag
//     eats each whipsaw. A bot that simply buys the alts and holds scores 1.05.
//   - So this bot is deliberately slow and quiet: it only buys an asset when
//     its 30-hour (120-candle) return is at least +1.5% and its 6-hour
//     (24-candle) return is not negative, buys 33% of total holdings in it
//     (three assets at most, about 99% invested), and only sells when the
//     30-hour return turns to -1.5% or worse, or when total equity has fallen
//     4% from its peak. On the dev window that scores 1.0385 with 5 filled
//     trades and a 2.2% worst drawdown; on a mirrored (sign-flipped) dev
//     window, where the alts fall instead of rising, it scores 0.9664 with 4
//     trades and a 1.7% drawdown, while buy-and-hold falls to 0.82 there.
//     The slowness is the point: few trades, small drawdown, and the score is
//     final BTC times (1 - worst drawdown), so protecting the drawdown is
//     worth as much as growing the balance.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…",
//     "close":"…","volume":"0"}; prices are decimal integer strings in pBTC
//     (10^-12 BTC) per whole unit. One line per asset per 15-minute step, in
//     the order ETH, SOL, RAY; an asset with no candle at a step gets no line.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} |
//     {"action":"sell","pct":N}, N a whole number 20..100. Anything else
//     counts as a hold. Read lines until end of input, then exit.
//
// Fill model, tracked exactly as the rules describe, all in BigInt pBTC:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, and only when that next line arrives exactly one step
//     (15 minutes) later; a later line means the order was rejected and
//     nothing changed. An order on the last step never fills.
//   - Buy N spends floor(E x N / 100) pBTC, where E is total holdings (BTC
//     balance plus every position at its latest close). The spend is taken
//     from the balance only at the fill, and the quantity bought is
//     floor(floor(spend x 9970 / 10000) x 10^12 / open). A buy is never
//     issued when its spend exceeds the balance less the buys still waiting.
//   - Sell 100 sells the whole position: the quantity is the full position,
//     the proceeds are floor(value(qty, open) x 9970 / 10000) at the fill.
//   - Every line is answered, a malformed one with a hold, and the bot
//     exits cleanly at end of input. Deterministic: every decision comes
//     from the candles seen so far and the account only. No clock, no
//     environment, no randomness, no network, no imports.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n; // pBTC per BTC, and 10^-12 units per whole unit
const START_PBTC = PBTC;

// Strategy parameters (see the header: chosen for slowness, not fitted to
// one magic threshold; nearby values score within a point on both the dev
// window and its sign-flipped mirror).
const MOM_N = 120; // 30-hour trend window, in candles
const CONFIRM_N = 24; // 6-hour confirmation window, in candles
const ENTER_BPS = 150; // 120-candle return >= +1.5% to buy
const CONFIRM_BPS = 0; // 24-candle return must be >= 0 to buy
const EXIT_BPS = -150; // 120-candle return <= -1.5% to sell
const BUY_PCT = 33; // percent of total holdings per asset
const SELL_PCT = 100; // sells always close the whole position
const DD_GUARD_BPS = 400; // sell when equity is 4% under its peak
const COOL_STEPS = 8; // steps flat after an exit before re-entering
const NO_ENTRY_TAIL = 8; // no new buys in the last 8 steps
const TOTAL_STEPS = 288; // the final window is 288 steps

const HOLD = { action: 'hold' } as const;

/** One asset's view: its closes, its position, and the order waiting to fill. */
interface AssetView {
  closes: bigint[];
  qty: bigint; // position, in 10^-12 units (0 when flat)
  pending: { side: 'buy' | 'sell'; t: number; spend: bigint; qty: bigint } | null;
  coolUntil: number; // step index before which no fresh buy
}

const views = new Map<string, AssetView>();
let balance: bigint = START_PBTC; // BTC balance, pBTC
let peakE: bigint = START_PBTC; // highest total holdings seen
let step = -1; // index of the step being answered (0-based)
let lastT: number | null = null;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

/** Total holdings E: the BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = balance;
  for (const v of views.values()) {
    if (v.qty > 0n && v.closes.length > 0) e += value(v.qty, v.closes[v.closes.length - 1]);
  }
  return e;
}

/** Return over the last n candles, in basis points, or null without history. */
function returnBps(closes: bigint[], n: number): number | null {
  if (closes.length <= n) return null;
  const now = Number(closes[closes.length - 1]);
  const then = Number(closes[closes.length - 1 - n]);
  if (then <= 0 || now <= 0) return null;
  return ((now - then) / then) * 10000;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tt = t as number;
  if (lastT === null || tt !== lastT) {
    step += 1;
    lastT = tt;
  }
  let v = views.get(asset);
  if (v === undefined) views.set(asset, (v = { closes: [], qty: 0n, pending: null, coolUntil: -1 }));

  const o = BigInt(open);
  const k = BigInt(close);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; a later line means it was
  // rejected (no_candle) and nothing changed.
  if (v.pending !== null) {
    const p = v.pending;
    v.pending = null;
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const qty = (afterFee(p.spend) * PBTC) / o;
        if (qty > 0n) {
          balance -= p.spend;
          v.qty += qty;
        }
      } else {
        const proceeds = afterFee(value(p.qty, o));
        balance += proceeds;
        v.qty -= p.qty;
        if (v.qty < 0n) v.qty = 0n;
      }
    }
  }

  v.closes.push(k);
  // Keep only the closes the signals read (the 120-candle window plus the
  // current one): the history is bounded, and the oldest close the trend
  // needs is never dropped.
  if (v.closes.length > MOM_N + 1) v.closes.shift();
  const e = totalHoldings();
  if (e > peakE) peakE = e;
  const held = v.qty > 0n;

  if (held) {
    // Drawdown guard: cut the position when equity has fallen 4% from peak.
    if (peakE > 0n && ((peakE - e) * 10000n) / peakE >= BigInt(DD_GUARD_BPS)) {
      v.pending = { side: 'sell', t: tt, spend: 0n, qty: v.qty };
      v.coolUntil = step + COOL_STEPS;
      return { action: 'sell', pct: SELL_PCT };
    }
    // Trend exit: the 30-hour return has turned to -1.5% or worse.
    const mom = returnBps(v.closes, MOM_N);
    if (mom !== null && mom <= EXIT_BPS) {
      v.pending = { side: 'sell', t: tt, spend: 0n, qty: v.qty };
      v.coolUntil = step + COOL_STEPS;
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Flat: no new buys in the tail, and none during the post-exit cooldown.
  if (step >= TOTAL_STEPS - NO_ENTRY_TAIL || step < v.coolUntil) return HOLD;
  const mom = returnBps(v.closes, MOM_N);
  if (mom === null || mom < ENTER_BPS) return HOLD;
  const conf = returnBps(v.closes, CONFIRM_N);
  if (conf === null || conf < CONFIRM_BPS) return HOLD;

  // Buy 33% of total holdings, only when the balance covers it after the
  // buys still waiting to fill for the other assets.
  const spend = (e * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n) return HOLD;
  let reserved = 0n;
  for (const other of views.values()) {
    if (other.pending !== null && other.pending.side === 'buy') reserved += other.pending.spend;
  }
  if (spend > balance - reserved) return HOLD;
  v.pending = { side: 'buy', t: tt, spend, qty: 0n };
  return { action: 'buy', pct: BUY_PCT };
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
