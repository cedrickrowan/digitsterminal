/// <reference lib="webworker" />
// Background analysis Web Worker — keeps the FIFO ring buffer, higher-order
// Markov, entropy-decay, and time-seed math off the mobile UI thread so the
// live terminal ticks stay smooth on low-end devices (target < 5ms).
// Also runs the full Digits Navigator corrected engine (exact DP hit-count
// probabilities, M^D landing, fatigue filter, runs/KL/KS/AMI/LZW/CUSUM,
// dynamic lookback-sized buffer, Over/Under · Even/Odd · Rise/Fall horizon
// blocks, and the multi-market scanner snapshot evaluation).

import { DigitEngine, type EngineReport } from "./engine";
import { DigitsEngine, NAV_BUFFER_SIZE, NAV_THRESHOLDS_DEFAULT, type EngineResult } from "./navigator";
import { assetTypeOf, fusePreArrival, runPreArrivalAnalysis } from "./preArrival";
import { applyContextWeights, hmmState, poissonClusterWeights, priceEma, volatilityState } from "./marketContext";
import type { AppConfig, Market, NavRuleToggles, NavThresholds } from "./types";

type InMsg =
  | { type: "init"; lookback: number; seed: number[] }
  | { type: "lookback"; lookback: number }
  | { type: "tick"; digit: number; ts: number; tickId: number; quote: number; pip: number; cfg: AppConfig; rttMs?: number; sessionEdgePct?: number; sessionSettledCount?: number }
  | { type: "recompute"; cfg: AppConfig; rttMs?: number; sessionEdgePct?: number; sessionSettledCount?: number }  
  | { type: "reset"; lookback: number }
  | { type: "navSeed"; digits: number[]; prices?: number[]; size?: number }
  | { type: "navLookback"; size: number }
  | {
      type: "scanEval";
      id: number;
      symbol: string;
      digits: number[];
      prices: number[];
      pip: number;
      duration: number;
      market: Market;
      barrier: number;
      lookback?: number;
      rttMs: number;
      predictDigit?: number;
      navRules?: NavRuleToggles;
      navThresholds?: NavThresholds;
    };

type OutMsg =
  | { type: "report"; report: EngineReport }
  | { type: "nav"; result: EngineResult | null }
  | { type: "navStatus"; filled: number; size: number }
  | { type: "scanResult"; id: number; symbol: string; rttMs: number; result: EngineResult | null };

let engine: DigitEngine | null = null;
let navEngine: DigitsEngine | null = null;
const workerPrices: number[] = [];
const workerDeltas: number[] = [];
let lastTickMeta: { digit: number; ts: number; tickId: number; quote: number; pip: number; rttMs?: number } | null = null;
let lastCfg: AppConfig | null = null;
let lastUnifiedPrior: number[] | undefined;
let lastSessionEdgePct: number | undefined;
let lastSessionSettledCount: number | undefined;

const post = (msg: OutMsg) => (self as unknown as Worker).postMessage(msg);

/** Report navigator buffer seeding progress (filled / size) to the UI. */
const postNavStatus = () => {
  post({ type: "navStatus", filled: navEngine?.filled ?? 0, size: navEngine?.capacity ?? 0 });
};

/** Recreate the navigator when the requested buffer size differs while
 *  preserving existing buffered ticks & prices so seeding never resets to 0. */
const ensureNav = (size: number | undefined) => {
  const target = Math.round(size ?? NAV_BUFFER_SIZE);
  if (!navEngine || navEngine.capacity !== target) {
    const prev = navEngine;
    navEngine = new DigitsEngine(target);
    if (prev) navEngine.copyStateFrom(prev);
    postNavStatus();
  }
  return navEngine;
};

self.onmessage = (e: MessageEvent<InMsg>) => {
  const msg = e.data;
  switch (msg.type) {
    case "init":
      engine = new DigitEngine(msg.lookback);
      engine.seed(msg.seed);
      break;
    case "lookback":
      engine?.resizeLookback(msg.lookback);
      break;
    case "reset":
      engine = new DigitEngine(msg.lookback);
      navEngine = new DigitsEngine(msg.lookback);
      workerPrices.length = 0;
      workerDeltas.length = 0;
      lastTickMeta = null;
      lastUnifiedPrior = undefined;
      lastSessionEdgePct = undefined;
      lastSessionSettledCount = undefined;
      postNavStatus();
      break;
    case "recompute": {
      lastCfg = msg.cfg;
      if (!engine || !lastTickMeta) break;
      const report = engine.analyze(msg.cfg);
      const snap = engine.snapshot();
      let unifiedPrior: number[] | undefined;
      if (snap.length >= 20) {
        const base = new Array<number>(10);
        let baseSum = 0;
        for (let d = 0; d < 10; d++) {
          const v = 0.5 * (report.higherOrder.order2[d] ?? 0.1) + 0.5 * (report.higherOrder.order3[d] ?? 0.1);
          base[d] = Math.max(1e-4, v);
          baseSum += base[d];
        }
        for (let d = 0; d < 10; d++) base[d] /= baseSum;
        const ema = priceEma(workerPrices);
        const vol = volatilityState(workerDeltas);
        const hmm = hmmState(snap);
        const poissonW = poissonClusterWeights(snap);
        const ctxWeighted = applyContextWeights(base, {
          direction: ema.direction,
          volatility: vol.state,
          hmm: hmm.state,
          poissonWeights: poissonW,
        });
        const preHorizon = Math.max(0, Number(msg.cfg.navThresholds?.entryDelayTicks ?? 1)) + Math.max(1, msg.cfg.duration);
        const pre = runPreArrivalAnalysis(snap, workerDeltas, assetTypeOf(msg.cfg.symbol), preHorizon);
        unifiedPrior = pre.physics.ready ? fusePreArrival(ctxWeighted, pre.forecasts) : ctxWeighted;
      }
      lastUnifiedPrior = unifiedPrior?.slice();
      lastSessionEdgePct = msg.sessionEdgePct;
      lastSessionSettledCount = msg.sessionSettledCount;
      const nav = ensureNav(msg.cfg.lookback);
      const navResult = nav.calculate({
        price: lastTickMeta.quote,
        pip: lastTickMeta.pip,
        epoch: lastTickMeta.ts,
        tickId: lastTickMeta.tickId,
        duration: msg.cfg.duration,
        symbol: msg.cfg.symbol,
        rttMs: msg.rttMs ?? lastTickMeta.rttMs,
        digit: lastTickMeta.digit,
        market: msg.cfg.market,
        barrier: msg.cfg.barrier,
        predictDigit: msg.cfg.predictDigit,
        navRules: msg.cfg.navRules,
        navThresholds: {
          ...msg.cfg.navThresholds,
          entryDelayTicks: Number(msg.cfg.navThresholds?.entryDelayTicks ?? 1),
          botJumpTicks: Number(msg.cfg.navThresholds?.botJumpTicks ?? 3),
        },
        unifiedPrior,
        sessionEdgePct: msg.sessionEdgePct,
        sessionSettledCount: msg.sessionSettledCount,
        recomputeOnly: true,
        });

      post({ type: "nav", result: navResult ?? null });
      postNavStatus();
      break; 
    }
    case "navSeed": {
      // Rebuild digits from history without appending to the prior FIFO. Preserve
      // the price ring when history quotes are unavailable.
      const previous = navEngine;
      const target = Math.round(msg.size ?? previous?.capacity ?? NAV_BUFFER_SIZE);
      const nav = new DigitsEngine(target);
      if (previous) nav.copyStateFrom(previous);
      nav.seed(msg.digits.filter((d) => d >= 0 && d <= 9).slice(-nav.capacity));
      if (msg.prices && msg.prices.length > 0) nav.seedPrices(msg.prices.slice(-nav.capacity));
      navEngine = nav;
      postNavStatus();
      if (lastTickMeta && lastCfg) {
        const cleanDigits = msg.digits.filter((d) => d >= 0 && d <= 9);
        const seededLastDigit = cleanDigits.length > 0 ? cleanDigits[cleanDigits.length - 1] : lastTickMeta.digit;
        const seededLastPrice = msg.prices && msg.prices.length > 0 ? msg.prices[msg.prices.length - 1] : lastTickMeta.quote;
        const res = nav.calculate({
          price: seededLastPrice,
          pip: lastTickMeta.pip,
          epoch: lastTickMeta.ts,
          tickId: lastTickMeta.tickId,
          duration: lastCfg.duration,
          symbol: lastCfg.symbol,
          rttMs: lastTickMeta.rttMs,
          digit: seededLastDigit,
          market: lastCfg.market,
          barrier: lastCfg.barrier,
          predictDigit: lastCfg.predictDigit,
          navRules: lastCfg.navRules,
          navThresholds: {
            ...lastCfg.navThresholds,
            entryDelayTicks: Number(lastCfg.navThresholds?.entryDelayTicks ?? 1),
            botJumpTicks: Number(lastCfg.navThresholds?.botJumpTicks ?? 3),
          },
          unifiedPrior: lastUnifiedPrior,
          sessionEdgePct: lastSessionEdgePct,
          sessionSettledCount: lastSessionSettledCount,
          recomputeOnly: true,
        });
        post({ type: "nav", result: res ?? null });
      }
      break;
    }
    case "navLookback": {
      // Resize navigator while keeping existing buffered ticks & prices intact, and recompute immediately.
      const nav = ensureNav(msg.size);
      postNavStatus();
      if (lastTickMeta && lastCfg) {
        const res = nav.calculate({
          price: lastTickMeta.quote,
          pip: lastTickMeta.pip,
          epoch: lastTickMeta.ts,
          tickId: lastTickMeta.tickId,
          duration: lastCfg.duration,
          symbol: lastCfg.symbol,
          rttMs: lastTickMeta.rttMs,
          digit: lastTickMeta.digit,
          market: lastCfg.market,
          barrier: lastCfg.barrier,
          predictDigit: lastCfg.predictDigit,
          navRules: lastCfg.navRules,
          navThresholds: {
            ...lastCfg.navThresholds,
            entryDelayTicks: Number(lastCfg.navThresholds?.entryDelayTicks ?? 1),
            botJumpTicks: Number(lastCfg.navThresholds?.botJumpTicks ?? 3),
          },
          unifiedPrior: lastUnifiedPrior,
          sessionEdgePct: lastSessionEdgePct,
          sessionSettledCount: lastSessionSettledCount,
          recomputeOnly: true,
        });
        post({ type: "nav", result: res ?? null });
      }
      break;
    }
    case "scanEval": {
      // Multi-market scanner: evaluate a fetched history snapshot on a
      // dedicated throwaway engine (the live buffer is never touched).
      const digits = msg.digits.filter((d) => d >= 0 && d <= 9);
      let result: EngineResult | null = null;
      const requestedLookback = Math.min(2000, Math.max(2, Math.round(msg.lookback ?? digits.length)));
      const targetLookback = Math.min(digits.length, requestedLookback);
      if (targetLookback >= 2) {
        const scanDigits = digits.slice(-targetLookback);
        const scanPrices = msg.prices.slice(-targetLookback);
        const scanEngine = new DigitsEngine(targetLookback);
        const deltas: number[] = [];
        for (let i = 1; i < scanPrices.length; i++) {
          deltas.push(Math.abs(scanPrices[i] - scanPrices[i - 1]));
        }
        let unifiedPrior: number[] | undefined;
        if (scanDigits.length >= 20) {
          const tmpEng = new DigitEngine(targetLookback);
          tmpEng.seed(scanDigits);
          const rep = tmpEng.analyze({
            symbol: msg.symbol,
            market: msg.market,
            duration: msg.duration,
            barrier: msg.barrier,
            predictDigit: msg.predictDigit ?? 0,
            lookback: targetLookback,
            mode: "simulated",
            stake: 1,
            latencyOffsetMs: 0,
            safePingMs: 350,
            safeGapMs: 3000,
          } as unknown as AppConfig);
          const base = new Array<number>(10);
          let baseSum = 0;
          for (let d = 0; d < 10; d++) {
            const v = 0.5 * (rep.higherOrder.order2[d] ?? 0.1) + 0.5 * (rep.higherOrder.order3[d] ?? 0.1);
            base[d] = Math.max(1e-4, v);
            baseSum += base[d];
          }
          for (let d = 0; d < 10; d++) base[d] /= baseSum;
          const ema = priceEma(scanPrices);
          const vol = volatilityState(deltas);
          const hmm = hmmState(scanDigits);
          const poissonW = poissonClusterWeights(scanDigits);
          const ctxWeighted = applyContextWeights(base, {
            direction: ema.direction,
            volatility: vol.state,
            hmm: hmm.state,
            poissonWeights: poissonW,
          });
          const preHorizon = Math.max(0, Number(msg.navThresholds?.entryDelayTicks ?? 1)) + Math.max(1, msg.duration);
          const pre = runPreArrivalAnalysis(scanDigits, deltas, assetTypeOf(msg.symbol), preHorizon);
          unifiedPrior = pre.physics.ready ? fusePreArrival(ctxWeighted, pre.forecasts) : ctxWeighted;
        }
         result = scanEngine.evaluateSnapshot(scanDigits, scanPrices, {
          price: scanPrices[scanPrices.length - 1] ?? 0,
          pip: msg.pip,
          epoch: 0,
          duration: msg.duration,
          symbol: msg.symbol,
          rttMs: msg.rttMs,
          market: msg.market,
          barrier: msg.barrier,
          predictDigit: msg.predictDigit,
          navRules: msg.navRules,
          navThresholds: {
            ...NAV_THRESHOLDS_DEFAULT,
            ...(msg.navThresholds ?? {}),
            // If empty, safety defaults to 1 tick. Otherwise, it obeys your input field perfectly!
            entryDelayTicks: Number(msg.navThresholds?.entryDelayTicks ?? 1),
            botJumpTicks: Number(msg.navThresholds?.botJumpTicks ?? 3),
          },
          unifiedPrior,
        });
      }
      post({ type: "scanResult", id: msg.id, symbol: msg.symbol, rttMs: msg.rttMs, result });
      break;
    }
      case "tick": {
       lastTickMeta = { digit: msg.digit, ts: msg.ts, tickId: msg.tickId, quote: msg.quote, pip: msg.pip, rttMs: msg.rttMs };
       lastCfg = msg.cfg;
      const activeLookback = Math.max(2, Math.round(msg.cfg.lookback || 100));
      if (!engine) engine = new DigitEngine(activeLookback);
      engine.push(msg.digit, msg.ts);
      const report = engine.analyze(msg.cfg);
      post({ type: "report", report });

       // Track live prices & deltas inside worker scaled to active Lookback
      if (Number.isFinite(msg.quote) && msg.quote > 0) {
        if (workerPrices.length > 0) {
          workerDeltas.push(Math.abs(msg.quote - workerPrices[workerPrices.length - 1]));
          while (workerDeltas.length > activeLookback) workerDeltas.shift();
        }
        workerPrices.push(msg.quote);
        while (workerPrices.length > activeLookback) workerPrices.shift();
      }

      // Build unified 10-digit prior from Engine + MarketContext + Pre-Arrival Physics (at exact msg.cfg.duration)
      const snap = engine.snapshot();
      let unifiedPrior: number[] | undefined;
      if (snap.length >= 20) {
        const base = new Array<number>(10);
        let baseSum = 0;
        for (let d = 0; d < 10; d++) {
          const v = 0.5 * (report.higherOrder.order2[d] ?? 0.1) + 0.5 * (report.higherOrder.order3[d] ?? 0.1);
          base[d] = Math.max(1e-4, v);
          baseSum += base[d];
        }
        for (let d = 0; d < 10; d++) base[d] /= baseSum;

        const ema = priceEma(workerPrices);
        const vol = volatilityState(workerDeltas);
        const hmm = hmmState(snap);
        const poissonW = poissonClusterWeights(snap);
        const ctxWeighted = applyContextWeights(base, {
          direction: ema.direction,
          volatility: vol.state,
          hmm: hmm.state,
          poissonWeights: poissonW,
        });
         const preHorizon = Math.max(0, Number(msg.cfg.navThresholds?.entryDelayTicks ?? 1)) + Math.max(1, msg.cfg.duration);
        const pre = runPreArrivalAnalysis(snap, workerDeltas, assetTypeOf(msg.cfg.symbol), preHorizon);
        unifiedPrior = pre.physics.ready ? fusePreArrival(ctxWeighted, pre.forecasts) : ctxWeighted;
      }

            // Digits Navigator corrected engine — full calculation per tick with explicit threshold mappings.
      const nav = ensureNav(msg.cfg.lookback);
      const navResult = nav.calculate({
        price: msg.quote,
        pip: msg.pip,
        epoch: msg.ts,
        tickId: msg.tickId,
        duration: msg.cfg.duration,
        symbol: msg.cfg.symbol,
        rttMs: msg.rttMs,
        digit: msg.digit,
        market: msg.cfg.market,
        barrier: msg.cfg.barrier,
        predictDigit: msg.cfg.predictDigit,
        navRules: msg.cfg.navRules,
        navThresholds: {
          ...msg.cfg.navThresholds,
          // Explicitly lock values to ensure your custom entry delay and jump cadences pass without truncation
          entryDelayTicks: Number(msg.cfg.navThresholds?.entryDelayTicks ?? 1),
          botJumpTicks: Number(msg.cfg.navThresholds?.botJumpTicks ?? 3),
        },
                unifiedPrior,
        sessionEdgePct: msg.sessionEdgePct,
        sessionSettledCount: msg.sessionSettledCount,
      });
      if (navResult) {
        post({ type: "nav", result: navResult });
        } else {
        // Explicitly clear stale READY state when the navigator has no result.
        post({ type: "nav", result: null });
        postNavStatus();
      }
      break;
    }
  }
};

export {}; // ensure module scope

