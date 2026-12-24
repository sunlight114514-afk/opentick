#!/usr/bin/env node
// Backtest the exact OpenTick SMC logic (web/engine.js: smcAnalyze) on
// historical Binance PAXGUSDT candles.
//
//   node tools/smc-backtest.mjs                 # last 60 days, JST windows + full-time compared
//   node tools/smc-backtest.mjs --days 180
//   node tools/smc-backtest.mjs --days 90 --cost 0.8 --list
//
// Rules mirror the live bridge + EA as closely as PAXG data allows:
// closed bars only, entry at next M15 open, SL/TP from the signal (1:2),
// same-bar SL+TP touch counts as SL (conservative), max 1 position,
// 24h time stop. --cost is a round-trip cost in USD per trade (spread/fees).
// Note: this tests the PAXG signal quality. XM GOLD fills differ by the
// PAXG/XM offset, which the EA compensates; slippage is not modelled.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OT = createRequire(import.meta.url)('../web/engine.js');
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const DAYS = Math.max(7, parseInt(opt('days', '60'), 10) || 60);
const COST = parseFloat(opt('cost', '0.5'));
const SYMBOL = opt('symbol', 'PAXGUSDT');
const LIST = args.includes('--list');
const RR = parseFloat(opt('rr', '2'));
const MAXRISK = parseFloat(opt('maxriskpct', '0.004'));
const REQUIRE_BIAS = args.includes('--require-bias');
const REQUIRE_FVG = args.includes('--require-fvg');
const NP_SPACING_R = parseFloat(opt('np-spacing-r', '0.5'));
const NP_MAX = parseInt(opt('np-max', '3'), 10);
const NP_MULT = parseFloat(opt('np-mult', '1.3'));
const NP_TP_R = parseFloat(opt('np-tp-r', '0.3'));
const NP_STRICT = args.includes('--np-strict'); // no basket TP in the same bar as an add
const NP_M1 = args.includes('--np-m1'); // simulate basket path on 1m bars (accurate intrabar order)
const KIND = opt('kind', ''); // optional: sweep-choch | bos-fvg
const REST = 'https://data-api.binance.vision';
const TF_MS = { '1m': 60_000, '15m': 900_000, '1h': 3_600_000 };

async function fetchKlines(interval, days) {
  const cacheDir = join(tmpdir(), 'opentick-backtest-cache');
  const cacheFile = join(cacheDir, `${SYMBOL}-${interval}-${days}d.json`);
  try {
    if (Date.now() - statSync(cacheFile).mtimeMs < 6 * 3600_000)
      return JSON.parse(readFileSync(cacheFile, 'utf8'));
  } catch (_) { /* no cache yet */ }
  const end = Date.now();
  let start = end - days * 86_400_000 - TF_MS[interval] * 250; // warmup
  const out = [];
  while (start < end) {
    const url = `${REST}/api/v3/klines?symbol=${SYMBOL}&interval=${interval}` +
      `&startTime=${start}&endTime=${end}&limit=1000`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Binance HTTP ${res.status} (${interval})`);
    const rows = await res.json();
    if (!rows.length) break;
    for (const x of rows) out.push({ t: Math.floor(x[0] / 1000), o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] });
    start = rows[rows.length - 1][0] + TF_MS[interval];
    if (rows.length < 1000) break;
  }
  // Drop the still-forming last candle and any duplicates.
  const seen = new Set();
  const bars = out.filter((b) => (seen.has(b.t) ? false : seen.add(b.t))).slice(0, -1);
  try { mkdirSync(cacheDir, { recursive: true }); writeFileSync(cacheFile, JSON.stringify(bars)); } catch (_) {}
  return bars;
}

const jst = (tSec) => new Date((tSec + 9 * 3600) * 1000);
const inWindow = (tSec) => {
  const d = jst(tSec), mins = d.getUTCHours() * 60 + d.getUTCMinutes(), dow = d.getUTCDay();
  return dow !== 0 && dow !== 6 && ((mins >= 720 && mins < 840) || (mins >= 1020 && mins < 1200));
};
const fmtJst = (tSec) => jst(tSec).toISOString().slice(0, 16).replace('T', ' ') + ' JST';

function backtest(h1, m15, useWindows, exitMode = 'fixed', m1 = null) {
  const trades = [];
  let openUntil = -1;
  const startIdx = 220;
  for (let i = startIdx; i < m15.length - 1; i++) {
    if (i <= openUntil) continue;
    const bar = m15[i];
    if (useWindows && !inWindow(bar.t + 900)) continue; // entry decision at bar close
    const h1Closed = h1.filter((b) => b.t + 3600 <= bar.t + 900).slice(-200);
    const r = OT.smcAnalyze(h1Closed, m15.slice(i - 199, i + 1), { rr: RR, maxRiskPct: MAXRISK, requireBias: REQUIRE_BIAS, requireFvg: REQUIRE_FVG });
    const sig = r.signal;
    if (!sig || sig.time !== bar.t) continue; // only fresh triggers, like the bridge
    if (KIND && sig.kind !== KIND) continue;
    const entryBar = m15[i + 1];
    const entry = entryBar.o;
    const offset = entry - sig.entry;
    const sl = sig.sl + offset, tp = sig.tp + offset;
    const risk = Math.abs(entry - sl);
    if (!(risk > 0)) continue;

    if (exitMode === 'nanpin') {
      // SMC signal is the first entry; instead of a fixed SL, add positions
      // every NP_SPACING_R of adverse move (lot x NP_MULT each), take profit
      // when price returns NP_TP_R (initial-R units) past the weighted
      // average entry, hard-stop one spacing beyond the last add.
      const dir = sig.side === 'LONG' ? 1 : -1;
      const spacing = NP_SPACING_R * risk;
      const legs = [{ price: entry, w: 1 }];
      let exit = null, exitIdx = null, why = '';
      const sim = m1 ? m1.filter((b) => b.t >= entryBar.t && b.t < entryBar.t + 48 * 3600)
                     : m15.slice(i + 1, Math.min(m15.length, i + 1 + 192));
      for (let j = 0; j < sim.length; j++) {
        const b = sim[j];
        const advPrice = dir > 0 ? b.l : b.h;
        const favPrice = dir > 0 ? b.h : b.l;
        // Adds first (conservative: adverse path before favourable).
        let addedThisBar = false;
        while (legs.length <= NP_MAX &&
               dir * (advPrice - entry) <= -spacing * legs.length) {
          const lvl = entry - dir * spacing * legs.length;
          legs.push({ price: lvl, w: Math.pow(NP_MULT, legs.length) });
          addedThisBar = true;
        }
        const wSum = legs.reduce((a, l) => a + l.w, 0);
        const avg = legs.reduce((a, l) => a + l.price * l.w, 0) / wSum;
        const hardStop = entry - dir * spacing * (NP_MAX + 1);
        if (dir * (advPrice - hardStop) <= 0) { exit = hardStop; exitIdx = b.t; why = 'BASKET-SL'; break; }
        const tpPrice = avg + dir * NP_TP_R * risk;
        if (!(NP_STRICT && addedThisBar) && dir * (favPrice - tpPrice) >= 0) { exit = tpPrice; exitIdx = b.t; why = 'BASKET-TP'; break; }
        if (j === sim.length - 1) { exit = b.c; exitIdx = b.t; why = 'TIME'; }
      }
      const wSum = legs.reduce((a, l) => a + l.w, 0);
      const pnlUsdPerUnit = legs.reduce((a, l) => a + l.w * dir * (exit - l.price), 0);
      const pnlR = pnlUsdPerUnit / risk - COST * legs.length / risk;
      trades.push({ time: bar.t, side: sig.side, kind: sig.kind, fvg: sig.fvg,
        entry, sl, tp, exit, why: `${why}x${legs.length}`, risk, r: pnlR,
        bars: Math.round((exitIdx - bar.t) / 900) });
      openUntil = i + Math.ceil((exitIdx - bar.t) / 900);
      continue;
    }
    // Exit simulation. Modes: fixed (SL/TP only), partial-trail (half at 1R,
    // SL to breakeven, rest exits on 40% retrace from peak profit or TP),
    // partial-be (half at 1R + breakeven, rest to TP), trail (no partial).
    // Intrabar order is unknowable from OHLC: adverse moves are assumed first.
    const dir = sig.side === 'LONG' ? 1 : -1;
    let remaining = 1, realizedR = 0, peakR = 0, partialDone = false;
    let exit = null, exitIdx = null, why = '';
    const endJ = Math.min(m15.length, i + 1 + 96);
    for (let j = i + 1; j < endJ; j++) {
      const b = m15[j];
      const favR = dir * ((dir > 0 ? b.h : b.l) - entry) / risk;
      const advR = dir * ((dir > 0 ? b.l : b.h) - entry) / risk;
      const stopR = partialDone || exitMode === 'trail' && peakR >= 1
        ? Math.max(partialDone ? 0 : -1, exitMode.includes('trail') && peakR >= 1 ? peakR * 0.6 : -1)
        : -1;
      if (advR <= stopR) {
        realizedR += remaining * stopR;
        exit = entry + dir * stopR * risk; exitIdx = j;
        why = stopR <= -1 ? 'SL' : stopR === 0 ? 'BE' : 'TRAIL';
        remaining = 0; break;
      }
      if (!partialDone && exitMode.startsWith('partial') && favR >= 1) {
        realizedR += 0.5 * 1; remaining = 0.5; partialDone = true;
      }
      peakR = Math.max(peakR, favR);
      if (favR >= sig.rr) {
        realizedR += remaining * sig.rr;
        exit = tp; exitIdx = j; why = 'TP'; remaining = 0; break;
      }
      // Trailing check with the peak including this bar: if price already
      // retraced 40% from the peak within the same bar, exit at that level.
      if (exitMode.includes('trail') && peakR >= 1 && remaining > 0) {
        const trailR = Math.max(partialDone ? 0 : -1, peakR * 0.6);
        const closeR = dir * (b.c - entry) / risk;
        if (closeR <= trailR) {
          realizedR += remaining * trailR;
          exit = entry + dir * trailR * risk; exitIdx = j; why = 'TRAIL'; remaining = 0; break;
        }
      }
    }
    if (remaining > 0) {
      exitIdx = Math.min(m15.length - 1, i + 96);
      exit = m15[exitIdx].c; why = 'TIME';
      realizedR += remaining * dir * (exit - entry) / risk;
    }
    const pnlR = realizedR - COST / risk;
    trades.push({ time: bar.t, side: sig.side, kind: sig.kind, fvg: sig.fvg,
      entry, sl, tp, exit, why, risk, r: pnlR, bars: exitIdx - i });
    openUntil = exitIdx;
  }
  return trades;
}

function report(label, trades) {
  const n = trades.length;
  if (!n) { console.log(`\n== ${label}: no trades ==`); return; }
  const wins = trades.filter((t) => t.r > 0);
  const grossWin = wins.reduce((a, t) => a + t.r, 0);
  const grossLoss = -trades.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0);
  const totalR = trades.reduce((a, t) => a + t.r, 0);
  let peak = 0, equity = 0, maxDd = 0;
  for (const t of trades) { equity += t.r; peak = Math.max(peak, equity); maxDd = Math.max(maxDd, peak - equity); }
  const by = (key) => Object.entries(trades.reduce((m, t) => {
    (m[t[key]] = m[t[key]] || []).push(t); return m;
  }, {})).map(([k, v]) => `${k}: ${v.length} trades, ${v.reduce((a, t) => a + t.r, 0).toFixed(2)}R`).join(' / ');
  console.log(`\n== ${label} ==`);
  console.log(`trades ${n}  win ${(100 * wins.length / n).toFixed(1)}%  total ${totalR.toFixed(2)}R  avg ${(totalR / n).toFixed(3)}R/trade`);
  console.log(`profit factor ${grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : 'inf'}  max drawdown ${maxDd.toFixed(2)}R  exits ${Object.entries(trades.reduce((m, t) => (m[t.why] = (m[t.why] || 0) + 1, m), {})).map(([k, v]) => k + ' ' + v).join(' / ')}`);
  console.log(by('side'));
  console.log(by('kind'));
  if (LIST) for (const t of trades)
    console.log(`${fmtJst(t.time)} ${t.side} ${t.kind}${t.fvg ? '+FVG' : ''} entry ${t.entry.toFixed(2)} sl ${t.sl.toFixed(2)} tp ${t.tp.toFixed(2)} -> ${t.why} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R (${t.bars} bars)`);
}

const [h1, m15] = await Promise.all([fetchKlines('1h', DAYS), fetchKlines('15m', DAYS)]);
const m1 = NP_M1 ? await fetchKlines('1m', DAYS) : null;
if (m1) console.log(`M1 bars ${m1.length} (basket path simulation)`);
console.log(`${SYMBOL} backtest: last ${DAYS} days, cost $${COST}/trade, M15 bars ${m15.length}, H1 bars ${h1.length}`);
console.log(`period ${fmtJst(m15[220].t)} .. ${fmtJst(m15[m15.length - 1].t)}`);
const EXIT = opt('exit', 'all');
if (EXIT === 'all') {
  for (const mode of ['fixed', 'partial-trail', 'trail', 'nanpin'])
    report(`JST windows, exit=${mode}`, backtest(h1, m15, true, mode, m1));
  report('Full time, exit=partial-trail', backtest(h1, m15, false, 'partial-trail', m1));
} else {
  report(`JST windows, exit=${EXIT}`, backtest(h1, m15, true, EXIT, m1));
  report(`Full time, exit=${EXIT}`, backtest(h1, m15, false, EXIT, m1));
}
