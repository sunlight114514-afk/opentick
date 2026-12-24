/*
 * OpenTick, built by @RitOnchain (https://x.com/RitOnchain).
 *
 * The browser engine: a JavaScript port of the Rattle crates (series, indicators,
 * geometry, dom, engine, replay, adapters) and of the server's API. The terminal uses it
 * when no OpenTick server is reachable, which is how the GitHub Pages demo runs.
 * Money math uses BigInt where the Rattle engine uses i128, so balances match to the cent.
 */
(function (root) {
  'use strict';

  const SCALE = 1000000;
  const INITIAL_EQUITY_MICRO = 100000000000;
  const FEE_BPS = 4;
  const LEVERAGE = 10;
  const HISTORY_LIMIT = 500;
  // The same limits as the Rattle engine and server.
  const MAX_PENDING_ORDERS = 200, MAX_POSITIONS = 200, MAX_ALERTS = 200, MAINTENANCE_DIVISOR = 2;
  const MAX_INPUT_VALUE = 1e9;
  const TF_SECS = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800 };

  // ---------- series ----------
  function resample(src, step) {
    const out = [];
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      const bucket = Math.floor(c.t / step) * step;
      const last = out[out.length - 1];
      if (last && last.t === bucket) {
        if (c.h > last.h) last.h = c.h;
        if (c.l < last.l) last.l = c.l;
        last.c = c.c;
        last.v += c.v;
      } else {
        out.push({ t: bucket, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
      }
    }
    return out;
  }

  function findBarIndex(bars, t) {
    let lo = 0, hi = bars.length;
    if (hi === 0) return -1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].t <= t) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
  }

  function ingestTick(bars, step, tSec, price, vol) {
    const bucket = Math.floor(tSec / step) * step;
    const n = bars.length;
    if (n > 0) {
      const last = bars[n - 1];
      if (bucket < last.t) return;
      if (last.t === bucket) {
        if (price > last.h) last.h = price;
        if (price < last.l) last.l = price;
        last.c = price;
        last.v += vol;
        return;
      }
      const open = last.c;
      bars.push({ t: bucket, o: open, h: Math.max(open, price), l: Math.min(open, price), c: price, v: vol });
      return;
    }
    bars.push({ t: bucket, o: price, h: price, l: price, c: price, v: vol });
  }

  // ---------- indicators ----------
  const P = (t, v) => ({ t, v });
  function sma(c, p) {
    const n = c.length, out = [];
    if (p <= 0 || n < p) return out;
    let s = 0, i = 0;
    for (; i < p; i++) s += c[i].c;
    out.push(P(c[p - 1].t, s / p));
    for (; i < n; i++) { s += c[i].c - c[i - p].c; out.push(P(c[i].t, s / p)); }
    return out;
  }
  function ema(c, p) {
    const n = c.length, out = [];
    if (p <= 0 || n < p) return out;
    let s = 0, i = 0;
    for (; i < p; i++) s += c[i].c;
    const k = 2 / (p + 1);
    let prev = s / p;
    out.push(P(c[p - 1].t, prev));
    for (; i < n; i++) { prev = (c[i].c - prev) * k + prev; out.push(P(c[i].t, prev)); }
    return out;
  }
  function rsiValue(g, l) { return l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l); }
  function rsi(c, p) {
    const n = c.length, out = [];
    if (p <= 0 || n <= p) return out;
    let gs = 0, ls = 0, i = 1;
    for (; i <= p; i++) { const d = c[i].c - c[i - 1].c; if (d > 0) gs += d; else ls -= d; }
    let ag = gs / p, al = ls / p;
    out.push(P(c[p].t, rsiValue(ag, al)));
    for (; i < n; i++) {
      const d = c[i].c - c[i - 1].c;
      ag = (ag * (p - 1) + (d > 0 ? d : 0)) / p;
      al = (al * (p - 1) + (d < 0 ? -d : 0)) / p;
      out.push(P(c[i].t, rsiValue(ag, al)));
    }
    return out;
  }
  function macd(c, f, s, sig) {
    const res = { macd: [], signal: [], hist: [] };
    if (f <= 0 || s <= f || sig <= 0) return res;
    const fast = ema(c, f), slow = ema(c, s), off = s - f;
    for (let i = 0; i < slow.length && i + off < fast.length; i++) res.macd.push(P(slow[i].t, fast[i + off].v - slow[i].v));
    const m = res.macd;
    if (m.length >= sig) {
      let sum = 0, j = 0;
      for (; j < sig; j++) sum += m[j].v;
      const k = 2 / (sig + 1);
      let prev = sum / sig;
      res.signal.push(P(m[sig - 1].t, prev));
      res.hist.push(P(m[sig - 1].t, m[sig - 1].v - prev));
      for (; j < m.length; j++) {
        prev = (m[j].v - prev) * k + prev;
        res.signal.push(P(m[j].t, prev));
        res.hist.push(P(m[j].t, m[j].v - prev));
      }
    }
    return res;
  }
  function bollinger(c, p, k) {
    const n = c.length, r = { upper: [], middle: [], lower: [] };
    if (p <= 0 || n < p) return r;
    for (let i = p - 1; i < n; i++) {
      let s = 0;
      for (let j = 0; j < p; j++) s += c[i - j].c;
      const mean = s / p;
      let vs = 0;
      for (let j = 0; j < p; j++) { const d = c[i - j].c - mean; vs += d * d; }
      const sd = Math.sqrt(vs / p), t = c[i].t;
      r.middle.push(P(t, mean)); r.upper.push(P(t, mean + k * sd)); r.lower.push(P(t, mean - k * sd));
    }
    return r;
  }
  function trueRange(c, pc) {
    const a = c.h - c.l, b = Math.abs(c.h - pc), d = Math.abs(c.l - pc);
    return a >= b && a >= d ? a : (b >= d ? b : d);
  }
  function atr(c, p) {
    const n = c.length, out = [];
    if (p <= 0 || n <= p) return out;
    let s = 0, i = 1;
    for (; i <= p; i++) s += trueRange(c[i], c[i - 1].c);
    let prev = s / p;
    out.push(P(c[p].t, prev));
    for (; i < n; i++) { prev = (prev * (p - 1) + trueRange(c[i], c[i - 1].c)) / p; out.push(P(c[i].t, prev)); }
    return out;
  }
  function stochastic(c, kp, dp) {
    const n = c.length, r = { k: [], d: [] };
    if (kp <= 0 || dp <= 0 || n < kp) return r;
    for (let i = kp - 1; i < n; i++) {
      let hi = c[i].h, lo = c[i].l;
      for (let j = 1; j < kp; j++) { const x = c[i - j]; if (x.h > hi) hi = x.h; if (x.l < lo) lo = x.l; }
      const span = hi - lo;
      r.k.push(P(c[i].t, span <= 1e-12 ? 50 : ((c[i].c - lo) / span) * 100));
    }
    if (r.k.length >= dp) {
      let s = 0, m = 0;
      for (; m < dp; m++) s += r.k[m].v;
      r.d.push(P(r.k[dp - 1].t, s / dp));
      for (; m < r.k.length; m++) { s += r.k[m].v - r.k[m - dp].v; r.d.push(P(r.k[m].t, s / dp)); }
    }
    return r;
  }
  function vwap(c, session) {
    const out = [];
    let pv = 0, vol = 0, sess = 0;
    for (let i = 0; i < c.length; i++) {
      const x = c[i];
      if (session > 0) {
        const s = Math.floor(x.t / session);
        if (i === 0 || s !== sess) { pv = 0; vol = 0; sess = s; }
      }
      const typ = (x.h + x.l + x.c) / 3;
      pv += typ * x.v; vol += x.v;
      out.push(P(x.t, vol > 0 ? pv / vol : typ));
    }
    return out;
  }

  // ---------- money ----------
  const big = BigInt;
  const notional = (price, qty) => Number((big(price) * big(qty)) / big(SCALE));
  const pnlMicro = (side, entry, mark, qty) => Number((big(side === 'LONG' ? mark - entry : entry - mark) * big(qty)) / big(SCALE));
  const feeMicro = (n) => Number((big(n) * big(FEE_BPS)) / 10000n);
  const toMicro = (v) => Math.round(v * SCALE);
  const fromMicro = (v) => v / SCALE;

  const ERR = {
    InvalidQuantity: 'Quantity must be greater than zero',
    InvalidPrice: 'Price, stop loss or take profit is on the wrong side of the market',
    InsufficientMargin: 'Not enough free margin',
    OrderNotFound: 'Order not found',
    PositionNotFound: 'Position not found',
    NoMarketPrice: 'No market price yet for this symbol',
    TooManyOrders: 'Too many pending orders (the limit is 200)',
    TooManyPositions: 'Too many open positions (the limit is 200)',
  };
  class EngineError extends Error {}

  function protectiveOk(side, ref, sl, tp) {
    if (sl < 0 || tp < 0) return false;
    return side === 'LONG' ? (sl === 0 || sl < ref) && (tp === 0 || tp > ref)
                           : (sl === 0 || sl > ref) && (tp === 0 || tp < ref);
  }
  const limitReached = (side, lim, p) => side === 'LONG' ? p <= lim : p >= lim;
  const stopReached = (side, stop, p) => side === 'LONG' ? p >= stop : p <= stop;
  const pushBounded = (list, x) => { if (list.length >= HISTORY_LIMIT) list.shift(); list.push(x); };

  class PaperEngine {
    constructor() { this.lastPrices = new Map(); this.nextId = 1; this.rejectedTotal = 0; this.reset(); }
    reset() {
      this.balance = INITIAL_EQUITY_MICRO; this.realized = 0; this.fees = 0;
      this.orders = []; this.positions = []; this.fills = []; this.closed = [];
      // Pending orders that could not be filled when their price came (not enough margin then).
      this.rejected = [];
    }
    allocId() { return this.nextId++; }
    lastPrice(sym) { return this.lastPrices.get(sym); }
    setLastPrice(sym, p) { this.lastPrices.set(sym, p); }
    snapshot() {
      let margin = 0, unreal = 0;
      for (const p of this.positions) { margin += p.margin; unreal += p.pnl; }
      for (const o of this.orders) margin += o.reserved;
      const equity = this.balance + unreal;
      return { balance: this.balance, equity, marginUsed: margin, freeMargin: Math.max(0, equity - margin),
               realizedPnl: this.realized, unrealizedPnl: unreal, fees: this.fees };
    }
    placeOrder(sym, side, kind, qty, limit, stop, sl, tp, now) {
      if (!(qty > 0)) throw new EngineError(ERR.InvalidQuantity);
      if (this.positions.length >= MAX_POSITIONS) throw new EngineError(ERR.TooManyPositions);
      const last = this.lastPrice(sym);
      if (!(last > 0)) throw new EngineError(ERR.NoMarketPrice);
      let ref;
      if (kind === 'MARKET') ref = last;
      else if (kind === 'LIMIT' || kind === 'STOP_LIMIT') { if (!(limit > 0)) throw new EngineError(ERR.InvalidPrice); ref = limit; }
      else ref = stop;
      if ((kind === 'STOP' || kind === 'STOP_LIMIT') && !(stop > 0)) throw new EngineError(ERR.InvalidPrice);
      if (!protectiveOk(side, ref, sl, tp)) throw new EngineError(ERR.InvalidPrice);
      const req = Math.trunc(notional(ref, qty) / LEVERAGE);
      if (req + feeMicro(notional(ref, qty)) > this.snapshot().freeMargin) throw new EngineError(ERR.InsufficientMargin);
      // Stop and Stop-Limit orders whose stop the market has already reached.
      const stopHit = (kind === 'STOP' || kind === 'STOP_LIMIT') && stopReached(side, stop, last);
      const fillsNow = kind === 'MARKET' || (kind === 'LIMIT' && limitReached(side, limit, last))
        || (kind === 'STOP' && stopHit) || (kind === 'STOP_LIMIT' && stopHit && limitReached(side, limit, last));
      if (!fillsNow && this.orders.length >= MAX_PENDING_ORDERS) throw new EngineError(ERR.TooManyOrders);
      // A Stop-Limit keeps its kind; `triggered` says its stop has been hit.
      const order = { id: this.allocId(), symbolId: sym, side, kind, status: 'PENDING', triggered: kind === 'STOP_LIMIT' && stopHit,
                      qty, limit, stop, sl, tp, reserved: req, createdMs: now };
      if (fillsNow) { order.status = 'FILLED'; order.reserved = 0; this.executeFill(order, last, now); }
      else this.orders.push(order);
      return order;
    }
    executeFill(order, price, now) {
      const n = notional(price, order.qty), fee = feeMicro(n);
      this.balance -= fee; this.fees += fee;
      pushBounded(this.fills, { id: this.allocId(), orderId: order.id, symbolId: order.symbolId, side: order.side, qty: order.qty, price, fee, ms: now });
      this.positions.push({ id: this.allocId(), symbolId: order.symbolId, side: order.side, qty: order.qty, entry: price, mark: price,
                            sl: order.sl, tp: order.tp, margin: Math.trunc(n / LEVERAGE), pnl: 0, openedMs: now });
    }
    closePosition(id, qty, now, reason = 'MANUAL') {
      if (qty < 0) throw new EngineError(ERR.InvalidQuantity);
      const idx = this.positions.findIndex((p) => p.id === id);
      if (idx < 0) throw new EngineError(ERR.PositionNotFound);
      const pos = this.positions[idx];
      const exit = this.lastPrice(pos.symbolId) ?? pos.mark;
      const cq = qty === 0 || qty >= pos.qty ? pos.qty : qty;
      const pnl = pnlMicro(pos.side, pos.entry, exit, cq);
      const fee = feeMicro(notional(exit, cq));
      this.balance += pnl - fee; this.realized += pnl; this.fees += fee;
      if (cq === pos.qty) this.positions.splice(idx, 1);
      else {
        const rem = pos.qty - cq;
        this.positions[idx] = { ...pos, qty: rem, margin: Number((big(pos.margin) * big(rem)) / big(pos.qty)), pnl: pnlMicro(pos.side, pos.entry, exit, rem) };
      }
      pushBounded(this.fills, { id: this.allocId(), orderId: 0, symbolId: pos.symbolId, side: pos.side === 'LONG' ? 'SHORT' : 'LONG', qty: cq, price: exit, fee, ms: now });
      const closed = { id: pos.id, symbolId: pos.symbolId, side: pos.side, qty: cq, entry: pos.entry, exit, pnl, fee, reason,
                       partial: cq < pos.qty, remaining: pos.qty - cq, ms: now };
      pushBounded(this.closed, closed);
      return closed;
    }
    modifyPosition(id, sl, tp) {
      const p = this.positions.find((x) => x.id === id);
      if (!p) throw new EngineError(ERR.PositionNotFound);
      if (!protectiveOk(p.side, p.mark, sl, tp)) throw new EngineError(ERR.InvalidPrice);
      p.sl = sl; p.tp = tp;
    }
    cancelOrder(id) {
      const i = this.orders.findIndex((o) => o.id === id);
      if (i < 0) throw new EngineError(ERR.OrderNotFound);
      const o = this.orders.splice(i, 1)[0]; o.status = 'CANCELLED'; return o;
    }
    maintenanceMargin() {
      let used = 0;
      for (const p of this.positions) used += p.margin;
      return Math.trunc(used / MAINTENANCE_DIVISOR);
    }
    mark(sym, price, now) {
      this.setLastPrice(sym, price);
      // 0. Value this symbol's positions at the new price first, so the margin check for
      //    fills below sees the account as it stands at this price.
      for (const p of this.positions) if (p.symbolId === sym) { p.mark = price; p.pnl = pnlMicro(p.side, p.entry, price, p.qty); }
      // 1. Pending orders. A Stop-Limit whose stop is hit is marked triggered and rests as a limit.
      for (let i = 0; i < this.orders.length;) {
        const o = this.orders[i];
        if (o.symbolId !== sym) { i++; continue; }
        if (o.kind === 'STOP_LIMIT' && !o.triggered && stopReached(o.side, o.stop, price)) o.triggered = true;
        const trig = o.kind === 'LIMIT' ? limitReached(o.side, o.limit, price)
          : o.kind === 'STOP' ? stopReached(o.side, o.stop, price)
          : o.kind === 'STOP_LIMIT' ? o.triggered && limitReached(o.side, o.limit, price) : false;
        if (trig) {
          this.orders.splice(i, 1); o.reserved = 0;
          // The reservation is released; check the margin the fill needs at this price.
          const n = notional(price, o.qty), needed = Math.trunc(n / LEVERAGE) + feeMicro(n);
          if (needed > this.snapshot().freeMargin || this.positions.length >= MAX_POSITIONS) {
            o.status = 'REJECTED'; pushBounded(this.rejected, o); this.rejectedTotal++;
          } else { o.status = 'FILLED'; this.executeFill(o, price, now); }
          continue;
        }
        i++;
      }
      const toClose = [];
      for (const p of this.positions) {
        if (p.symbolId !== sym) continue;
        p.mark = price; p.pnl = pnlMicro(p.side, p.entry, price, p.qty);
        const hitSl = p.sl > 0 && (p.side === 'LONG' ? price <= p.sl : price >= p.sl);
        const hitTp = p.tp > 0 && (p.side === 'LONG' ? price >= p.tp : price <= p.tp);
        if (hitSl) toClose.push([p.id, 'STOP_LOSS']); else if (hitTp) toClose.push([p.id, 'TAKE_PROFIT']);
      }
      const closed = toClose.map(([id, r]) => this.closePosition(id, 0, now, r));
      // 3. Liquidation: while equity is below the maintenance margin, close the biggest loser.
      for (let rounds = 0; this.positions.length && rounds <= MAX_POSITIONS; rounds++) {
        const maint = this.maintenanceMargin();
        if (maint <= 0 || this.snapshot().equity >= maint) break;
        let worst = this.positions[0];
        for (const p of this.positions) if (p.pnl < worst.pnl) worst = p;
        closed.push(this.closePosition(worst.id, 0, now, 'LIQUIDATION'));
      }
      return closed;
    }
  }

  // ---------- dom ----------
  function levelSize(i, seed) {
    let x = seed ^ (big(i + 1) * 0x9E3779B97F4A7C15n & 0xFFFFFFFFFFFFFFFFn);
    x ^= x >> 31n; x = (x * 0xBF58476D1CE4E5B9n) & 0xFFFFFFFFFFFFFFFFn; x ^= x >> 29n;
    return (i + 1) * 120000 + Number(x % 900000n);
  }
  function syntheticBook(sym, midMicro, tickMicro, levels) {
    const tick = tickMicro > 0 ? tickMicro : 1;
    const mid = Math.trunc(midMicro / tick) * tick;
    const seed = (big(mid) ^ (big(sym) << 40n)) & 0xFFFFFFFFFFFFFFFFn;
    const seed2 = seed ^ 0x5555555555555555n;
    const bids = [], asks = [];
    let cb = 0, ca = 0;
    for (let i = 0; i < levels; i++) {
      const bs = levelSize(i, seed), as = levelSize(i, seed2);
      cb += bs; ca += as;
      const bp = mid - i * tick;
      bids.push({ p: fromMicro(bp > 0 ? bp : tick), s: fromMicro(bs), c: fromMicro(cb) });
      asks.push({ p: fromMicro(mid + tick + i * tick), s: fromMicro(as), c: fromMicro(ca) });
    }
    const spread = bids.length && asks.length ? asks[0].p - bids[0].p : 0;
    const imbalance = cb + ca > 0 ? (cb - ca) / (cb + ca) : 0;
    return { bids, asks, spread, imbalance };
  }

  // ---------- geometry (alerts) ----------
  const ALERT_COOLDOWN_SEC = 30;
  function linePriceAt(a, t) {
    if (!a.enabled) return null;
    if (a.kind === 'horizontal') return a.p1;
    if (a.t2 === a.t1) return null;
    const lo = Math.min(a.t1, a.t2), hi = Math.max(a.t1, a.t2);
    const inside = a.kind === 'trendline' ? t >= lo && t <= hi : a.kind === 'ray' ? (a.t2 >= a.t1 ? t >= a.t1 : t <= a.t1) : true;
    if (!inside) return null;
    return a.p1 + ((a.p2 - a.p1) / (a.t2 - a.t1)) * (t - a.t1);
  }
  function evaluateAlerts(lines, sym, prev, price, now) {
    const fired = [];
    for (const a of lines) {
      if (a.symbolId !== sym) continue;
      const lp = linePriceAt(a, now);
      if (lp === null) continue;
      const crossed = (prev < lp) !== (price < lp);
      const cooled = a.last === 0 || (now >= a.last && now - a.last >= ALERT_COOLDOWN_SEC);
      if (crossed && cooled) { a.last = now; fired.push({ alertId: a.id, symbolId: sym, linePrice: lp, price, label: a.label, t: now }); }
    }
    return fired;
  }

  // ---------- replay ----------
  class Replay {
    constructor(len) { this.state = 'off'; this.len = len; this.cursor = Math.max(0, len - 1); this.speed = 1; this.tf = '1m'; }
    start(i) { this.state = 'paused'; this.seek(i); }
    stop() { this.state = 'off'; this.cursor = Math.max(0, this.len - 1); }
    play() { if (this.state !== 'off') this.state = 'playing'; }
    pause() { if (this.state !== 'off') this.state = 'paused'; }
    setSpeed(s) { if ([1, 2, 5, 10].includes(s)) this.speed = s; }
    seek(i) { this.cursor = this.len === 0 ? 0 : Math.min(Math.max(0, i), this.len - 1); }
    step() {
      if (this.state === 'off' || this.len === 0) return;
      const target = this.cursor + this.speed;
      if (target >= this.len - 1) { this.cursor = this.len - 1; this.state = 'paused'; } else this.cursor = target;
    }
    tick() { if (this.state === 'playing') this.step(); }
  }

  // ---------- adapters (seed data) ----------
  const MASK = 0xFFFFFFFFFFFFFFFFn;
  function makeRng(seed) {
    let x = seed & MASK;
    return function () {
      x ^= x >> 12n; x ^= (x << 25n) & MASK; x ^= x >> 27n;
      const mixed = (x * 0x2545F4914F6CDD1Dn) & MASK;
      return Number(mixed >> 11n) / 9007199254740992;
    };
  }
  const BASE = { 1: 96500, 2: 3420, 3: 218.5, 4: 2.45, 5: 3600 };
  const MVOL = { 1: 0.00055, 2: 0.0007, 3: 0.00095, 4: 0.00105, 5: 0.0003 };
  const VSCALE = { 1: 14, 2: 160, 3: 2400, 4: 180000, 5: 50 };
  const seedFor = (sym, salt) => (0xA17C4A279E3779B9n ^ (big(sym) << 32n) ^ big(salt)) & MASK;
  function walk(rng, start, t0, step, count, vol, vs) {
    const bars = new Array(count);
    let price = start;
    for (let i = 0; i < count; i++) {
      const o = price;
      const drift = (rng() - 0.5) * 2 * o * vol;
      const c = o + drift > o * 0.5 ? o + drift : o;
      const up = rng() * o * vol * 0.8, dn = rng() * o * vol * 0.8;
      const h = Math.max(o, c) + up;
      const rl = Math.min(o, c) - dn;
      const l = rl > 0 ? rl : Math.min(o, c) * 0.99;
      bars[i] = { t: t0 + i * step, o, h, l, c, v: vs * (0.3 + rng() * 1.7) };
      price = c;
    }
    return bars;
  }
  const INSTRUMENTS = [
    { id: 1, symbol: 'BTCUSD', base: 'BTC', quote: 'USD', tick: 0.1, maxLeverage: 20 },
    { id: 2, symbol: 'ETHUSD', base: 'ETH', quote: 'USD', tick: 0.01, maxLeverage: 20 },
    { id: 3, symbol: 'SOLUSD', base: 'SOL', quote: 'USD', tick: 0.01, maxLeverage: 10 },
    { id: 4, symbol: 'XRPUSD', base: 'XRP', quote: 'USD', tick: 0.0001, maxLeverage: 10 },
    { id: 5, symbol: 'XAUUSD', base: 'XAU', quote: 'USD', tick: 0.01, maxLeverage: 20 },
  ];
  function minuteHistory(sym, minutes, endSec) {
    const endMin = Math.floor(endSec / 60) * 60;
    return walk(makeRng(seedFor(sym, 1)), BASE[sym], endMin - (minutes - 1) * 60, 60, minutes, MVOL[sym], VSCALE[sym]);
  }
  function dailyHistory(sym, days, firstMinuteSec, anchor) {
    const firstDay = Math.floor(firstMinuteSec / 86400) * 86400;
    const bars = walk(makeRng(seedFor(sym, 2)), BASE[sym], firstDay - days * 86400, 86400, days, MVOL[sym] * 38, VSCALE[sym] * 1440);
    const k = anchor / bars[bars.length - 1].c;
    for (const b of bars) { b.o *= k; b.h *= k; b.l *= k; b.c *= k; }
    return bars;
  }

  // ---------- the local backend: same API as the server ----------
  const HISTORY_MINUTES = 30 * 1440;
  const DAILY_DAYS = 700;

  // ---------- request checks shared by the in-browser backends (the same rules as the server) ----------
  const KINDS = ['MARKET', 'LIMIT', 'STOP', 'STOP_LIMIT'];
  // An amount from a request: 0 when absent; otherwise a finite number from 0 to 1e9.
  function amount(key, v) {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new EngineError(`Parameter '${key}' must be a number`);
    if (n < 0 || n > MAX_INPUT_VALUE) throw new EngineError(`Parameter '${key}' must be a number from 0 to 1000000000`);
    return n;
  }
  function parseSide(v) {
    if (v === undefined || v === null || v === '') throw new EngineError("Parameter 'side' is required (LONG or SHORT)");
    const u = String(v).toUpperCase();
    if (u === 'LONG' || u === 'BUY') return 'LONG';
    if (u === 'SHORT' || u === 'SELL') return 'SHORT';
    throw new EngineError("Parameter 'side' must be LONG, SHORT, BUY or SELL");
  }
  // A price in micro-units (0 means not set) must sit on the instrument's tick grid.
  const onTick = (pMicro, tickMicro) => pMicro === 0 || !(tickMicro > 0) || pMicro % tickMicro === 0;
  const tickError = (tick) => `Prices must be multiples of the tick size ${tick}`;
  const orderOut = (o) => ({ id: o.id, symbolId: o.symbolId, side: o.side, kind: o.kind, status: o.status, triggered: !!o.triggered,
    qty: fromMicro(o.qty), limit: fromMicro(o.limit), stop: fromMicro(o.stop), sl: fromMicro(o.sl), tp: fromMicro(o.tp),
    reserved: fromMicro(o.reserved), createdMs: o.createdMs });
  const closedOut = (c) => ({ ...c, qty: fromMicro(c.qty), entry: fromMicro(c.entry), exit: fromMicro(c.exit), pnl: fromMicro(c.pnl),
    fee: fromMicro(c.fee), remaining: fromMicro(c.remaining || 0), partial: !!c.partial });

  class LocalBackend {
    constructor(opts = {}) {
      this.kind = 'local';
      const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
      this.engine = new PaperEngine();
      this.rng = makeRng(0x0BAD5EED12345678n);
      this.markets = INSTRUMENTS.map((inst) => {
        const minutes = minuteHistory(inst.id, opts.minutes ?? HISTORY_MINUTES, now);
        const dailyOld = dailyHistory(inst.id, DAILY_DAYS, minutes[0].t, minutes[0].o);
        const last = minutes[minutes.length - 1].c;
        this.engine.setLastPrice(inst.id, toMicro(last));
        return { inst, minutes, dailyOld, last, replay: new Replay(minutes.length), replayTime: 0 };
      });
      this.alerts = []; this.nextAlertId = 1; this.events = []; this.seq = 1; this.listeners = []; this.seenRejected = 0;
      if (opts.autoTick !== false) this.timer = setInterval(() => this.tick(Date.now()), 500);
    }
    market(sym) { const m = this.markets.find((x) => x.inst.id === sym); if (!m) throw new EngineError('Unknown symbol'); return m; }
    barsFor(m, tf, cutoff) {
      const all = m.minutes;
      const vis = cutoff == null ? all.length : findBarIndex(all, cutoff) + 1;
      const mins = vis === all.length ? all : all.slice(0, vis);
      if (tf === '1m') return mins.map((b) => ({ ...b }));
      const daily = () => m.dailyOld.filter((b) => cutoff == null || b.t <= cutoff).map((b) => ({ ...b })).concat(resample(mins, 86400));
      if (tf === '1d') return daily();
      if (tf === '1w') return resample(daily(), 604800);
      return resample(mins, TF_SECS[tf]);
    }
    replayCutoff(m) {
      if (m.replay.state === 'off') return null;
      const bars = this.barsFor(m, m.replay.tf, null);
      if (!bars.length) return null;
      return bars[Math.min(m.replay.cursor, bars.length - 1)].t + TF_SECS[m.replay.tf] - 1;
    }
    quote(m) {
      const b = syntheticBook(m.inst.id, toMicro(m.last), toMicro(m.inst.tick), 1);
      return { bid: b.bids[0].p, ask: b.asks[0].p };
    }
    change24h(m) {
      const bars = m.minutes, now = bars[bars.length - 1].t, i = findBarIndex(bars, now - 86400);
      return i < 0 ? 0 : ((m.last - bars[i].c) / bars[i].c) * 100;
    }
    async instruments() {
      return this.markets.map((m) => ({ ...m.inst, last: m.last, ...this.quote(m), change24h: this.change24h(m) }));
    }
    async candles(q) {
      const m = this.market(q.symbol);
      const tf = TF_SECS[q.tf] ? q.tf : '1m';
      const limit = Math.min(5000, Math.max(10, q.limit || 500));
      // Indicators see the shown bars plus 1,500 earlier ones: enough for EMAs to settle
      // and for VWAP to start at its session, without scanning all 30 days each refresh.
      const bars = this.barsFor(m, tf, this.replayCutoff(m)).slice(-(limit + 1500));
      const shown = bars.slice(-limit);
      const from = shown.length ? shown[0].t : 0;
      const cut = (pts) => pts.filter((p) => p.t >= from && isFinite(p.v));
      const per = (v, d) => Math.min(500, Math.max(1, v || d));
      const bb = bollinger(bars, per(q.bb, 20), q.bbk > 0 && q.bbk <= 10 ? q.bbk : 2);
      const md = macd(bars, 12, 26, 9);
      const st = stochastic(bars, per(q.stochk, 14), per(q.stochd, 3));
      return {
        symbolId: q.symbol, tf, replay: m.replay.state, candles: shown,
        sma: cut(sma(bars, per(q.sma, 20))), ema: cut(ema(bars, per(q.ema, 50))),
        bbUpper: cut(bb.upper), bbMiddle: cut(bb.middle), bbLower: cut(bb.lower),
        vwap: cut(vwap(bars, tf === '1d' || tf === '1w' ? 0 : 86400)), rsi: cut(rsi(bars, per(q.rsi, 14))),
        macd: cut(md.macd), macdSignal: cut(md.signal), macdHist: cut(md.hist),
        atr: cut(atr(bars, per(q.atr, 14))), stochK: cut(st.k), stochD: cut(st.d),
      };
    }
    async dom(sym, levels = 12) { const m = this.market(sym); return syntheticBook(sym, toMicro(m.last), toMicro(m.inst.tick), Math.min(50, Math.max(1, levels))); }
    async account() {
      const e = this.engine, s = e.snapshot();
      const M = fromMicro;
      return {
        account: { balance: M(s.balance), equity: M(s.equity), marginUsed: M(s.marginUsed), freeMargin: M(s.freeMargin),
                   unrealizedPnl: M(s.unrealizedPnl), realizedPnl: M(s.realizedPnl), fees: M(s.fees) },
        positions: e.positions.map((p) => ({ id: p.id, symbolId: p.symbolId, side: p.side, qty: M(p.qty), entry: M(p.entry), mark: M(p.mark),
                                             sl: M(p.sl), tp: M(p.tp), margin: M(p.margin), pnl: M(p.pnl), openedMs: p.openedMs })),
        orders: e.orders.map(orderOut),
        fills: e.fills.slice(-100).reverse().map((f) => ({ ...f, qty: M(f.qty), price: M(f.price), fee: M(f.fee) })),
        closed: e.closed.slice(-100).reverse().map(closedOut),
        rejected: e.rejected.slice(-100).reverse().map(orderOut),
      };
    }
    async placeOrder(q) {
      const m = this.market(q.symbol);
      const side = parseSide(q.side);
      const kind = String(q.kind || 'MARKET').toUpperCase();
      if (!KINDS.includes(kind)) throw new EngineError("Parameter 'kind' must be MARKET, LIMIT, STOP or STOP_LIMIT");
      if (q.qty === undefined || q.qty === null || q.qty === '') throw new EngineError("Parameter 'qty' is required");
      const qty = toMicro(amount('qty', q.qty));
      if (!(qty > 0)) throw new EngineError(ERR.InvalidQuantity);
      const [price, stop, sl, tp] = ['price', 'stop', 'sl', 'tp'].map((k) => toMicro(amount(k, q[k])));
      const tick = toMicro(m.inst.tick);
      if (![price, stop, sl, tp].every((p) => onTick(p, tick))) throw new EngineError(tickError(m.inst.tick));
      const o = this.engine.placeOrder(q.symbol, side, kind, qty, price, stop, sl, tp, Date.now());
      return { ok: true, orderId: o.id, filled: o.status === 'FILLED' };
    }
    async cancelOrder(id) { this.engine.cancelOrder(id); return { ok: true }; }
    // No qty closes the whole position; a qty must be a positive amount.
    async closePosition(id, qty) {
      let q = 0;
      if (qty !== undefined && qty !== null) {
        q = toMicro(amount('qty', qty));
        if (!(q > 0)) throw new EngineError("Parameter 'qty' must be greater than zero; leave it out to close the whole position");
      }
      const c = this.engine.closePosition(id, q, Date.now());
      return { ok: true, realizedPnl: fromMicro(c.pnl), fee: fromMicro(c.fee), partial: c.partial };
    }
    async modifyPosition(id, sl, tp) {
      const slM = toMicro(amount('sl', sl)), tpM = toMicro(amount('tp', tp));
      const p = this.engine.positions.find((x) => x.id === id);
      if (p) { const inst = this.market(p.symbolId).inst; if (!onTick(slM, toMicro(inst.tick)) || !onTick(tpM, toMicro(inst.tick))) throw new EngineError(tickError(inst.tick)); }
      this.engine.modifyPosition(id, slM, tpM); return { ok: true };
    }
    async resetAccount() { this.engine.reset(); this.seenRejected = this.engine.rejectedTotal; return { ok: true }; }
    async alertsList(sym) { return this.alerts.filter((a) => !sym || a.symbolId === sym).map(({ last, ...a }) => a); }
    async createAlert(q) {
      this.market(q.symbol);
      if (!(amount('p1', q.p1) > 0)) throw new EngineError("Parameter 'p1' must be a positive price");
      if (q.p2 !== undefined && q.p2 !== null && !(amount('p2', q.p2) > 0)) throw new EngineError("Parameter 'p2' must be a positive price");
      if (this.alerts.length >= MAX_ALERTS) throw new EngineError('Too many alerts (the limit is 200); delete some first');
      const kind = ['trendline', 'ray', 'extended'].includes(q.kind) ? q.kind : 'horizontal';
      if (kind !== 'horizontal' && q.t1 === q.t2) throw new EngineError('A sloped alert needs two different times');
      const label = String(q.label || '').slice(0, 80);
      const a = { id: this.nextAlertId++, symbolId: q.symbol, kind, t1: q.t1 || 0, p1: q.p1, t2: q.t2 || 0, p2: q.p2 ?? q.p1, enabled: true, label, last: 0 };
      this.alerts.push(a);
      const { last, ...out } = a;
      return { ok: true, alert: out };
    }
    async deleteAlert(id) {
      const i = this.alerts.findIndex((a) => a.id === id);
      if (i < 0) throw new EngineError('Alert not found');
      this.alerts.splice(i, 1); return { ok: true };
    }
    replayJson(m) {
      const bars = this.barsFor(m, m.replay.tf, null);
      return { ok: true, state: m.replay.state, tf: m.replay.tf, cursor: m.replay.cursor, len: bars.length, speed: m.replay.speed,
               time: bars[m.replay.cursor] ? bars[m.replay.cursor].t : 0, chartOnly: true };
    }
    // Records the time of the replay's current bar after a replay request moved the cursor.
    rememberReplayTime(m) {
      const bars = this.barsFor(m, m.replay.tf, null);
      if (bars.length) m.replayTime = bars[Math.min(m.replay.cursor, bars.length - 1)].t;
    }
    // Moves a running replay one clock tick. The history may have grown, been trimmed or
    // been refreshed since the last tick, so the length is set again and the cursor found
    // again from the time of the bar it was on (the first remaining bar if that one is gone).
    advanceReplay(m) {
      const r = m.replay;
      if (r.state === 'off') return;
      const bars = this.barsFor(m, r.tf, null);
      r.len = bars.length;
      r.seek(Math.max(0, findBarIndex(bars, m.replayTime)));
      r.tick();
      if (bars.length) m.replayTime = bars[Math.min(r.cursor, bars.length - 1)].t;
    }
    async replay(sym) { return this.replayJson(this.market(sym)); }
    async replayAction(q) {
      const m = this.market(q.symbol), r = m.replay;
      switch (q.action) {
        case 'start': {
          const tf = TF_SECS[q.tf] ? q.tf : '1m';
          const len = this.barsFor(m, tf, null).length;
          r.tf = tf; r.len = len; r.start(q.index ?? Math.max(0, len - 100)); break;
        }
        case 'play': r.play(); break;
        case 'pause': r.pause(); break;
        case 'step': if (r.state === 'playing') r.pause(); r.step(); break;
        case 'speed': r.setSpeed(q.value); break;
        case 'seek': r.seek(q.index || 0); break;
        case 'stop': r.len = this.barsFor(m, r.tf, null).length; r.stop(); break;
        default: throw new EngineError('Unknown replay action');
      }
      this.rememberReplayTime(m);
      return this.replayJson(m);
    }
    pushEvent(e) { this.events.push({ seq: this.seq++, ...e }); if (this.events.length > 200) this.events.shift(); }
    // The next price and the volume traded since the last tick. Simulated here.
    nextPrice(m) {
      const id = m.inst.id, prev = m.last;
      const step = (this.rng() - 0.5) * 2 * prev * MVOL[id] * 0.1;
      return { price: prev + step > prev * 0.5 ? prev + step : prev, vol: VSCALE[id] * 0.02 * (0.2 + this.rng() * 1.8) };
    }
    // Adds a tick to the market's candles.
    ingest(m, tSec, price, vol) {
      ingestTick(m.minutes, 60, tSec, price, vol);
      if (m.minutes.length > HISTORY_MINUTES + 1440) {
        const boundary = (Math.floor(m.minutes[0].t / 86400) + 1) * 86400;
        let cut = 0; while (cut < m.minutes.length && m.minutes[cut].t < boundary) cut++;
        if (cut > 0 && cut < m.minutes.length) { m.dailyOld.push(...resample(m.minutes.slice(0, cut), 86400)); m.minutes = m.minutes.slice(cut); }
      }
    }
    // Whether this market's prices can be trusted right now (the live backend says no while its feed is stale).
    feedOk() { return true; }
    tick(tMs) {
      const tSec = Math.floor(tMs / 1000);
      const newEvents = [];
      for (const m of this.markets) {
        if (!this.feedOk(m)) continue;
        // prev is the price at the last tick: a live stream can move m.last in between
        const id = m.inst.id, prev = m.tickPrice ?? m.last;
        const { price, vol } = this.nextPrice(m);
        // A price that is not a finite, positive number never reaches the candles or the account.
        if (!(Number.isFinite(price) && price > 0)) continue;
        this.ingest(m, tSec, price, Number.isFinite(vol) && vol > 0 ? vol : 0);
        m.last = price; m.tickPrice = price;
        for (const c of this.engine.mark(id, toMicro(price), tMs)) {
          const e = { type: 'close', position: closedOut(c) };
          this.pushEvent(e); newEvents.push(e);
        }
        for (const f of evaluateAlerts(this.alerts, id, prev, price, tSec)) { const e = { type: 'alert', ...f }; this.pushEvent(e); newEvents.push(e); }
        this.advanceReplay(m);
      }
      // Pending orders the engine rejected at fill time.
      const eng = this.engine;
      if (eng.rejectedTotal > this.seenRejected) {
        for (const o of eng.rejected.slice(-(eng.rejectedTotal - this.seenRejected))) {
          const e = { type: 'rejected', order: orderOut(o) }; this.pushEvent(e); newEvents.push(e);
        }
        this.seenRejected = eng.rejectedTotal;
      }
      const s = this.engine.snapshot();
      const payload = {
        t: tMs,
        quotes: this.markets.map((m) => ({ id: m.inst.id, last: m.last, ...this.quote(m), change24h: this.change24h(m), replay: m.replay.state })),
        account: { balance: fromMicro(s.balance), equity: fromMicro(s.equity), marginUsed: fromMicro(s.marginUsed), freeMargin: fromMicro(s.freeMargin),
                   unrealizedPnl: fromMicro(s.unrealizedPnl), realizedPnl: fromMicro(s.realizedPnl), fees: fromMicro(s.fees) },
        events: newEvents,
      };
      if (this.feedStatus) payload.feed = this.feedStatus();
      for (const l of this.listeners) l(payload);
    }
    subscribe(cb) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((x) => x !== cb); }; }
  }


  // ---------- the live backend: real crypto prices from Binance's free public API ----------
  // Binance's market-data hosts need no API key and allow requests from browsers, so each
  // visitor's tab fetches candles and the order book and streams trades on its own. The
  // engine, alerts, replay and paper account work exactly as in LocalBackend; only where
  // the prices come from changes. If Binance can't be reached, connect() falls back to
  // the simulated LocalBackend.
  const BINANCE_REST = 'https://data-api.binance.vision';
  const BINANCE_WS = 'wss://data-stream.binance.vision/stream?streams=';
  const LIVE_PAIRS = { 1: 'BTCUSDT', 2: 'ETHUSDT', 3: 'SOLUSDT', 4: 'XRPUSDT', 5: 'PAXGUSDT' };
  const LIVE_TICKS = { 1: 0.01, 2: 0.01, 3: 0.01, 4: 0.0001, 5: 0.01 };
  const KLINE_LIMIT = 1000;
  const REFRESH_MS = 60000;
  // With no message for this long the stream counts as stale: prices stop moving the
  // account and alerts, and the socket is reopened.
  const STALE_MS = 15000;

  // Adds a tick to candles that may not start on epoch-aligned buckets (Binance weeks start on Monday).
  function ingestAligned(bars, step, tSec, price, vol) {
    const n = bars.length;
    if (!n) return;
    const last = bars[n - 1];
    if (tSec < last.t) return;
    if (tSec < last.t + step) {
      if (price > last.h) last.h = price;
      if (price < last.l) last.l = price;
      last.c = price; last.v += vol;
      return;
    }
    const t = last.t + Math.floor((tSec - last.t) / step) * step, o = last.c;
    bars.push({ t, o, h: Math.max(o, price), l: Math.min(o, price), c: price, v: vol });
  }

  class LiveBackend extends LocalBackend {
    constructor(opts = {}) {
      super({ ...opts, autoTick: false, minutes: 1440 });
      this.source = 'binance';
      this.fetchImpl = opts.fetch || ((...a) => fetch(...a));
      this.WS = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
      this.cache = new Map(); this.inflight = new Map();
      this.book = {}; this.change = {}; this.vol = {}; this.lastTrade = {}; this.bookCache = {};
      this.lastTradeId = {}; this.lastBookId = {}; this.stale = false; this.lastMsg = 0;
      for (const m of this.markets) {
        const id = m.inst.id;
        m.inst = { ...m.inst, symbol: LIVE_PAIRS[id], quote: 'USDT', tick: LIVE_TICKS[id] };
        m.pair = LIVE_PAIRS[id];
        this.vol[id] = 0;
      }
    }
    static async create(opts = {}) {
      const be = new LiveBackend(opts);
      await be.start(opts.timeoutMs || 8000);
      return be;
    }
    async getJson(path, timeoutMs = 8000) {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      try {
        const res = await this.fetchImpl(BINANCE_REST + path, ctl ? { signal: ctl.signal } : undefined);
        if (!res.ok) throw new Error(`Binance HTTP ${res.status}`);
        return await res.json();
      } finally { if (timer) clearTimeout(timer); }
    }
    async start(timeoutMs) {
      // One-minute candles for every symbol; if this fails the caller falls back to simulated data.
      await Promise.all(this.markets.map((m) => this.ensure(m, '1m', true, timeoutMs)));
      for (const m of this.markets) {
        const bars = this.cache.get(`${m.inst.id}|1m`).bars;
        if (!bars.length) throw new Error('Binance returned no candles');
        m.last = bars[bars.length - 1].c; m.tickPrice = m.last;
        this.engine.setLastPrice(m.inst.id, toMicro(m.last));
      }
      try {
        const syms = encodeURIComponent(JSON.stringify(this.markets.map((m) => m.pair)));
        const [stats, books] = await Promise.all([this.getJson(`/api/v3/ticker/24hr?symbols=${syms}`), this.getJson(`/api/v3/ticker/bookTicker?symbols=${syms}`)]);
        for (const m of this.markets) {
          const st = stats.find((x) => x.symbol === m.pair); if (st) this.change[m.inst.id] = +st.priceChangePercent;
          const bk = books.find((x) => x.symbol === m.pair); if (bk) this.book[m.inst.id] = { bid: +bk.bidPrice, ask: +bk.askPrice };
        }
      } catch (_) { /* 24h change and best bid/ask arrive with the stream too */ }
      this.lastMsg = Date.now();
      this.openStream();
      this.timer = setInterval(() => this.tick(Date.now()), 500);
      this.watchdog = setInterval(() => this.checkFeed(Date.now()), 5000);
    }
    // Marks the feed stale and reopens the socket when Binance has gone quiet.
    checkFeed(nowMs) {
      if (this.closed || !this.WS || nowMs - this.lastMsg <= STALE_MS) return;
      this.stale = true;
      // A socket opened less than STALE_MS ago gets time to connect before it is replaced.
      if (nowMs - this.openedAt <= STALE_MS) return;
      const ws = this.ws;
      this.ws = null;
      if (ws) { ws.onclose = null; try { ws.close(); } catch (_) { /* closing anyway */ } }
      clearTimeout(this.reconnect);
      this.openStream();
    }
    feedOk() { return !this.stale; }
    feedStatus() { return this.stale ? 'stale' : 'live'; }
    // Fetches (or refreshes after a minute) Binance candles for one symbol and timeframe.
    ensure(m, tf, force = false, timeoutMs = 8000) {
      const key = `${m.inst.id}|${tf}`, have = this.cache.get(key);
      if (have && !force && Date.now() - have.at < REFRESH_MS) return Promise.resolve();
      if (this.inflight.has(key)) return have && !force ? Promise.resolve() : this.inflight.get(key);
      const p = this.getJson(`/api/v3/klines?symbol=${m.pair}&interval=${tf}&limit=${KLINE_LIMIT}`, timeoutMs)
        .then((rows) => {
          const bars = rows.map((k) => ({ t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
          this.cache.set(key, { bars, at: Date.now() });
        })
        .catch((e) => { if (!have) throw e; have.at = Date.now() - REFRESH_MS / 2; })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
      return have && !force ? Promise.resolve() : p;
    }
    barsFor(m, tf, cutoff) {
      const c = this.cache.get(`${m.inst.id}|${tf}`);
      const bars = c ? c.bars : [];
      return (cutoff == null ? bars : bars.filter((b) => b.t <= cutoff)).map((b) => ({ ...b }));
    }
    quote(m) { return this.book[m.inst.id] || { bid: m.last, ask: m.last }; }
    change24h(m) { return this.change[m.inst.id] || 0; }
    async candles(q) {
      const m = this.market(q.symbol);
      const tf = TF_SECS[q.tf] ? q.tf : '1m';
      await this.ensure(m, tf);
      if (m.replay.state !== 'off') await this.ensure(m, m.replay.tf);
      return super.candles({ ...q, tf, limit: Math.min(q.limit || 500, KLINE_LIMIT) });
    }
    async dom(sym, levels = 12) {
      const m = this.market(sym), want = Math.min(50, Math.max(1, levels));
      const limit = [5, 10, 20, 50].find((x) => x >= want) || 50;
      try {
        const d = await this.getJson(`/api/v3/depth?symbol=${m.pair}&limit=${limit}`);
        const side = (rows) => { let c = 0; return rows.slice(0, want).map(([p, s]) => { c += +s; return { p: +p, s: +s, c }; }); };
        const bids = side(d.bids), asks = side(d.asks);
        const cb = bids.length ? bids[bids.length - 1].c : 0, ca = asks.length ? asks[asks.length - 1].c : 0;
        this.bookCache[sym] = { bids, asks, spread: bids.length && asks.length ? asks[0].p - bids[0].p : 0, imbalance: cb + ca > 0 ? (cb - ca) / (cb + ca) : 0 };
      } catch (_) { /* keep showing the last book we had */ }
      return this.bookCache[sym] || super.dom(sym, levels);
    }
    async replayAction(q) {
      const m = this.market(q.symbol);
      if (q.action === 'start') await this.ensure(m, TF_SECS[q.tf] ? q.tf : '1m');
      return super.replayAction(q);
    }
    openStream() {
      if (!this.WS || this.closed) return;
      const streams = this.markets.map((m) => { const s = m.pair.toLowerCase(); return `${s}@aggTrade/${s}@bookTicker/${s}@miniTicker`; }).join('/');
      const ws = new this.WS(BINANCE_WS + streams);
      this.ws = ws;
      this.openedAt = Date.now();
      const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let msg; try { msg = JSON.parse(ev.data); } catch (_) { return; }
        const d = msg && msg.data; if (!d || !d.s) return;
        const m = this.markets.find((x) => x.pair === d.s); if (!m) return;
        this.lastMsg = Date.now();
        if (this.stale) {
          // Back after a gap: refetch candles on the next request so the missing bars fill in.
          this.stale = false;
          for (const c of this.cache.values()) c.at = 0;
        }
        const id = m.inst.id;
        if (d.e === 'aggTrade') {
          // Trades arrive in id order; a repeated or older one (after a reconnect) is skipped.
          const tid = d.a === undefined ? NaN : num(d.a);
          if (Number.isFinite(tid)) { if (this.lastTradeId[id] !== undefined && tid <= this.lastTradeId[id]) return; this.lastTradeId[id] = tid; }
          const p = num(d.p), q = num(d.q);
          if (!(p > 0)) return;
          m.last = p; if (q > 0) this.vol[id] += q; this.lastTrade[id] = Date.now();
        } else if (d.e === '24hrMiniTicker') {
          const o = num(d.o), c = num(d.c);
          if (o > 0 && c > 0) this.change[id] = ((c - o) / o) * 100;
          if (!this.lastTrade[id] && c > 0) m.last = c;
        } else if (d.b !== undefined && d.a !== undefined) {
          const u = d.u === undefined ? NaN : num(d.u);
          if (Number.isFinite(u)) { if (this.lastBookId[id] !== undefined && u <= this.lastBookId[id]) return; this.lastBookId[id] = u; }
          const b = num(d.b), a = num(d.a);
          if (b > 0 && a > 0) this.book[id] = { bid: b, ask: a };
        }
      };
      ws.onclose = () => { if (!this.closed && this.ws === ws) this.reconnect = setTimeout(() => this.openStream(), 3000); };
      ws.onerror = () => { try { ws.close(); } catch (_) { /* closing anyway */ } };
    }
    nextPrice(m) {
      const id = m.inst.id, vol = this.vol[id];
      this.vol[id] = 0;
      return { price: m.last, vol };
    }
    ingest(m, tSec, price, vol) {
      for (const tf of Object.keys(TF_SECS)) {
        const c = this.cache.get(`${m.inst.id}|${tf}`);
        if (c) ingestAligned(c.bars, TF_SECS[tf], tSec, price, vol);
      }
    }
    close() {
      this.closed = true;
      clearInterval(this.timer); clearInterval(this.watchdog); clearTimeout(this.reconnect);
      if (this.ws) try { this.ws.close(); } catch (_) { /* already closed */ }
    }
  }

  // ---------- the remote backend: talks to the native OpenTick server ----------
  // A server started with OPENTICK_TOKEN needs its token: open the page with ?token=...
  const pageToken = () => { try { return new URLSearchParams(location.search).get('token') || ''; } catch (_) { return ''; } };
  class RemoteBackend {
    constructor(base = '', token = pageToken()) { this.kind = 'server'; this.base = base; this.token = token; }
    async get(path, params) { return this.call('GET', path, params); }
    async post(path, params) { return this.call('POST', path, params); }
    async call(method, path, params = {}) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      // X-OpenTick marks the request as coming from the OpenTick page: the server refuses
      // POSTs without it, which a cross-site page cannot send without the server's consent.
      const headers = { 'X-OpenTick': '1' };
      if (this.token) headers['X-OpenTick-Token'] = this.token;
      const res = await fetch(`${this.base}${path}${qs.toString() ? '?' + qs : ''}`, { method, headers });
      const body = await res.json();
      if (!res.ok || body.ok === false) throw new EngineError(body.error || `HTTP ${res.status}`);
      return body;
    }
    instruments() { return this.get('/api/instruments'); }
    candles(q) { return this.get('/api/candles', q); }
    dom(symbol, levels = 12) { return this.get('/api/dom', { symbol, levels }); }
    account() { return this.get('/api/account'); }
    placeOrder(q) { return this.post('/api/orders', q); }
    cancelOrder(id) { return this.post('/api/orders/cancel', { id }); }
    closePosition(id, qty) { return this.post('/api/positions/close', qty > 0 ? { id, qty } : { id }); }
    modifyPosition(id, sl, tp) { return this.post('/api/positions/modify', { id, sl, tp }); }
    resetAccount() { return this.post('/api/account/reset'); }
    alertsList(symbol) { return this.get('/api/alerts', { symbol }); }
    createAlert(q) { return this.post('/api/alerts', q); }
    deleteAlert(id) { return this.post('/api/alerts/delete', { id }); }
    replay(symbol) { return this.get('/api/replay', { symbol }); }
    replayAction(q) { return this.post('/api/replay', q); }
    subscribe(cb) {
      const es = new EventSource(`${this.base}/api/stream${this.token ? '?token=' + encodeURIComponent(this.token) : ''}`);
      es.onmessage = (ev) => { try { cb(JSON.parse(ev.data)); } catch (_) { /* ignore a malformed frame */ } };
      return () => es.close();
    }
  }

  async function connect() {
    const onPages = typeof location !== 'undefined' && (location.protocol === 'file:' || /github\.io$/.test(location.hostname));
    if (!onPages) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 1500);
        const res = await fetch('/api/health', { signal: ctl.signal });
        clearTimeout(timer);
        if (res.ok) {
          const j = await res.json();
          if (j.name === 'opentick') { const be = new RemoteBackend(''); be.server = j.server || 'native'; return be; }
        }
      } catch (_) { /* no server: fall through to the in-browser engine */ }
    }
    if (!(typeof window !== 'undefined' && /[?&]data=simulated\b/.test(location.search))) {
      try { return await LiveBackend.create(); } catch (_) { /* Binance unreachable: use simulated data */ }
    }
    return new LocalBackend();
  }


  // ---------- SMC (Smart Money Concepts) analysis ----------
  // H1 market structure for bias, M15 liquidity sweep + CHoCH (reversal) or
  // BOS + FVG (continuation) for the trigger. Mirrors the MocoSmcEA v1.02 rules:
  // FVG is informative, not required; neutral H1 bias may still trade, trading
  // against the bias never does. Bars are {t,o,h,l,c,v}, oldest first, closed bars only.
  function swingPoints(bars, left = 2, right = 2) {
    const highs = [], lows = [];
    for (let i = left; i < bars.length - right; i++) {
      let hi = true, lo = true;
      for (let j = i - left; j <= i + right; j++) {
        if (j === i) continue;
        if (bars[j].h >= bars[i].h) hi = false;
        if (bars[j].l <= bars[i].l) lo = false;
      }
      if (hi) highs.push({ i, t: bars[i].t, price: bars[i].h });
      if (lo) lows.push({ i, t: bars[i].t, price: bars[i].l });
    }
    return { highs, lows };
  }
  function smcBias(h1) {
    const { highs, lows } = swingPoints(h1);
    if (highs.length < 2 || lows.length < 2) return { bias: 'NEUTRAL', highs, lows };
    const hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
    const hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
    const lh = highs[highs.length - 1].price < highs[highs.length - 2].price;
    const ll = lows[lows.length - 1].price < lows[lows.length - 2].price;
    return { bias: hh && hl ? 'LONG' : lh && ll ? 'SHORT' : 'NEUTRAL', highs, lows };
  }
  const hasFvg = (bars, from, to, dir) => {
    for (let i = Math.max(2, from); i <= Math.min(to, bars.length - 1); i++) {
      if (dir > 0 && bars[i].l > bars[i - 2].h) return { top: bars[i].l, bottom: bars[i - 2].h };
      if (dir < 0 && bars[i].h < bars[i - 2].l) return { top: bars[i - 2].l, bottom: bars[i].h };
    }
    return null;
  };
  function smcAnalyze(h1, m15, opts = {}) {
    const rr = opts.rr ?? 2, maxRiskPct = opts.maxRiskPct ?? 0.004, freshBars = opts.freshBars ?? 8;
    const { bias } = smcBias(h1);
    const sw = swingPoints(m15);
    const last = m15[m15.length - 1];
    const levels = {
      swingHigh: sw.highs.length ? sw.highs[sw.highs.length - 1].price : null,
      swingLow: sw.lows.length ? sw.lows[sw.lows.length - 1].price : null,
    };
    const out = { bias, levels, price: last ? last.c : null, signal: null, note: '' };
    if (!last || m15.length < 30) { out.note = 'not enough M15 bars'; return out; }
    const mk = (side, kind, trigIdx, slRaw, extra) => {
      const entry = m15[trigIdx].c, buf = Math.max(entry * 0.0002, entry * 0.00005);
      const sl = side === 'LONG' ? slRaw - buf : slRaw + buf;
      const risk = Math.abs(entry - sl);
      if (risk < entry * 0.0003 || risk > entry * maxRiskPct) { out.note = `trigger seen but risk ${risk.toFixed(2)} outside cap`; return null; }
      const tp = side === 'LONG' ? entry + risk * rr : entry - risk * rr;
      return { side, kind, time: m15[trigIdx].t, entry, sl, tp, risk, rr,
        id: `${side}-${kind}-${m15[trigIdx].t}`, ...extra };
    };
    // Reversal: sweep of a prior swing, close back inside, then CHoCH close.
    for (const dir of [1, -1]) {
      const side = dir > 0 ? 'LONG' : 'SHORT';
      if (bias !== side && (bias !== 'NEUTRAL' || opts.requireBias)) continue;
      const swings = dir > 0 ? sw.lows : sw.highs;
      for (let s = m15.length - 1; s >= Math.max(5, m15.length - freshBars); s--) {
        const prior = [...swings].reverse().find((w) => w.i < s - 1 && w.i >= s - 48);
        if (!prior) continue;
        const swept = dir > 0 ? (m15[s].l < prior.price && m15[s].c > prior.price)
                              : (m15[s].h > prior.price && m15[s].c < prior.price);
        if (!swept) continue;
        // Intervening opposite extreme between the swing and the sweep = CHoCH line.
        let line = dir > 0 ? -Infinity : Infinity;
        for (let j = prior.i; j < s; j++) line = dir > 0 ? Math.max(line, m15[j].h) : Math.min(line, m15[j].l);
        for (let c = s + 1; c <= Math.min(s + 6, m15.length - 1); c++) {
          const choch = dir > 0 ? m15[c].c > line : m15[c].c < line;
          if (!choch) continue;
          const fvg = hasFvg(m15, s, c + 1, dir);
          if (opts.requireFvg && !fvg) continue;
          const sig = mk(side, 'sweep-choch', c, dir > 0 ? m15[s].l : m15[s].h,
            { sweepPrice: prior.price, chochLine: line, fvg: !!fvg });
          if (sig) { out.signal = sig; out.note = `${side} sweep + CHoCH${fvg ? ' + FVG' : ''}`; return out; }
        }
      }
    }
    // Continuation: BOS in bias direction with an FVG in the displacement leg.
    if (bias !== 'NEUTRAL') {
      const dir = bias === 'LONG' ? 1 : -1;
      const swings = dir > 0 ? sw.highs : sw.lows;
      const opp = dir > 0 ? sw.lows : sw.highs;
      for (let c = m15.length - 1; c >= Math.max(5, m15.length - 4); c--) {
        const prior = [...swings].reverse().find((w) => w.i < c - 1 && w.i >= c - 48);
        if (!prior) continue;
        const bos = dir > 0 ? m15[c].c > prior.price : m15[c].c < prior.price;
        if (!bos) continue;
        const fvg = hasFvg(m15, c - 3, c + 1, dir);
        if (!fvg) continue;
        const slRaw = dir > 0 ? fvg.bottom : fvg.top;
        const sig = mk(bias, 'bos-fvg', c, slRaw, { bosPrice: prior.price, fvg: true });
        if (sig) { out.signal = sig; out.note = `${bias} BOS + FVG continuation`; return out; }
      }
    }
    out.note = bias === 'NEUTRAL' ? 'H1 neutral, waiting for sweep + CHoCH' : `H1 ${bias}, waiting for M15 trigger`;
    return out;
  }

  const OT = {
    SCALE, TF_SECS, INSTRUMENTS, resample, findBarIndex, ingestTick, sma, ema, rsi, macd, bollinger, atr, stochastic, vwap,
    notional, pnlMicro, feeMicro, toMicro, fromMicro, PaperEngine, EngineError, syntheticBook, linePriceAt, evaluateAlerts,
    Replay, minuteHistory, dailyHistory, LocalBackend, LiveBackend, ingestAligned, RemoteBackend, connect,
    swingPoints, smcBias, smcAnalyze,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = OT;
  else root.OT = OT;
})(typeof window !== 'undefined' ? window : globalThis);
