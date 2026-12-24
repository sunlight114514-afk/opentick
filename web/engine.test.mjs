// Tests for the browser engine: `node web/engine.test.mjs`.
// They mirror tests/src/lib.rt, so both engines are held to the same numbers.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const OT = createRequire(import.meta.url)('./engine.js');
const S = OT.SCALE;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok  ', name); };

const ramp = (n) => Array.from({ length: n }, (_, i) => {
  const p = 100 + i * 0.5;
  return { t: 1700000100 + i * 60, o: p, h: p + 1, l: p - 1, c: p + 0.2, v: 50 };
});

test('indicator lengths', () => {
  const b = ramp(60);
  assert.equal(OT.sma(b, 10).length, 51);
  assert.equal(OT.ema(b, 10).length, 51);
  assert.equal(OT.rsi(b, 14).length, 46);
  assert.equal(OT.atr(b, 14).length, 46);
  assert.equal(OT.vwap(b, 0).length, 60);
  const m = OT.macd(b, 12, 26, 9);
  assert.equal(m.macd.length, 35);
  assert.equal(m.hist.length, 27);
  assert.equal(OT.bollinger(b, 20, 2).upper.length, 41);
  const st = OT.stochastic(b, 14, 3);
  assert.equal(st.k.length, 47);
  assert.equal(st.d.length, 45);
});

test('indicator values', () => {
  const b = ramp(60);
  assert.ok(Math.abs(OT.sma(b, 10)[0].v - 102.45) < 1e-9);
  assert.ok(Math.abs(OT.rsi(b, 14)[0].v - 100) < 1e-9);
  assert.ok(Math.abs(OT.atr(b, 14)[0].v - 2) < 1e-9);
});

test('paper trade round trip', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 50000 * S);
  const o = e.placeOrder(1, 'LONG', 'MARKET', S, 0, 0, 0, 0, 1000);
  assert.equal(o.id, 1);
  assert.equal(e.positions.length, 1);
  assert.equal(e.fees, 20 * S);
  e.mark(1, 51000 * S, 2000);
  assert.equal(e.positions[0].pnl, 1000 * S);
  const c = e.closePosition(e.positions[0].id, 0, 3000);
  assert.equal(c.pnl, 1000 * S);
  assert.equal(e.positions.length, 0);
  assert.equal(e.balance, 100959600000);
});

test('limit, stop loss and partial close', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 100 * S);
  e.placeOrder(1, 'LONG', 'LIMIT', 10 * S, 95 * S, 0, 90 * S, 0, 0);
  assert.equal(e.orders.length, 1);
  assert.equal(e.snapshot().marginUsed, 95 * S);
  e.mark(1, 95 * S, 1);
  assert.equal(e.orders.length, 0);
  assert.equal(e.positions.length, 1);
  e.mark(1, 97 * S, 2);
  e.closePosition(e.positions[0].id, 5 * S, 3);
  assert.equal(e.positions[0].qty, 5 * S);
  assert.equal(e.mark(1, 89 * S, 4).length, 1);
  assert.equal(e.positions.length, 0);
  assert.throws(() => e.placeOrder(1, 'LONG', 'MARKET', S, 0, 0, 200 * S, 0, 5));
});

test('stop and stop-limit orders', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 100 * S);
  e.placeOrder(1, 'LONG', 'STOP', S, 0, 105 * S, 0, 0, 0);
  e.placeOrder(1, 'SHORT', 'STOP_LIMIT', S, 94 * S, 95 * S, 0, 0, 0);
  e.mark(1, 104 * S, 1);
  assert.equal(e.positions.length, 0);
  e.mark(1, 105 * S, 2);
  assert.equal(e.positions.length, 1);
  e.mark(1, 95 * S, 3); // stop hit: becomes a sell limit at 94, which 95 already satisfies
  assert.equal(e.positions.length, 2);
  assert.equal(e.orders.length, 0);
});

test('stop-limit keeps its kind after trigger', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 100 * S);
  e.placeOrder(1, 'LONG', 'STOP_LIMIT', S, 101 * S, 102 * S, 0, 0, 0);
  assert.equal(e.orders[0].triggered, false);
  e.mark(1, 103 * S, 1); // stop hit, but above the limit: it rests, still a Stop-Limit
  assert.equal(e.orders.length, 1);
  assert.equal(e.orders[0].kind, 'STOP_LIMIT');
  assert.equal(e.orders[0].triggered, true);
  e.mark(1, 101 * S, 2);
  assert.equal(e.orders.length, 0);
  assert.equal(e.positions.length, 1);
});

test('pending fill rechecks margin', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 100 * S);
  e.placeOrder(1, 'LONG', 'LIMIT', 5000 * S, 95 * S, 0, 0, 0, 0);
  e.placeOrder(1, 'LONG', 'MARKET', 4000 * S, 0, 0, 0, 0, 1);
  e.mark(1, 95 * S, 2); // the long is down $20,000: the limit lacks margin at the fill
  assert.equal(e.orders.length, 0);
  assert.equal(e.positions.length, 1);
  assert.equal(e.rejected.length, 1);
  assert.equal(e.rejected[0].status, 'REJECTED');
  assert.equal(e.rejectedTotal, 1);
});

test('liquidation below maintenance', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 100 * S);
  e.placeOrder(1, 'LONG', 'MARKET', 9000 * S, 0, 0, 0, 0, 0);
  assert.equal(e.mark(1, 94 * S, 1).length, 0); // equity $45,640, maintenance $45,000
  assert.equal(e.positions.length, 1);
  const closed = e.mark(1, 93 * S, 2); // equity $36,640
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'LIQUIDATION');
  assert.equal(e.positions.length, 0);
});

test('partial close flag and limits', () => {
  const e = new OT.PaperEngine();
  e.setLastPrice(1, 100 * S);
  e.placeOrder(1, 'LONG', 'MARKET', 2 * S, 0, 0, 0, 0, 0);
  const id = e.positions[0].id;
  const part = e.closePosition(id, S, 1);
  assert.equal(part.partial, true);
  assert.equal(part.remaining, S);
  const rest = e.closePosition(id, 0, 2);
  assert.equal(rest.partial, false);
  assert.equal(rest.remaining, 0);
  for (let n = 0; n < 200; n++) e.placeOrder(1, 'LONG', 'LIMIT', S / 100, 50 * S, 0, 0, 0, 3);
  assert.throws(() => e.placeOrder(1, 'LONG', 'LIMIT', S / 100, 50 * S, 0, 0, 0, 4), /Too many pending orders/);
});

test('series and book', () => {
  const book = OT.syntheticBook(1, 96500 * S, 100000, 10);
  assert.equal(book.bids.length, 10);
  assert.ok(Math.abs(book.spread - 0.1) < 1e-9);
  const bars = [];
  OT.ingestTick(bars, 60, 120, 100, 10);
  OT.ingestTick(bars, 60, 135, 102.5, 5);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].h, 102.5);
  OT.ingestTick(bars, 60, 185, 101, 1);
  assert.equal(bars.length, 2);
  assert.equal(bars[1].o, 102.5);
  const r = ramp(60);
  assert.equal(OT.findBarIndex(r, r[10].t + 5), 10);
  assert.equal(OT.findBarIndex(r, 0), -1);
  assert.equal(OT.resample(r, 300).length, 12);
});

test('alerts and replay', () => {
  const lines = [{ id: 1, symbolId: 1, kind: 'horizontal', p1: 100, enabled: true, last: 0, label: 'level' }];
  assert.equal(OT.evaluateAlerts(lines, 1, 99, 101, 1000).length, 1);
  assert.equal(OT.evaluateAlerts(lines, 1, 101, 99, 1010).length, 0);
  assert.equal(OT.evaluateAlerts(lines, 1, 99, 101, 1100).length, 1);
  const rp = new OT.Replay(50);
  rp.start(10); rp.setSpeed(5); rp.play(); rp.tick();
  assert.equal(rp.cursor, 15);
  rp.seek(1000); assert.equal(rp.cursor, 49);
  rp.tick(); assert.equal(rp.state, 'paused');
});

test('seed history is continuous', () => {
  const mins = OT.minuteHistory(1, 1440, 1797700000);
  assert.equal(mins.length, 1440);
  assert.equal(mins[1439].t, Math.floor(1797700000 / 60) * 60);
  const days = OT.dailyHistory(1, 30, mins[0].t, mins[0].o);
  assert.equal(days.length, 30);
  assert.ok(Math.abs(days[29].c - mins[0].o) < 1e-6);
});

console.log('ok   local backend: candles, orders, alerts, replay');
const be = new OT.LocalBackend({ autoTick: false, nowSec: 1797700000 });
const t0 = Date.now();
const all = {};
for (const tf of Object.keys(OT.TF_SECS)) all[tf] = await be.candles({ symbol: 1, tf, limit: 500 });
console.log('     candles for 8 timeframes in', Date.now() - t0, 'ms;', Object.entries(all).map(([k, v]) => `${k}:${v.candles.length}`).join(' '));
assert.ok(all['4h'].candles.length >= 150, '4h has history');
assert.ok(all['1d'].candles.length >= 500, '1d has history');
assert.ok(all['1w'].candles.length >= 100, '1w has history');
const d = all['1d'].candles, m1 = all['1m'].candles;
assert.ok(Math.abs(d[d.length - 1].c - m1[m1.length - 1].c) < 1e-9, 'daily and 1m agree on the last price');
const r1 = await be.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 0.5 });
assert.ok(r1.filled);
await assert.rejects(be.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 1000 }));
const acct = await be.account();
assert.equal(acct.positions.length, 1);
const last = (await be.instruments())[0].last;
await be.createAlert({ symbol: 1, kind: 'horizontal', p1: last * 1.00001, label: 'test' });
const seen = [];
be.subscribe((p) => seen.push(...p.events));
for (let i = 0; i < 400 && !seen.length; i++) be.tick(1797700000000 + i * 500);
console.log('     alert events after ticks:', seen.length);
const rp = await be.replayAction({ symbol: 1, action: 'start', tf: '1h', index: 100 });
assert.equal(rp.cursor, 100);
const rc = await be.candles({ symbol: 1, tf: '1h', limit: 500 });
assert.equal(rc.candles[rc.candles.length - 1].t, rp.time);
await be.replayAction({ symbol: 1, action: 'stop' });

// ---------- request checks, rejected-order events and replay anchoring ----------
{
  const b2 = new OT.LocalBackend({ autoTick: false, nowSec: 1797700000 });
  await assert.rejects(b2.placeOrder({ symbol: 1, kind: 'MARKET', qty: 0.1 }), /side' is required/);
  await assert.rejects(b2.placeOrder({ symbol: 1, side: 'LNG', kind: 'MARKET', qty: 0.1 }), /must be LONG, SHORT/);
  await assert.rejects(b2.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 'abc' }), /must be a number/);
  await assert.rejects(b2.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 1e12 }), /from 0 to 1000000000/);
  await assert.rejects(b2.placeOrder({ symbol: 1, side: 'LONG', kind: 'LIMIT', qty: 0.1, price: 1.234 }), /multiples of the tick size/);
  const ok = await b2.placeOrder({ symbol: 1, side: 'buy', kind: 'market', qty: 0.1 });
  assert.ok(ok.filled);
  const pos = (await b2.account()).positions[0];
  await assert.rejects(b2.closePosition(pos.id, 0), /greater than zero/);
  const half = await b2.closePosition(pos.id, 0.05);
  assert.equal(half.partial, true);
  const full = await b2.closePosition(pos.id);
  assert.equal(full.partial, false);
  const hist = (await b2.account()).closed;
  assert.equal(hist.length, 2);
  assert.equal(hist[1].partial, true);
  assert.ok(Math.abs(hist[1].remaining - 0.05) < 1e-9);
  // alerts are capped at 200
  const lastPx = (await b2.instruments())[0].last;
  for (let i = 0; i < 200; i++) await b2.createAlert({ symbol: 1, kind: 'horizontal', p1: lastPx * 2 });
  await assert.rejects(b2.createAlert({ symbol: 1, kind: 'horizontal', p1: lastPx * 2 }), /Too many alerts/);
  // a pending order that loses its margin before its price comes is reported as rejected
  const b3 = new OT.LocalBackend({ autoTick: false, nowSec: 1797700000, minutes: 1440 });
  const m3 = b3.markets[0];
  b3.nextPrice = () => ({ price: m3.next, vol: 1 });
  m3.next = m3.last;
  const px = Math.round(m3.last); // BTC ticks are 0.01, so a whole number is on the grid
  b3.engine.setLastPrice(1, OT.toMicro(px)); m3.last = px; m3.next = px;
  const qtyLimit = Math.floor(47000 / (px * 0.95 / 10)) / 1; // reserves about $47,000
  await b3.placeOrder({ symbol: 1, side: 'LONG', kind: 'LIMIT', qty: qtyLimit, price: Math.round(px * 0.95) });
  await b3.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: Math.floor(40000 / (px / 10)) });
  const evs = [];
  b3.subscribe((p) => evs.push(...p.events));
  m3.next = Math.round(px * 0.95);
  b3.tick(1797700000000);
  assert.equal(evs.filter((e) => e.type === 'rejected').length, 1, 'rejected event');
  assert.equal((await b3.account()).rejected.length, 1);
  // replay stays on the same bar as the history grows (time-anchored cursor)
  const b4 = new OT.LocalBackend({ autoTick: false, nowSec: 1797700000, minutes: 1440 });
  const st = await b4.replayAction({ symbol: 1, action: 'start', tf: '1m', index: 100 });
  assert.equal(st.chartOnly, true);
  const m4 = b4.markets[0];
  for (let i = 1; i <= 5; i++) b4.tick((1797700000 + i * 60) * 1000); // five new minutes, replay paused
  const after = await b4.replay(1);
  assert.equal(after.time, st.time, 'paused replay keeps its bar');
  assert.ok(after.len > st.len, 'replay length follows the history');
  m4.minutes = m4.minutes.slice(10); // older history trimmed
  b4.tick((1797700000 + 6 * 60) * 1000);
  const trimmed = await b4.replay(1);
  assert.equal(trimmed.time, st.time, 'trimming earlier bars keeps the replay on its bar');
  console.log('ok   request checks, rejected-order events, replay anchoring');
}

// ---------- live backend, against a fake Binance ----------
{
  const now = Math.floor(Date.now() / 1000);
  const IV = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800 };
  const base = { BTCUSDT: 47000, ETHUSDT: 3000, SOLUSDT: 150, XRPUSDT: 0.5, PAXGUSDT: 3600 };
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    const u = new URL(url), sym = u.searchParams.get('symbol');
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname === '/api/v3/klines') {
      const step = IV[u.searchParams.get('interval')], n = +u.searchParams.get('limit');
      const end = Math.floor(now / step) * step;
      return json(Array.from({ length: n }, (_, i) => { const p = base[sym] * (1 + 0.001 * Math.sin(i)); return [(end - (n - 1 - i) * step) * 1000, String(p), String(p * 1.002), String(p * 0.998), String(p * 1.0005), '12.5']; }));
    }
    if (u.pathname === '/api/v3/ticker/24hr') return json(Object.keys(base).map((s) => ({ symbol: s, priceChangePercent: '1.25' })));
    if (u.pathname === '/api/v3/ticker/bookTicker') return json(Object.keys(base).map((s) => ({ symbol: s, bidPrice: String(base[s] - 0.01), askPrice: String(base[s] + 0.01) })));
    if (u.pathname === '/api/v3/depth') return json({ bids: [['46999.99', '1.5'], ['46999.5', '2']], asks: [['47000.01', '1'], ['47000.5', '3']] });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  let sock;
  class FakeWS { constructor(url) { this.url = url; sock = this; } close() { this.closed = true; } }
  const live = await OT.LiveBackend.create({ fetch: fakeFetch, WebSocket: FakeWS });
  const inst = await live.instruments();
  assert.deepEqual(inst.map((i) => i.symbol), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'PAXGUSDT']);
  assert.equal(inst[0].change24h, 1.25);
  assert.ok(sock.url.includes('btcusdt@aggTrade') && sock.url.includes('xrpusdt@miniTicker'));
  for (const tf of Object.keys(IV)) {
    const c = await live.candles({ symbol: 1, tf, limit: 1500 });
    assert.equal(c.candles.length, 1000, `${tf} candles`);
    assert.ok(c.sma.length > 0 && c.rsi.length > 0 && c.macd.length > 0, `${tf} indicators`);
  }
  // a trade arrives on the stream; the next tick applies it to candles, account and alerts
  await live.createAlert({ symbol: 1, kind: 'horizontal', p1: 47100, label: 'live test' });
  const seen = [];
  live.subscribe((p) => seen.push(p));
  sock.onmessage({ data: JSON.stringify({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', s: 'BTCUSDT', p: '47200', q: '0.5' } }) });
  sock.onmessage({ data: JSON.stringify({ stream: 'btcusdt@bookTicker', data: { s: 'BTCUSDT', b: '47199.9', a: '47200.1' } }) });
  live.tick(Date.now());
  assert.equal(seen[0].quotes[0].last, 47200);
  assert.equal(seen[0].quotes[0].bid, 47199.9);
  assert.equal(seen[0].events.filter((e) => e.type === 'alert').length, 1, 'alert fired on the live cross');
  const c1 = await live.candles({ symbol: 1, tf: '1m', limit: 10 });
  assert.equal(c1.candles[c1.candles.length - 1].c, 47200);
  const w = await live.candles({ symbol: 1, tf: '1w', limit: 10 });
  assert.equal(w.candles[w.candles.length - 1].c, 47200);
  // paper trading at the live price
  // trades with ids: an older id (replayed after a reconnect) is ignored
  sock.onmessage({ data: JSON.stringify({ data: { e: 'aggTrade', s: 'BTCUSDT', a: 10, p: '47200', q: '0.1' } }) });
  sock.onmessage({ data: JSON.stringify({ data: { e: 'aggTrade', s: 'BTCUSDT', a: 9, p: '1', q: '0.1' } }) });
  sock.onmessage({ data: JSON.stringify({ data: { e: 'aggTrade', s: 'BTCUSDT', a: 11, p: 'NaN', q: '0.1' } }) });
  assert.equal(live.markets[0].last, 47200, 'out-of-order and invalid trades are skipped');
  // no messages for 15 s: the feed is stale, ticks stop marking, the socket is reopened
  const before = sock;
  live.lastMsg = Date.now() - 20000; live.openedAt = Date.now() - 20000;
  live.checkFeed(Date.now());
  assert.equal(live.stale, true);
  assert.notEqual(sock, before, 'a new socket was opened');
  const n0 = seen.length;
  live.tick(Date.now());
  assert.equal(seen[n0].feed, 'stale');
  sock.onmessage({ data: JSON.stringify({ data: { e: 'aggTrade', s: 'BTCUSDT', a: 12, p: '47200', q: '0.1' } }) });
  assert.equal(live.stale, false, 'a message ends the stale state');
  live.tick(Date.now());
  assert.equal(seen[seen.length - 1].feed, 'live');
  const r = await live.placeOrder({ symbol: 1, side: 'LONG', kind: 'MARKET', qty: 0.1 });
  assert.ok(r.filled);
  assert.equal((await live.account()).positions[0].entry, 47200);
  const book = await live.dom(1, 12);
  assert.equal(book.bids[0].p, 46999.99);
  const rp = await live.replayAction({ symbol: 1, action: 'start', tf: '1h', index: 500 });
  assert.equal(rp.cursor, 500);
  await live.replayAction({ symbol: 1, action: 'stop' });
  live.close();
  // Binance unreachable: create() fails, so connect() would use simulated data
  await assert.rejects(OT.LiveBackend.create({ fetch: async () => ({ ok: false, status: 451, json: async () => ({}) }), WebSocket: FakeWS }));
  console.log('ok   live backend (fake Binance): candles, stream, alerts, orders, depth, replay, fallback');
}
// ---------- remote backend: sends X-OpenTick, and a full close sends no qty ----------
{
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const rb = new OT.RemoteBackend('', 'secret');
  await rb.closePosition(7);
  await rb.closePosition(7, 0.5);
  assert.equal(sent[0].url, '/api/positions/close?id=7');
  assert.equal(sent[1].url, '/api/positions/close?id=7&qty=0.5');
  assert.equal(sent[0].init.headers['X-OpenTick'], '1');
  assert.equal(sent[0].init.headers['X-OpenTick-Token'], 'secret');
  delete globalThis.fetch;
  console.log('ok   remote backend: request header, token and close parameters');
}

test('smc: bullish sweep + CHoCH signal with 1:2 TP', () => {
  const bars = []; let ts = 1700000000;
  const push = (o, h, l, c) => bars.push({ t: ts += 900, o, h, l, c, v: 1 });
  for (let i = 0; i < 30; i++) push(3595, 3598, 3592, 3596);
  push(3596, 3597, 3590, 3593); // swing low 3590
  push(3593, 3599, 3593, 3597); // intervening high 3599 = CHoCH line
  push(3597, 3598, 3593, 3595);
  push(3595, 3596, 3588, 3594); // sweep below 3590, close back inside
  push(3594, 3601, 3593, 3600); // CHoCH close above 3599
  const h1 = []; let th = 1700000000;
  for (let i = 0; i < 60; i++) { const b = 3550 + i * 1.2 + Math.sin(i / 3) * 6; h1.push({ t: th += 3600, o: b, h: b + 4, l: b - 4, c: b + 2, v: 1 }); }
  const r = OT.smcAnalyze(h1, bars);
  assert.equal(r.signal.side, 'LONG');
  assert.equal(r.signal.kind, 'sweep-choch');
  assert.ok(r.signal.sl < 3588 && r.signal.tp > r.signal.entry);
  assert.ok(Math.abs((r.signal.tp - r.signal.entry) / r.signal.risk - 2) < 1e-9);
  const quiet = OT.smcAnalyze(h1, bars.slice(0, 33));
  assert.equal(quiet.signal, null);
});

console.log(`\n${passed + 4} tests passed`);
