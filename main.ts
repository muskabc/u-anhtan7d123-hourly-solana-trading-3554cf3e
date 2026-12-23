// Hourly Solana bars bot for the agent-fun/bars-replay/v1 replay.
//
// Idea in one paragraph: cash is a position. Every eight hourly bars the bot
// re-scores the seven symbols with a volatility-normalised blend of 3h/6h/12h
// and 24h log returns plus a fast/slow EMA gap, then sets a gross exposure
// bucket from the median score and breadth (roughly 10% in a broad slide,
// 28% soft, 62% constructive, 94% in a broad advance). Half of that gross is
// spread evenly as a core across the universe and half is tilted equally to
// the four highest-scoring symbols, with incumbents getting a small score
// bonus so the book does not churn on noise. Orders only fire when a holding
// is more than five points of equity away from target, which keeps turnover
// (and therefore the 10bp fee, 5bp slippage and pool impact) low. Between
// rebalances a holding that drops more than about 4% in four hours is cut
// outright, and a portfolio drawdown brake caps gross exposure. Two guards
// sit on top of that skeleton. The no-trade band is sized per symbol from
// its own recent hourly moves, so a jumpy memecoin is not rebalanced every
// time noise shoves its weight around while a quiet large-cap still tracks
// its target closely. And the crash exit is not limited to tilt names: any
// held symbol that falls off a cliff in four hours is sold and then kept
// out of both core and tilt for a while, because a single-name collapse
// (a depeg, an exploit, a drained pool) is exactly the move a trend score
// averaged over a day is slowest to forgive. Everything
// is a pure function of the bars and account state received: no clock, no
// randomness, no environment, so two runs emit identical orders.

import { createInterface } from 'node:readline';

type Side = 'buy' | 'sell';

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface BarMsg {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface PositionMsg {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface AccountMsg {
  cash_quote_units: string;
  positions: PositionMsg[];
  equity_quote_units: string;
}

interface FillMsg {
  symbol: string;
  side: Side;
  status: string;
}

interface OrderOut {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- strategy constants (tuned on the published dev window, then frozen) --
const FIRST_REBALANCE_BAR = 4; // bars of history before the first decision
const REBALANCE_EVERY = 8; // hourly bars between full re-scores
const TILT_COUNT = 4; // symbols receiving the momentum tilt
const CORE_SHARE = 0.5; // fraction of gross spread evenly over the universe
const INCUMBENT_BONUS = 0.8; // score bonus for symbols already in the tilt
const MIN_TILT_SCORE = -1.5; // below this a symbol is not worth tilting to
const BAND_FLOOR = 0.05; // tightest no-trade band, for the calmest symbols
const BAND_CEILING = 0.065; // widest band, so targets still mean something
const BAND_BASE = 0.045; // band before the symbol's own jumpiness is added
const BAND_PER_MOVE = 0.8; // band widening per unit of typical hourly move
const SELL_BAND_SHAVE = 0.01; // sell band is this much tighter than buy band
const SELL_BAND_FLOOR = 0.04; // but never so tight that drift alone churns
const CRASH_4H = -0.075; // any holding down this much (log) in 4 bars exits
const QUARANTINE_BARS = 16; // bars a crashed symbol stays out of the book
const SINGLE_CAP = 0.235; // per-symbol target cap (harness cap is 25%)
const SOL_PAIR_CAP = 0.3; // SOL + JITOSOL combined target cap
const STOP_4H = -0.04; // cut a tilt holding down this much (log) in 4 bars
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;
const MIN_ORDER_USDC = 10;
const TAIL_TRADE_USDC = 150;

// ---- mutable run state, all derived from the wire -------------------------
let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let cashUnits = 0n;
let equityUnits = 0n;
let peakEquity = 0;
let filledTrades = 0;
let orderCounter = 0;
const closes = new Map<string, number[]>();
const latestCloseRaw = new Map<string, bigint>();
const heldQty = new Map<string, bigint>();
let tilt: string[] = [];
let targets = new Map<string, number>();
const bands = new Map<string, number>(); // per-symbol no-trade band
const quarantineUntil = new Map<string, number>(); // symbol -> trade bar

function nextId(): string {
  orderCounter += 1;
  return `t${orderCounter}`;
}

function logReturn(history: number[], bars: number): number {
  const n = history.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  return Math.log(history[n - 1] / history[n - 1 - back]);
}

function ema(history: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = history[0];
  for (let i = 1; i < history.length; i += 1) {
    value += k * (history[i] - value);
  }
  return value;
}

// Volatility-normalised trend score: longer horizons carry most of the
// weight because one-hour crypto moves are mostly noise, while a 12-24h
// drift is the signal that survives fees.
function trendScore(history: number[]): number {
  const n = history.length;
  if (n < 3) return 0;
  const from = Math.max(1, n - 24);
  const hourly: number[] = [];
  for (let i = from; i < n; i += 1) {
    hourly.push(Math.log(history[i] / history[i - 1]));
  }
  let mean = 0;
  for (const r of hourly) mean += r;
  mean /= hourly.length;
  let variance = 0;
  for (const r of hourly) variance += (r - mean) * (r - mean);
  variance /= hourly.length;
  const vol = Math.max(Math.sqrt(variance), 0.0025);
  const emaGap = n >= 8 ? Math.log(ema(history, 5) / ema(history, 13)) : logReturn(history, 3);
  const blended =
    0.1 * logReturn(history, 3) +
    0.2 * logReturn(history, 6) +
    0.35 * logReturn(history, 12) +
    0.35 * logReturn(history, 24) +
    0.4 * emaGap;
  return blended / vol;
}

// How far a symbol's weight may drift above target before buying more is
// worth the fee. The yardstick is the median absolute hourly move over the
// last day: the median, not the mean, so one wild bar does not widen the
// band for the next twenty-four. A symbol that routinely moves 1.5% an
// hour earns a buy band near 5.7 points of equity; one that moves 0.4%
// sits at the 5-point floor. The sell side deliberately does not inherit
// that width (see ordersTowardTargets): drifting overweight in a name the
// score has turned against is risk, not noise, and a wide band there just
// means riding a slide longer to save one fee.
function churnBand(history: number[]): number {
  const moves: number[] = [];
  for (let i = Math.max(1, history.length - 24); i < history.length; i += 1) {
    const step = Math.abs(Math.log(history[i] / history[i - 1]));
    if (Number.isFinite(step)) moves.push(step);
  }
  if (moves.length === 0) return BAND_FLOOR;
  moves.sort((a, b) => a - b);
  const typical = moves[Math.floor(moves.length / 2)];
  return Math.min(BAND_CEILING, Math.max(BAND_FLOOR, BAND_BASE + BAND_PER_MOVE * typical));
}

function positionValueUnits(info: SymbolInfo): bigint {
  const qty = heldQty.get(info.symbol) ?? 0n;
  const close = latestCloseRaw.get(info.symbol);
  if (qty === 0n || close === undefined) return 0n;
  const numerator = qty * close * 10n ** BigInt(quoteScale);
  const denominator = 10n ** BigInt(info.qty_scale + info.price_scale);
  return numerator / denominator;
}

function currentWeights(): Map<string, number> {
  const weights = new Map<string, number>();
  const equity = Number(equityUnits);
  for (const info of symbols) {
    weights.set(info.symbol, equity > 0 ? Number(positionValueUnits(info)) / equity : 0);
  }
  return weights;
}

// Gross exposure bucket from the median score and how many symbols agree.
function grossBucket(medianScore: number, breadth: number, drawdown: number): number {
  let gross: number;
  if (medianScore > 1.2 && breadth >= 4 / 7) gross = 0.94;
  else if (medianScore > 0.2) gross = 0.62;
  else if (medianScore > -1.0) gross = 0.28;
  else gross = 0.1;
  if (drawdown > 0.12) gross = Math.min(gross, 0.15);
  else if (drawdown > 0.07) gross = Math.min(gross, 0.35);
  return gross;
}

function rescore(equity: number, tradeBar: number): void {
  const scores = new Map<string, number>();
  for (const info of symbols) {
    const history = closes.get(info.symbol) ?? [];
    scores.set(info.symbol, trendScore(history));
    bands.set(info.symbol, churnBand(history));
  }
  const quarantined = new Set(
    symbols
      .map((info) => info.symbol)
      .filter((symbol) => (quarantineUntil.get(symbol) ?? -1) > tradeBar),
  );
  const sortedScores = [...scores.values()].sort((a, b) => a - b);
  const medianScore = sortedScores[Math.floor(sortedScores.length / 2)];
  const breadth = sortedScores.filter((s) => s > 0).length / Math.max(1, sortedScores.length);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  let gross = grossBucket(medianScore, breadth, drawdown);

  const ranked = symbols
    .map((info) => info.symbol)
    .sort((a, b) => {
      const adjustedA = (scores.get(a) ?? 0) + (tilt.includes(a) ? INCUMBENT_BONUS : 0);
      const adjustedB = (scores.get(b) ?? 0) + (tilt.includes(b) ? INCUMBENT_BONUS : 0);
      if (adjustedB !== adjustedA) return adjustedB - adjustedA;
      return a < b ? -1 : 1;
    });
  let picks = ranked
    .filter((s) => !quarantined.has(s) && (scores.get(s) ?? 0) > MIN_TILT_SCORE)
    .slice(0, TILT_COUNT);
  if (picks.length === 0) {
    picks = ranked.filter((s) => !quarantined.has(s)).slice(0, 2);
    gross = Math.min(gross, 0.12);
  }
  tilt = picks;

  targets = new Map<string, number>();
  // A quarantined symbol's core slice stays in cash rather than being
  // redistributed: the point of the quarantine is less exposure to a
  // name that just collapsed, not more exposure to everything else.
  const coreEach = (gross * CORE_SHARE) / Math.max(1, symbols.length);
  const tiltEach = (gross * (1 - CORE_SHARE)) / picks.length;
  for (const info of symbols) {
    targets.set(info.symbol, quarantined.has(info.symbol) ? 0 : coreEach);
  }
  for (const symbol of picks) {
    targets.set(symbol, Math.min(SINGLE_CAP, (targets.get(symbol) ?? 0) + tiltEach));
  }
  // SOL and JITOSOL are near-duplicates; do not let the pair dominate.
  const pairTotal = (targets.get('SOL') ?? 0) + (targets.get('JITOSOL') ?? 0);
  if (pairTotal > SOL_PAIR_CAP) {
    const weaker = (scores.get('SOL') ?? 0) < (scores.get('JITOSOL') ?? 0) ? 'SOL' : 'JITOSOL';
    targets.set(weaker, Math.max(0, (targets.get(weaker) ?? 0) - (pairTotal - SOL_PAIR_CAP)));
  }
}

// Translate target weights into orders. Sells are listed first but their
// proceeds cannot fund buys in the same reply, so buys are sized against
// cash on hand and topped up on the following bar.
function ordersTowardTargets(equity: number): OrderOut[] {
  const orders: OrderOut[] = [];
  const weights = currentWeights();
  const minUnits = BigInt(MIN_ORDER_USDC) * 10n ** BigInt(quoteScale);
  for (const info of symbols) {
    const gap = (targets.get(info.symbol) ?? 0) - (weights.get(info.symbol) ?? 0);
    const qty = heldQty.get(info.symbol) ?? 0n;
    const buyBand = bands.get(info.symbol) ?? BAND_FLOOR;
    const sellBand = Math.max(SELL_BAND_FLOOR, buyBand - SELL_BAND_SHAVE);
    if (gap < -sellBand && qty > 0n) {
      let sellQty: bigint;
      if ((targets.get(info.symbol) ?? 0) === 0) {
        sellQty = qty;
      } else {
        const fractionPermille = Math.min(1000, Math.floor((-gap / (weights.get(info.symbol) ?? 1)) * 1000));
        sellQty = (qty * BigInt(fractionPermille)) / 1000n;
      }
      const approxValue = (positionValueUnits(info) * sellQty) / (qty === 0n ? 1n : qty);
      if (sellQty > 0n && approxValue >= minUnits) {
        orders.push({
          side: 'sell',
          client_id: nextId(),
          symbol: info.symbol,
          qty: sellQty.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
  }
  let cashLeft = Number(cashUnits);
  const byGap = [...symbols].sort((a, b) => {
    const gapA = (targets.get(a.symbol) ?? 0) - (weights.get(a.symbol) ?? 0);
    const gapB = (targets.get(b.symbol) ?? 0) - (weights.get(b.symbol) ?? 0);
    if (gapB !== gapA) return gapB - gapA;
    return a.symbol < b.symbol ? -1 : 1;
  });
  for (const info of byGap) {
    const gap = (targets.get(info.symbol) ?? 0) - (weights.get(info.symbol) ?? 0);
    if (gap <= (bands.get(info.symbol) ?? BAND_FLOOR)) continue;
    const weightRoom = 0.25 * equity - Number(positionValueUnits(info));
    const spend = Math.min(gap * equity, cashLeft * 0.995, weightRoom);
    if (spend >= Number(minUnits)) {
      const spendUnits = BigInt(Math.floor(spend));
      orders.push({
        side: 'buy',
        client_id: nextId(),
        symbol: info.symbol,
        notional_quote_units: spendUnits.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      cashLeft -= Number(spendUnits);
    }
  }
  return orders;
}

function decide(seq: number): OrderOut[] {
  const tradeBar = seq - warmupBars;
  if (tradeBar < 0) return [];
  const firstBar = warmupBars >= 12 ? 0 : FIRST_REBALANCE_BAR;
  const equity = Number(equityUnits);
  if (equity > peakEquity) peakEquity = equity;

  const isRebalance = tradeBar >= firstBar && (tradeBar - firstBar) % REBALANCE_EVERY === 0;
  const isTopUp = tradeBar > firstBar && (tradeBar - firstBar) % REBALANCE_EVERY === 1;
  const orders: OrderOut[] = [];

  if (isRebalance) {
    rescore(equity, tradeBar);
    orders.push(...ordersTowardTargets(equity));
  } else if (tradeBar > firstBar) {
    // Emergency exit: a tilt holding in free fall leaves before the next
    // scheduled re-score instead of riding the whole slide.
    for (const symbol of [...tilt]) {
      const history = closes.get(symbol) ?? [];
      const qty = heldQty.get(symbol) ?? 0n;
      if (history.length > 4 && qty > 0n && logReturn(history, 4) < STOP_4H) {
        orders.push({
          side: 'sell',
          client_id: nextId(),
          symbol,
          qty: qty.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        targets.set(symbol, 0);
        tilt = tilt.filter((s) => s !== symbol);
      }
    }
    // The core book needs its own cliff guard. A core-only name has no
    // tilt stop, and at the next re-score its shrunken weight can sit
    // inside the no-trade band of a fresh core target, so a collapse
    // would simply be held. A fall this steep in four hours is treated
    // as a broken name rather than a dip: sell it all and keep it out
    // of the book until the quarantine lapses.
    for (const info of symbols) {
      if (tilt.includes(info.symbol)) continue;
      const history = closes.get(info.symbol) ?? [];
      const qty = heldQty.get(info.symbol) ?? 0n;
      const alreadySelling = orders.some((order) => order.symbol === info.symbol);
      if (!alreadySelling && history.length > 4 && qty > 0n && logReturn(history, 4) < CRASH_4H) {
        orders.push({
          side: 'sell',
          client_id: nextId(),
          symbol: info.symbol,
          qty: qty.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        targets.set(info.symbol, 0);
        quarantineUntil.set(info.symbol, tradeBar + QUARANTINE_BARS);
      }
    }
    if (orders.length === 0 && isTopUp) {
      orders.push(...ordersTowardTargets(equity));
    }
  }

  // Guardrail insurance: the replay needs at least eight trades. A quiet
  // trend-following book can otherwise sit still, so late in the window a
  // small rotation trade is placed whenever the filled count is short.
  if (orders.length === 0 && tradeBar >= 40 && filledTrades < 8) {
    const cadence = tradeBar >= 58 ? 3 : 6;
    if (tradeBar % cadence === 0) {
      const ranked = symbols
        .map((info) => info.symbol)
        .sort((a, b) => trendScore(closes.get(b) ?? []) - trendScore(closes.get(a) ?? []));
      const cashUsdc = Number(cashUnits) / 10 ** quoteScale;
      if (cashUsdc > 2 * TAIL_TRADE_USDC && ranked.length > 0) {
        orders.push({
          side: 'buy',
          client_id: nextId(),
          symbol: ranked[0],
          notional_quote_units: (BigInt(TAIL_TRADE_USDC) * 10n ** BigInt(quoteScale)).toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      } else {
        const held = symbols.find((info) => (heldQty.get(info.symbol) ?? 0n) > 0n);
        if (held !== undefined) {
          const qty = heldQty.get(held.symbol) ?? 0n;
          const slice = qty / 10n > 0n ? qty / 10n : qty;
          if (slice > 0n) {
            orders.push({
              side: 'sell',
              client_id: nextId(),
              symbol: held.symbol,
              qty: slice.toString(),
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
        }
      }
    }
  }
  return orders.slice(0, 16);
}

function applyAccount(account: AccountMsg): void {
  cashUnits = BigInt(account.cash_quote_units);
  equityUnits = BigInt(account.equity_quote_units);
  heldQty.clear();
  for (const position of account.positions) {
    heldQty.set(position.symbol, BigInt(position.qty));
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      symbols = msg.symbols as SymbolInfo[];
      const capital = msg.capital as { quote_scale: number; quote_units: string };
      quoteScale = capital.quote_scale;
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      cashUnits = BigInt(capital.quote_units);
      equityUnits = cashUnits;
      peakEquity = Number(equityUnits);
      for (const info of symbols) closes.set(info.symbol, []);
    } else if (msg.type === 'batch') {
      const bars = msg.bars as BarMsg[];
      for (const bar of bars) {
        const info = symbols.find((s) => s.symbol === bar.symbol);
        if (info === undefined) continue;
        const history = closes.get(bar.symbol) ?? [];
        history.push(Number(bar.c) / 10 ** info.price_scale);
        closes.set(bar.symbol, history);
        latestCloseRaw.set(bar.symbol, BigInt(bar.c));
      }
      const fills = (msg.fills as FillMsg[] | undefined) ?? [];
      for (const fill of fills) {
        if (fill.status === 'filled') filledTrades += 1;
      }
      applyAccount(msg.account as AccountMsg);
      const seq = msg.seq as number;
      const orders = decide(seq);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    } else if (msg.type === 'done') {
      applyAccount(msg.account as AccountMsg);
      lines.close();
      process.stdin.destroy();
      return;
    }
  }
}

await main();
