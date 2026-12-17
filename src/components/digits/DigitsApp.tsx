import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Subject } from "rxjs";
import { DerivClient, decimalsForSymbol, type AuthInfo, type ConnState } from "@/lib/deriv/derivClient";
import { fetchScanHistories } from "@/lib/deriv/scanner";
import { SYMBOLS } from "@/lib/deriv/types";
import { DigitRing, FloatRing } from "@/lib/deriv/ring";
import { loadConfig, loadToken, saveConfig, saveToken } from "@/lib/deriv/storage";
import type { AppConfig, NetHealth, Signal } from "@/lib/deriv/types";
import {
  biasIndex,
  chiSquaredIndependence,
  chiSquaredUniform,
  coldProb,
  ensemblePredict,
  entropyZ,
  frequencies,
  gapsSinceLast,
  hotCold,
  markov1,
  riseFall,
  shannonEntropy,
  splitStats,
  topNgrams,
  sequenceFollowups,
} from "@/lib/deriv/stats";
import type { EngineReport } from "@/lib/deriv/engine";
import {
  applyContextWeights,
  hmmState,
  poissonClusterWeights,
  priceEma,
  volatilityState,
} from "@/lib/deriv/marketContext";
import {
  assetTypeOf,
  fusePreArrival,
  runPreArrivalAnalysis,
} from "@/lib/deriv/preArrival";
import { beep, unlockAudio } from "@/lib/deriv/audio";

import { signOut } from "./LoginScreen";
import { NetworkBadge } from "./NetworkBadge";
import { Controls } from "./Controls";
import { DigitGrid } from "./DigitGrid";
import { RecentTicks } from "./RecentTicks";
import { StatsPanel } from "./StatsPanel";
import { SignalsLog } from "./SignalsLog";
import { PredictedDigit } from "./PredictedDigit";
import { MarkovMatrix } from "./MarkovMatrix";
import { EnsemblePanel } from "./EnsemblePanel";
import { SplitPanel } from "./SplitPanel";
import { PatternsPanel } from "./PatternsPanel";
import { EngineLog } from "./EngineLog";
import { PreArrivalPanel } from "./PreArrivalPanel";
import { NavigatorPanel } from "./NavigatorPanel";
import { ScannerPanel, type ScanRow } from "./ScannerPanel";
import { DigitBadges } from "./DigitBadges";
import { SessionScorecard } from "./SessionScorecard";
import type { EngineResult } from "@/lib/deriv/navigator";
import { isFeedSafe, isNavigatorAlertEligible } from "@/lib/deriv/alertSafety";

const MAX_BUFFER = 2000;

export default function DigitsApp() {
  const [cfg, setCfg] = useState<AppConfig>(() => loadConfig());
  const selectedSymbolRef = useRef(cfg.symbol);
  const subscriptionKeyRef = useRef<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [connState, setConnState] = useState<ConnState>("connecting");
  const [connDetail, setConnDetail] = useState("");
  const [armed, setArmed] = useState(false);
  const [flash, setFlash] = useState(false);
  const [pingMs, setPingMs] = useState(0);
  const [driftMs, setDriftMs] = useState(0);
  const [stale, setStale] = useState(false);
  const connectedRef = useRef(connected);
  const staleRef = useRef(stale);
  connectedRef.current = connected;
  staleRef.current = stale;
  const [signals, setSignals] = useState<Signal[]>([]);
  const sessionStatsRef = useRef<{ edgePct: number; settled: number }>({ edgePct: 0, settled: 0 });
    useEffect(() => {
    const resolved = signals.filter((s) => s.result === "win" || s.result === "loss");
    if (resolved.length === 0) {
      sessionStatsRef.current = { edgePct: 0, settled: 0 };
      return;
    }
    const wins = resolved.reduce((a, s) => a + (s.result === "win" ? 1 : 0), 0);
    const realized = wins / resolved.length;
    const fallbackExpected = (s: Signal): number => {
      const m = s.market ?? "matches";
      if (m === "differs") return 0.9;
      if (m === "evenodd" || m === "risefall") return 0.5;
      if (m === "overunder") {
        const sideStr = typeof s.side === "string" ? s.side.trim().toUpperCase() : "";
        const match = sideStr.match(/(\d)/);
        const b = match ? Number(match[1]) : Math.max(0, Math.min(9, Math.round(Number(s.predicted ?? 4))));
        return sideStr.includes("UNDER") ? b / 10 : (9 - b) / 10;
      }
      return 0.1;
    };
    const expected =
      resolved.reduce(
        (a, s) => a + (typeof s.expected === "number" && Number.isFinite(s.expected) ? s.expected : fallbackExpected(s)),
        0,
      ) / resolved.length;
    sessionStatsRef.current = { edgePct: (realized - expected) * 100, settled: resolved.length };
  }, [signals]);
  const [lastPrice, setLastPrice] = useState<number | null>(null);
  const [openEntry, setOpenEntry] = useState<{ price: number; tick: number } | null>(null);
  const [matched, setMatched] = useState(false);
  const [, forceRender] = useState(0);
  const [token] = useState<string>(() => loadToken());
  const [, setAuth] = useState<AuthInfo | null>(null);

  // ---- Persistent circular byte buffers (never touched by React renders) ----
  const bufRef = useRef<DigitRing | null>(null);
  if (!bufRef.current) bufRef.current = new DigitRing(MAX_BUFFER);
  const gapsRef = useRef<FloatRing | null>(null);
  if (!gapsRef.current) gapsRef.current = new FloatRing(16);
  const priceSeriesRef = useRef<FloatRing | null>(null);
  if (!priceSeriesRef.current) priceSeriesRef.current = new FloatRing(MAX_BUFFER);
  const navigatorPriceRef = useRef<FloatRing | null>(null);
  if (!navigatorPriceRef.current) navigatorPriceRef.current = new FloatRing(MAX_BUFFER);
  const priceDeltasRef = useRef<FloatRing | null>(null);
  if (!priceDeltasRef.current) priceDeltasRef.current = new FloatRing(MAX_BUFFER);

  const lastArrivalRef = useRef<number>(0);
  const lastEpochRef = useRef<number>(0);
  const totalTicksRef = useRef(0);
  const sessionStartTickRef = useRef(0);
  const lastPriceRef = useRef(0);
  const pingMedianRef = useRef<number[]>([]);
  const healthRef = useRef<NetHealth>("yellow");
  const clientRef = useRef<DerivClient | null>(null);
  const cfgRef = useRef(cfg);
  const armedRef = useRef(armed);
  const pendingSimRef = useRef<Array<{
    id: number;
    entryTick: number;
    entryLocked: boolean;
    duration: number;
    contractIndex: number;
    checkTicks: number[];
    predicted: number;
    entryPrice: number;
    market: AppConfig["market"];
    barrier: number;
    side?: "OVER" | "UNDER" | "EVEN" | "ODD" | "RISE" | "FALL";
  }>>([]);
    const renderScheduled = useRef(false);
  // Background analysis engine (Web Worker) + reactive tick stream
  const workerRef = useRef<Worker | null>(null);
  const tickStreamRef = useRef<Subject<{ digit: number; ts: number; tickId: number; rtt: number; quote: number; pip: number }> | null>(null);
  const hiddenSinceRef = useRef<number>(0);
  const [engineReport, setEngineReport] = useState<EngineReport | null>(null);
  const [engineLog, setEngineLog] = useState<string[]>([]);
  // Digits Navigator corrected engine — exact DP probabilities per tick.
  const [navResult, setNavResult] = useState<EngineResult | null>(null);
  // Navigator buffer seeding progress (dynamic lookback-sized buffer).
  const [navStatus, setNavStatus] = useState<{ filled: number; size: number }>({ filled: 0, size: 100 });
  // Multi-market scanner state.
  const [scanRows, setScanRows] = useState<ScanRow[]>([]);
  const [scanning, setScanning] = useState(false);
  const scanningRef = useRef(false);
  const scanPendingRef = useRef(0);
   const navReadyAtRef = useRef(0); // performance.now() of the last READY alert
  const navWasReadyRef = useRef(false);
  const navResultRef = useRef<EngineResult | null>(null);
  const lastAppliedNavTickIdRef = useRef(0);
  // Execution diagnostics — post-tick timing variance vs the scheduled fire.
  const [execDiag, setExecDiag] = useState<string[]>([]);
  const nextFireAtRef = useRef<number>(0); // performance.now() target for next scheduled fire
  const fireTimerRef = useRef<number | null>(null);
  const alertTickIdRef = useRef(0);
   // FIFO sequential tick queue — ensures polling batches and rapid bursts
  // feed every tick in exact order to both the Worker and resolveSims,
  // while keeping UI rendering throttled separately via scheduleRender().
  const pendingTicksRef = useRef<Array<{ digit: number; quote: number; arrival: number; epoch: number; tickId: number; isStale: boolean }>>([]);
  const queueScheduledRef = useRef(false);
  // ticker for countdown updates
  const [tick, setTick] = useState(0);
  const driftMsRef = useRef(0);

  useEffect(() => { cfgRef.current = cfg; saveConfig(cfg); }, [cfg]);
  useEffect(() => { armedRef.current = armed; }, [armed]);

  const [theme, setTheme] = useState<"dark" | "light">("dark");
  useEffect(() => {
    const t = localStorage.getItem("cdt-theme");
    if (t === "light") setTheme("light");
  }, []);
  useEffect(() => {
    document.documentElement.classList.toggle("light", theme === "light");
    localStorage.setItem("cdt-theme", theme);
  }, [theme]);

  // Countdown ticker at 30fps for smooth live timing on mobile displays.
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => (t + 1) & 0x3fffffff), 33);
    return () => clearInterval(id);
  }, []);

  const cancelLeadUpFire = useCallback(() => {
    if (fireTimerRef.current !== null) {
      window.clearTimeout(fireTimerRef.current);
      fireTimerRef.current = null;
    }
    nextFireAtRef.current = 0;
  }, []);

    /** SINGLE legacy lead-up scheduler — the only place an audible fire is
   *  scheduled. Target = next expected tick arrival − (ping + drift +
   *  configured latency offset), on performance.now() so wall-clock jitter
   *  can't skew it. One pending fire at a time: re-armed clears the old
   *  timer, so a navigator READY and a legacy trigger can never double-beep. */
  const scheduleLeadUpFire = useCallback(() => {
    // Safety guard: do not schedule audio beeps if the ring buffer hasn't received ticks yet
    if (!gapsRef.current || gapsRef.current.length === 0 || totalTicksRef.current === 0) return;
    
    const cfgNow = cfgRef.current;
    const now = performance.now();
    const interval = cadenceOf(cfgNow.symbol, gapsRef.current?.median() ?? 0);
    const sinceLast = lastArrivalRef.current ? now - lastArrivalRef.current : 0;
    const nextTickIn = Math.max(0, interval - sinceLast);
    const ping = medianOf(pingMedianRef.current);
    const drift = Math.abs(driftMsRef.current);
    const lag = cfgNow.latencyOffsetMs;
    const target = now + Math.max(0, nextTickIn - ping - drift - lag);
    cancelLeadUpFire();
    nextFireAtRef.current = target;
    fireTimerRef.current = window.setTimeout(() => {
      fireTimerRef.current = null;
      const currentNav = navResultRef.current;
      const elapsedSinceReady = navWasReadyRef.current && navReadyAtRef.current > 0
        ? performance.now() - navReadyAtRef.current
        : Number.POSITIVE_INFINITY;
      const currentInterval = cadenceOf(cfgRef.current.symbol, gapsRef.current?.median() ?? 0);
      const currentSinceTick = lastArrivalRef.current
        ? performance.now() - lastArrivalRef.current
        : currentInterval;
      const currentBuyWindow = currentInterval - currentSinceTick - cfgRef.current.latencyOffsetMs;
      const currentPing = medianOf(pingMedianRef.current);
      const currentCfg = cfgRef.current;
      const currentGapBudget = Math.max(
        currentCfg.safeGapMs,
        cadenceOf(currentCfg.symbol, gapsRef.current?.median() ?? 0) * 1.6,
      );
            const feedSafe = isFeedSafe({
        connected: connectedRef.current,
        staleGap: staleRef.current,
        symbol: currentCfg.symbol,
        rttMs: medianOf(pingMedianRef.current),
        lastArrivalAt: lastArrivalRef.current,
        now: performance.now(),
        gapBudgetMs: currentGapBudget,
      });
      if (
        !armedRef.current ||
        !feedSafe ||
        !currentNav ||
        currentNav.alertDecision !== "READY / MANUAL ALERT" ||
        elapsedSinceReady >= (currentNav.executionCutoffMs ?? 600) ||
        currentBuyWindow <= 0 ||
        currentPing <= 0 ||
        currentPing >= currentNav.pingThresholdMs
      ) {
        nextFireAtRef.current = 0;
        return;
      }

      const actual = performance.now();
      const variance = actual - target;
      beep();
      setFlash(true);
      setTimeout(() => setFlash(false), 180);
      setExecDiag((prev) => {
        const line = `fire · Δ${variance >= 0 ? "+" : ""}${variance.toFixed(1)}ms · ping ${ping.toFixed(0)} · drift ${drift.toFixed(0)} · lag ${lag}`;
        const next = prev.length >= 30 ? prev.slice(-29) : prev.slice();
        next.push(line);
        return next;
      });
    }, Math.max(0, target - now));
  }, [cancelLeadUpFire]);

  // Spin up the analysis Web Worker + RxJS tick stream once. The worker owns
  // the FIFO ring buffer, higher-order Markov, entropy-decay and time-seed
  // math so the mobile UI thread stays free.
  useEffect(() => {
    const worker = new Worker(new URL("../../lib/deriv/analysisWorker.ts", import.meta.url), {
      type: "module",
    });
    workerRef.current = worker;
    worker.postMessage({ type: "init", lookback: cfgRef.current.lookback, seed: [] });
    worker.onmessage = (e: MessageEvent<{
      type: string;
      report?: EngineReport;
      result?: EngineResult | null;
      filled?: number;
      size?: number;
      symbol?: string;
      rttMs?: number;
    }>) => {
      if (e.data?.type === "report" && e.data.report) {
        const report = e.data.report;
        setEngineReport(report);
        setEngineLog((prev) => {
          const next = prev.length >= 60 ? prev.slice(-59) : prev.slice();
          next.push(report.log);
          return next;
        });
        return;
      }
      if (e.data?.type === "navStatus") {
        setNavStatus({ filled: e.data.filled ?? 0, size: e.data.size ?? 0 });
        if ((e.data.filled ?? 0) < (e.data.size ?? 0)) {
          cancelLeadUpFire();
          navResultRef.current = null;
          navWasReadyRef.current = false;
          navReadyAtRef.current = 0;
          setNavResult(null);
        }
        return;
      }
      if (e.data?.type === "scanResult" && e.data.symbol) {
        const symbol = e.data.symbol;
        const rttMs = e.data.rttMs ?? 0;
        const result = e.data.result ?? null;
        const latencyOk = rttMs > 0 && rttMs < pingLimitFor(symbol);
        setScanRows((prev) =>
          prev.map((r) =>
            r.symbol === symbol
              ? {
                  ...r,
                  pending: false,
                  ok: !!result,
                  error: result ? undefined : "no signal",
                  score: result?.marketScore ?? 0,
                  edge: result?.marketEdge ?? 0,
                  recProb: result?.marketRecProb ?? 0,
                  action: result?.marketAction ?? "",
                  rttMs,
                  latencyOk,
                }
              : r,
          ),
        );
        scanPendingRef.current = Math.max(0, scanPendingRef.current - 1);
        if (scanPendingRef.current === 0) {
          scanningRef.current = false;
          setScanning(false);
        }
        return;
      }
      if (e.data?.type === "nav") {
        const nav = e.data.result ?? null;
        if (nav && nav.tickId > 0 && nav.tickId < lastAppliedNavTickIdRef.current) return;
        if (nav && nav.tickId > 0) lastAppliedNavTickIdRef.current = nav.tickId;
        if (nav) {
          setNavStatus({ filled: nav.bufferFilled, size: nav.bufferSize });
        }
        const currentCfg = cfgRef.current;

        const currentGapBudget = Math.max(
          currentCfg.safeGapMs,
          cadenceOf(currentCfg.symbol, gapsRef.current?.median() ?? 0) * 1.6,
        );
        const feedSafe = isFeedSafe({
          connected: connectedRef.current,
          staleGap: staleRef.current,
          symbol: currentCfg.symbol,
          rttMs: medianOf(pingMedianRef.current),
          lastArrivalAt: lastArrivalRef.current,
          now: performance.now(),
          gapBudgetMs: currentGapBudget,
        });
        const wasReady = navWasReadyRef.current;
        const ready = isNavigatorAlertEligible(nav, currentCfg, feedSafe, totalTicksRef.current);
        const displayNav =
          nav && !feedSafe && nav.alertDecision === "READY / MANUAL ALERT"
            ? { ...nav, alertDecision: "HOLD / UNSAFE LATENCY" as const }
            : nav;
        navResultRef.current = displayNav;
        setNavResult(displayNav);
        
        // Only act on a result computed for the newest tick; a result that arrives after
        // later ticks were already counted would beep late and shift the entry schedule.
        const navIsCurrent = !!nav && nav.tickId === totalTicksRef.current;
        if (ready && navIsCurrent) {
          navReadyAtRef.current = performance.now();
          alertTickIdRef.current = nav?.tickId ?? 0;
          navWasReadyRef.current = true;
          const isAlertAudioMarket = currentCfg.market === "matches" || currentCfg.market === "differs";
          const sinceTickMs = lastArrivalRef.current
            ? performance.now() - lastArrivalRef.current
            : Number.POSITIVE_INFINITY;
          const buyWindowMs =
            cadenceOf(currentCfg.symbol, gapsRef.current?.median() ?? 0) -
            sinceTickMs -
            currentCfg.latencyOffsetMs;
          if (!wasReady && armedRef.current && feedSafe && isAlertAudioMarket && buyWindowMs > 0) {
            cancelLeadUpFire();
            beep();
            setFlash(true);
            window.setTimeout(() => setFlash(false), nav?.executionCutoffMs ?? 600);
          }
         if (!wasReady && pendingSimRef.current.length === 0 && (currentCfg.mode === "alert" || (armedRef.current && feedSafe))) {
            const sigId = Date.now() + Math.random();
            const fairRuns = Math.min(20, Math.max(1, Math.floor(Number(currentCfg.navThresholds?.maxContracts ?? 5))));
            const fairSingle =
              currentCfg.market === "matches" ? 0.1
              : currentCfg.market === "differs" ? 0.9
              : currentCfg.market === "overunder"
                ? ((nav?.marketAction ?? "").toUpperCase().includes("UNDER") ? currentCfg.barrier / 10 : (9 - currentCfg.barrier) / 10)
                : 0.5;
            const fairClusterExpected = 1 - Math.pow(1 - fairSingle, fairRuns);
            const entryPrice = lastPriceRef.current;
            const actionUpper = (nav?.marketAction ?? "").toUpperCase();
            const side: "OVER" | "UNDER" | "EVEN" | "ODD" | "RISE" | "FALL" | undefined =
              actionUpper.includes("OVER") ? "OVER"
              : actionUpper.includes("UNDER") ? "UNDER"
              : actionUpper.includes("EVEN") ? "EVEN"
              : actionUpper.includes("ODD") ? "ODD"
              : actionUpper.includes("RISE") ? "RISE"
              : actionUpper.includes("FALL") ? "FALL"
              : undefined;
            const entryDelay = Math.max(0, Number(currentCfg.navThresholds?.entryDelayTicks ?? 1));
            const botJump = Math.max(0, Number(currentCfg.navThresholds?.botJumpTicks ?? 3));
            const maxRuns = Math.min(20, Math.max(1, Math.floor(Number(currentCfg.navThresholds?.maxContracts ?? 5))));
            const dur = Math.max(1, currentCfg.duration);
            const signalTick = nav!.tickId;
            const entryTick = signalTick + entryDelay;
            const firstSettle = entryTick + dur;
            const checkTicks: number[] = [];
            for (let c = 0; c < maxRuns; c++) {
              checkTicks.push(firstSettle + c * (botJump + dur));
            }
            pendingSimRef.current.push({
              id: sigId,
              entryTick,
              entryLocked: entryDelay === 0,
              duration: dur,
              contractIndex: 1,
              checkTicks,
              predicted: nav!.navTargetDigit,
              entryPrice,
              market: currentCfg.market,
              barrier: currentCfg.barrier,
              side,
            });
            setOpenEntry({ price: entryPrice, tick: signalTick });
            setMatched(false);
            setSignals((prev) => [
              ...prev.slice(-999),
              {
                id: sigId,
                ts: Date.now(),
                reason: `${currentCfg.mode.toUpperCase()} · ${nav!.marketAction || currentCfg.market} (${maxRuns}C) · edge ${(nav!.marketEdge * 100).toFixed(1)}%`,
                predicted: nav!.navTargetDigit,
                market: currentCfg.market,
                side: nav!.marketAction || side,
                expected: fairClusterExpected,
                mode: currentCfg.mode,
                pip: clientRef.current?.getPipSize() ?? decimalsForSymbol(currentCfg.symbol),
                entryPrice,
                entryTick: signalTick,
              },
            ]);
          }
       } else if (ready) {
          // READY but computed for an older tick: skip it, the newer tick's result follows.
        } else if (!ready && navWasReadyRef.current) {
          cancelLeadUpFire();
          navReadyAtRef.current = 0;
          navWasReadyRef.current = false;
        } else if (!ready) {
          cancelLeadUpFire();
        }
      }
    };

    const stream = new Subject<{ digit: number; ts: number; tickId: number; rtt: number; quote: number; pip: number }>();
    tickStreamRef.current = stream;
    const sub = stream.subscribe(({ digit, ts, tickId, rtt, quote, pip }) => {
      worker.postMessage({
        type: "tick",
        digit,
        ts,
        tickId,
        cfg: cfgRef.current,
        rttMs: rtt,
        quote,
        pip,
        sessionEdgePct: sessionStatsRef.current.edgePct,
        sessionSettledCount: sessionStatsRef.current.settled,
      });
    });
    return () => {
      cancelLeadUpFire();
      sub.unsubscribe();
      stream.complete();
      worker.terminate();
      workerRef.current = null;
      tickStreamRef.current = null;
    };
  }, [cancelLeadUpFire, scheduleLeadUpFire]);

  // Notify the worker when the user changes lookback: both analysis buffers
  // resize and the navigator is re-seeded from the main-thread ring.
  useEffect(() => {
    const targetLookback = Math.min(MAX_BUFFER, Math.max(2, Math.round(cfg.lookback || 100)));
    workerRef.current?.postMessage({ type: "lookback", lookback: targetLookback });
    workerRef.current?.postMessage({ type: "navLookback", size: targetLookback });
    const seed = bufRef.current!.lastN(targetLookback);
    if (seed.length > 0) {
      workerRef.current?.postMessage({
        type: "navSeed",
        digits: seed,
        prices: navigatorPriceRef.current?.toArray().slice(-targetLookback) ?? [],
        size: targetLookback,
      });
    }
  }, [cfg.lookback, connected]);

    useEffect(() => {
    workerRef.current?.postMessage({
      type: "recompute",
      cfg,
      rttMs: medianOf(pingMedianRef.current),
      sessionEdgePct: sessionStatsRef.current.edgePct,
      sessionSettledCount: sessionStatsRef.current.settled,
    });
  }, [cfg]);
  const scheduleRender = useCallback(() => {
    if (renderScheduled.current) return;
    renderScheduled.current = true;
    setTimeout(() => {
      renderScheduled.current = false;
      forceRender((x) => (x + 1) & 0x3fffffff);
    }, 120);
  }, []);

    const pushSignal = useCallback((s: Signal) => {
    setSignals((prev) => [...prev.slice(-999), s]);
  }, []);

  /** Hard reset of every analysis buffer — used on symbol change so a new
   *  volatility never inherits the previous instrument's statistics. */
  const resetAnalysis = useCallback(() => {
    bufRef.current!.reset();
    gapsRef.current!.reset();
    priceSeriesRef.current!.reset();
    navigatorPriceRef.current!.reset();
    priceDeltasRef.current!.reset();
    lastArrivalRef.current = 0;
    lastEpochRef.current = 0;
    totalTicksRef.current = 0;
    sessionStartTickRef.current = 0;
    lastPriceRef.current = 0;
    pendingTicksRef.current = [];
    if (pendingSimRef.current.length > 0) {
      const voidIds = new Set(pendingSimRef.current.map((p) => p.id));
      setSignals((prev) =>
        prev.map((s) =>
          voidIds.has(s.id)
            ? { ...s, entryPrice: undefined, reason: `${s.reason} · voided (reset)` }
            : s,
        ),
      );
    }
    pendingSimRef.current = [];
    setNavResult(null);
    navReadyAtRef.current = 0;
    navWasReadyRef.current = false;
    navResultRef.current = null;
    lastAppliedNavTickIdRef.current = 0;
    cancelLeadUpFire();
    setOpenEntry(null);
    setMatched(false);
    setLastPrice(null);
    setStale(false);
    workerRef.current?.postMessage({ type: "reset", lookback: cfgRef.current.lookback });
    scheduleRender();
  }, [cancelLeadUpFire, scheduleRender]);
  
  
    const resolveSims = useCallback((tickDigit: number, tickPrice: number, tickIdx: number) => {
    const remaining: typeof pendingSimRef.current = [];
    const resolved: Array<{ id: number; result: "win" | "loss"; winContract?: number; digit: number; exitPrice: number; exitTick: number }> = [];
    const lockedEntries: Array<{ id: number; entryPrice: number; entryTick: number }> = [];

    for (const item of pendingSimRef.current) {
      let p = item;
      if (!p.entryLocked && tickIdx >= p.entryTick) {
        p = { ...p, entryPrice: tickPrice, entryLocked: true };
        lockedEntries.push({ id: p.id, entryPrice: tickPrice, entryTick: tickIdx });
        setOpenEntry({ price: tickPrice, tick: tickIdx });
      }
      if (p.checkTicks.length === 0) continue;
      const nextTick = p.checkTicks[0];
      if (tickIdx >= nextTick) {
        let hit = false;
        if (p.market === "differs") {
          hit = tickDigit !== p.predicted;
        } else if (p.market === "overunder") {
          hit = p.side === "UNDER" ? tickDigit < p.barrier : tickDigit > p.barrier;
        } else if (p.market === "evenodd") {
          hit = p.side === "ODD" ? tickDigit % 2 === 1 : tickDigit % 2 === 0;
        } else if (p.market === "risefall") {
          hit = p.side === "FALL" ? tickPrice < p.entryPrice : tickPrice > p.entryPrice;
        } else {
          hit = tickDigit === p.predicted;
        }

        const restTicks = p.checkTicks.slice(1);
        if (hit) {
          resolved.push({
            id: p.id,
            result: "win",
            winContract: p.contractIndex,
            digit: tickDigit,
            exitPrice: tickPrice,
            exitTick: tickIdx,
          });
          setMatched(true);
          setOpenEntry(null);
        } else if (restTicks.length === 0) {
          resolved.push({ id: p.id, result: "loss", digit: tickDigit, exitPrice: tickPrice, exitTick: tickIdx });
          setOpenEntry(null);
        } else {
          const nextEntryTick = restTicks[0] - p.duration;
          remaining.push({
            ...p,
            contractIndex: p.contractIndex + 1,
            entryTick: nextEntryTick,
            entryLocked: tickIdx >= nextEntryTick,
            entryPrice: tickIdx >= nextEntryTick ? tickPrice : p.entryPrice,
            checkTicks: restTicks,
          });
        }
      } else {
        remaining.push(p);
      }
    }

    pendingSimRef.current = remaining;
    if (resolved.length || lockedEntries.length) {
      setSignals((prev) =>
        prev.map((s) => {
          const locked = lockedEntries.find((x) => x.id === s.id);
          const r = resolved.find((x) => x.id === s.id);
          let next = locked ? { ...s, entryPrice: locked.entryPrice, entryTick: locked.entryTick } : s;
          if (r) {
            next = {
              ...next,
              resolvedDigit: r.digit,
              exitPrice: r.exitPrice,
              exitTick: r.exitTick,
              result: r.result,
              winContract: r.winContract,
            };
          }
          return next;
        }),
      );
    }
  }, []);
  const handleConnect = useCallback(() => {
    const client = new DerivClient({
      onOpen: () => setConnected(true),
      onClose: () => {
        cancelLeadUpFire();
        setConnected(false);
      },
      onStatus: (state, attempt, detail) => {
        setConnState(state);
        setConnDetail(detail ? `${detail}` : attempt > 0 ? `attempt ${attempt}` : "");
      },
     onHistory: (digits, last, sym, generation, historyPrices) => {
        if (generation !== clientRef.current?.getGeneration()) return;
        // Isolation guard: ignore history for any symbol that is no longer selected.
        if (sym !== cfgRef.current.symbol) return;
        // Keep aligned valid digit/price pairs, including digit 0.
        const history = digits
          .map((digit, index) => ({ digit, price: historyPrices[index] }))
          .filter((row) => row.digit !== null && row.digit !== undefined && row.digit >= 0 && row.digit <= 9 && Number.isFinite(row.price) && row.price > 0);
        const clean = history.map((row) => row.digit);
        const cleanPrices = history.map((row) => row.price);
        const ring = bufRef.current!;
        ring.reset();
        ring.pushMany(clean.slice(-MAX_BUFFER));
        navigatorPriceRef.current!.reset();
        for (const price of cleanPrices.slice(-MAX_BUFFER)) navigatorPriceRef.current!.push(price);
        // Keep totalTicksRef monotonic on reconnect/resync so open simulated entries
        // never have their target settlement tick stranded above the counter.
        const wasZero = totalTicksRef.current === 0;
        totalTicksRef.current = Math.max(totalTicksRef.current, ring.length);
        if (wasZero) sessionStartTickRef.current = totalTicksRef.current;
        // Resync after a disconnect/wake gap: void open simulated entries so they
        // never settle against post-gap ticks.
        if (!wasZero && pendingSimRef.current.length > 0) {
          const voidIds = new Set(pendingSimRef.current.map((p) => p.id));
          pendingSimRef.current = [];
          setOpenEntry(null);
          setSignals((prev) =>
            prev.map((s) =>
              voidIds.has(s.id) ? { ...s, entryPrice: undefined, reason: `${s.reason} · voided (resync gap)` } : s,
            ),
          );
        }
        lastPriceRef.current = last;
        setLastPrice(last);
        // Reseed the worker's ring buffer to match the trimmed history.
        workerRef.current?.postMessage({ type: "reset", lookback: cfgRef.current.lookback });
        workerRef.current?.postMessage({ type: "init", lookback: cfgRef.current.lookback, seed: clean.slice(-cfgRef.current.lookback) });
        // Navigator engine seeds its lookback-sized buffer from history.
        workerRef.current?.postMessage({
          type: "navSeed",
          digits: clean.slice(-cfgRef.current.lookback),
          prices: cleanPrices.slice(-cfgRef.current.lookback),
          size: cfgRef.current.lookback,
        });
        scheduleRender();
      },
      onTick: (digit, quote, epoch, arrival, sym) => {
        // Isolation guard: a late packet from the previous volatility must
        // never enter this instrument's statistics.
        if (sym !== cfgRef.current.symbol) return;
        // Deduplication guard: ignore duplicate delivery of the same Deriv tick epoch
        if (epoch > 0 && epoch === lastEpochRef.current) return;
        if (epoch > 0) lastEpochRef.current = epoch;

        // A fresh arrival invalidates a timer scheduled for the previous tick.
        cancelLeadUpFire();
        const prev = lastArrivalRef.current;
        const gap = prev ? arrival - prev : 0;
        lastArrivalRef.current = arrival;
        // Only record plausible gaps for this index type (ignore wake/poll outliers).
        if (gap > 0 && gap < expectedCadence(sym) * 5) gapsRef.current!.push(gap);
        // Mobile browser tab-sleep backlog dropper: if a huge burst of ticks
        // arrives after ColorOS/iOS wakes the tab, flush and resync on the
        // newest tick only — never replay a stale stack sequentially.
        const wokeFromSleep = hiddenSinceRef.current > 0 && document.visibilityState === "visible";
        const burstDetected = wokeFromSleep && gap > 0 && gap < 40; // <40ms between ticks = queued backlog
        if (burstDetected) {
          hiddenSinceRef.current = 0;
          pushSignal({
            id: Date.now() + Math.random(),
            ts: Date.now(),
            reason: `wake resync · dropped backlog · gap ${Math.round(gap)}ms`,
            predicted: cfgRef.current.predictDigit,
            mode: cfgRef.current.mode,
          });
          // hard resubscribe so the server sends fresh state instead of us
          // replaying whatever the socket buffered.
          clientRef.current?.subscribeTicks(
            cfgRef.current.symbol,
            Math.min(MAX_BUFFER, Math.max(2, Math.round(cfgRef.current.lookback || 100))),
          );
          return;
        }
        // Cadence-aware: 1s indices ≈1000ms, plain indices ≈2000ms.
        const staleBudget = Math.max(
          cfgRef.current.safeGapMs,
          cadenceOf(cfgRef.current.symbol, gapsRef.current!.median()) * 1.6,
        );
        const isStale = prev !== 0 && gap > staleBudget;
        setStale(isStale);
        // Strict validity check — digit === 0 is valid and must pass through.
        const validDigit = digit !== null && digit !== undefined && digit >= 0 && digit <= 9;
        if (!validDigit) {
          scheduleRender();
          return;
        }
        bufRef.current!.push(digit);
        totalTicksRef.current++;
        lastPriceRef.current = quote;
        navigatorPriceRef.current!.push(quote);
        setLastPrice(quote);
        // Price EMA + Δ volatility feed (fixed-size Float32 ring buffers).
        {
          const ps = priceSeriesRef.current!;
          const prevPrice = ps.length ? ps.last() : quote;
          ps.push(quote);
          priceDeltasRef.current!.push(Math.abs(quote - prevPrice));
        }
        // FIFO sequential queue — process every tick in exact order so polling
        // batches never skip settlement ticks or drop digits from the Worker.
        pendingTicksRef.current.push({
          digit,
          quote,
          arrival,
          epoch,
          tickId: totalTicksRef.current,
          isStale,
        });
        if (!queueScheduledRef.current) {
          queueScheduledRef.current = true;
          queueMicrotask(() => {
            queueScheduledRef.current = false;
            const batch = pendingTicksRef.current.splice(0);
            if (batch.length === 0) return;
            const rtt = medianOf(pingMedianRef.current);
            const pipSize = clientRef.current?.getPipSize() ?? decimalsForSymbol(cfgRef.current.symbol);
            for (const item of batch) {
              tickStreamRef.current?.next({
                digit: item.digit,
                ts: performance.now(),
                tickId: item.tickId,
                rtt,
                quote: item.quote,
                pip: pipSize,
              });
           resolveSims(item.digit, item.quote, item.tickId);
            }
            scheduleRender();
          });
        }
      },
      onPing: (rtt) => {
        // rtt is already EMA-smoothed by the client; still keep a short
        // median as a secondary sanity filter for the safety guard.
        const arr = pingMedianRef.current;
        arr.push(rtt);
        if (arr.length > 10) arr.shift();
        setPingMs(medianOf(arr));
      },
      onTimeSync: (drift) => { driftMsRef.current = drift; setDriftMs(drift); },
      onAuth: (info) => setAuth(info),
      onError: (e) => {
        pushSignal({
          id: Date.now() + Math.random(),
          ts: Date.now(),
          reason: `err: ${e}`,
          predicted: cfgRef.current.predictDigit,
          mode: cfgRef.current.mode,
        });
      },
    });
    clientRef.current = client;
    const initialLookback = Math.min(
      MAX_BUFFER,
      Math.max(2, Math.round(cfgRef.current.lookback || 100)),
    );
    client.subscribeTicks(cfgRef.current.symbol, initialLookback);
    subscriptionKeyRef.current = `${cfgRef.current.symbol}:${initialLookback}`;
    client.connect();
    if (token) client.setToken(token);
    }, [cancelLeadUpFire, pushSignal, resolveSims, scheduleRender, token]);

  const handleDisconnect = useCallback(() => {
    cancelLeadUpFire();
    clientRef.current?.disconnect();
    clientRef.current = null;
    setConnected(false);
  }, [cancelLeadUpFire]);

  useEffect(() => {
    handleConnect();
    return () => clientRef.current?.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        cancelLeadUpFire();
        hiddenSinceRef.current = performance.now();
      } else if (document.visibilityState === "visible") {
        // Keep marker set; onTick will use it to detect the wake-burst.
        if (!clientRef.current) handleConnect();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [cancelLeadUpFire, handleConnect]);

  // Symbol changes reset analysis; symbol/lookback changes replace the tick
  // subscription once, including while the socket is reconnecting.
  useEffect(() => {
    const symbolChanged = selectedSymbolRef.current !== cfg.symbol;
    selectedSymbolRef.current = cfg.symbol;
    if (symbolChanged) resetAnalysis();

    const client = clientRef.current;
    if (!client) return;
    const targetLookback = Math.min(
      MAX_BUFFER,
      Math.max(2, Math.round(cfg.lookback || 100)),
    );
    const key = `${cfg.symbol}:${targetLookback}`;
    if (subscriptionKeyRef.current === key) return;
    subscriptionKeyRef.current = key;
    client.subscribeTicks(cfg.symbol, targetLookback);
  }, [cfg.symbol, cfg.lookback, resetAnalysis]);

  const tickKey = totalTicksRef.current;
  // Snapshot the circular byte buffer once per throttled render pass.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const buf = useMemo(() => bufRef.current!.toArray(), [tickKey]);

    const derived = useMemo(() => {
    const activeLb = Math.min(MAX_BUFFER, Math.max(2, Math.round(cfg.lookback || 100)));
    const win = buf.slice(-activeLb);
    const win20 = win.slice(-20);
    const win50 = win.slice(-50);
    const win100 = win.slice(-100);
        if (win.length === 0) {
      const flatFreq = new Array(10).fill(0);
      return {
        freq: flatFreq, win, win20, win50, win100,
        chi: 0, chiIndep: 0, h20: 2.3, h50: 2.3, h100: 2.3,
        hZ20: 0, hZ50: 0, bias: 0, coldDigit: 0, coldGap: 0,
        follow: { probs: new Array(10).fill(0), total: 0, counts: [] },
        followPrefix: null,
        mk: Array.from({ length: 10 }, () => new Array(10).fill(0.1)),
        split: { pEven: 0.5, pHigh: 0.5 },
        hc: { hot: 0, cold: 0, freq: flatFreq },
        rf: { up: 0.5, down: 0.5 },
        ens: ensemblePredict([], 1),
        bigrams: [], trigrams: [],
      };
    }
    const freq = frequencies(win);
    const f100 = frequencies(win100);
    const gaps = gapsSinceLast(win);
    let coldDigit = 0;
    for (let i = 1; i < 10; i++) if (gaps[i] > gaps[coldDigit]) coldDigit = i;
    const entryDelay = Math.max(0, Number(cfg.navThresholds?.entryDelayTicks ?? 1));
    const followHorizon = entryDelay + Math.max(1, cfg.duration);
    const patternLen = Math.max(1, cfg.duration);
    const followPrefix: number[] | null =
      win.length >= 1 ? win.slice(-Math.min(patternLen, win.length)) : null;
    const follow = followPrefix
      ? sequenceFollowups(win, followPrefix, followHorizon)
      : { probs: new Array(10).fill(0), total: 0, counts: [] };
    const mk = markov1(win);
    const split = splitStats(win);
    const hc = hotCold(win, activeLb);
    const rf = riseFall(win, win.length);
    const ens = ensemblePredict(win, followHorizon);
    const bigrams = topNgrams(win, 2, 5);
    const trigrams = topNgrams(win, 3, 5);
    const chiIndep = chiSquaredIndependence(win).chi;
    const h20 = shannonEntropy(frequencies(win20), win20.length);
    const h50 = shannonEntropy(frequencies(win50), win50.length);
    const h100 = shannonEntropy(f100, win100.length);
   return {
      freq, win, win20, win50, win100,
      chi: chiSquaredUniform(freq, win.length),
      chiIndep,
      h20, h50, h100,
      hZ20: entropyZ(h20, win20.length),
      hZ50: entropyZ(h50, win50.length),
      bias: biasIndex(freq, win.length),
      coldDigit,
      coldGap: gaps[coldDigit],
      follow,
      followPrefix,
      mk,
      split,
      hc,
      rf,
      ens,
      bigrams,
      trigrams,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickKey, cfg.lookback, cfg.predictDigit, cfg.duration, cfg.navThresholds?.entryDelayTicks]);

        // Background market-context layer — guarded safely against initial empty startup states
    const context = useMemo(() => {
    const activeLb = Math.min(MAX_BUFFER, Math.max(2, Math.round(cfg.lookback || 100)));
    const p = priceSeriesRef.current ? priceSeriesRef.current.toArray().slice(-activeLb) : [];
    const d = priceDeltasRef.current ? priceDeltasRef.current.toArray().slice(-activeLb) : [];

    // Safety guard: if the app has just booted up and contains no metrics, return a balanced baseline state
    if (buf.length === 0 || p.length === 0 || d.length === 0) {
      return {
        ema: { direction: "FLAT" as const },
        vol: { state: "LOW" as const },
        hmm: { state: "BALANCED_RANDOM" as const },
        weighted: new Array(10).fill(0.10),
        topDigit: 0,
        pre: {
          forecasts: [],
          topDigit: 0,
          physics: {
            lyapunovExponent: 0,
            hurstExponent: 0,
            harmonicWaveCoeff: 0,
            ksDivergence: 0,
            markov3Context: 0,
            horizonTargetDepth: cfgRef.current.duration ?? 1,
            isSystemLockingIntoLoop: false,
            isStreamHighlyPersistent: false,
            isWavePatternSynchronized: false,
            isAnomalousClusterStream: false,
            computeMs: 0,
            ready: false,
          },
        }
      };
    }
    const ema = priceEma(p);
    const vol = volatilityState(d);
    const lbBuf = buf.slice(-activeLb);
    const hmm = hmmState(lbBuf);
    const poissonW = poissonClusterWeights(lbBuf);
    const ctxWeighted = applyContextWeights(derived.ens.posterior, {
      direction: ema.direction,
      volatility: vol.state,
      hmm: hmm.state,
      poissonWeights: poissonW,
    });
    
    const preHorizon = Math.max(0, Number(cfg.navThresholds?.entryDelayTicks ?? 1)) + Math.max(1, cfg.duration);
    const pre = runPreArrivalAnalysis(buf.slice(-activeLb), d, assetTypeOf(cfgRef.current.symbol), preHorizon);
    const weighted = pre.physics.ready
      ? fusePreArrival(ctxWeighted, pre.forecasts)
      : ctxWeighted;
    let topDigit = 0;
    for (let i = 1; i < 10; i++) if (weighted[i] > weighted[topDigit]) topDigit = i;
    return { ema, vol, hmm, weighted, topDigit, pre };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickKey, derived, cfg.symbol, cfg.duration]);
 

  // Use null sentinel so digit 0 is never confused with "no data". All downstream
  // checks must use strict null/undefined comparisons (digit !== null && digit !== undefined),
  // never truthy checks like `if (lastDigit)` which would drop a legitimate 0.
  const lastDigit: number | null =
    buf.length > 0 && buf[buf.length - 1] !== undefined ? buf[buf.length - 1] : null;

  const pingLimit = pingLimitFor(cfg.symbol);
  const health: NetHealth =
    pingMs === 0 ? "yellow" : pingMs >= pingLimit ? "red" : pingMs > pingLimit * 0.6 ? "yellow" : "green";
  healthRef.current = health;

  // Execution safety guard
  const lastGapNow = lastArrivalRef.current ? performance.now() - lastArrivalRef.current : 0;
  const gapBudgetNow = Math.max(cfg.safeGapMs, cadenceOf(cfg.symbol, gapsRef.current!.median()) * 1.6);
  const safe = pingMs > 0 && pingMs < pingLimit && lastGapNow <= gapBudgetNow;

  // Expected next-tick countdown (median inter-tick gap minus elapsed)
  const pip = clientRef.current?.getPipSize() ?? decimalsForSymbol(cfg.symbol);
  const serverTime = new Date(Date.now() + driftMs).toISOString().slice(11, 19);
  // Live "Next tick in" / "Buy now if ≤" countdown (restored): the lead window
  // closes latencyOffsetMs before the next expected tick — TOO LATE past that.
  const tickInterval = cadenceOf(cfg.symbol, gapsRef.current!.median());
  const countdownMs = Math.round(Math.max(0, tickInterval - lastGapNow));
  const purchaseInMs = countdownMs - cfg.latencyOffsetMs;
  // Navigator 600 ms human-response window (numeric countdown, no progress bar)
  const navReady = navResult?.alertDecision === "READY / MANUAL ALERT";
  const navElapsedRaw = navReady && navReadyAtRef.current > 0 ? Math.round(performance.now() - navReadyAtRef.current) : 0;
  // One countdown for every panel: the window closes at the cutoff OR at the next-tick buy deadline, whichever is first.
  const navElapsed = Math.max(navElapsedRaw, (navResult?.executionCutoffMs ?? 600) - purchaseInMs);
  useEffect(() => {
    if (!navReady) {
      cancelLeadUpFire();
      return;
    }
    if (navElapsed >= (navResult?.executionCutoffMs ?? 600) || purchaseInMs <= 0) {
      cancelLeadUpFire();
    }
  }, [cancelLeadUpFire, navElapsed, navReady, navResult?.executionCutoffMs, purchaseInMs, tick]);
  const navWaiting = navStatus.filled < navStatus.size;
  // suppress unused-tick warning
  void tick;

  const setPartial = useCallback((patch: Partial<AppConfig>) => {
    setCfg((c) => ({ ...c, ...patch }));
  }, []);

  /** Multi-market scanner: fetch a lookback-sized history snapshot for every
   *  synthetic index on a short-lived public WebSocket, then hand each
   *  snapshot to the navigator inside the Web Worker for evaluation. */
  const runScan = useCallback(async () => {
    if (scanningRef.current) return;
    scanningRef.current = true;
    setScanning(true);
    const cfgNow = cfgRef.current;
    const symbols = SYMBOLS.map((s) => s.value);
    setScanRows(
      symbols.map((sym) => ({ symbol: sym, pending: true, ok: false, score: 0, edge: 0, recProb: 0, action: "", rttMs: 0, latencyOk: false })),
    );
    const fetches = await fetchScanHistories(symbols, Math.min(MAX_BUFFER, Math.max(2, Math.round(cfgNow.lookback || 100))));
    scanPendingRef.current = 0;
    fetches.forEach((f, idx) => {
      if (!f.ok) {
        setScanRows((prev) =>
          prev.map((r) => (r.symbol === f.symbol ? { ...r, pending: false, ok: false, error: f.error } : r)),
        );
        return;
      }
      scanPendingRef.current++;
      workerRef.current?.postMessage({
        type: "scanEval",
        id: idx,
        symbol: f.symbol,
        digits: f.digits,
        prices: f.prices,
        pip: f.pip,
        duration: cfgNow.duration,
        market: cfgNow.market,
        barrier: cfgNow.barrier,
        lookback: cfgNow.lookback,
        rttMs: f.rttMs,
        predictDigit: cfgNow.predictDigit,
        navRules: cfgNow.navRules,
        navThresholds: cfgNow.navThresholds,
      });
    });
    if (scanPendingRef.current === 0) {
      scanningRef.current = false;
      setScanning(false);
    }
  }, []);


  return (
    <div className={`min-h-screen p-3 mx-auto max-w-6xl text-foreground ${flash ? "ring-4 ring-magenta" : ""}`}>
      <header className="mb-3 flex items-center justify-between">
        <div>
          <h1 className="text-base font-bold tracking-wide">
            <span className="text-cyan">CEDRICK</span>
            <span className="text-muted-foreground"> · </span>
            <span>DIGITS TERMINAL</span>
          </h1>
          <p className="text-[10px] uppercase tracking-widest text-muted-foreground">
            Bayesian ensemble · Markov · Mobile-grade safety
          </p>
        </div>
        <div className="flex items-center gap-1">
          <span className="rounded border border-input px-2 py-0.5 text-[11px] font-mono tabular-nums" title="Deriv server time (UTC)">
            {serverTime}
          </span>
          <button
            type="button"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            className="rounded border border-input px-2 py-0.5 text-[10px] font-mono"
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>
          <span
            title={connDetail}
            className={`rounded border px-2 py-0.5 text-[10px] font-mono ${
              connState === "live" && connected
                ? "border-cyan text-cyan"
                : connState === "offline"
                  ? "border-danger text-danger"
                  : "border-warning text-warning"
            }`}
          >
            {connState === "live" && connected
              ? "LIVE FEED"
              : connState === "reconnecting"
                ? "RECONNECTING"
                : connState === "connecting"
                  ? "CONNECTING"
                  : "OFFLINE"}
          </span>
          <button
            type="button"
            onClick={signOut}
            className="rounded border border-input px-2 py-0.5 text-[10px] font-mono text-muted-foreground"
          >
            Logout
          </button>
        </div>
      </header>

      <div className="grid gap-3 md:grid-cols-2 [&>*]:min-w-0">
        <NetworkBadge health={health} pingMs={pingMs} driftMs={driftMs} ticks={totalTicksRef.current} stale={stale} />
        <div className="flex items-center justify-between rounded-md border border-border bg-card px-3 py-2">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground">{cfg.symbol} · live price</div>
            <div className="font-mono tabular-nums text-xl">
              {lastPrice != null ? (() => { const s = lastPrice.toFixed(pip); return (<>{s.slice(0, -1)}<span className="text-3xl font-extrabold text-cyan">{s.slice(-1)}</span></>); })() : "—"}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground">Last digit</div>
            <div className="font-mono text-4xl font-extrabold text-cyan tabular-nums">{lastDigit !== null ? lastDigit : "—"}</div>
          </div>
        </div>
       <EnsemblePanel
          nav={navResult}
          ensemble={derived.ens}
          market={cfg.market}
          barrier={cfg.barrier}
          predictDigit={cfg.predictDigit}
          pEven={navResult?.evenOdd ? navResult.evenOdd.pEven : derived.split.pEven}
          pHigh={derived.split.pHigh}
          rise={{ 
            up: navResult?.riseFall ? navResult.riseFall.pRise : derived.rf.up, 
            down: navResult?.riseFall ? navResult.riseFall.pFall : derived.rf.down 
          }}
          safe={safe}
          alertElapsedMs={navElapsed}
          nextTickInMs={countdownMs}
          purchaseInMs={purchaseInMs}
          deadZonePct={cfg.navThresholds.deadZoneThresholdPct ?? 10}
        />
         <PredictedDigit
          digit={cfg.predictDigit}
          market={cfg.market}
           confidence={
            navResult?.marketMultiContractProb !== undefined &&
            (cfg.market === "matches" || cfg.market === "differs")
              ? navResult.marketMultiContractProb
              : cfg.market === "differs"
                ? (navResult?.digits?.[cfg.predictDigit]?.landingProb !== undefined
                    ? 1 - navResult.digits[cfg.predictDigit].landingProb
                    : 0.90)
                : (navResult?.digits?.[cfg.predictDigit]?.landingProb !== undefined
                    ? navResult.digits[cfg.predictDigit].landingProb
                    : Math.min(1, Number(context.weighted?.[cfg.predictDigit] ?? 0.10)))
          }

          matched={matched}
          armed={armed}
          highlight={Boolean(
            (cfg.market === "matches" || cfg.market === "differs") &&
            navResult &&
            navResult.alertDecision === "READY / MANUAL ALERT" &&
            navResult.navTargetDigit === cfg.predictDigit
          )}
          entryPrice={openEntry?.price ?? null}

          lastPrice={lastPrice}
          pip={pip}
        />
       <NavigatorPanel
          result={navResult}
          alertElapsedMs={navElapsed}
          waiting={navWaiting}
          filled={navStatus.filled}
          size={navStatus.size}
          market={cfg.market}
          barrier={cfg.barrier}
          deadZonePct={cfg.navThresholds.deadZoneThresholdPct ?? 10}
          hurstMinEdge={cfg.navThresholds.hurstMinEdge ?? 0.05}
          requireTickTrend={!!cfg.navThresholds.requireTickTrend}
          onToggleTickTrend={(next) =>
            setPartial({ navThresholds: { ...cfg.navThresholds, requireTickTrend: next } })
          }
        />
        <details className="md:col-span-2 rounded-md border border-border bg-card px-3 py-2">
          <summary className="cursor-pointer list-none font-mono text-[11px] font-semibold uppercase tracking-wider text-cyan">
            ▼ ANALYTICS DETAIL
          </summary>
  
        <PreArrivalPanel
          forecasts={context.pre.forecasts}
          physics={context.pre.physics}
          topDigit={context.pre.topDigit}
        />
        <ScannerPanel rows={scanRows} scanning={scanning} market={cfg.market} onScan={runScan} />
        <DigitGrid freq={derived.freq} total={derived.win.length} predict={cfg.predictDigit} />
        <DigitBadges freq={derived.freq} total={derived.win.length} lastDigit={lastDigit} />

       <SplitPanel
          nav={navResult}
          fallback={{ 
            pEven: navResult?.evenOdd ? navResult.evenOdd.pEven : derived.split.pEven, 
            pHigh: derived.split.pHigh, 
            riseUp: navResult?.riseFall ? navResult.riseFall.pRise : derived.rf.up, 
            riseDown: navResult?.riseFall ? navResult.riseFall.pFall : derived.rf.down,
            distribution: derived.win.length > 0 ? derived.freq.map((c) => c / derived.win.length) : undefined,
          }}
          barrier={cfg.barrier}
          deadZonePct={cfg.navThresholds.deadZoneThresholdPct ?? 10}
          lookback={derived.win.length}
          hot={derived.hc.hot}
          cold={derived.hc.cold}
          hotFreq={derived.hc.freq}
        />
      <RecentTicks digits={buf} />
        <MarkovMatrix matrix={derived.mk} lastDigit={lastDigit} predict={cfg.predictDigit} />
        <PatternsPanel
          bigrams={derived.bigrams}
          trigrams={derived.trigrams}
          chiUnif={derived.chi}
          chiIndep={derived.chiIndep}
          hZ20={derived.hZ20}
          hZ50={derived.hZ50}
          bias={derived.bias}
        />
        <StatsPanel
          chi={derived.chi}
          lookback={derived.win.length}
          h20={derived.h20}
          h50={derived.h50}
          h100={derived.h100}
          coldDigit={derived.coldDigit}
          coldGap={derived.coldGap}
          coldProb={coldProb(derived.coldGap)}
          followPrefix={derived.followPrefix}
          followProbs={derived.follow.probs}
          followTotal={derived.follow.total}
          followHorizon={Math.max(0, Number(cfg.navThresholds?.entryDelayTicks ?? 1)) + Math.max(1, cfg.duration)}
        />
        <Controls
          cfg={cfg}
          onChange={setPartial}
          connected={connected}
          onConnect={() => {
            unlockAudio();
            handleConnect();
          }}
          onDisconnect={handleDisconnect}
          armed={armed}
          onToggleArm={() => {
            unlockAudio();
            setArmed((a) => {
              const next = !a;
              if (next) beep();
              return next;
            });
          }} 
          /> 
        <SignalsLog signals={signals.slice(-41)} />
        <SessionScorecard
          signals={signals}
          cfg={cfg}
          sessionTicks={Math.max(0, totalTicksRef.current - sessionStartTickRef.current)}
          onResetSession={() => {
            sessionStartTickRef.current = totalTicksRef.current;
            setSignals([]);
            pendingSimRef.current = [];
            setOpenEntry(null);
            setMatched(false);
          }}
        />
        <EngineLog
          entries={engineLog}
          coreSpeedMs={engineReport?.coreSpeedMs ?? 0}
          intervalMs={engineReport?.intervalMs ?? 0}
          intervalStdMs={engineReport?.intervalStdMs ?? 0}
          entropyDecay={engineReport?.entropyDecay ?? 0}
          bitmask={engineReport?.bitmask ?? 0}
        />
        </details>
        <div className="rounded-md border border-border bg-card px-3 py-2 text-[11px]">
          <div className="mb-1 flex items-center justify-between">
            <span className="font-semibold">Execution Diagnostics</span>
            <span className="rounded border border-input px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              trigger = nextTick − ping − drift − lag({cfg.latencyOffsetMs}ms)
            </span>
          </div>
          <div className="max-h-32 overflow-auto rounded bg-background/60 p-1 font-mono text-[10px] leading-tight">
            {execDiag.length === 0 ? (
              <div className="text-muted-foreground">No scheduled fires yet…</div>
            ) : (
              execDiag.slice(-30).reverse().map((e, i) => (
                <div key={i} className="whitespace-pre-wrap text-muted-foreground">{e}</div>
              ))
            )}
          </div>
        </div>
        <footer className="md:col-span-2 pb-6 text-center text-[10px] text-muted-foreground">
          Deriv public feed · analysis only · not financial advice
        </footer>
      </div>
    </div>
  );
}

function medianOf(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function expectedCadence(symbol: string): number {
  return /^1HZ\d+V$/.test(symbol) ? 1000 : 2000;
}

/** Observed median gap, clamped to a sane band around the index's nominal cadence. */
function cadenceOf(symbol: string, median: number): number {
  const exp = expectedCadence(symbol);
  if (!median || median <= 0) return exp;
  return Math.min(exp * 2, Math.max(exp * 0.5, median));
}

/** Alert ping ceiling: 1s indices < 350ms, plain indices < 500ms. */
function pingLimitFor(symbol: string): number {
  return /^1HZ\d+V$/.test(symbol) ? 350 : 500;
}
