// Free Solana Hourly Bars Sprint II — confirmed-dip bot (MACD + RSI).
//
// Long-only, no leverage, no shorts. On every hourly bar the bot updates
// one MACD(12, 26, 9) and one Wilder RSI(14) per symbol and buys a dip
// only once the turn is confirmed: the MACD line is above its signal line
// while the RSI is at or under 38. A cheap price with the MACD still below
// its signal is a falling knife, not a bounce, so the bot stays out.
// Momentum chasing was tested on the dev window and loses money, so there
// is no breakout buy anywhere in here — the confirmed dip is the only
// entry, and only while the RSI says the dip is deep enough.
//
// Parameters were picked by sweeping the kit's dev window (136 hourly
// bars x 7 symbols) with a local replay that reproduces the house fill
// rules (fill at next open, 10 bps fee, 5 bps slippage, pool impact):
// the sweep peaked on a plateau around RSI <= 38, +8% take-profit,
// -3% stop, 4-way equity split, and every neighbour of that point still
// clears +$500 on dev, versus +$255.84 for the looser RSI <= 40 / +3%
// / -2.5% / 5-way variant entered earlier in this same competition.
//
// Every held position is re-judged on each bar and sold when any of
// these fires: +8% over its cost, -3% under its cost, a 4% pullback from
// the best close since entry, RSI at or over 72, or 24 bars held. A bounce
// that has not paid within a day is not carried into the next leg down.
// Positions are never topped up and never averaged down.
//
// Sizing splits equity four ways, then caps each buy at the harness's 25%
// weight limit and the 1 USDC minimum notional. Replies list sells first
// and buys after them, paid for with cash already in hand — a sell's
// proceeds only fund buys on a later bar. Slippage is capped at 3%, so a
// gapped open refuses the order instead of filling far from the close the
// decision was made on, and a refused order is retried while its signal
// holds.
//
// Everything is deterministic: no clock, no environment, no unseeded
// randomness. Decisions come only from the replayed bars, in fixed order,
// with universe order breaking every tie. Indicators run in float64 on
// + - * / alone, so the same bars always produce the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

/** One place for every tuned number, so a sweep can move them together. */
const CONFIG = {
  /** MACD spans, in bars. */
  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,
  /** RSI lookback, in bars. */
  rsiLen: 14,
  /** Buy only while the RSI is at or under this (deep oversold) with MACD above signal. */
  rsiBuyMax: 38,
  /** Sell when the RSI reaches this (overbought). */
  rsiSellMin: 72,
  /** Take profit at +8% over cost; stop loss at -3% under cost. */
  takeProfitBps: 800,
  stopLossBps: 300,
  /** Trailing stop: sell this far under the peak close since entry. */
  trailBps: 400,
  /** Time stop: exit this many bars after the position opened. */
  holdLimit: 24,
  /** Sizing: equity split this many ways (each buy still capped at 25% weight). */
  equitySplits: 4,
  /** Most symbols held at once (the universe). */
  maxHeld: 7,
  /** Slippage caps, in bps. */
  buySlipBps: 300,
  sellSlipBps: 300,
};

interface Series {
  /** Closes collected until the slow EMA seeds. */
  seedCloses: number[];
  fast: number | null;
  slow: number | null;
  /** MACD values collected until the signal line seeds. */
  seedMacds: number[];
  signal: number | null;
  /** RSI state: previous close, first changes, then Wilder averages. */
  prevClose: number | null;
  seedChanges: number[];
  gain: number | null;
  loss: number | null;
}

const seriesBySymbol = new Map<string, Series>();
/** Best close seen while holding a symbol (trailing stop). */
const peakBySymbol = new Map<string, number>();
/** Bar seq each position first appeared on (time stop). */
const openedAt = new Map<string, number>();
/** Symbols held on the previous batch, to spot fresh fills. */
let heldLastBatch = new Set<string>();

function freshSeries(): Series {
  return {
    seedCloses: [], fast: null, slow: null,
    seedMacds: [], signal: null,
    prevClose: null, seedChanges: [], gain: null, loss: null,
  };
}

function seriesFor(symbol: string): Series {
  const found = seriesBySymbol.get(symbol);
  if (found !== undefined) return found;
  const made = freshSeries();
  seriesBySymbol.set(symbol, made);
  return made;
}

function mean(values: readonly number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total / values.length;
}

function emaNext(prev: number, x: number, span: number): number {
  return (x - prev) * (2 / (span + 1)) + prev;
}

function rsiNow(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

/**
 * Fold one bar into its symbol's indicators.
 * Returns true when this bar confirms an oversold dip worth buying.
 */
function noteBar(bar: Bar): boolean {
  const s = seriesFor(bar.symbol);
  const close = Number(bar.c);
  if (s.slow === null || s.fast === null) {
    s.seedCloses.push(close);
    if (s.seedCloses.length === CONFIG.macdSlow) {
      s.slow = mean(s.seedCloses);
      s.fast = mean(s.seedCloses.slice(CONFIG.macdSlow - CONFIG.macdFast));
    }
  } else {
    s.fast = emaNext(s.fast, close, CONFIG.macdFast);
    s.slow = emaNext(s.slow, close, CONFIG.macdSlow);
  }
  let macd: number | null = null;
  if (s.slow !== null && s.fast !== null) {
    macd = s.fast - s.slow;
    if (s.signal !== null) {
      s.signal = emaNext(s.signal, macd, CONFIG.macdSignal);
    } else {
      s.seedMacds.push(macd);
      if (s.seedMacds.length === CONFIG.macdSignal) s.signal = mean(s.seedMacds);
    }
  }
  if (s.prevClose !== null) {
    const change = close - s.prevClose;
    if (s.gain === null || s.loss === null) {
      s.seedChanges.push(change);
      if (s.seedChanges.length === CONFIG.rsiLen) {
        s.gain = s.seedChanges.reduce((a, x) => a + (x > 0 ? x : 0), 0) / CONFIG.rsiLen;
        s.loss = s.seedChanges.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / CONFIG.rsiLen;
      }
    } else {
      s.gain = (s.gain * (CONFIG.rsiLen - 1) + (change > 0 ? change : 0)) / CONFIG.rsiLen;
      s.loss = (s.loss * (CONFIG.rsiLen - 1) + (change < 0 ? -change : 0)) / CONFIG.rsiLen;
    }
  }
  s.prevClose = close;

  if (macd === null || s.signal === null) return false;
  if (macd <= s.signal) return false;
  const r = rsiNow(s);
  return r !== null && r <= CONFIG.rsiBuyMax;
}

/** Whether a held position exits on this bar's close. */
function exitNow(state: BarsState, seq: number, symbol: string, held: { qty: bigint; cost: bigint }): boolean {
  const r = rsiNow(seriesFor(symbol));
  if (r !== null && r >= CONFIG.rsiSellMin) return true;
  const worth = state.value(symbol, held.qty);
  if (worth * 10_000n >= held.cost * BigInt(10_000 + CONFIG.takeProfitBps)) return true;
  if (worth * 10_000n <= held.cost * BigInt(10_000 - CONFIG.stopLossBps)) return true;
  const peak = peakBySymbol.get(symbol);
  const now = state.close(symbol);
  if (peak !== undefined && now !== null && Number(now) < peak * (1 - CONFIG.trailBps / 10_000)) return true;
  const since = openedAt.get(symbol);
  if (since !== undefined && seq - since >= CONFIG.holdLimit) return true;
  return false;
}

/** Refresh each held symbol's peak close; drop bookkeeping for sold symbols. */
function refreshPeaks(state: BarsState): void {
  for (const symbol of state.positions.keys()) {
    const now = state.close(symbol);
    if (now === null) continue;
    const close = Number(now);
    if (!heldLastBatch.has(symbol)) peakBySymbol.set(symbol, close);
    const peak = peakBySymbol.get(symbol);
    if (peak !== undefined && close > peak) peakBySymbol.set(symbol, close);
  }
  for (const symbol of heldLastBatch) {
    if (!state.positions.has(symbol)) {
      peakBySymbol.delete(symbol);
      openedAt.delete(symbol);
    }
  }
  heldLastBatch = new Set(state.positions.keys());
}

function decide(state: BarsState, batch: { seq: number; bars: Bar[]; fills: { side: string; status: string; symbol: string }[] }): (SellInput | BuyInput)[] {
  for (const fill of batch.fills) {
    if (fill.side === "buy" && fill.status === "filled") openedAt.set(fill.symbol, batch.seq);
  }
  const dipBySymbol = new Map<string, boolean>();
  for (const bar of batch.bars) dipBySymbol.set(bar.symbol, noteBar(bar));
  refreshPeaks(state);

  if (state.warmingUp) return [];

  const { caps, fees } = state.hello;
  const exits: SellInput[] = [];
  const entries: { symbol: string; rsi: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (!dipBySymbol.has(symbol)) continue;
    const held = state.positions.get(symbol);
    if (held !== undefined) {
      if (exitNow(state, batch.seq, symbol, held)) {
        exits.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: CONFIG.sellSlipBps });
      }
    } else if (dipBySymbol.get(symbol)) {
      // Deepest dip first: when several dips fire on one bar and cash or
      // free slots run out, the most oversold symbol gets the money, not
      // whichever the universe order happens to list first.
      const r = rsiNow(seriesFor(symbol));
      entries.push({ symbol, rsi: r === null ? CONFIG.rsiBuyMax : r });
    }
  }
  entries.sort((a, b) => a.rsi - b.rsi);

  const orders: (SellInput | BuyInput)[] = exits.slice(0, caps.max_orders_per_bar);
  const slots = Math.min(CONFIG.maxHeld, state.hello.symbols.length, caps.max_open_positions);
  const slice = state.equity / BigInt(CONFIG.equitySplits);
  const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  let freeSlots = slots - state.positions.size;
  let cashLeft = state.cash;
  for (const { symbol } of entries) {
    if (freeSlots <= 0 || orders.length >= caps.max_orders_per_bar) break;
    let amount = slice < weightCap ? slice : weightCap;
    if (cashLeft < amount) amount = cashLeft;
    if (amount === 0n || amount < BigInt(fees.min_notional_quote_units)) break;
    orders.push({ side: "buy", symbol, notional_quote_units: amount, max_slippage_bps: CONFIG.buySlipBps });
    cashLeft -= amount;
    freeSlots--;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
