#!/usr/bin/env node
// OpenTick SMC -> MT5 bridge.
//
// Polls Binance PAXGUSDT (gold token) H1 + M15 candles, runs the same SMC
// analysis as the OpenTick web terminal (web/engine.js: smcAnalyze), and writes
// signal.json for the MocoSmcBridgeEA Expert Advisor in MT5.
//
// Usage:
//   node tools/smc-bridge.mjs --out "C:/Users/<you>/AppData/Roaming/MetaQuotes/Terminal/Common/Files/signal.json"
//   node tools/smc-bridge.mjs --once --out ./signal.json
//
// Options: --symbol PAXGUSDT  --interval 30 (seconds)  --once
// The EA re-checks freshness, price deviation vs XM GOLD, and demo-only mode,
// so a stale or mismatched signal here cannot by itself place a trade.
import { createRequire } from 'node:module';
import { writeFileSync, renameSync, mkdirSync, copyFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

const OT = createRequire(import.meta.url)('../web/engine.js');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const OUT = opt('out', './signal.json');
const SYMBOL = opt('symbol', 'PAXGUSDT');
const INTERVAL_SEC = Math.max(10, parseInt(opt('interval', '30'), 10) || 30);
const ONCE = args.includes('--once');
const REST = 'https://data-api.binance.vision';

async function klines(interval, limit = 200) {
  const res = await fetch(`${REST}/api/v3/klines?symbol=${SYMBOL}&interval=${interval}&limit=${limit}`);
  if (!res.ok) throw new Error(`Binance HTTP ${res.status} for ${interval}`);
  const rows = await res.json();
  // Drop the still-forming last candle: closed bars only, same as the web UI.
  return rows.slice(0, -1).map((x) => ({
    t: Math.floor(x[0] / 1000), o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5],
  }));
}

async function tick() {
  const [h1, m15] = await Promise.all([klines('1h'), klines('15m')]);
  const r = OT.smcAnalyze(h1, m15);
  const payload = {
    version: 1,
    symbol: 'XAUUSD',
    source: `opentick-smc-bridge:${SYMBOL}`,
    bias: r.bias,
    price: r.price,
    levels: r.levels,
    note: r.note,
    generatedAt: Math.floor(Date.now() / 1000),
    signal: r.signal,
  };
  mkdirSync(dirname(OUT) || '.', { recursive: true });
  const tmp = OUT + '.tmp';
  writeFileSync(tmp, JSON.stringify(payload, null, 2));
  // Atomic rename so MT5 never reads a half-written file. On Windows the
  // rename can fail with EPERM while MT5 has signal.json open, so retry a
  // few times, then fall back to a direct copy.
  let renamed = false;
  for (let attempt = 0; attempt < 10 && !renamed; attempt++) {
    try { renameSync(tmp, OUT); renamed = true; }
    catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  if (!renamed) {
    copyFileSync(tmp, OUT);
    try { unlinkSync(tmp); } catch (_) { /* tmp cleanup is best-effort */ }
  }
  const sig = r.signal
    ? `${r.signal.side} ${r.signal.kind} entry=${r.signal.entry.toFixed(2)} sl=${r.signal.sl.toFixed(2)} tp=${r.signal.tp.toFixed(2)} id=${r.signal.id}`
    : 'no signal';
  console.log(`[${new Date().toISOString()}] bias=${r.bias} price=${r.price?.toFixed(2)} ${sig} -> ${OUT}`);
  return payload;
}

await tick();
if (!ONCE) {
  console.log(`Polling every ${INTERVAL_SEC}s. Ctrl+C to stop.`);
  setInterval(() => tick().catch((e) => console.error('bridge error:', e.message)), INTERVAL_SEC * 1000);
}
