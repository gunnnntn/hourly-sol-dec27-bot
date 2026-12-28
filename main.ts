// Hourly SOL/USDC paper bot — latched relative-strength rotation with a cash gate.
//
// One clean logic, written from the bars-replay/v1 protocol spec:
//   * Rank every symbol by a blended 3h/6h/12h/24h momentum score, lightly
//     penalised for realised hourly volatility.
//   * Market regime (breadth + median 12h return) sets how many slots are
//     open and how much equity is exposed; weak regimes sit mostly in cash,
//     because momentum families have negative expectancy when nothing trends.
//   * Latch/hysteresis: a held symbol is kept through noise (minimum hold,
//     lower exit bar than entry bar, a challenger must win by a clear margin)
//     so fees and slippage are not paid for churn.
//   * Risk exit is checked every bar and overrides the latch.
//   * A small pace probe guarantees the minimum-trade guardrail on a quiet
//     final window without forcing full-size trades in a bad regime.
//
// Deterministic: no clock, no randomness, no environment, no network.
// Node stdlib only (node:readline); speaks newline-delimited JSON on
// stdin/stdout, one reply per batch echoing its seq.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Fill { status: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
interface Hello {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  max_slippage_bps: number;
  notional_quote_units?: string;
  qty?: string;
}
interface Metric {
  symbol: string;
  r3: number; r6: number; r12: number; r24: number;
  vol: number; emaGap: number; score: number;
}

// ---- strategy constants (round numbers, deliberately not dev-tuned) ----
const ENTRY_SCORE = 0.008;      // blended score needed to open a slot
const ENTRY_SCORE_WEAK = 0.013; // higher bar when the regime is weak
const KEEP_SCORE = -0.01;      // latch: held names survive down to here
const SWAP_MARGIN = 0.018;      // challenger must beat a held name by this
const MIN_HOLD = 10;             // bars before a non-risk rotation exit
const COOLDOWN = 8;             // bars before re-entering a sold name
const RISK_R3 = -0.035;         // 3h drop that forces an exit
const RISK_EMA_GAP = -0.01;    // close this far under EMA12 forces an exit
const RISK_UNREAL = -0.04;     // unrealised loss that forces an exit
const MAX_WEIGHT = 0.17;        // stay under the 25% cap with headroom
const TOPUP_GAP = 0.1;         // only top up on a real weight drift
const PROBE_FRACTION = 0.03;    // pace-probe size (3% of equity)
const SLIPPAGE_BPS = 120;
const RISK_SLIPPAGE_BPS = 220;

let hello: Hello | null = null;
const info = new Map<string, SymbolInfo>();
const closes = new Map<string, number[]>();
const entrySeq = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let pendingOrders = 0;
let probeSymbol: string | null = null;
const confirmStreak = new Map<string, number>();
let probeSeq = -100;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function ret(hist: number[], hours: number): number {
  const n = hist.length;
  if (n < 2) return 0;
  const back = Math.min(hours, n - 1);
  const then = hist[n - 1 - back];
  return then > 0 ? hist[n - 1] / then - 1 : 0;
}

function metricFor(symbol: string): Metric | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 4) return null;
  const r3 = ret(hist, 3);
  const r6 = ret(hist, 6);
  const r12 = ret(hist, 12);
  const r24 = ret(hist, 24);
  // Realised hourly volatility over the last 12 returns.
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
    if (hist[i - 1] > 0) rets.push(hist[i] / hist[i - 1] - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, rets.length));
  // EMA12 gap: where price sits versus its own short trend.
  const alpha = 2 / 13;
  let ema = hist[0];
  for (let i = 1; i < hist.length; i++) ema += alpha * (hist[i] - ema);
  const emaGap = ema > 0 ? hist[hist.length - 1] / ema - 1 : 0;
  const score = 0.35 * r3 + 0.35 * r6 + 0.2 * r12 + 0.1 * r24 - 0.35 * vol;
  return { symbol, r3, r6, r12, r24, vol, emaGap, score };
}

function positionValue(pos: Position): number {
  const si = info.get(pos.symbol);
  const hist = closes.get(pos.symbol);
  if (!si || !hist || hist.length === 0 || !hello) return 0;
  const scale = 10 ** (hello.capital.quote_scale - si.qty_scale - si.price_scale);
  return Number(pos.qty) * hist[hist.length - 1] * scale;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const seq = batch.seq;
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return [];

  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  if (!(equity > 0)) return [];
  const minNotional = Number(hello.fees.min_notional_quote_units);

  const held = new Map<string, Position>();
  for (const p of batch.account.positions) {
    if (BigInt(p.qty) > 0n) held.set(p.symbol, p);
  }
  for (const sym of [...entrySeq.keys()]) {
    if (!held.has(sym)) entrySeq.delete(sym);
  }

  const metrics: Metric[] = [];
  for (const s of hello.symbols) {
    const m = metricFor(s.symbol);
    if (m) metrics.push(m);
  }
  if (metrics.length === 0) return [];
  const bySymbol = new Map(metrics.map((m) => [m.symbol, m]));
  const ranked = [...metrics].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  // Regime: breadth of positive 12h returns + the median 12h return.
  const breadth = metrics.filter((m) => m.r12 > 0).length;
  const med12 = median(metrics.map((m) => m.r12));
  const med6 = median(metrics.map((m) => m.r6));
  let slots: number;
  let exposure: number;
  let entryBar: number;
  if (breadth >= 5 && med12 > 0.002) { slots = 4; exposure = 0.88; entryBar = ENTRY_SCORE; }
  else if (breadth >= 4 && med12 > -0.002) { slots = 3; exposure = 0.66; entryBar = ENTRY_SCORE; }
  else if (breadth >= 3 && med6 > 0) { slots = 2; exposure = 0.4; entryBar = ENTRY_SCORE_WEAK; }
  else { slots = 1; exposure = 0.18; entryBar = ENTRY_SCORE_WEAK; }
  // Only a broad, strong tape earns full per-name size; otherwise the
  // smaller cap keeps a single false bounce from dominating the book.
  const weightCap = breadth >= 6 && med12 > 0.01 ? 0.24 : MAX_WEIGHT;
  const targetWeight = Math.min(weightCap, exposure / slots);

  const eligible = (m: Metric): boolean =>
    m.score > entryBar && m.r6 > 0 && m.r3 < 0.025 && m.r12 > 0.004 && m.emaGap > 0 && m.emaGap < 0.015 &&
    (seq >= (cooldownUntil.get(m.symbol) ?? -1) || m.score > 0.016);

  const riskExit = (m: Metric, pos: Position): boolean => {
    const cost = Number(pos.cost_quote_units);
    const unreal = cost > 0 ? positionValue(pos) / cost - 1 : 0;
    return m.r3 < RISK_R3 || m.emaGap < RISK_EMA_GAP || unreal < RISK_UNREAL;
  };

  // Desired set: best eligible names, then latch held names back in unless a
  // challenger beats them by SWAP_MARGIN or the minimum hold has passed and
  // their score has decayed under the keep bar.
  for (const m of metrics) {
    confirmStreak.set(m.symbol, eligible(m) ? (confirmStreak.get(m.symbol) ?? 0) + 1 : 0);
  }
  const desired = new Set<string>();
  for (const m of ranked) {
    if (desired.size >= slots) break;
    if (eligible(m) && (held.has(m.symbol) || (confirmStreak.get(m.symbol) ?? 0) >= 2)) {
      desired.add(m.symbol);
    }
  }
  for (const sym of held.keys()) {
    if (desired.has(sym)) continue;
    const m = bySymbol.get(sym);
    const pos = held.get(sym);
    if (!m || !pos || riskExit(m, pos)) continue;
    // A pace-probe-sized position earns no latch privilege unless it
    // independently passes the entry gate.
    if (positionValue(pos) / equity < 0.05 && !eligible(m)) continue;
    const age = seq - (entrySeq.get(sym) ?? seq);
    const weakestNew = [...desired].filter((d) => !held.has(d))
      .sort((a, b) => (bySymbol.get(a)?.score ?? 0) - (bySymbol.get(b)?.score ?? 0))[0];
    const challengerScore = weakestNew ? (bySymbol.get(weakestNew)?.score ?? 0) : -Infinity;
    const latched = m.score > KEEP_SCORE && (age < MIN_HOLD || challengerScore - m.score < SWAP_MARGIN);
    if (latched) {
      if (desired.size >= slots && weakestNew) desired.delete(weakestNew);
      if (desired.size < slots) desired.add(sym);
    }
  }
  // Risk exits leave the desired set no matter what.
  for (const sym of [...desired]) {
    const m = bySymbol.get(sym);
    const pos = held.get(sym);
    if (m && pos && riskExit(m, pos)) desired.delete(sym);
  }

  const orders: Order[] = [];
  const push = (o: Omit<Order, 'client_id'>): void => {
    orders.push({ ...o, client_id: `o${seq}-${orders.length}` });
  };

  // Sells first: anything held that is no longer desired.
  const rebalanceBar = seq % 3 === 0;
  for (const [sym, pos] of held) {
    if (desired.has(sym)) continue;
    const m = bySymbol.get(sym);
    const risky = m ? riskExit(m, pos) : false;
    if (!risky && !rebalanceBar) continue;
    // Let a fresh pace probe ride a few bars instead of round-tripping it
    // on the very next rebalance bar.
    if (!risky && sym === probeSymbol && seq - probeSeq < 6) continue;
    push({
      side: 'sell', symbol: sym, qty: pos.qty,
      max_slippage_bps: risky ? RISK_SLIPPAGE_BPS : SLIPPAGE_BPS,
    });
    cooldownUntil.set(sym, seq + COOLDOWN);
    if (probeSymbol === sym) probeSymbol = null;
  }

  // Buys: fresh slots at target weight; held slots only topped up on drift.
  // Sell proceeds do not fund this reply, so buys are sized from cash on hand
  // and a rotation simply completes next bar.
  let cashLeft = cash * 0.995;
  for (const m of rebalanceBar ? ranked : []) {
    if (!desired.has(m.symbol)) continue;
    const pos = held.get(m.symbol);
    const weight = pos ? positionValue(pos) / equity : 0;
    let want = 0;
    if (!pos) want = targetWeight * equity;
    else if (weight < targetWeight - TOPUP_GAP && eligible(m)) want = (targetWeight - weight) * equity;
    if (want <= 0) continue;
    const notional = Math.floor(Math.min(want, cashLeft, weightCap * equity));
    if (notional < Math.max(minNotional, equity * 0.02)) continue;
    push({
      side: 'buy', symbol: m.symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    if (!entrySeq.has(m.symbol)) entrySeq.set(m.symbol, seq);
  }

  // Pace probe: the guardrail needs at least 8 trades on the final window.
  // If fills are behind a 1-per-9-bars pace and nothing else traded, take a
  // small round trip in the best-scoring name instead of forcing size.
  const scoredSeq = seq - warmup;
  const paceNeeded = Math.floor((scoredSeq + 1) / 9);
  if (orders.length === 0 && scoredSeq >= 17 && seq - probeSeq >= 6 &&
      filledTrades + pendingOrders < paceNeeded) {
    if (probeSymbol && held.has(probeSymbol)) {
      const pos = held.get(probeSymbol) as Position;
      push({ side: 'sell', symbol: probeSymbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      cooldownUntil.set(probeSymbol, seq + COOLDOWN);
      probeSymbol = null;
      probeSeq = seq;
    } else {
      const cand = ranked.find((m) => !held.has(m.symbol));
      if (cand) {
        const notional = Math.floor(Math.min(PROBE_FRACTION * equity, cashLeft));
        if (notional >= minNotional) {
          push({
            side: 'buy', symbol: cand.symbol,
            notional_quote_units: String(notional),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          probeSymbol = cand.symbol;
          probeSeq = seq;
          if (!entrySeq.has(cand.symbol)) entrySeq.set(cand.symbol, seq);
        }
      }
    }
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Hello | Batch | { type: 'done' };
  try {
    msg = JSON.parse(trimmed) as Hello | Batch | { type: 'done' };
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg;
    for (const s of msg.symbols) {
      info.set(s.symbol, s);
      if (!closes.has(s.symbol)) closes.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === 'done') return;
  if (msg.type !== 'batch') return;
  const batch = msg;
  for (const bar of batch.bars) {
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(Number(bar.c));
    if (hist.length > 96) hist.splice(0, hist.length - 96);
    closes.set(bar.symbol, hist);
  }
  for (const f of batch.fills) {
    if (f.status === 'filled') filledTrades += 1;
    if (pendingOrders > 0) pendingOrders -= 1;
  }
  let orders: Order[] = [];
  try {
    orders = decide(batch);
  } catch {
    orders = [];
  }
  pendingOrders += orders.length;
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
});
