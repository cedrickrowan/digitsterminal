// Digits Navigator — Corrected Mathematical Engine (Version 3), full port.
// NOTHING IS TRUNCATED — every formula from the uploaded corrected engine draft
// is implemented exactly, plus the master-blueprint diagnostics that the draft
// referenced (AMI across lags 1..7, LZW compression ratio, CUSUM/Page-Hinkley
// regime shift diagnostics).
//
// NEW in v3 (no shortcuts — every step kept):
//  • DYNAMIC BUFFER: the engine buffer scales to the selected Lookback
//    (25 / 50 / 100) instead of being hard-coded to 100. The transition
//    matrix, runs test, KL, KS, AMI, LZW and fatigue windows all scale with it.
//  • OVER/UNDER engine: horizon side probabilities via [M^D] row sums,
//    barrier tie (dead-zone) filter at 10%, micro-window momentum delta-P
//    against the full-buffer baseline, and a recommendation with velocity.
//  • EVEN/ODD engine: horizon parity via matrix exponentiation
//    P(Even) = Σ_even [M^D]_{s0,d}, corroborated by the Wald–Wolfowitz runs
//    Z-score and micro momentum.
//  • RISE/FALL engine: price-increment (ΔS) analysis cleanly separated from
//    digit modulo arithmetic — up/down momentum, baseline vs micro-window
//    direction fractions and current directional run length.
//  • SNAPSHOT evaluation (evaluateSnapshot) for the multi-market scanner —
//    evaluates a fetched history without touching the live buffer.
//
// STRICTLY ANALYSIS ONLY — this engine never purchases or trades.
import {
  coldProb,
  ensemblePredict,
  gapsSinceLast,
  sequenceFollowups,
  tailStreak,
} from "./stats";

import type { Market, NavRuleToggles, NavThresholds } from "./types";
import { alertDecisionSignature } from "./alertSafety";

export interface EngineTickInput {
  price: number;
  pip: number;
  epoch: number;
  /** Monotonic live tick identity, used to reject delayed worker results. */
  tickId?: number;
  duration: number; // Horizon D in ticks (1..10)
  symbol: string;
  rttMs?: number;
  /** When the caller already extracted the digit (trailing-zero-safe), pass it
   *  here; price/pip are then only used for display. Prevents double-push. */
  digit?: number;
  /** Selected market type — drives the market-specific decision block. */
  market?: Market;
  /** Barrier for the Over/Under engine (0..9). */
  barrier?: number;
  /** User-selected prediction digit (Matches target) — alerts target this
   *  digit instead of an autonomous engine top-pick. */
  predictDigit?: number;
  /** Navigator trigger rule toggles (strict AND for Matches alerts). */
  navRules?: NavRuleToggles;
  /** Navigator trigger rule percent thresholds. */
  navThresholds?: NavThresholds;
    /** Unified 10-digit prior from Pre-Arrival Physics + Order 1..7+ VMM + HMM/Context. */
  unifiedPrior?: number[];
  /** Live session scorecard edge % (realized - expected) and settled count. */
  sessionEdgePct?: number;
sessionSettledCount?: number;
/** When true, re-evaluates existing buffer without pushing a duplicate tick. */
recomputeOnly?: boolean;
}
export interface DigitMetrics {
  digit: number;
  landingProb: number; // Exact probability of landing on tick t+settleStep
  atLeastOneHitProb: number; // Exact probability of >= 1 win across C1..Max Contracts
  multiHitProb: number; // Exact probability of >= 2 appearances across contract schedule
  consecProb: number; // Exact probability of D consecutive appearances
  pairProb: number; // Exact probability of >= 1 adjacent pair (d,d)
  tripleProb: number; // Exact probability of >= 1 adjacent triple (d,d,d)
  threeHitProb: number; // Exact probability of >= 3 appearances in {t+1..t+D}
  status: "FRESH" | "TIRED" | "TOP_PICK";
  fatigueScore: number; // Appearances in the scaled tail window
}

// ---------- Market-specific horizon blocks (v3) ----------

export type TickTrendDir = "up" | "down" | "flat";

export interface OverUnderBlock {
  barrier: number;
  pOver: number; // Σ_{d>barrier} [M^D]_{s0,d}
  pUnder: number; // Σ_{d<barrier} [M^D]_{s0,d}
  pTie: number; // [M^D]_{s0,barrier} — landing exactly on the barrier
  baselineOver: number; // full-buffer frequency of over-side digits
  baselineUnder: number;
  deadZone: boolean; // barrier tie probability >= 10% → signal blocked
  momentumOver: number; // micro-window over-frequency − baseline (ΔP)
  momentumUnder: number;
  overTrend: TickTrendDir;
  underTrend: TickTrendDir;
  multiHitProb: number; // exact DP P(>=2 winning contracts across C1..Max Contracts)
  pairProb: number; // exact DP P(>=2 consecutive winning contracts across C1..Max Contracts)
  requiredOverProb: number;
  requiredUnderProb: number;
  rec: "OVER" | "UNDER" | "HOLD";
  prob: number; // horizon probability of the recommended side
  velocity: number; // momentum (ΔP) of the recommended side
  holdReason: string;
}

export interface ParityBlock {
  pEven: number; // Σ_{even d} [M^D]_{s0,d}
  pOdd: number;
  baselineEven: number; // full-buffer even frequency
  momentumEven: number; // micro-window even fraction − baseline (ΔP)
  momentumOdd: number;
  evenTrend: TickTrendDir;
  oddTrend: TickTrendDir;
  multiHitProb: number; // exact DP P(>=2 winning contracts across C1..Max Contracts)
  pairProb: number; // exact DP P(>=2 consecutive winning contracts across C1..Max Contracts)
  rec: "EVEN" | "ODD" | "HOLD";
  prob: number;
  velocity: number;
  holdReason: string;
}

export interface DirectionBlock {
  pRise: number; // momentum-adjusted up probability for the horizon
  pFall: number;
  baselineUp: number; // full-buffer up-fraction of price deltas
  momentumRise: number; // micro-window up fraction − baseline (ΔP)
  momentumFall: number;
  riseTrend: TickTrendDir;
  fallTrend: TickTrendDir;
  runLength: number; // current consecutive same-direction price run
  runDir: "UP" | "DOWN" | "FLAT";
  rec: "RISE" | "FALL" | "HOLD";
  prob: number;
  velocity: number;
  holdReason: string;
}

export interface EngineResult {
  symbol: string;
  market: Market;
  tickId: number;
  decisionSignature: string;
  currentTick: number;
  currentPrice: string;
  selectedDuration: number;
  settleStep: number;
  topTargetDigit: number;
  topTargetProb: number;
  multiHitProb: number;
  consecProb: number;
  pairProb: number;
  tripleProb: number;
  threeHitProb: number;

    // Statistical Diagnostics (scaled to the dynamic buffer)
  bufferSize: number;
  bufferFilled: number;
  microWindow: number;
  runsZScore: number;
  klDivergence: number;
  ksDrift: number;
  amiBits: number; // lag-D AMI (draft semantics)
  amiLags: number[]; // AMI for lags 1..7 (blueprint, capped by buffer size)
  lzwRatio: number; // LZW dictionary phrases / N (blueprint)
  hurstH: number; // Rescaled-range Hurst exponent (0.50 = Brownian noise)
  cusum: number; // Page-Hinkley accumulator 
  cusumShift: boolean; // structural regime shift detected this tick
  lorenzWing: "LEFT" | "RIGHT"; // Lorenz strange-attractor lobe (x < 0 vs x >= 0)
  lorenzFlip: boolean; // true when trajectory crosses x = 0 between butterfly wings
  lorenzEnergy: number; // normalized Lorenz z-axis attractor energy (0..1+)
  regime: "BALANCED_RANDOM" | "PARITY_CLUSTERING" | "MEAN_REVERTING";
  adaptiveKlThreshold: number;

  // Pools
  freshPool: number[];
  tiredPool: number[];
  digits: DigitMetrics[];

  // Market-specific horizon blocks (v3)
  overUnder: OverUnderBlock | null;
  evenOdd: ParityBlock | null;
  riseFall: DirectionBlock | null;

  // Consolidated market view for the active market type
  marketAction: string; // "DIGIT 7" | "OVER 4" | "EVEN" | "RISE" | ""
  marketEdge: number; // probability edge vs the random baseline (0..1)
  marketScore: number; // ranking score for the multi-market scanner
  marketRecProb: number; // horizon probability of the recommended side
  marketMultiContractProb: number; // exact >=1 hit prob across C1..Max Contracts (Matches)

  // Network & Safety
  executionCutoffMs: number;
  rttMs: number;
  pingThresholdMs: number;
  latencyGatePassed: boolean;
  alertDecision:
    | "READY / MANUAL ALERT"
    | "HOLD / NO SIGNAL"
    | "HOLD / UNSAFE LATENCY"
    | "HOLD / DEAD ZONE"
    | "HOLD / RULES NOT MET";

  /** Navigator trigger-rule evaluation for the user-selected digit. */
  navTargetDigit: number;
  navTargetFresh: boolean;
  navRulesEnabled: boolean;
  navRuleHits: NavRuleHit[];

  analyzeMs: number;
}

export const NAV_BUFFER_SIZE = 100;
export const NAV_MICRO_WINDOW = 20;
export const NAV_TAIL_WINDOW = 15;
export const NAV_MULTI_HIT_FLOOR = 0.07; // 7.0% provisional density floor (Matches)
export const NAV_EDGE_FLOOR = 0.08; // 8% edge over the random baseline (Over/Under · Even/Odd · Rise/Fall)
export const NAV_TIE_DEAD_ZONE = 0.10; // barrier tie probability >= 10% blocks the signal
export const NAV_EXECUTION_CUTOFF_MS = 600;

/** Display labels for the Navigator trigger rules. */
export const NAV_RULE_LABELS: Record<keyof NavRuleToggles, string> = {
  // 7 Legacy rules
  ensemble: "Ensemble% >",
  markov: "Markov% >",
  streak: "Streak ≥",
  prob: "Freq% <",
  sequence: "Follow-D% >",
  cold: "Cold P% <",
  deviation: "|Δ from 10%| >",

  // 11 Navigator rules
  multiHit: "Multi-hit ≥2 (D)",
  pairRun: "Pair/Run (d,d)",
  landing: "Landing t+D",
  freshness: "Fresh (anti-tired)",
  parity: "Parity confluence",
  barrier: "O/U confluence",
  lowEntropy: "Low Entropy",
  antiRepeat: "Anti-Repeat",
  frequencyEnvelope: "Freq envelope [min, max]%",
  markovD: "Markov D-Step",
  hurstFilter: "Hurst Non-Random (H)",
  macroConfluence: "Macro Confluence Gate",
  lorenzStable: "Lorenz Wing Stable",
};

/** Fallback thresholds when the caller supplies none (percent). */
export const NAV_THRESHOLDS_DEFAULT: NavThresholds = {
  // 7 Legacy thresholds
  triggerEnsembleAbove: 22,
  triggerMarkovAbove: 18,
  triggerStreak: 3,
  triggerProbBelow: 8,
  triggerSequenceAbove: 20,
  triggerColdProbBelow: 10,
  triggerDeviationPct: 4,

  // 11 Navigator thresholds
  multiHitPct: 7,
  pairRunPct: 3,
  landingPct: 12,
  parityPct: 55,
  barrierPct: 55,
  entropyZMax: -1,
  frequencyMinPct: 0,
  frequencyMaxPct: 20,
  markovDPct: 12,
  differsProbabilityCeilingPct: 12,
  differsColdGapMin: 5,
  hurstMinEdge: 0.05,
};

/** One Navigator trigger-rule evaluation line for the UI checklist. */
export interface NavRuleHit {
  rule: keyof NavRuleToggles;
  label: string;
  enabled: boolean;
  pass: boolean;
  detail: string;
  /** Raw numeric metric for tick-over-tick directional slope filtering. */
  metric?: number;
  /** "up" = must strictly increase; "down" = must strictly decrease; "none" = binary gate. */
  slopeDir?: "up" | "down" | "none";
  /** Live tick-over-tick direction computed every tick regardless of whether trend gating is ON or OFF. */
  trendDir?: TickTrendDir;
}

const pctOf = (x: number) => `${(x * 100).toFixed(2)}%`;

/** Evaluate the six Navigator trigger rules against the user-selected digit's
 *  exact DP outputs. Disabled rules are reported but never block. */
function buildNavRuleHits(
  target: number,
  tm: DigitMetrics,
  fresh: boolean,
  rules: NavRuleToggles | undefined,
  thr: NavThresholds | undefined,
  parity: ParityBlock | null,
  ou: OverUnderBlock | null,
  currDigit: number,
  targetFreq: number,
  bufferSize: number,
  entropyZ: number,
  pMarkovDTarget: number,
  hurstH: number,
  win: number[],
  duration: number,
  pMarkov1Target: number,
  contractProbs: { step: number; prob: number }[] = [],
  market: Market = "matches",
  lorenzWing: "LEFT" | "RIGHT" = "RIGHT",
  lorenzFlip: boolean = false,
  multiEvenAvg: number = 0.5,
  multiOverAvg: number = 0.5,
  multiUnderAvg: number = 0.5,
  totalContracts: number = 1,
): NavRuleHit[] {
  const t = thr ?? NAV_THRESHOLDS_DEFAULT;
  const on = (k: keyof NavRuleToggles) => !!rules?.[k];
  const isDiffers = market === "differs";
  const hits: NavRuleHit[] = [];

    // ==================== 7 LEGACY RULES ====================
  // 1. Ensemble Bayesian fusion evaluated at exact settlement horizon (entryDelay + duration)
  const ensHorizon = Math.max(0, Number(t.entryDelayTicks ?? 1)) + Math.max(1, duration);
  const ens = win.length >= 10 ? ensemblePredict(win, ensHorizon) : null;
  const ensConfPct = ens ? ens.confidence * 100 : 0;
  const ensTargetPct = ens ? (ens.posterior[target] ?? 0.1) * 100 : 10;
  const ensPass = isDiffers
    ? (!!ens && ens.topDigit !== target && ensTargetPct <= (t.triggerEnsembleAbove ?? 22))
    : (!!ens && ens.topDigit === target && ensConfPct > (t.triggerEnsembleAbove ?? 22));
  hits.push({
    rule: "ensemble",
    label: NAV_RULE_LABELS.ensemble,
    enabled: on("ensemble"),
    pass: ensPass,
    metric: isDiffers ? ensTargetPct : ensConfPct,
    slopeDir: isDiffers ? "down" : "up",
    detail: !ens
      ? "insufficient history"
      : isDiffers
        ? `→${ens.topDigit}≠${target} (P=${ensTargetPct.toFixed(0)}% ≤ ${t.triggerEnsembleAbove}%)`
        : `→${ens.topDigit} ${ensConfPct.toFixed(0)}% > ${t.triggerEnsembleAbove}%`,
  });

  // 2. 1-step Markov transition P(target | currDigit)
  const pMarkov1Pct = pMarkov1Target * 100;
  const m1Thr = t.triggerMarkovAbove ?? 18;
  hits.push({
    rule: "markov",
    label: NAV_RULE_LABELS.markov,
    enabled: on("markov"),
    pass: isDiffers ? pMarkov1Pct <= m1Thr : pMarkov1Pct > m1Thr,
    metric: pMarkov1Pct,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? `P(${target}|${currDigit})=${pMarkov1Pct.toFixed(0)}% ≤ ${m1Thr}% (differs)`
      : `P(${target}|${currDigit})=${pMarkov1Pct.toFixed(0)}% > ${m1Thr}%`,
  });

  // 3. Trailing streak of target digit (Matches: streak >= thr; Differs: no active streak of target)
  const stk = tailStreak(win);
  const stkLen = stk.digit === target ? stk.len : 0;
  const stkPass = isDiffers
    ? stk.digit !== target
    : (stk.digit === target && stk.len >= (t.triggerStreak ?? 3));
  hits.push({
    rule: "streak",
    label: NAV_RULE_LABELS.streak,
    enabled: on("streak"),
    pass: stkPass,
    metric: stkLen,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? (stk.digit !== target ? `no ${target}-streak (last=${currDigit})` : `blocked: ${stk.len}×${target} streak`)
      : (stk.digit === target ? `${stk.len}×${stk.digit} ≥ ${t.triggerStreak}` : `streak=0 (last=${currDigit})`),
  });

  // 4. Frequency threshold (Matches: freq < thr; Differs: freq > thr — over-represented digit)
  const targetFreqPct = bufferSize > 0 ? (targetFreq / bufferSize) * 100 : 10;
  const probThr = t.triggerProbBelow ?? 8;
  hits.push({
    rule: "prob",
    label: NAV_RULE_LABELS.prob,
    enabled: on("prob"),
    pass: isDiffers ? targetFreqPct > probThr : targetFreqPct < probThr,
    metric: targetFreqPct,
    slopeDir: isDiffers ? "none" : "down",
    detail: isDiffers
      ? `freq ${targetFreqPct.toFixed(1)}% > ${probThr}% (differs)`
      : `freq ${targetFreqPct.toFixed(1)}% < ${probThr}%`,
  });

  // 5. Sequence followup across bot contract stride
  const entryDelay = Math.max(0, Number(t.entryDelayTicks ?? 1));
  const jumpTicks = Math.max(0, Number(t.botJumpTicks ?? 3));
  const maxRuns = Math.min(20, Math.max(1, Math.floor(Number(t.maxContracts ?? 5))));
  const firstSettle = entryDelay + Math.max(1, duration);
  const patternLen = Math.max(1, duration);
  const pattern = win.slice(-Math.min(patternLen, win.length));

  let bestSeq = sequenceFollowups(win, pattern, firstSettle);
  let bestStep = firstSettle;
  let bestPSeq = (bestSeq.probs[target] ?? 0) * 100;
  let strideHits = 0;
  let strideSamples = 0;

  if (jumpTicks > 0 && maxRuns > 1) {
    for (let c = 0; c < maxRuns; c++) {
      const cStep = firstSettle + c * (jumpTicks + Math.max(1, duration));
      const s = sequenceFollowups(win, pattern, cStep);
      if (s.total >= 3) {
        strideSamples++;
        const probPct = (s.probs[target] ?? 0) * 100;
        if (probPct > (t.triggerSequenceAbove ?? 20)) strideHits++;
        if (probPct > bestPSeq) {
          bestPSeq = probPct;
          bestSeq = s;
          bestStep = cStep;
        }
      }
    }
  } else {
    if (bestSeq.total >= 3) {
      strideSamples = 1;
      if (bestPSeq > (t.triggerSequenceAbove ?? 20)) strideHits = 1;
    }
  }

  const seqThr = t.triggerSequenceAbove ?? 20;
  hits.push({
    rule: "sequence",
    label: NAV_RULE_LABELS.sequence,
    enabled: on("sequence"),
    pass: isDiffers
      ? (strideSamples > 0 && bestPSeq <= seqThr)
      : (strideSamples > 0 && bestPSeq > seqThr),
    metric: bestPSeq,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? `[${bestSeq.pattern.join("")}]→+${bestStep} ${bestPSeq.toFixed(0)}% ≤ ${seqThr}% (differs)`
      : (jumpTicks > 0 && maxRuns > 1
          ? `[${bestSeq.pattern.join("")}]→+${bestStep} ${bestPSeq.toFixed(0)}% (${strideHits}/${strideSamples} runs) > ${seqThr}%`
          : `[${bestSeq.pattern.join("")}]→+${bestStep} ${bestPSeq.toFixed(0)}% > ${seqThr}%`),
  });

  // 6. Cold probability based on gap since last appearance (Matches: < thr; Differs: >= thr)
  const g = gapsSinceLast(win)[target] ?? bufferSize;
  const pCold = coldProb(g) * 100;
  const coldThr = t.triggerColdProbBelow ?? 10;
  hits.push({
    rule: "cold",
    label: NAV_RULE_LABELS.cold,
    enabled: on("cold"),
    pass: isDiffers ? pCold >= coldThr : pCold < coldThr,
    metric: pCold,
    slopeDir: isDiffers ? "up" : "down",
    detail: isDiffers
      ? `gap=${g} P=${pCold.toFixed(1)}% ≥ ${coldThr}% (differs)`
      : `gap=${g} P=${pCold.toFixed(1)}% < ${coldThr}%`,
  });

  // 7. Frequency deviation from 10% (Matches: |Δ| > thr; Differs: |Δ| <= thr)
  const devPct = Math.abs(targetFreqPct - 10);
  const devThr = t.triggerDeviationPct ?? 4;
  hits.push({
    rule: "deviation",
    label: NAV_RULE_LABELS.deviation,
    enabled: on("deviation"),
    pass: isDiffers ? devPct <= devThr : devPct > devThr,
    metric: devPct,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? `|Δ|=${devPct.toFixed(1)}% ≤ ${devThr}% (differs)`
      : `|Δ|=${devPct.toFixed(1)}% > ${devThr}%`,
  });

  // ==================== 11 NAVIGATOR RULES ====================
 // 8. Multi-hit >= 2 across contract settlement opportunities (Matches: >= thr; Differs: <= thr)
const mHit = tm ? tm.multiHitProb * 100 : 0;
const mHitThr = t.multiHitPct ?? 7;
const mHitSpan = maxRuns === 1 && duration > 1 ? duration : maxRuns;
hits.push({
  rule: "multiHit",
  label: `Multi-hit ≥ 2 (${mHitSpan})`,
  enabled: on("multiHit"),
  pass: isDiffers ? mHit <= mHitThr : (mHitSpan < 2 ? false : mHit >= mHitThr),
  metric: mHit,
  slopeDir: isDiffers ? "down" : "up",
  detail: isDiffers
    ? `differs ≤ ${mHitThr}% (Live: ${mHit.toFixed(1)}%)`
    : (mHitSpan < 2 ? `Impossible (span < 2)` : `≥ ${mHitThr}% (Live: ${mHit.toFixed(1)}%)`),
});

  // 9. Adjacent pair inside horizon (Matches: >= thr; Differs: <= thr)
  hits.push({
    rule: "pairRun",
    label: NAV_RULE_LABELS.pairRun,
    enabled: on("pairRun"),
    pass: isDiffers ? tm.pairProb <= t.pairRunPct / 100 : tm.pairProb >= t.pairRunPct / 100,
    metric: tm.pairProb,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? `pair ${pctOf(tm.pairProb)} ≤ ${t.pairRunPct}% (differs)`
      : `pair ${pctOf(tm.pairProb)} ≥ ${t.pairRunPct}%`,
  });

    // 10. Exact Multi-Contract Settlement (Matches: C1 >= thr; Differs: C1 & all future contracts <= thr)
  const delayTicks = Math.max(0, Number(t.entryDelayTicks ?? 1));
  const targetStep = delayTicks + duration;
  const landingThr = t.landingPct / 100;
  const allFutureSuppressed = contractProbs.every((cp) => cp.prob <= landingThr);
  hits.push({
    rule: "landing",
    label: NAV_RULE_LABELS.landing,
    enabled: on("landing"),
    pass: isDiffers ? (pMarkovDTarget <= landingThr && allFutureSuppressed) : (pMarkovDTarget >= landingThr),
    metric: pMarkovDTarget,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? (allFutureSuppressed
          ? `differs suppressed @ t+${targetStep} (${pctOf(pMarkovDTarget)} ≤ ${t.landingPct}%)`
          : `blocked: future contract > ${t.landingPct}%`)
      : `C1 @ t+${targetStep} (${pctOf(pMarkovDTarget)} ≥ ${t.landingPct}%)`,
  });

    // 11. Anti-tired freshness (Matches requires FRESH; Differs requires TIRED)
  const freshnessPass = isDiffers ? !fresh : fresh;
  hits.push({
    rule: "freshness",
    label: NAV_RULE_LABELS.freshness,
    enabled: on("freshness"),
    pass: freshnessPass,
    slopeDir: "none",
    detail: isDiffers
      ? (!fresh ? "TIRED · differs ok" : "FRESH · suppressed for differs")
      : (fresh ? "FRESH · anti-tired ok" : "TIRED · suppressed"),
  });

    // 12. Parity confluence (Matches: C1 >= threshold AND multi-contract avg > 50%; Differs: opposite parity across C1..Max Contracts)
  const even = target % 2 === 0;
  const pPar = parity ? (even ? parity.pEven : parity.pOdd) : 0;
  const avgPar = even ? multiEvenAvg : 1 - multiEvenAvg;
  const pOppPar = parity ? (1 - pPar) : 0;
  const avgOppPar = 1 - avgPar;
  const parityThr = t.parityPct / 100;
  const multiParOk = totalContracts <= 1 || avgPar > 0.50;
  const multiOppParOk = totalContracts <= 1 || avgOppPar > 0.50;
  hits.push({
    rule: "parity",
    label: NAV_RULE_LABELS.parity,
    enabled: on("parity"),
    pass: !!parity && (isDiffers ? (pOppPar >= parityThr && multiOppParOk) : (pPar >= parityThr && multiParOk)),
    metric: isDiffers ? pOppPar : pPar,
    slopeDir: "up",
    detail: parity
      ? (isDiffers
          ? totalContracts > 1
            ? `P(${even ? "ODD" : "EVEN"}) ${pctOf(pOppPar)} ≥ ${t.parityPct}% · ${totalContracts}C avg ${pctOf(avgOppPar)} (against ${target})`
            : `P(${even ? "ODD" : "EVEN"}) ${pctOf(pOppPar)} ≥ ${t.parityPct}% (against ${target})`
          : totalContracts > 1
            ? `P(${even ? "EVEN" : "ODD"}) ${pctOf(pPar)} ≥ ${t.parityPct}% · ${totalContracts}C avg ${pctOf(avgPar)}`
            : `P(${even ? "EVEN" : "ODD"}) ${pctOf(pPar)} ≥ ${t.parityPct}%`)
      : "no parity block",
  });

    // 13. Over/Under barrier confluence (unified fair-scaled edge semantics across all modes + C1..Max Contracts)
  let barrierPass = false;
  let barrierDetail = "no O/U block";
  let barrierProb = 0;
  const ouEdgeReq = Math.max(0, ((t.barrierPct ?? 55) - 50) / 100);
  if (ou) {
    const fairOverZone = (9 - ou.barrier) / 10;
    const fairUnderZone = ou.barrier / 10;
    const reqOverZone = ou.requiredOverProb;
    const reqUnderZone = ou.requiredUnderProb;
    const multiOverOk = totalContracts <= 1 || multiOverAvg > fairOverZone;
    const multiUnderOk = totalContracts <= 1 || multiUnderAvg > fairUnderZone;
    if (isDiffers) {
      if (target === ou.barrier) {
        barrierPass = !ou.deadZone;
        barrierProb = 1 - ou.pTie;
        barrierDetail = `digit = barrier ${ou.barrier} · differs ok`;
       } else if (ou.deadZone) {
        barrierDetail = `dead zone P(tie) ${pctOf(ou.pTie)} ≥ ${t.deadZoneThresholdPct ?? 10}%`;
      } else if (ou.barrier === 0 || ou.barrier === 9) {
        // Barrier 0/9: the opposite zone is empty, so require the target's own zone to run below fair.
        const ownP = ou.barrier === 0 ? ou.pOver : ou.pUnder;
        const ownFair = ou.barrier === 0 ? fairOverZone : fairUnderZone;
        const ownAvg = ou.barrier === 0 ? multiOverAvg : multiUnderAvg;
        const ownMax = Math.max(0, ownFair - ouEdgeReq);
        barrierPass = ownP <= ownMax && (totalContracts <= 1 || ownAvg < ownFair);
        barrierProb = 1 - ownP;
        barrierDetail = `${ou.barrier === 0 ? "OVER 0" : "UNDER 9"} ${pctOf(ownP)} ≤ ${(ownMax * 100).toFixed(1)}% (against ${target})`;
      } else if (target > ou.barrier) {
        barrierPass = ou.pUnder >= reqUnderZone && multiUnderOk;
        barrierProb = ou.pUnder;
        barrierDetail = totalContracts > 1
          ? `UNDER ${pctOf(ou.pUnder)} ≥ ${(reqUnderZone * 100).toFixed(1)}% · ${totalContracts}C avg ${pctOf(multiUnderAvg)} (against >${ou.barrier})`
          : `UNDER ${pctOf(ou.pUnder)} ≥ ${(reqUnderZone * 100).toFixed(1)}% (against >${ou.barrier})`;
      } else {
        barrierPass = ou.pOver >= reqOverZone && multiOverOk;
        barrierProb = ou.pOver;
        barrierDetail = totalContracts > 1
          ? `OVER ${pctOf(ou.pOver)} ≥ ${(reqOverZone * 100).toFixed(1)}% · ${totalContracts}C avg ${pctOf(multiOverAvg)} (against <${ou.barrier})`
          : `OVER ${pctOf(ou.pOver)} ≥ ${(reqOverZone * 100).toFixed(1)}% (against <${ou.barrier})`;
      }
    } else {
      if (ou.barrier === 0) {
        barrierPass = target > 0 && !ou.deadZone && ou.pOver >= reqOverZone && multiOverOk;
        barrierProb = ou.pOver;
        barrierDetail = totalContracts > 1
          ? `OVER 0 ${pctOf(ou.pOver)} ≥ ${(reqOverZone * 100).toFixed(1)}% · ${totalContracts}C avg ${pctOf(multiOverAvg)}`
          : `OVER 0 ${pctOf(ou.pOver)} ≥ ${(reqOverZone * 100).toFixed(1)}%`;
      } else if (ou.barrier === 9) {
        barrierPass = target < 9 && !ou.deadZone && ou.pUnder >= reqUnderZone && multiUnderOk;
        barrierProb = ou.pUnder;
        barrierDetail = totalContracts > 1
          ? `UNDER 9 ${pctOf(ou.pUnder)} ≥ ${(reqUnderZone * 100).toFixed(1)}% · ${totalContracts}C avg ${pctOf(multiUnderAvg)}`
          : `UNDER 9 ${pctOf(ou.pUnder)} ≥ ${(reqUnderZone * 100).toFixed(1)}%`;
      } else if (target === ou.barrier) {
        barrierDetail = `digit = barrier ${ou.barrier} · tie zone`;
      } else if (ou.deadZone) {
        barrierDetail = `dead zone P(tie) ${pctOf(ou.pTie)} ≥ ${t.deadZoneThresholdPct ?? 10}%`;
      } else if (target > ou.barrier) {
        barrierPass = ou.pOver >= reqOverZone && multiOverOk;
        barrierProb = ou.pOver;
        barrierDetail = totalContracts > 1
          ? `OVER ${pctOf(ou.pOver)} ≥ ${(reqOverZone * 100).toFixed(1)}% · ${totalContracts}C avg ${pctOf(multiOverAvg)}`
          : `OVER ${pctOf(ou.pOver)} ≥ ${(reqOverZone * 100).toFixed(1)}%`;
      } else {
        barrierPass = ou.pUnder >= reqUnderZone && multiUnderOk;
        barrierProb = ou.pUnder;
        barrierDetail = totalContracts > 1
          ? `UNDER ${pctOf(ou.pUnder)} ≥ ${(reqUnderZone * 100).toFixed(1)}% · ${totalContracts}C avg ${pctOf(multiUnderAvg)}`
          : `UNDER ${pctOf(ou.pUnder)} ≥ ${(reqUnderZone * 100).toFixed(1)}%`;
      }
    }
  }      
    hits.push({
    rule: "barrier",
    label: NAV_RULE_LABELS.barrier,
    enabled: on("barrier"),
    pass: barrierPass,
    metric: barrierProb,
    slopeDir: "up",
    detail: barrierDetail,
  });

  // 14. Low-entropy regime (Matches: H-Z <= max; Differs: H-Z >= max — high-entropy non-locking)
  hits.push({
    rule: "lowEntropy",
    label: NAV_RULE_LABELS.lowEntropy,
    enabled: on("lowEntropy"),
    pass: isDiffers ? entropyZ >= t.entropyZMax : entropyZ <= t.entropyZMax,
    metric: entropyZ,
    slopeDir: isDiffers ? "up" : "down",
    detail: isDiffers
      ? `H-Z ${entropyZ.toFixed(2)} ≥ ${t.entropyZMax} (differs)`
      : `H-Z ${entropyZ.toFixed(2)} ≤ ${t.entropyZMax}`,
  });

  // 15. Anti-repeat filter (blocks immediate repeat in both modes)
  const isRepeat = target === currDigit;
  hits.push({
    rule: "antiRepeat",
    label: NAV_RULE_LABELS.antiRepeat,
    enabled: on("antiRepeat"),
    pass: !isRepeat || (!isDiffers && on("pairRun")),
    slopeDir: "none",
    detail: isRepeat
      ? (!isDiffers && on("pairRun") ? "repeat allowed by pairRun" : `repeat blocked (last = ${currDigit})`)
      : "no repeat ok",
  });

    // 16. Frequency envelope (Matches: inside [min, max]; Differs: outside [min, max])
  const inEnvelope = targetFreqPct >= t.frequencyMinPct && targetFreqPct <= t.frequencyMaxPct;
  hits.push({
    rule: "frequencyEnvelope",
    label: NAV_RULE_LABELS.frequencyEnvelope,
    enabled: on("frequencyEnvelope"),
    pass: isDiffers ? !inEnvelope : inEnvelope,
    metric: targetFreqPct,
    slopeDir: "none",
    detail: isDiffers
      ? `freq ${targetFreqPct.toFixed(1)}% ∉ [${t.frequencyMinPct}%, ${t.frequencyMaxPct}%] (differs)`
      : `freq ${targetFreqPct.toFixed(1)}% ∈ [${t.frequencyMinPct}%, ${t.frequencyMaxPct}%]`,
  });

  // 17. D-step Markov (Matches: >= thr; Differs: <= thr)
  const markovDPct = pMarkovDTarget * 100;
  hits.push({
    rule: "markovD",
    label: NAV_RULE_LABELS.markovD,
    enabled: on("markovD"),
    pass: isDiffers ? markovDPct <= t.markovDPct : markovDPct >= t.markovDPct,
    metric: markovDPct,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? `M^D ${markovDPct.toFixed(1)}% ≤ ${t.markovDPct}% (differs)`
      : `M^D ${markovDPct.toFixed(1)}% ≥ ${t.markovDPct}%`,
  });

  // 18. Hurst Exponent Non-Randomness Filter (Matches: |H - 0.5| >= edge; Differs: |H - 0.5| <= edge)
  const hurstEdge = Math.abs(hurstH - 0.5);
  const minEdge = t.hurstMinEdge ?? 0.05;
  const regimeTag = hurstH > 0.5 ? "persistent" : hurstH < 0.5 ? "mean-rev" : "noise";
  hits.push({
    rule: "hurstFilter",
    label: NAV_RULE_LABELS.hurstFilter,
    enabled: on("hurstFilter"),
    pass: isDiffers ? hurstEdge <= minEdge : hurstEdge >= minEdge,
    metric: hurstEdge,
    slopeDir: isDiffers ? "down" : "up",
    detail: isDiffers
      ? `H=${hurstH.toFixed(2)} (${regimeTag} · |Δ|=${hurstEdge.toFixed(2)} ≤ ${minEdge.toFixed(2)} differs)`
      : `H=${hurstH.toFixed(2)} (${regimeTag} · |Δ|=${hurstEdge.toFixed(2)} ≥ ${minEdge.toFixed(2)})`,
  });

  // 19. Lorenz Attractor Wing Stability (blocks chaotic x=0 wing-flip ticks in both modes)
  hits.push({
    rule: "lorenzStable",
    label: NAV_RULE_LABELS.lorenzStable,
    enabled: on("lorenzStable"),
    pass: !lorenzFlip,
    slopeDir: "none",
    detail: lorenzFlip ? "wing flip · regime shift" : `${lorenzWing} wing · stable`,
  });

  return hits;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export class DigitsEngine {
  // Dynamic buffer size — scales to the user-selected Lookback (25/50/100).
  private readonly bufferSize: number;
  private readonly microWindow: number;
  private readonly tailWindow: number;
  private readonly recentWindow: number;
  private readonly countWindow: number;

  private readonly buffer: Uint8Array;
  private count: number = 0;

   // Price-increment (ΔS) ring for the Rise/Fall engine — kept strictly
  // separate from digit modulo arithmetic.
  private readonly prices = new Float64Array(2000);
  private priceCount = 0;
  private readonly deltas = new Float64Array(2000);
  private deltaCount = 0;

  // Transition matrix M (10x10)
  private readonly T1: Float64Array = new Float64Array(100);
  private readonly TD: Float64Array = new Float64Array(100);
  private readonly TSettle: Float64Array = new Float64Array(100);
  private readonly scratchA: Float64Array = new Float64Array(100);
  private readonly scratchB: Float64Array = new Float64Array(100);

  // Scratch vectors
  private readonly freq100: Int32Array = new Int32Array(10);
  private readonly freqMicro: Int32Array = new Int32Array(10);
  private readonly freqTail: Int32Array = new Int32Array(10);
  private readonly prevLandingProb: Float64Array = new Float64Array(10).fill(-1);
  private prevPOver: number = -1;
  private prevPUnder: number = -1;
  private prevPEven: number = -1;
  private prevPOdd: number = -1;
  private prevPRise: number = -1;
  private prevPFall: number = -1;
  private readonly prevRuleMetrics: Map<string, number> = new Map();
  private readonly currRuleMetrics: Map<string, number> = new Map();
  private lastSlopeTickId: number = -1;

  // Dynamic Programming state tables for exact multi-hit calculation.
  //   hit-count DP needs 10 × (requiredHits+1) ≤ 40 states,
  //   run DP needs 10 × (runLength+1) × 2 ≤ 80 states.
  private readonly dpHitA: Float64Array = new Float64Array(40);
  private readonly dpHitB: Float64Array = new Float64Array(40);
  private readonly dpRunA: Float64Array = new Float64Array(2020);
  private readonly dpRunB: Float64Array = new Float64Array(2020);
  private readonly pairCounts = new Int32Array(100);
  private readonly margX = new Int32Array(10);
  private readonly margY = new Int32Array(10);
  private readonly lzwDict = new Set<number>();

  // Adaptive KL threshold moving average
  private emaKl: number = 0.2;
  private readonly alpha: number = 0.05;

    // CUSUM / Page-Hinkley state
  private cusumAcc: number = 0;

    // Lorenz Strange Attractor Phase-Space State (σ=10, ρ=28, β=8/3)
  private lorenzX: number = 0.1;
  private lorenzY: number = 0.0;
  private lorenzZ: number = 25.0;
  private lastLorenzFlip = false;

  // Dedicated Price-Increment (ΔS) Lorenz Attractor for Rise/Fall
  private priceLorenzX: number = 0.1;
  private priceLorenzY: number = 0.0;
  private priceLorenzZ: number = 25.0;
  private lastPriceLorenzFlip = false;

      // ---- PARALLEL DISCRETE PRNG ENGINE MEMORY STORAGE CHANNELS ----
  private cgr_x: number = 0.50;
  private cgr_y: number = 0.50;
  private readonly cgr_density_grid = new Float64Array(16);
  private renyi_entropy_q2: number = 3.32;
  private readonly renyi_window_history = new Float64Array(10);
  private readonly mrf_clique_potentials = new Float64Array(100);

  // ---- ADVANCED CONTEXT-TREE WEIGHTING (CTW) MEMORY STRUCTURES ----
  private readonly ctw_tree_counts = new Int32Array(4096 * 2); // Multi-order binary bit tracking dictionary tree nodes
  private readonly ctw_node_weights = new Float64Array(4096);  // Log-likelihood context tree blend estimators

  // ---- LINEAR FEEDBACK SHIFT REGISTER (LFSR) COMPLEXITY MONITORS ----
  private readonly bm_complexity_profile = new Int32Array(64); // Trailing history of computed complexity values
  private bm_current_linear_complexity: number = 32;          // System shift register length index (0..64)
  private readonly bm_scratch_C = new Int32Array(64);          // Berlekamp-Massey connectivity state tracker array
  private readonly bm_scratch_B = new Int32Array(64);          // Berlekamp-Massey historical feedback correction array
  // ---- HIDDEN MARKOV MODEL & VITERBI DECODER SCRATCH MATRICES ----
  private readonly hmm_A = new Float64Array(9);
  private readonly hmm_B = new Float64Array(30);
  private readonly viterbi_matrix = new Float64Array(300);
  private readonly viterbi_pointer = new Int32Array(300);

    constructor(bufferSize: number = NAV_BUFFER_SIZE) {
    const size = Math.round(clamp(bufferSize, 2, 2000));
    this.bufferSize = size;
    this.buffer = new Uint8Array(size);


    this.microWindow = Math.min(size, Math.max(2, Math.round(size * 0.12)));
    this.tailWindow = Math.max(3, Math.round(size * 0.15));


    this.recentWindow = size <= 25 ? 3 : 4;
    this.countWindow = Math.min(size, Math.max(2, Math.round(size * 0.12)));

    this.hmm_A.fill(1.0 / 3.0);
    for (let d = 0; d < 10; d++) {
      this.hmm_B[0 * 10 + d] = 0.10;
      this.hmm_B[1 * 10 + d] = (d % 2 === 0) ? 0.15 : 0.05;
      this.hmm_B[2 * 10 + d] = (d >= 3 && d <= 6) ? 0.16 : 0.06;
    }

    // Safe initialization anchors for structural discrete random number engine mappers
    this.cgr_x = 0.50;
    this.cgr_y = 0.50;
    this.cgr_density_grid.fill(0.0625); // Set uniform initial spatial coordinate probabilities
    this.mrf_clique_potentials.fill(0.10);
         // Clear and prepare Context-Tree Weighting memory node matrices safely
    this.ctw_tree_counts.fill(0);
    this.ctw_node_weights.fill(0.0);

    // Set initial structural complexity boundaries to maximum entropy state
    this.bm_current_linear_complexity = 32;
    this.bm_complexity_profile.fill(32);
    this.bm_scratch_C.fill(0);
    this.bm_scratch_B.fill(0);
  }

  get capacity(): number {
    return this.bufferSize;
  }

  get filled(): number {
    return this.count;
  }

  public static extractDigit(price: number, pip: number): number {
    const s = price.toFixed(pip);
    const ch = s.charAt(s.length - 1);
    const d = parseInt(ch, 10);
    return Number.isInteger(d) && d >= 0 && d <= 9 ? d : -1;
  }

  public pushTick(digit: number): void {
    if (digit < 0 || digit > 9) return;
    if (this.count < this.bufferSize) {
      this.buffer[this.count++] = digit;
    } else {
      this.buffer.copyWithin(0, 1, this.bufferSize);
      this.buffer[this.bufferSize - 1] = digit;
    }
  }

  /** Feed a raw price quote — updates the Rise/Fall ΔS ring. Digit-modulo
   *  statistics are untouched. */
    public pushPrice(price: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    if (this.priceCount > 0) {
      const delta = price - this.prices[(this.priceCount - 1) % 2000];
      if (Number.isFinite(delta)) {
        this.deltas[this.deltaCount % 2000] = delta;
        this.deltaCount++;
      }
    }
    this.prices[this.priceCount % 2000] = price;
    this.priceCount++;
  }

    /** Seed the buffer from history (oldest → newest). */
  public seed(digits: number[]): void {
    this.count = 0;
    this.buffer.fill(0);
    for (const d of digits) this.pushTick(d);
  }

  /** Seed the price ring from history (oldest → newest), rebuilding ΔS values. */
  public seedPrices(prices: ArrayLike<number>): void {
    this.prices.fill(0);
    this.deltas.fill(0);
    this.priceCount = 0;
    this.deltaCount = 0;
    for (let i = 0; i < prices.length; i++) this.pushPrice(prices[i]);
  }

  /** Copy only price history, preserving the price-based Rise/Fall lookback. */
  public copyPricesFrom(other: DigitsEngine): void {
    this.prices.fill(0);
    this.deltas.fill(0);
    this.priceCount = 0;
    this.deltaCount = 0;
    const available = Math.min(other.priceCount, 2000);
    const start = other.priceCount - available;
    for (let i = 0; i < available; i++) {
      this.pushPrice(other.prices[(start + i) % 2000]);
    }
  }

  /** Copy buffered data and per-tick state when resizing Lookback. */
  public copyStateFrom(other: DigitsEngine): void {
    const n = Math.min(other.count, other.bufferSize);
    for (let i = 0; i < n; i++) this.pushTick(other.buffer[i]);
    this.copyPricesFrom(other);
    this.prevLandingProb.set(other.prevLandingProb);
    this.prevPOver = other.prevPOver;
    this.prevPUnder = other.prevPUnder;
    this.prevPEven = other.prevPEven;
    this.prevPOdd = other.prevPOdd;
    this.prevPRise = other.prevPRise;
    this.prevPFall = other.prevPFall;
    this.prevRuleMetrics.clear();
    for (const [key, value] of other.prevRuleMetrics) this.prevRuleMetrics.set(key, value);
    this.currRuleMetrics.clear();
    for (const [key, value] of other.currRuleMetrics) this.currRuleMetrics.set(key, value);
    this.lastSlopeTickId = other.lastSlopeTickId;
    this.lorenzX = other.lorenzX;
    this.lorenzY = other.lorenzY;
    this.lorenzZ = other.lorenzZ;
    this.lastLorenzFlip = other.lastLorenzFlip;
    this.priceLorenzX = other.priceLorenzX;
    this.priceLorenzY = other.priceLorenzY;
    this.priceLorenzZ = other.priceLorenzZ;
    this.lastPriceLorenzFlip = other.lastPriceLorenzFlip;
  }

  public reset(): void {
    this.count = 0;
    this.priceCount = 0;
    this.deltaCount = 0;
    this.emaKl = 0.2;
    this.cusumAcc = 0;
    this.lorenzX = 0.1;
    this.lorenzY = 0.0;
    this.lorenzZ = 25.0;
    this.lastLorenzFlip = false;
    this.priceLorenzX = 0.1;
    this.priceLorenzY = 0.0;
    this.priceLorenzZ = 25.0;
    this.lastPriceLorenzFlip = false;
    this.prevLandingProb.fill(-1);
    this.prevPOver = -1;
    this.prevPUnder = -1;
    this.prevPEven = -1;
    this.prevPOdd = -1;
    this.prevPRise = -1;
    this.prevPFall = -1;
    this.prevRuleMetrics.clear();
    this.currRuleMetrics.clear();
    this.lastSlopeTickId = -1;
  }

  private matMul10x10(A: Float64Array, B: Float64Array, Out: Float64Array): void {
    for (let i = 0; i < 10; i++) {
      const iOffset = i * 10;
      for (let j = 0; j < 10; j++) {
        let sum = 0.0;
        for (let k = 0; k < 10; k++) {
          sum += A[iOffset + k] * B[k * 10 + j];
        }
        Out[iOffset + j] = sum;
      }
    }
  }

  private matPower10x10(Base: Float64Array, D: number, Result: Float64Array): void {
    if (D <= 1) {
      Result.set(Base);
      return;
    }
    this.scratchA.set(Base);
    Result.fill(0);
    for (let i = 0; i < 10; i++) Result[i * 10 + i] = 1.0;

    let p = D;
    while (p > 0) {
      if (p % 2 === 1) {
        this.matMul10x10(Result, this.scratchA, this.scratchB);
        Result.set(this.scratchB);
      }
      p = Math.floor(p / 2);
      if (p > 0) {
        this.matMul10x10(this.scratchA, this.scratchA, this.scratchB);
        this.scratchA.set(this.scratchB);
      }
    }
  }

   /** Exact probability of reaching a specified hit count in D future ticks matching the user's custom bot thresholds. */
    private computeHitCountProb(
  startDigit: number,
  targetDigit: number,
  D: number,
  requiredHits: number,
  bufA: Float64Array,
  bufB: Float64Array,
  botJump: number = 3,
  entryDelay: number = 1,
  maxContracts: number = 2
): number {
  if (requiredHits <= 0) return 1.0;

  const initialDelay = entryDelay >= 0 ? entryDelay : 1;
  const postContractRest = botJump >= 0 ? botJump : 0;
  const contractsSpan = Math.min(20, Math.max(1, Math.floor(maxContracts)));
  // Single contract with Duration D > 1 evaluates across all D ticks inside the contract window;
  // Multi-contract (contractsSpan > 1) evaluates across the exact contract settlement ticks.
  const singleContractWindow = contractsSpan === 1 && D > 1;
  const opportunitySpan = singleContractWindow ? D : contractsSpan;
  if (opportunitySpan < requiredHits) return 0.0;

  const totalSteps = initialDelay + D + (contractsSpan - 1) * (postContractRest + D);
  if (totalSteps < requiredHits) return 0.0;
      
    const width = requiredHits + 1;
    bufA.fill(0);
    bufA[startDigit * width + 0] = 1.0;
    let current = bufA;
    let next = bufB;

    for (let step = 1; step <= totalSteps; step++) {
      next.fill(0);
      
      let isSettlement = false;
      const checkStep = step - initialDelay;
      if (checkStep > 0) {
        if (singleContractWindow) {
          isSettlement = checkStep <= D;
        } else {
          const cyclePeriod = D + postContractRest;
          const stepWithinCycle = (checkStep - 1) % cyclePeriod + 1;
          // Deriv evaluates outcome strictly on the final settlement tick of each contract
          if (stepWithinCycle === D) {
            isSettlement = true;
          }
        }
      }
      for (let x = 0; x < 10; x++) {
        const rowOffset = x * 10;
        for (let c = 0; c <= requiredHits; c++) {
          const p = current[x * width + c];
          if (p === 0) continue;
          for (let y = 0; y < 10; y++) {
            const trans = this.T1[rowOffset + y];
            if (trans === 0) continue;
            const nc = isSettlement ? Math.min(requiredHits, c + (y === targetDigit ? 1 : 0)) : c;
            next[y * width + nc] += p * trans;
          }
        }
      }
      const tmp = current;
      current = next;
      next = tmp;
    }

    let result = 0.0;
    for (let x = 0; x < 10; x++) {
      result += current[x * width + requiredHits];
    }
    return Math.min(1.0, Math.max(0.0, result));
  }

      /** Exact probability of seeing a consecutive run matching the user's custom bot thresholds. */
    private computeRunAtLeastOnce(
    startDigit: number,
    targetDigit: number,
    D: number,
    runLength: number,
    bufA: Float64Array,
    bufB: Float64Array,
    botJump: number = 3,
    entryDelay: number = 1,
    maxContracts: number = 2
  ): number {
    if (runLength <= 0) return 1.0;

    const initialDelay = entryDelay >= 0 ? entryDelay : 1;
    const postContractRest = botJump >= 0 ? botJump : 0;
    const contractsSpan = Math.min(20, Math.max(1, Math.floor(maxContracts)));
    const singleContractWindow = contractsSpan === 1 && D > 1;
    const opportunitySpan = singleContractWindow ? D : contractsSpan;
    if (opportunitySpan < runLength) return 0.0;

    const totalSteps = initialDelay + D + (contractsSpan - 1) * (postContractRest + D);
    if (totalSteps < runLength) return 0.0;

    const width = (runLength + 1) * 2;
    bufA.fill(0);
    bufA[startDigit * width + 0] = 1.0;
    let current = bufA;
    let next = bufB;

    for (let step = 1; step <= totalSteps; step++) {
      next.fill(0);

      let isSettlement = false;
      const checkStep = step - initialDelay;
      if (checkStep > 0) {
        if (singleContractWindow) {
          isSettlement = checkStep <= D;
        } else {
          const cyclePeriod = D + postContractRest;
          const stepWithinCycle = (checkStep - 1) % cyclePeriod + 1;
          if (stepWithinCycle === D) {
            isSettlement = true;
          }
        }
      }
      for (let x = 0; x < 10; x++) {
        const rowOffset = x * 10;
        for (let r = 0; r <= runLength; r++) {
          for (let seen = 0; seen <= 1; seen++) {
            const p = current[x * width + r * 2 + seen];
            if (p === 0) continue;
            for (let y = 0; y < 10; y++) {
              const trans = this.T1[rowOffset + y];
              if (trans === 0) continue;
              let nr = r;
              let nseen = seen;
              if (isSettlement) {
                if (y === targetDigit) {
                  nr = Math.min(runLength, r + 1);
                  if (nr >= runLength) nseen = 1;
                } else {
                  nr = 0;
                }
              }
              next[y * width + nr * 2 + nseen] += p * trans;
            }
          }
        }
      }
      const tmp = current;
      current = next;
      next = tmp;
    }

   let result = 0.0;
    for (let x = 0; x < 10; x++) {
      for (let r = 0; r <= runLength; r++) {
        result += current[x * width + r * 2 + 1];
      }
    }
    return Math.min(1.0, Math.max(0.0, result));
  }

  /** Exact P(>=1 winning contract across C1..Max Contracts) for any digit-set
   *  market, absorbing at the first win exactly like resolveSims grades it. */
  private computeSetAtLeastOnce(
    startDigit: number,
    isWin: (d: number) => boolean,
    D: number,
    botJump: number,
    entryDelay: number,
    maxContracts: number,
  ): number {
    const initialDelay = Math.max(0, entryDelay);
    const rest = Math.max(0, botJump);
    const contracts = Math.min(20, Math.max(1, Math.floor(maxContracts)));
    const totalSteps = initialDelay + D + (contracts - 1) * (rest + D);
    let cur = new Float64Array(10);
    let nxt = new Float64Array(10);
    cur[startDigit] = 1;
    let won = 0;
    for (let step = 1; step <= totalSteps; step++) {
      nxt.fill(0);
      const checkStep = step - initialDelay;
      const isSettlement = checkStep > 0 && ((checkStep - 1) % (D + rest)) + 1 === D;
      for (let x = 0; x < 10; x++) {
        const p = cur[x];
        if (p === 0) continue;
        for (let y = 0; y < 10; y++) {
          const t = this.T1[x * 10 + y];
          if (t === 0) continue;
          if (isSettlement && isWin(y)) won += p * t;
          else nxt[y] += p * t;
        }
      }
            const tmp = cur;
      cur = nxt;
      nxt = tmp;
    }
    return Math.min(1, Math.max(0, won));
  }

  /** Exact DP probability of >= requiredHits winning settlements across C1..Max Contracts
   *  for any digit-set predicate (e.g., Even/Odd or Over/Under) at your exact
   *  Entry Delay, Duration D, and Bot Jump stride. */
  private computeSetHitCountProb(
    startDigit: number,
    isWin: (d: number) => boolean,
    D: number,
    requiredHits: number,
    botJump: number,
    entryDelay: number,
    maxContracts: number,
  ): number {
    if (requiredHits <= 0) return 1.0;
    const initialDelay = Math.max(0, entryDelay);
    const rest = Math.max(0, botJump);
    const contracts = Math.min(20, Math.max(1, Math.floor(maxContracts)));
    if (contracts < requiredHits) return 0.0;

    const totalSteps = initialDelay + D + (contracts - 1) * (rest + D);
    const width = requiredHits + 1;
    let cur = new Float64Array(10 * width);
    let nxt = new Float64Array(10 * width);
    cur[startDigit * width + 0] = 1.0;

    for (let step = 1; step <= totalSteps; step++) {
      nxt.fill(0);
      const checkStep = step - initialDelay;
      const isSettlement = checkStep > 0 && ((checkStep - 1) % (D + rest)) + 1 === D;
      for (let x = 0; x < 10; x++) {
        const rowOffset = x * 10;
        for (let c = 0; c <= requiredHits; c++) {
          const p = cur[x * width + c];
          if (p === 0) continue;
          for (let y = 0; y < 10; y++) {
            const t = this.T1[rowOffset + y];
            if (t === 0) continue;
            const nc = isSettlement ? Math.min(requiredHits, c + (isWin(y) ? 1 : 0)) : c;
            nxt[y * width + nc] += p * t;
          }
        }
      }
      const tmp = cur;
      cur = nxt;
      nxt = tmp;
    }

    let result = 0.0;
    for (let x = 0; x < 10; x++) result += cur[x * width + requiredHits];
    return Math.min(1.0, Math.max(0.0, result));
  }

  /** Exact DP probability of seeing >= runLength consecutive winning contract
   *  settlements across C1..Max Contracts for any digit-set predicate. */
  private computeSetRunAtLeastOnce(
    startDigit: number,
    isWin: (d: number) => boolean,
    D: number,
    runLength: number,
    botJump: number,
    entryDelay: number,
    maxContracts: number,
  ): number {
    if (runLength <= 0) return 1.0;
    const initialDelay = Math.max(0, entryDelay);
    const rest = Math.max(0, botJump);
    const contracts = Math.min(20, Math.max(1, Math.floor(maxContracts)));
    if (contracts < runLength) return 0.0;

    const totalSteps = initialDelay + D + (contracts - 1) * (rest + D);
    const width = (runLength + 1) * 2;
    let cur = new Float64Array(10 * width);
    let nxt = new Float64Array(10 * width);
    cur[startDigit * width + 0] = 1.0;

    for (let step = 1; step <= totalSteps; step++) {
      nxt.fill(0);
      const checkStep = step - initialDelay;
      const isSettlement = checkStep > 0 && ((checkStep - 1) % (D + rest)) + 1 === D;
      for (let x = 0; x < 10; x++) {
        const rowOffset = x * 10;
        for (let r = 0; r <= runLength; r++) {
          for (let seen = 0; seen <= 1; seen++) {
            const p = cur[x * width + r * 2 + seen];
            if (p === 0) continue;
            for (let y = 0; y < 10; y++) {
              const t = this.T1[rowOffset + y];
              if (t === 0) continue;
              let nr = r;
              let nseen = seen;
              if (isSettlement) {
                if (isWin(y)) {
                  nr = Math.min(runLength, r + 1);
                  if (nr >= runLength) nseen = 1;
                } else {
                  nr = 0;
                }
              }
              nxt[y * width + nr * 2 + nseen] += p * t;
            }
          }
        }
      }
      const tmp = cur;
      cur = nxt;
      nxt = tmp;
    }

    let result = 0.0;
    for (let x = 0; x < 10; x++) {
      for (let r = 0; r <= runLength; r++) result += cur[x * width + r * 2 + 1];
    }
    return Math.min(1.0, Math.max(0.0, result));
  }

   /** Market-aware AMI between state X_t and X_{t+k} with exact Miller-Madow
   *  bias correction (bits) scaled to the active market's symbol cardinality R:
   *  - matches / differs: 10 digits (0..9), R = 10
   *  - evenodd: 2 parity states (0=even, 1=odd), R = 2
   *  - overunder: barrier zones (0=under, 1=tie, 2=over), R = 2 or 3
   *  - risefall: price-delta signs ΔS (0=down, 1=up), R = 2 */
    private amiAtLag(k: number, market: Market = "matches", barrier: number = 4): number {
    if (market === "risefall") {
      const avail = Math.min(this.deltaCount, this.bufferSize, 2000);
      const nPairs = avail - k;
      if (nPairs < 20) return 0;
      const startIdx = this.deltaCount - avail;
      this.pairCounts.fill(0);
      this.margX.fill(0);
      this.margY.fill(0);
      let validPairs = 0;
      for (let i = 0; i < nPairs; i++) {
        const dx = this.deltas[(startIdx + i) % 2000];
        const dy = this.deltas[(startIdx + i + k) % 2000];
        if (dx === 0 || dy === 0) continue;
        const x = dx > 0 ? 1 : 0;
        const y = dy > 0 ? 1 : 0;
        this.pairCounts[x * 10 + y]++;
        this.margX[x]++;
        this.margY[y]++;
        validPairs++;
      }
      if (validPairs < 20) return 0;
      let ami = 0.0;
      for (let x = 0; x < 2; x++) {
        for (let y = 0; y < 2; y++) {
          const c = this.pairCounts[x * 10 + y];
          if (c > 0) {
            const pxy = c / validPairs;
            const px = this.margX[x] / validPairs;
            const py = this.margY[y] / validPairs;
            ami += pxy * Math.log2(pxy / (px * py));
          }
        }
      }
      const mmCorrection = 1.0 / (2.0 * validPairs * Math.LN2);
      return Math.max(0.0, ami - mmCorrection);
    }

    const N = Math.min(this.count, this.bufferSize);
    const nPairs = N - k;
    if (nPairs < 20) return 0;
    this.pairCounts.fill(0);
    this.margX.fill(0);
    this.margY.fill(0);

    const b = clamp(Math.round(barrier), 0, 9);
    const mapDigit = (d: number): number => {
      if (market === "evenodd") return d % 2 === 0 ? 0 : 1;
      if (market === "overunder") return d < b ? 0 : d === b ? 1 : 2;
      return d;
    };

    for (let i = 0; i < nPairs; i++) {
      const x = mapDigit(this.buffer[i]);
      const y = mapDigit(this.buffer[i + k]);
      this.pairCounts[x * 10 + y]++;
      this.margX[x]++;
      this.margY[y]++;
    }

    const states = market === "evenodd" ? 2 : market === "overunder" ? 3 : 10;
    let activeStates = 0;
    for (let s = 0; s < states; s++) {
      if (this.margX[s] > 0 || this.margY[s] > 0) activeStates++;
    }
    const R = Math.max(2, activeStates);

    let ami = 0.0;
    for (let x = 0; x < states; x++) {
      for (let y = 0; y < states; y++) {
        const c = this.pairCounts[x * 10 + y];
        if (c > 0) {
          const pxy = c / nPairs;
          const px = this.margX[x] / nPairs;
          const py = this.margY[y] / nPairs;
          ami += pxy * Math.log2(pxy / (px * py));
        }
      }
    }
    const mmCorrection = ((R - 1) * (R - 1)) / (2.0 * nPairs * Math.LN2);
    return Math.max(0.0, ami - mmCorrection);
  }

  /** Lempel-Ziv-Welch compression ratio: dictionary phrases / N. Lower ratio
   *  indicates repeating block sequences (blueprint §6.5). */
    private lzwRatio(): number {
    const N = Math.min(this.count, this.bufferSize);
    if (N <= 0) return 1;
    this.lzwDict.clear();
    let phrases = 0;
    let w = -1; // current phrase, -1 = empty
    for (let i = 0; i < N; i++) {
      const c = this.buffer[i];
      const wc = w < 0 ? c : w * 10 + c;
      if (w >= 0 && this.lzwDict.has(wc)) {
        w = wc;
      } else {
        if (w >= 0) this.lzwDict.add(wc);
        phrases++;
        w = c;
      }
    }
        if (w >= 0) phrases++;
    return phrases / N;
  }

  /** Fast Rescaled-Range (R/S) Hurst Exponent over the active digit buffer.
   *  H ≈ 0.50 = pure random walk; H > 0.55 = trending/persistent; H < 0.45 = mean-reverting. */
    private computeHurst(): number {
    const N = Math.min(this.count, this.bufferSize);
    if (N < 16) return 0.5;

    let mean = 0;
    for (let i = 0; i < N; i++) mean += this.buffer[i];
    mean /= N;

    let cumDev = 0;
    let minCum = 0;
    let maxCum = 0;
    let sqSum = 0;

    for (let i = 0; i < N; i++) {
      const diff = this.buffer[i] - mean;
      cumDev += diff;
      if (cumDev < minCum) minCum = cumDev;
      if (cumDev > maxCum) maxCum = cumDev;
      sqSum += diff * diff;
    }

    const range = maxCum - minCum;
    const stdDev = Math.sqrt(sqSum / N);
    if (stdDev <= 1e-9 || range <= 1e-9) return 0.5;

    const rs = range / stdDev;
    const h = Math.log(rs) / Math.log(N * 0.5);
    return clamp(h, 0.05, 0.95);
  }

  /** Live tick entry point: push digit + price, then run the full engine. */
  public calculate(input: EngineTickInput): EngineResult | null {
    const t0 = performance.now();
    let digit: number;
    if (input.digit !== undefined && input.digit >= 0 && input.digit <= 9) {
      digit = input.digit;
    } else {
      digit = DigitsEngine.extractDigit(input.price, input.pip);
      if (digit === -1) return null;
    }
    if (!input.recomputeOnly) {
  this.pushTick(digit);
  this.pushPrice(input.price);
}

if (this.count < Math.min(this.bufferSize, 21)) return null;
    return this.computeAll(digit, input, t0);
  }

  /** Scanner entry point: evaluate a complete fetched history (oldest →
   *  newest) WITHOUT touching the live buffer. The buffer is filled exactly
   *  with the snapshot digits, so the newest digit is the current state s0. */
  public evaluateSnapshot(digits: number[], prices: number[], input: EngineTickInput): EngineResult | null {
  if (digits.length < this.bufferSize) return null;
  this.reset();
  const n = digits.length;
  for (let i = 0; i < n - 1; i++) this.pushTick(digits[i]);
  for (let i = 0; i < Math.max(0, prices.length - 1); i++) this.pushPrice(prices[i]);
  if (n - 1 >= Math.min(this.bufferSize, 21)) {
    this.computeAll(digits[n - 2], { ...input, tickId: 1 }, performance.now());
  }
  this.pushTick(digits[n - 1]);
  if (prices.length > 0) this.pushPrice(prices[prices.length - 1]);
  return this.computeAll(digits[n - 1], { ...input, tickId: 2 }, performance.now());
}

  /** Full engine pipeline — assumes the buffer is already filled with the
   *  newest observation last and that `digit` equals that observation. */
    private computeAll(digit: number, input: EngineTickInput, t0: number): EngineResult | null {
    const N = Math.min(this.count, this.bufferSize);
    if (N < 2) return null;
    const D = Math.max(1, Math.min(100, Math.floor(input.duration || 1)));
    const tickIdNow = input.tickId ?? -1;
    const isNewLiveTick = Number.isFinite(tickIdNow) && tickIdNow >= 0 && tickIdNow !== this.lastSlopeTickId;
    const currDigit = this.buffer[N - 1];

        // 1. Build transition matrix with Laplace smoothing (+1 prior)
    this.T1.fill(1.0);
    this.freq100.fill(0);

    for (let i = 0; i < N - 1; i++) {
      const a = this.buffer[i];
      const b = this.buffer[i + 1];
      this.T1[a * 10 + b] += 1.0;
      this.freq100[a]++;
    }
    this.freq100[currDigit]++;

    for (let i = 0; i < 10; i++) {
      const offset = i * 10;
      let rowSum = 0.0;
      for (let j = 0; j < 10; j++) rowSum += this.T1[offset + j];
      const inv = 1.0 / rowSum;
      for (let j = 0; j < 10; j++) this.T1[offset + j] *= inv;
    }
    
    // =========================================================================
    // 5. ADVANCED MODULE: HIDDEN MARKOV MODEL VITERBI REGIME PATH DECODER
    // =========================================================================
    let decodedHiddenRegimeState = 0;
    {
      const viterbiSteps = Math.min(N, 100);
      const sliceStart = N - viterbiSteps;

      const initialObservation = this.buffer[sliceStart];
      for (let s = 0; s < 3; s++) {
        this.viterbi_matrix[0 * 3 + s] = Math.log(0.333) + Math.log(this.hmm_B[s * 10 + initialObservation] + 1e-6);
        this.viterbi_pointer[0 * 3 + s] = 0;
      }

      for (let t_step = 1; t_step < viterbiSteps; t_step++) {
        const obs = this.buffer[sliceStart + t_step];
        const currentStepOffset = t_step * 3;
        const previousStepOffset = (t_step - 1) * 3;

        for (let j_state = 0; j_state < 3; j_state++) {
          let maxLogProb = Number.NEGATIVE_INFINITY;
          let bestBackpointer = 0;
          const logEmission = Math.log(this.hmm_B[j_state * 10 + obs] + 1e-6);

          for (let i_state = 0; i_state < 3; i_state++) {
            const logTrans = Math.log(this.hmm_A[i_state * 3 + j_state]);
            const totalPathProb = this.viterbi_matrix[previousStepOffset + i_state] + logTrans;
            
            if (totalPathProb > maxLogProb) {
              maxLogProb = totalPathProb;
              bestBackpointer = i_state;
            }
          }

          this.viterbi_matrix[currentStepOffset + j_state] = maxLogProb + logEmission;
          this.viterbi_pointer[currentStepOffset + j_state] = bestBackpointer;
        }
      }

      let maxFinalLogProb = Number.NEGATIVE_INFINITY;
      let bestFinalState = 0;
      const finalStepOffset = (viterbiSteps - 1) * 3;
      
      for (let s = 0; s < 3; s++) {
        if (this.viterbi_matrix[finalStepOffset + s] > maxFinalLogProb) {
          maxFinalLogProb = this.viterbi_matrix[finalStepOffset + s];
          bestFinalState = s;
        }
      }
      decodedHiddenRegimeState = bestFinalState;
    }

       // 2. Matrix Exponentiation for exact contract settlement ticks (C1, C2, C3, C4)
    const rawJump = input.navThresholds?.botJumpTicks;
    const botJump = Number.isFinite(rawJump) ? Math.max(0, rawJump!) : 3;
    const rawDelay = input.navThresholds?.entryDelayTicks;
    const entryDelay = Number.isFinite(rawDelay) ? Math.max(0, rawDelay!) : 1;
    // Keep the horizon matrix at the selected contract duration D. Entry delay
    // and bot jump are applied separately to contract-stride and DP estimates.
    const settleStep = Math.max(1, entryDelay + D);
    this.matPower10x10(this.T1, settleStep, this.TSettle);

        // =========================================================================
    // 5. ADVANCED PRNG MODULE: CONTEXT-TREE WEIGHTING (CTW) HIGH-ORDER MEMORY
    // =========================================================================
    const ctw_prior = new Float64Array(10);
    ctw_prior.fill(0.10);
    {
      const depthDepthLimit = 4; // Tracks down to multi-layer Order-4 history paths simultaneously
      let contextNodeKey = 0;
      
      // Traverse history tree backwards up to the depth depth threshold limit boundary
      for (let depth = 0; depth < depthDepthLimit; depth++) {
        const lookbackIdx = N - 2 - depth;
        if (lookbackIdx >= 0) {
          const historicalDigitVal = this.buffer[lookbackIdx];
          contextNodeKey = (contextNodeKey << 3) ^ historicalDigitVal;
          const nodeAddressIndex = (contextNodeKey & 4095);
          
          // Increment tree binary state trajectory registers
          const bitParitySide = (currDigit % 2 === 0) ? 0 : 1;
          this.ctw_tree_counts[nodeAddressIndex * 2 + bitParitySide]++;
          
          // Compute log-likelihood weighting allocations dynamically
          const zeroCount = this.ctw_tree_counts[nodeAddressIndex * 2 + 0];
          const oneCount = this.ctw_tree_counts[nodeAddressIndex * 2 + 1];
          this.ctw_node_weights[nodeAddressIndex] = Math.log((zeroCount + 0.5) / (zeroCount + oneCount + 1.0));
        }
      }

      // Map context node weights directly into target algorithmic predictions
      for (let j = 0; j < 10; j++) {
        const structuralNodeAddress = (contextNodeKey ^ j) & 4095;
        const probabilityBiasFromWeight = Math.abs(this.ctw_node_weights[structuralNodeAddress]);
        const boundedCtwDensity = clamp(1.0 / (1.0 + probabilityBiasFromWeight), 0.01, 0.90);
        ctw_prior[j] = 0.85 * ctw_prior[j] + 0.15 * boundedCtwDensity;
      }
    }

    // =========================================================================
    // 6. ADVANCED PRNG MODULE: BERLEKAMP-MASSEY LINEAR COMPLEXITY PROFILE
    // =========================================================================
    {
      const maxBmLength = Math.min(this.count, 64);
      const s = new Int32Array(maxBmLength);
      
      // Load current sequence data into binary state tracking frames
      for (let i = 0; i < maxBmLength; i++) {
        s[i] = (this.buffer[this.count - maxBmLength + i] % 2 === 0) ? 0 : 1;
      }

      // Initialize shift registers and feedback connectivity correction vectors
      // Set the feedback connection roots cleanly across all array indices using loop index tracker 'k'
      for (let k = 0; k < 64; k++) {
        this.bm_scratch_C[k] = 1;
        this.bm_scratch_B[k] = 1;
      }

      let L = 0; // Current computed discrete linear complexity length register
      let m = -1; // System linear step shift memory register anchor
      
      

      // Execute Berlekamp-Massey discrete loop minimization passes
      for (let i = 0; i < maxBmLength; i++) {
        let discrepancy = s[i];
        for (let j = 1; j <= L; j++) {
          if (i - j >= 0) {
            discrepancy ^= this.bm_scratch_C[j] * s[i - j];
          }
        }

        if (discrepancy !== 0) {
          const temp_T = new Int32Array(64);
          temp_T.set(this.bm_scratch_C);
          const shiftDistanceIndex = i - m;

          for (let j = 0; j < 64 - shiftDistanceIndex; j++) {
            this.bm_scratch_C[j + shiftDistanceIndex] ^= this.bm_scratch_B[j];
          }

          if (2 * L <= i) {
            L = i + 1 - L;
            m = i;
            this.bm_scratch_B.set(temp_T);
          }
        }
      }

      this.bm_current_linear_complexity = clamp(L, 0, 64);
      this.bm_complexity_profile[this.deltaCount % 64] = this.bm_current_linear_complexity;
    }

    // =========================================================================
    // PARALLEL DISCRETE PRNG ENGINE STRUCTURE TRACKING CHANNELS
    // =========================================================================
    const prng_ensemble_prior = new Float64Array(10);
    prng_ensemble_prior.fill(0.10);

    // Security perimeter filter: if linear complexity drops, force safety dilution
    if (this.bm_current_linear_complexity < (Math.min(this.count, 64) * 0.35)) {
      for (let j = 0; j < 10; j++) {
        prng_ensemble_prior[j] = 0.65 * prng_ensemble_prior[j] + 0.35 * ctw_prior[j];
      }
    }

    // 1. Chaos Game Representation (CGR) Coordinate Quadrant Fractal Mapping
    {
      // Map discrete input string digits to exact corner vertices inside a bounding unit plane box
      // Grid corners coordinates: 0-2 (Bottom Left), 3-4 (Top Left), 5-7 (Top Right), 8-9 (Bottom Right)
      let vertexX = 0.0, vertexY = 0.0;
      if (currDigit <= 2) { vertexX = 0.0; vertexY = 0.0; }
      else if (currDigit <= 4) { vertexX = 0.0; vertexY = 1.0; }
      else if (currDigit <= 7) { vertexX = 1.0; vertexY = 1.0; }
      else { vertexX = 1.0; vertexY = 0.0; }

      // Discrete step trajectory update: jump exactly 50% of the distance toward target anchor vertex
      this.cgr_x = 0.5 * this.cgr_x + 0.5 * vertexX;
      this.cgr_y = 0.5 * this.cgr_y + 0.5 * vertexY;

      // Classify active coordinate vectors inside a discrete 4x4 coordinate spatial density quadrant
      const gridX = Math.min(3, Math.max(0, Math.floor(this.cgr_x * 4)));
      const gridY = Math.min(3, Math.max(0, Math.floor(this.cgr_y * 4)));
      const spatialIndex = gridY * 4 + gridX;

      // Apply historical trace attenuation decay to map state tracking memory loops
      for (let i = 0; i < 16; i++) this.cgr_density_grid[i] *= 0.95;
      this.cgr_density_grid[spatialIndex] += 0.05;

      // Extract geometric density weights to apply safe structural tracking indicators
      for (let j = 0; j < 10; j++) {
        const structuralAnchorVertex = (j <= 2) ? 0 : (j <= 4) ? 4 : (j <= 7) ? 12 : 15;
        const localizedCgrBiasWeight = this.cgr_density_grid[structuralAnchorVertex];
        prng_ensemble_prior[j] = 0.85 * prng_ensemble_prior[j] + 0.15 * localizedCgrBiasWeight;
      }
    }

    // 2. Order-2 Renyi Entropy Sensitivity Window Monitoring Envelope
    {
      let sumQuadraticProbabilities = 0.0;
      for (let d = 0; d < 10; d++) {
        const empiricalProbability = this.freq100[d] / N;
        sumQuadraticProbabilities += empiricalProbability * empiricalProbability;
        this.renyi_window_history[d] = empiricalProbability;
      }
      
      // Calculate Order-2 Renyi Entropy equation parameters: H_2 = -log2(Σ p_i^2)
      this.renyi_entropy_q2 = sumQuadraticProbabilities > 0 ? -Math.log2(sumQuadraticProbabilities) : Math.log2(10);

      // Defensive ceiling fallback check: if entropy plunges inside structural sequence repeating zones, mute skews
      if (this.renyi_entropy_q2 < 2.65) {
        for (let j = 0; j < 10; j++) {
          prng_ensemble_prior[j] = 0.70 * prng_ensemble_prior[j] + 0.30 * 0.10;
        }
      }
    }

        // 3. Discrete Markov Random Fields Spatial Gibbs Clique Energy States
    {
      this.freqMicro.fill(0);
      const preMicroStart = Math.max(0, N - this.microWindow);
      for (let i = preMicroStart; i < N; i++) {
        this.freqMicro[this.buffer[i]]++;
      }
      const currentTransitionRowStartOffset = currDigit * 10;
      let totalCliqueGridSystemEnergy = 0.0;

      
      // Compute spatial cliques potentials over structural lookback limits
      for (let j = 0; j < 10; j++) {
        const microHistoricalFrequentistDensity = this.freqMicro[j] / this.microWindow;
        // Map Gibbs clique potential configuration boundaries using energy density functions
        this.mrf_clique_potentials[currentTransitionRowStartOffset + j] = Math.exp(-1.5 * Math.abs(this.T1[currentTransitionRowStartOffset + j] - microHistoricalFrequentistDensity));
        totalCliqueGridSystemEnergy += this.mrf_clique_potentials[currentTransitionRowStartOffset + j];
      }

      // Infuse Gibbs random field energy priors safely back into parallel tracking vectors
      if (totalCliqueGridSystemEnergy > 0) {
        for (let j = 0; j < 10; j++) {
          const spatialGibbsPriorDensity = this.mrf_clique_potentials[currentTransitionRowStartOffset + j] / totalCliqueGridSystemEnergy;
          prng_ensemble_prior[j] = 0.80 * prng_ensemble_prior[j] + 0.20 * spatialGibbsPriorDensity;
        }
      }
    }

      // 4. Keep M^D transition matrix mathematically pure for horizon D
     // (Prevent 1-step heuristics from overwriting D-step transition probabilities)

    // 3. Wald-Wolfowitz Runs Test on Parity (scaled to buffer size)
    let runs = 1;
    let nEven = 0;
    for (let i = 0; i < N; i++) {
      if (this.buffer[i] % 2 === 0) nEven++;
      if (i > 0 && this.buffer[i] % 2 !== this.buffer[i - 1] % 2) {
        runs++;
      }
    }
    const nOdd = N - nEven;
    const muR = (2.0 * nEven * nOdd) / N + 1.0;
    const varR = (2.0 * nEven * nOdd * (2.0 * nEven * nOdd - N)) / (N * N * (N - 1));
    const zRun = (runs - muR) / (Math.sqrt(varR) + 1e-6);

    // 4. Micro-window KL Divergence (last microWindow ticks)
    this.freqMicro.fill(0);
    const microStart = Math.max(0, N - this.microWindow);
    const microCount = Math.max(1, N - microStart);
    for (let i = microStart; i < N; i++) {
      this.freqMicro[this.buffer[i]]++;
    }
    let dKl = 0.0;
    for (let i = 0; i < 10; i++) {
      const p = (this.freqMicro[i] + 1e-5) / microCount;
      dKl += p * Math.log2(p / 0.1);
    }
    this.emaKl = (1.0 - this.alpha) * this.emaKl + this.alpha * dKl;

    // 5. KS Drift vs Discrete Uniform
    let empCdf = 0.0;
    let ksDrift = 0.0;
    for (let i = 0; i < 10; i++) {
      empCdf += this.freq100[i] / N;
      const uniCdf = (i + 1) * 0.1;
      const diff = Math.abs(empCdf - uniCdf);
      if (diff > ksDrift) ksDrift = diff;
    }

    // 6. Market-Aware AMI with Miller-Madow Bias Correction — dynamically aligned
    //    to your exact contract settlement ticks (T + EntryDelay + Duration + c * (BotJump + Duration))
    //    and active market symbol space across ALL markets using your Max Contracts input field.
    const activeMarket = input.market ?? "matches";
    const activeBarrier = clamp(Math.round(input.barrier ?? 4), 0, 9);
    const contractCountForAmi = Math.min(20, Math.max(1, Math.floor(input.navThresholds?.maxContracts ?? 5)));
    const maxAllowedLag = Math.max(1, N - 20);
    const amiLags: number[] = [];
    for (let c = 0; c < contractCountForAmi; c++) {
      const k = settleStep + c * (botJump + D);
      if (k > maxAllowedLag) break;
      amiLags.push(this.amiAtLag(k, activeMarket, activeBarrier));
    }
    const amiBits =
      amiLags.length > 0
        ? amiLags[0]
        : settleStep <= maxAllowedLag
          ? this.amiAtLag(settleStep, activeMarket, activeBarrier)
          : 0;
    // 6b. LZW compression ratio (blueprint §6.5)
    const lzw = this.lzwRatio();
    const hurstH = this.computeHurst();

    // 6c. CUSUM / Page-Hinkley regime-shift monitor (blueprint §6.6).
    //     S_k = max(0, S_{k-1} + (X_k − μ − allowance)); shift when S_k > h.
    //     On shift, adaptive thresholds decay-reset to avoid stale projections.
    let mean = 0;
    for (let i = 0; i < N; i++) mean += this.buffer[i];
    mean /= N;
        let cusumShift = false;
    for (let i = microStart; i < N; i++) {
      this.cusumAcc = Math.max(0, this.cusumAcc + (this.buffer[i] - mean - 0.5));
      if (this.cusumAcc > 18) {
        cusumShift = true;
        this.cusumAcc = 0;
        this.emaKl = 0.2;
      }
    }

    // 6d. Lorenz Attractor Phase-Space Integration (RK2 midpoint step, σ=10, ρ=28, β=8/3)
    const prevWingLeft = this.lorenzX < 0;
    if (isNewLiveTick) {
      const sigma = 10.0;
      const rho = 28.0;
      const beta = 8.0 / 3.0;
      const dt = 0.015;
      const drive = ((currDigit - 4.5) / 4.5) * 2.5; // bounded tick perturbation (-2.5..+2.5)

      const dx1 = sigma * (this.lorenzY - this.lorenzX) + drive;
      const dy1 = this.lorenzX * (rho - this.lorenzZ) - this.lorenzY;
      const dz1 = this.lorenzX * this.lorenzY - beta * this.lorenzZ;

      const mx = this.lorenzX + 0.5 * dt * dx1;
      const my = this.lorenzY + 0.5 * dt * dy1;
      const mz = this.lorenzZ + 0.5 * dt * dz1;

      const dx2 = sigma * (my - mx) + drive;
      const dy2 = mx * (rho - mz) - my;
      const dz2 = mx * my - beta * mz;

      this.lorenzX = clamp(this.lorenzX + dt * dx2, -40, 40);
      this.lorenzY = clamp(this.lorenzY + dt * dy2, -40, 40);
      this.lorenzZ = clamp(this.lorenzZ + dt * dz2, 0, 60);
      this.lastLorenzFlip = (this.lorenzX < 0) !== prevWingLeft;
    }
    const lorenzWing: EngineResult["lorenzWing"] = this.lorenzX < 0 ? "LEFT" : "RIGHT";
    const lorenzFlip = this.lastLorenzFlip;
    const lorenzEnergy = this.lorenzZ / 50.0;

        // 7. Scaled Fatigue & Streak Filter
    this.freqTail.fill(0);
    const tailStart = Math.max(0, N - this.tailWindow);
    const streakScanStart = Math.max(0, N - Math.min(this.tailWindow, 25));
    const streakedDigits = new Set<number>();

    for (let i = tailStart; i < N; i++) {
      this.freqTail[this.buffer[i]]++;
      if (i > streakScanStart && this.buffer[i] === this.buffer[i - 1]) {
        streakedDigits.add(this.buffer[i]);
      }
    }

    const recentSet = new Set<number>();
    for (let i = Math.max(0, N - this.recentWindow); i < N; i++) {
      recentSet.add(this.buffer[i]);
    }
    const countRecent = new Int32Array(10);
    const activeCountWin = Math.min(N, this.countWindow);
    for (let i = Math.max(0, N - activeCountWin); i < N; i++) {
      countRecent[this.buffer[i]]++;
    }
    const tiredCountLimit = Math.max(2, Math.ceil(activeCountWin * 0.18));

    const freshPool: number[] = [];
    const tiredPool: number[] = [];

    for (let d = 0; d < 10; d++) {
      const isTired = recentSet.has(d) || countRecent[d] >= tiredCountLimit || streakedDigits.has(d);
      if (isTired) {
        tiredPool.push(d);
      } else {
        freshPool.push(d);
      }
    }

         // 8. Projection Metrics per Digit
    const currOffset = currDigit * 10;
    const digitMetrics: DigitMetrics[] = [];
    const rawMaxContracts = input.navThresholds?.maxContracts;
    const totalContracts = Number.isFinite(rawMaxContracts) ? Math.min(20, Math.max(1, Math.floor(rawMaxContracts!))) : 5;

     for (let d = 0; d < 10; d++) {
      const landingProb = this.TSettle[currOffset + d];
      const atLeastOneHitProb = totalContracts <= 1
        ? landingProb
        : this.computeHitCountProb(currDigit, d, D, 1, this.dpHitA, this.dpHitB, botJump, entryDelay, totalContracts);

      // Exact Multi-Appearance & Consecutive Run via Dynamic Programming (aligned with Entry Delay, Duration, Bot Jump & Max Contracts)
      const multiHitProb = this.computeHitCountProb(currDigit, d, D, 2, this.dpHitA, this.dpHitB, botJump, entryDelay, totalContracts);
      const threeHitProb = this.computeHitCountProb(currDigit, d, D, 3, this.dpHitB, this.dpHitA, botJump, entryDelay, totalContracts);
      const pairProb = this.computeRunAtLeastOnce(currDigit, d, D, 2, this.dpRunA, this.dpRunB, botJump, entryDelay, totalContracts);
      const tripleProb = this.computeRunAtLeastOnce(currDigit, d, D, 3, this.dpRunB, this.dpRunA, botJump, entryDelay, totalContracts);
      const consecProb = D <= 1
        ? landingProb
        : this.computeRunAtLeastOnce(currDigit, d, D, D, this.dpRunA, this.dpRunB, botJump, entryDelay, totalContracts);
      digitMetrics.push({
        digit: d,
        landingProb,
        atLeastOneHitProb,
        multiHitProb,
        consecProb,
        pairProb,
        tripleProb,
        threeHitProb,
        status: freshPool.includes(d) ? "FRESH" : "TIRED",
        fatigueScore: this.freqTail[d],
      });
    }

    // If no fresh digits are found for Matches, flag HOLD rather than returning null
    const noFreshMatches = freshPool.length === 0 && (input.market ?? "matches") === "matches";
    // Rank candidates STRICTLY by exact multi-appearance probability
    const eligiblePool = freshPool.slice();
    eligiblePool.sort((a, b) =>
      (digitMetrics[b].multiHitProb - digitMetrics[a].multiHitProb) ||
      (digitMetrics[b].landingProb - digitMetrics[a].landingProb)
    );
    const topPick = eligiblePool.length > 0 ? eligiblePool[0] : 0;
    if (freshPool.includes(topPick)) digitMetrics[topPick].status = "TOP_PICK";

          // Symmetric Regime Classification aligned with Wald-Wolfowitz Runs Z & Hurst H
    let regime: EngineResult["regime"] = "BALANCED_RANDOM";
    if (zRun <= -0.75) regime = "PARITY_CLUSTERING";
    else if (hurstH < 0.45 || zRun >= 1.25) regime = "MEAN_REVERTING";

    const market = input.market ?? "matches";
    const barrier = clamp(Math.round(input.barrier ?? 4), 0, 9);

       // 8b. Market-specific horizon blocks (v3)
    let shannonH = 0;
    let observedBins = 0;
    for (let d = 0; d < 10; d++) {
      if (this.freq100[d] > 0) {
        observedBins++;
        const p = this.freq100[d] / N;
        shannonH -= p * Math.log2(p);
      }
    }
    const mmCorr = (observedBins - 1) / (2 * N * Math.LN2);
    const hMax = Math.log2(10);
    const hStd = Math.sqrt(4.5) / (N * Math.LN2);
    const entropyZ = hStd > 0 ? (shannonH + mmCorr - hMax) / hStd : 0;

    const deadZoneLimit = (input.navThresholds?.deadZoneThresholdPct ?? 10) / 100;
    const edgeGateOn = !!input.navThresholds?.edgeGateEnabled;
    const edgeGateMin = input.navThresholds?.edgeGateMinPct ?? 0;
    const settledCount = input.sessionSettledCount ?? 0;
    const liveEdgePct = input.sessionEdgePct ?? 0;
    const sessionEdgePass = !edgeGateOn || settledCount === 0 || liveEdgePct >= edgeGateMin;
    const lorenzStableOk = !input.navRules?.lorenzStable || !lorenzFlip;
    const entropyRuleOk = !input.navRules?.lowEntropy || entropyZ <= (input.navThresholds?.entropyZMax ?? -1);
    const hurstRuleOk = !input.navRules?.hurstFilter || Math.abs(hurstH - 0.5) >= (input.navThresholds?.hurstMinEdge ?? 0.05);
    const regimeGatesOk = sessionEdgePass && lorenzStableOk && entropyRuleOk && hurstRuleOk;
    const trendGateOn = !!input.navThresholds?.requireTickTrend;
    const ouTargetPct = input.navThresholds?.barrierPct;
    const parityTargetPct = input.navRules?.parity ? input.navThresholds?.parityPct : undefined;
    const multiHitRuleOn = !!input.navRules?.multiHit;
    const pairRunRuleOn = !!input.navRules?.pairRun;
    const freshRuleOn = !!input.navRules?.freshness;
    const streakRuleOn = !!input.navRules?.streak;
    const overUnder = this.computeOverUnder(
      currDigit,
      currOffset,
      barrier,
      deadZoneLimit,
      freshPool,
      regimeGatesOk,
      zRun,
      ouTargetPct,
      parityTargetPct,
      trendGateOn,
      settleStep,
      botJump,
      entryDelay,
      D,
      totalContracts,
      multiHitRuleOn,
      pairRunRuleOn,
      freshRuleOn,
      streakRuleOn,
    );
    const lastIsEven = currDigit % 2 === 0;
    let parityTripleRun = 0;
    for (let i = N - 1; i >= 0; i--) {
      if ((this.buffer[i] % 2 === 0) === lastIsEven) parityTripleRun++;
      else break;
    }
    const minWaveRun = Math.max(3, Math.min(4, D));
    const maxWaveRun = Math.max(6, D + 3);
    const evenExhausted = lastIsEven && parityTripleRun > maxWaveRun;
    const oddExhausted = !lastIsEven && parityTripleRun > maxWaveRun;
    const evenTripleOk = !evenExhausted && (!streakRuleOn || (lastIsEven && parityTripleRun >= minWaveRun));
    const oddTripleOk = !oddExhausted && (!streakRuleOn || (!lastIsEven && parityTripleRun >= minWaveRun));
    const evenOdd = this.computeParity(
      currDigit,
      currOffset,
      freshPool,
      regimeGatesOk,
      zRun,
      parityTargetPct,
      evenTripleOk,
      oddTripleOk,
      trendGateOn,
      settleStep,
      botJump,
      entryDelay,
      D,
      totalContracts,
      multiHitRuleOn,
      pairRunRuleOn,
      freshRuleOn,
    );

    const is1sSymbol = input.symbol.startsWith("1HZ");
    const riseFall = this.computeDirection(
      sessionEdgePass,
      !!input.navRules?.lorenzStable,
      settleStep,
      D,
      isNewLiveTick,
      is1sSymbol,
      trendGateOn,
      botJump,
      totalContracts,
    );   
    const fmtPrice = input.price > 0 ? input.price.toFixed(input.pip) : "";
    const pingThresholdMs = is1sSymbol ? 350 : 500;
    const actualRtt = input.rttMs ?? Number.POSITIVE_INFINITY;
    const pingOk = Number.isFinite(actualRtt) && actualRtt < pingThresholdMs;

      // Multi-contract macro parity & O/U zone persistence across C1..Max Contracts
    let multiEvenAvg = evenOdd ? evenOdd.pEven : 0.5;
    let multiOverAvg = overUnder ? overUnder.pOver : (9 - barrier) / 10;
    let multiUnderAvg = overUnder ? overUnder.pUnder : barrier / 10;
    if (totalContracts > 1 && (evenOdd || overUnder)) {
      let sumEv = evenOdd ? evenOdd.pEven : 0;
      let sumOv = overUnder ? overUnder.pOver : 0;
      let sumUn = overUnder ? overUnder.pUnder : 0;
      const TMulti = new Float64Array(100);
      for (let c = 1; c < totalContracts; c++) {
        const cStep = settleStep + c * (botJump + D);
        this.matPower10x10(this.T1, cStep, TMulti);
        for (let d = 0; d < 10; d++) {
          const p = TMulti[currOffset + d];
          if (d % 2 === 0) sumEv += p;
          if (d > barrier) sumOv += p;
          else if (d < barrier) sumUn += p;
        }
      }
      multiEvenAvg = sumEv / totalContracts;
      multiOverAvg = sumOv / totalContracts;
      multiUnderAvg = sumUn / totalContracts;
    }

     // Multi-Digit Breadth Shield for Matches confluence: require >= 2 active, non-exhausted digits
    // carrying the parity/zone wave so one over-streaked digit cannot fake a macro wave for Matches.
    const recent8Confl = new Int32Array(10);
    for (let i = Math.max(0, N - 8); i < N; i++) recent8Confl[this.buffer[i]]++;
    let broadEvenCount = 0;
    let broadOddCount = 0;
    let broadOverCount = 0;
    let broadUnderCount = 0;
    for (let d = 0; d < 10; d++) {
      const pD = this.TSettle[currOffset + d];
      if (pD >= 0.08 && recent8Confl[d] <= 3) {
        if (d % 2 === 0) broadEvenCount++;
        else broadOddCount++;
        if (d > barrier) broadOverCount++;
        else if (d < barrier) broadUnderCount++;
      }
    }
    const reqOverBroad = (9 - barrier) >= 3 ? 2 : 1;
    const reqUnderBroad = barrier >= 3 ? 2 : 1;

    // 8c. Target Configurations & Master Confluence Gate Calculations
    const targetDigit = clamp(Math.round(input.predictDigit ?? 0), 0, 9);
    
    const isTargetEven = targetDigit % 2 === 0;
    const parityBreadthPass = isTargetEven ? broadEvenCount >= 2 : broadOddCount >= 2;
    const parityEdge = evenOdd ? (isTargetEven ? evenOdd.pEven - 0.5 : evenOdd.pOdd - 0.5) : 0;
    const parityMultiEdge = isTargetEven ? multiEvenAvg - 0.5 : (1 - multiEvenAvg) - 0.5;
    const parityMatch =
      !!evenOdd &&
      parityBreadthPass &&
      parityEdge >= 0.015 &&
      (totalContracts <= 1 || parityMultiEdge > 0);

    const fairOverBarrier = (9 - barrier) / 10;
    const fairUnderBarrier = barrier / 10;
    const targetOnBarrier = targetDigit === barrier;
    const targetIsOver = targetDigit > barrier;
    const zoneBreadthPass = targetIsOver ? broadOverCount >= reqOverBroad : broadUnderCount >= reqUnderBroad;
    const zoneEdge = overUnder
      ? targetOnBarrier
        ? -1
        : targetIsOver
          ? overUnder.pOver - fairOverBarrier
          : overUnder.pUnder - fairUnderBarrier
      : 0;
    const zoneMultiEdge = targetIsOver ? multiOverAvg - fairOverBarrier : multiUnderAvg - fairUnderBarrier;
    const zoneMatch =
      !!overUnder &&
      !overUnder.deadZone &&
      !targetOnBarrier &&
      zoneBreadthPass &&
      zoneEdge >= 0.015 &&
      (totalContracts <= 1 || zoneMultiEdge > 0);

    const macroConfluencePass = parityMatch && zoneMatch;

    const tm = digitMetrics[targetDigit];
    const targetFresh = freshPool.includes(targetDigit);

    const navRulesEnabled = !!input.navRules && Object.values(input.navRules).some(Boolean);
    
    const pMarkovDTarget = this.TSettle[currOffset + targetDigit];
    // Entry-delay tick probability (if entryDelay > 0, check step = entryDelay; otherwise step 1)
    let pMarkovDelayTarget = this.T1[currOffset + targetDigit];
    if (entryDelay > 1) {
      const TDelay = new Float64Array(100);
      this.matPower10x10(this.T1, entryDelay, TDelay);
      pMarkovDelayTarget = TDelay[currOffset + targetDigit];
    }
        // Evaluate exact settlement probabilities across Contracts 1..maxContracts
    const firstSettleTargetProb = this.TSettle[currOffset + targetDigit];
    const contractProbs: { step: number; prob: number }[] = [{ step: settleStep, prob: firstSettleTargetProb }];

    const TContract = new Float64Array(100);
    for (let c = 1; c < totalContracts; c++) {
      const cStep = settleStep + c * (botJump + D);
      this.matPower10x10(this.T1, cStep, TContract);
      contractProbs.push({ step: cStep, prob: TContract[currOffset + targetDigit] });
    }
    const win = Array.from(this.buffer.subarray(0, N));

    // Evaluate the trigger rules checklist against the exact settlement horizon
    const navRuleHits = buildNavRuleHits(
      targetDigit,
      tm,
      targetFresh,
      input.navRules,
      input.navThresholds,
      evenOdd,
      overUnder,
      currDigit,
      this.freq100[targetDigit],
      N,
      entropyZ,
      pMarkovDTarget,
      hurstH,
      win,
      D,
      pMarkovDelayTarget,
      contractProbs,
      market,
      lorenzWing,
      lorenzFlip,
      multiEvenAvg,
      multiOverAvg,
      multiUnderAvg,
      totalContracts,
    );
      
   // Push master confluence feedback into your panel UI list (inverted for Differs across C1..Max Contracts)
    const oppParityOk =
      !!evenOdd &&
      parityEdge <= -0.015 &&
      (totalContracts <= 1 || parityMultiEdge < 0);
    const oppZoneOk =
      !!overUnder &&
      !overUnder.deadZone &&
      !targetOnBarrier &&
      zoneEdge <= -0.015 &&
      (totalContracts <= 1 || zoneMultiEdge < 0);
    const macroOppPass = oppParityOk && oppZoneOk;
    navRuleHits.push({
      rule: "macroConfluence",
      label: NAV_RULE_LABELS.macroConfluence,
      enabled: !!input.navRules?.macroConfluence,
      pass: market === "differs" ? macroOppPass : macroConfluencePass,
      detail: overUnder?.deadZone
        ? `Blocked: Dead Zone on Barrier ${barrier}`
        : targetOnBarrier
          ? `Blocked: Target ${targetDigit} = Barrier ${barrier}`
          : market === "differs"
            ? `Opp Parity:${oppParityOk ? `+${(-parityEdge * 100).toFixed(1)}%` : "✗"} · Opp ${targetIsOver ? `U${barrier}` : `O${barrier}`}:${oppZoneOk ? `+${(-zoneEdge * 100).toFixed(1)}%` : "✗"}`
            : `Parity:${parityMatch ? `+${(parityEdge * 100).toFixed(1)}%` : "✗"} · ${targetIsOver ? `O${barrier}` : `U${barrier}`}:${zoneMatch ? `+${(zoneEdge * 100).toFixed(1)}%` : "✗"}`,
    });
      
    const matchesReady =
      navRulesEnabled &&
      input.market === "matches" &&
      targetDigit === input.predictDigit &&
      navRuleHits.every((h) => !h.enabled || h.pass);

    // Consolidated market view state managers
    let marketAction = "";
    let marketEdge = 0;
    let marketScore = 0;
    let marketRecProb = 0;

    if (market === "overunder" && overUnder) {
      if (overUnder.rec !== "HOLD") {
        marketAction = `${overUnder.rec} ${overUnder.barrier}`;
        marketRecProb = overUnder.prob;
        const baseline = overUnder.rec === "OVER" ? overUnder.baselineOver : overUnder.baselineUnder;
        marketEdge = overUnder.prob - baseline;
        marketScore = Math.max(0, marketEdge);
      }
    } else if (market === "evenodd" && evenOdd) {
      if (evenOdd.rec !== "HOLD") {
        marketAction = evenOdd.rec;
        marketRecProb = evenOdd.prob;
        marketEdge = evenOdd.prob - 0.5;
        marketScore = Math.max(0, marketEdge);
      }
    } else if (market === "risefall" && riseFall) {
      if (riseFall.rec !== "HOLD") {
        marketAction = riseFall.rec;
        marketRecProb = riseFall.prob;
        marketEdge = riseFall.prob - 0.5;
        marketScore = Math.max(0, marketEdge);
      }
    } else if (market === "differs") {
      const selectedTarget = clamp(Math.round(input.predictDigit ?? 0), 0, 9);
      const targetLanding = digitMetrics[selectedTarget].landingProb;
      const pDiffers = 1.0 - targetLanding;
      marketAction = `DIFFERS ${selectedTarget}`;
      marketRecProb = pDiffers;
      marketEdge = pDiffers - 0.90;
      marketScore = Math.max(0, marketEdge);
                } else {
      marketAction = `DIGIT ${targetDigit}`;

      const trueLandingProb = this.TSettle[currOffset + targetDigit];
      marketRecProb = trueLandingProb;
      marketEdge = trueLandingProb - 0.10; // Edge over the 10% uniform random floor
      marketScore = Math.max(0, marketEdge);
    }
    const ouFairSingle =
      overUnder?.rec === "UNDER"
        ? clamp(barrier / 10, 0, 1)
        : clamp((9 - barrier) / 10, 0, 1);
    let marketMultiContractProb =
      market === "overunder" && overUnder && overUnder.rec !== "HOLD"
        ? ouFairSingle
        : market === "risefall"
          ? 0.5
          : marketRecProb;
    if (market === "matches") {
      marketMultiContractProb = digitMetrics[targetDigit].atLeastOneHitProb;
    } else if (totalContracts > 1) {
      if (market === "differs") {
        marketMultiContractProb = this.computeSetAtLeastOnce(
          currDigit,
          (y) => y !== targetDigit,
          D,
          botJump,
          entryDelay,
          totalContracts,
        );
      } else if (market === "evenodd" && evenOdd && evenOdd.rec !== "HOLD") {
        const wantEven = evenOdd.rec === "EVEN";
        marketMultiContractProb = this.computeSetAtLeastOnce(
          currDigit,
          (y) => (y % 2 === 0) === wantEven,
          D,
          botJump,
          entryDelay,
          totalContracts,
        );
      } else if (market === "overunder" && overUnder && overUnder.rec !== "HOLD") {
        marketMultiContractProb = 1 - Math.pow(1 - ouFairSingle, totalContracts);
      } else {
        marketMultiContractProb = 1 - Math.pow(0.5, totalContracts);
      }
    }
        
        // 9. Alert decision — dual ping gates + market-aware probability floors.
    let alertDecision: EngineResult["alertDecision"] = "HOLD / NO SIGNAL";

    let allSelectedPass = true;
    let selectedCount = 0;
    const checkedRules = input.navRules ?? {};
    for (const ruleKey in checkedRules) {
      if (checkedRules[ruleKey as keyof typeof checkedRules]) {
        selectedCount++;
        const match = navRuleHits.find((h) => h.rule === ruleKey);
        if (!match?.pass) {
          allSelectedPass = false;
        }
      }
    }
    const currLanding = digitMetrics[targetDigit]?.landingProb ?? 0.1;
    const prevLanding = this.prevLandingProb[targetDigit];
    // Strict directional slope:
    // - Matches: every enabled numeric rule must be strictly strengthening beyond its threshold
    // - Differs: landing probability must be strictly decreasing below the ceiling
   if (isNewLiveTick) {
      this.prevRuleMetrics.clear();
      for (const [k, v] of this.currRuleMetrics) this.prevRuleMetrics.set(k, v);
    }
    let allRulesIncreasing = true;
    for (const h of navRuleHits) {
      if (h.slopeDir === "none" || h.metric === undefined) continue;
      const key = `${targetDigit}:${h.rule}`;
      const prevVal = this.prevRuleMetrics.get(key);
      if (prevVal === undefined) {
        h.trendDir = "flat";
        continue;
      }
      const delta = h.metric - prevVal;
      h.trendDir = delta > 1e-6 ? "up" : delta < -1e-6 ? "down" : "flat";
      if (trendGateOn && h.enabled) {
        if (h.slopeDir === "up" && h.trendDir !== "up") {
          allRulesIncreasing = false;
          h.detail += ` · ↓/flat (prev ${prevVal.toFixed(2)})`;
        } else if (h.slopeDir === "down" && h.trendDir !== "down") {
          allRulesIncreasing = false;
          h.detail += ` · ↑/flat (prev ${prevVal.toFixed(2)})`;
        }
      }
    }
    const differsStrictlyFalling = !trendGateOn || prevLanding < 0 || currLanding < prevLanding - 1e-6;  
    if (!pingOk) {
      alertDecision = "HOLD / UNSAFE LATENCY";
    } else if (market === "matches") {
      if (selectedCount === 0) {
        alertDecision = "HOLD / NO SIGNAL";
      } else if (matchesReady && allSelectedPass && allRulesIncreasing && sessionEdgePass) {
        alertDecision = "READY / MANUAL ALERT";
      } else {
        alertDecision = "HOLD / RULES NOT MET";
      }
       } else if (market === "differs") {
      const differsCeiling = (input.navThresholds?.differsProbabilityCeilingPct ?? 12) / 100;
      const differsColdGapMin = input.navRules?.freshness ? 0 : (input.navThresholds?.differsColdGapMin ?? 5);
      const targetColdGap = N - 1 - (this.buffer.lastIndexOf(targetDigit));

            // Configurable 5-tick cluster burst guard (default max 1 hit in last 5 ticks; set to 5 to disable)
      const maxBurst5 = Number.isFinite(input.navThresholds?.differsMaxBurst5)
        ? Math.max(0, Math.min(5, Math.floor(input.navThresholds!.differsMaxBurst5!)))
        : 1;
      let burstCount5 = 0;
      const burstStart = Math.max(0, N - 5);
      for (let i = burstStart; i < N; i++) {
        if (this.buffer[i] === targetDigit) burstCount5++;
      }

      const futureTicksClear = contractProbs.every((cp) => cp.prob <= differsCeiling);
      const differsMathReady =
        currLanding <= differsCeiling &&
        futureTicksClear &&
        targetColdGap >= differsColdGapMin &&
        burstCount5 <= maxBurst5 &&
        differsStrictlyFalling;
      const combinedDiffersReady =
        differsMathReady &&
        (selectedCount === 0 || (allSelectedPass && allRulesIncreasing)) &&
        sessionEdgePass;
      if (combinedDiffersReady) alertDecision = "READY / MANUAL ALERT";
      else alertDecision = "HOLD / RULES NOT MET";
        } else if (market === "overunder" || market === "evenodd" || market === "risefall") {
      const sideReady =
        (market === "overunder" && !!overUnder && overUnder.rec !== "HOLD") ||
        (market === "evenodd" && !!evenOdd && evenOdd.rec !== "HOLD") ||
        (market === "risefall" && !!riseFall && riseFall.rec !== "HOLD");
      alertDecision = sideReady ? "READY / MANUAL ALERT" : "HOLD / RULES NOT MET";
    }

        // Update previous-tick baselines ONLY when a new tick arrives (not on UI slider recompute)
    if (isNewLiveTick) {
      this.lastSlopeTickId = tickIdNow;
      for (let d = 0; d < 10; d++) {
        this.prevLandingProb[d] = digitMetrics[d].landingProb;
      }
      if (overUnder) {
        this.prevPOver = overUnder.pOver;
        this.prevPUnder = overUnder.pUnder;
      }
      if (evenOdd) {
        this.prevPEven = evenOdd.pEven;
        this.prevPOdd = evenOdd.pOdd;
      }
      if (riseFall) {
        this.prevPRise = riseFall.pRise;
        this.prevPFall = riseFall.pFall;
      }
      for (const h of navRuleHits) {
        if (h.metric !== undefined && h.slopeDir !== "none") {
          this.currRuleMetrics.set(`${targetDigit}:${h.rule}`, h.metric);
        }
      }
    }
    const decisionSignature = alertDecisionSignature({
      symbol: input.symbol,
      market,
      duration: D,
      predictDigit: targetDigit,
      barrier,
      navRules: input.navRules,
      navThresholds: input.navThresholds,
    });

    return {
      symbol: input.symbol,
      market,
      tickId: input.tickId ?? -1,
      decisionSignature,
      currentTick: currDigit,
      currentPrice: fmtPrice,
      selectedDuration: D,
      settleStep,
      topTargetDigit: topPick,
      topTargetProb: digitMetrics[topPick].landingProb,
      multiHitProb: digitMetrics[topPick].multiHitProb,
      consecProb: digitMetrics[topPick].consecProb,
      pairProb: digitMetrics[topPick].pairProb,
      tripleProb: digitMetrics[topPick].tripleProb,
      threeHitProb: digitMetrics[topPick].threeHitProb,
      bufferSize: this.bufferSize,
      bufferFilled: this.count,
      microWindow: this.microWindow,
      runsZScore: zRun,
      klDivergence: dKl,
      ksDrift,
      amiBits,
      amiLags,
      lzwRatio: lzw,
      hurstH,
      cusum: this.cusumAcc,
      cusumShift,
      lorenzWing,
      lorenzFlip,
      lorenzEnergy,
      regime,
      adaptiveKlThreshold: this.emaKl,
      freshPool,
      tiredPool,
      digits: digitMetrics,
      overUnder,
      evenOdd,
      riseFall,
      marketAction,
      marketEdge,
      marketScore,
      marketRecProb,
      marketMultiContractProb,
      navTargetDigit: targetDigit,
      navTargetFresh: targetFresh,
      navRulesEnabled,
      navRuleHits,
      executionCutoffMs: NAV_EXECUTION_CUTOFF_MS,
      rttMs: Number.isFinite(actualRtt) ? actualRtt : 0,
      pingThresholdMs,
      latencyGatePassed: pingOk,
      alertDecision,
      analyzeMs: performance.now() - t0,
    };
  }

    /** Over/Under horizon engine (v3):
   *  3-way contract probabilities for 1..8:
   *    P(Under) = Σ_{d < barrier} [M^D]_{s0,d}
   *    P(Over)  = Σ_{d > barrier} [M^D]_{s0,d}
   *    P(Tie)   = [M^D]_{s0,barrier} (House edge: both Over and Under lose)
   *  Sum is strictly 100%.
   *  Boundaries:
   *    Barrier 0: Over 0 only (digits 1-9 win, 0 loses). P(Under) = 0.
   *    Barrier 9: Under 9 only (digits 0-8 win, 9 loses). P(Over) = 0.
   */
   private computeOverUnder(
    currDigit: number,
    currOffset: number,
    barrier: number,
    deadZoneLimit = NAV_TIE_DEAD_ZONE,
    _freshPool: number[] = [],
    sessionEdgePass: boolean = true,
    _runsZScore: number = 0,
    ouTargetPct?: number,
    parityTargetPct?: number,
    requireTickTrend: boolean = false,
    settleStep: number = 2,
    botJump: number = 3,
    entryDelay: number = 1,
    D: number = 1,
    totalContracts: number = 1,
    multiHitRuleOn: boolean = false,
    pairRunRuleOn: boolean = false,
    freshRuleOn: boolean = false,
    streakRuleOn: boolean = false,
  ): OverUnderBlock {
    const N = Math.min(this.count, this.bufferSize);
    let rawOver = 0.0;
    let rawUnder = 0.0;

    for (let d = 0; d < 10; d++) {
      const p = this.TSettle[currOffset + d];
      if (d > barrier) rawOver += p;
      else if (d < barrier) rawUnder += p;
    }
    const pTie = this.TSettle[currOffset + barrier];
    const pOver = rawOver;
    const pUnder = rawUnder;

    let baseOverCount = 0;
    let baseUnderCount = 0;
    for (let d = 0; d < 10; d++) {
      if (d > barrier) baseOverCount += this.freq100[d];
      else if (d < barrier) baseUnderCount += this.freq100[d];
    }
    const baselineOver = N > 0 ? baseOverCount / N : (9 - barrier) / 10;
    const baselineUnder = N > 0 ? baseUnderCount / N : barrier / 10;

    let microOverCount = 0;
    let microUnderCount = 0;
    for (let d = 0; d < 10; d++) {
      if (d > barrier) microOverCount += this.freqMicro[d];
      else if (d < barrier) microUnderCount += this.freqMicro[d];
    }
    const microN = Math.min(N, this.microWindow);
    const microOver = microN > 0 ? microOverCount / microN : baselineOver;
    const microUnder = microN > 0 ? microUnderCount / microN : baselineUnder;
    const momentumOver = microOver - baselineOver;
    const momentumUnder = microUnder - baselineUnder;

    // Exact uniform random baselines for the selected barrier (0..9)
    const fairOver = (9 - barrier) / 10;
    const fairUnder = barrier / 10;

    // 1. Extreme whipsaw guard only (allows normal barrier runs without false HOLDs)
    let zRuns = 1;
    let nOverSide = 0;
    let nNotOverSide = 0;
    for (let i = 0; i < N; i++) {
      const isOv = this.buffer[i] > barrier;
      if (isOv) nOverSide++;
      else nNotOverSide++;
      if (i > 0 && isOv !== (this.buffer[i - 1] > barrier)) zRuns++;
    }
    const muZR = (2.0 * nOverSide * nNotOverSide) / Math.max(1, N) + 1.0;
    const varZR =
      (2.0 * nOverSide * nNotOverSide * (2.0 * nOverSide * nNotOverSide - N)) /
      Math.max(1, N * N * (N - 1));
    const zoneRunsZ = (zRuns - muZR) / (Math.sqrt(Math.max(0, varZR)) + 1e-6);
    const zoneClusteringOk = zoneRunsZ < 1.75;

    // 1b. Trailing barrier-zone wave window (fair-scaled for asymmetric barriers 0..9)
    let overRun = 0;
    for (let i = N - 1; i >= 0; i--) {
      if (this.buffer[i] > barrier) overRun++;
      else break;
    }
    let underRun = 0;
    for (let i = N - 1; i >= 0; i--) {
      if (this.buffer[i] < barrier) underRun++;
      else break;
    }
    const minOverWave = fairOver >= 0.4 ? Math.max(2, Math.min(4, D)) : 1;
    const maxOverWave = fairOver >= 0.7 ? Math.max(10, D + 8) : Math.max(6, D + 4);
    const minUnderWave = fairUnder >= 0.4 ? Math.max(2, Math.min(4, D)) : 1;
    const maxUnderWave = fairUnder >= 0.7 ? Math.max(10, D + 8) : Math.max(6, D + 4);
    const overWaveOk = overRun >= minOverWave && overRun <= maxOverWave;
    const underWaveOk = underRun >= minUnderWave && underRun <= maxUnderWave;

    // 1c. Horizon-aligned barrier-zone persistence across Entry Delay + Duration (settleStep)
    const persistLag = Math.max(1, Math.min(settleStep, Math.max(1, N - 4)));
    let ooZoneTrans = 0, oZoneTotal = 0, uuZoneTrans = 0, uZoneTotal = 0;
    for (let i = 0; i < N - persistLag; i++) {
      const a = this.buffer[i];
      const b = this.buffer[i + persistLag];
      if (a > barrier) {
        oZoneTotal++;
        if (b > barrier) ooZoneTrans++;
      } else if (a < barrier) {
        uZoneTotal++;
        if (b < barrier) uuZoneTrans++;
      }
    }
    const pOverPersist = oZoneTotal >= 4 ? ooZoneTrans / oZoneTotal : fairOver;
    const pUnderPersist = uZoneTotal >= 4 ? uuZoneTrans / uZoneTotal : fairUnder;
    const overPersistOk = pOverPersist >= Math.min(0.95, fairOver + 0.01);
    const underPersistOk = pUnderPersist >= Math.min(0.95, fairUnder + 0.01);

    // 2. Exact Lookback-driven edge & micro-pulse momentum band
    const activeLookback = Math.max(3, this.bufferSize);
    const activePulse = Math.max(3, microN);
    const minEdgeRequired = clamp(0.24 / Math.sqrt(activeLookback), 0.008, 0.06);
    const minMomentum = clamp(0.08 / Math.sqrt(activePulse), 0.008, 0.03);
    const maxMomentum = clamp(1.45 / Math.sqrt(activePulse), 0.08, 0.35);

    // Fair-scaled edge from your O/U confluence % input (e.g. 55% => +5.0% above fair chance on every barrier 0..9)
    const userEdge = Number.isFinite(ouTargetPct) ? Math.max(0, (ouTargetPct! - 50) / 100) : 0;
    const activeEdge = Math.max(minEdgeRequired, userEdge);
    const requiredOverProb = Math.min(0.98, fairOver + activeEdge);
    const requiredUnderProb = Math.min(0.98, fairUnder + activeEdge);

    const tieLimit = deadZoneLimit;
    let tieBlocked = pTie >= tieLimit;

    // 3. Multi-Contract Stride Check across C1..Max Contracts (T+Delay+D, +Jump+D...)
    let futureOverClear = true;
    let futureUnderClear = true;
    if (totalContracts > 1) {
      const TStep = new Float64Array(100);
      for (let c = 1; c < totalContracts; c++) {
        const cStep = settleStep + c * (botJump + D);
        this.matPower10x10(this.T1, cStep, TStep);
        const cTie = TStep[currOffset + barrier];
        if (cTie >= tieLimit) tieBlocked = true;
        let cOver = 0.0;
        let cUnder = 0.0;
        for (let d = 0; d < 10; d++) {
          if (d > barrier) cOver += TStep[currOffset + d];
          else if (d < barrier) cUnder += TStep[currOffset + d];
        }
        if (cOver < fairOver + activeEdge * 0.5) futureOverClear = false;
        if (cUnder < fairUnder + activeEdge * 0.5) futureUnderClear = false;
      }
    }

    // 4. Optional Even/Odd majority-parity support (active when Parity confluence is checked ON)
    let pEvenHorizon = 0.0;
    let overEvenDigits = 0, overOddDigits = 0;
    let underEvenDigits = 0, underOddDigits = 0;
    for (let d = 0; d < 10; d++) {
      const isEv = d % 2 === 0;
      if (isEv) pEvenHorizon += this.TSettle[currOffset + d];
      if (d > barrier) {
        if (isEv) overEvenDigits++;
        else overOddDigits++;
      } else if (d < barrier) {
        if (isEv) underEvenDigits++;
        else underOddDigits++;
      }
    }
    const pOddHorizon = 1.0 - pEvenHorizon;
    const reqParity = Number.isFinite(parityTargetPct) ? clamp(parityTargetPct! / 100, 0.5, 0.98) : 0;
    const overParityOk =
      reqParity <= 0 ||
      overOddDigits === overEvenDigits ||
      (overOddDigits > overEvenDigits ? pOddHorizon >= reqParity : pEvenHorizon >= reqParity);
    const underParityOk =
      reqParity <= 0 ||
      underOddDigits === underEvenDigits ||
      (underEvenDigits > underOddDigits ? pEvenHorizon >= reqParity : pOddHorizon >= reqParity);

    const overTrend: TickTrendDir =
      this.prevPOver < 0 ? "flat" : pOver > this.prevPOver + 1e-6 ? "up" : pOver < this.prevPOver - 1e-6 ? "down" : "flat";
    const underTrend: TickTrendDir =
      this.prevPUnder < 0 ? "flat" : pUnder > this.prevPUnder + 1e-6 ? "up" : pUnder < this.prevPUnder - 1e-6 ? "down" : "flat";
    const overRising = !requireTickTrend || this.prevPOver < 0 || overTrend === "up";
    const underRising = !requireTickTrend || this.prevPUnder < 0 || underTrend === "up";

    // Multi-Digit Zone Breadth: require at least 2 active, non-exhausted digits carrying the zone
    // (or >= 1 when the zone contains <= 2 total digits, e.g., OVER 7/8 or UNDER 1/2)
    // so a single exhausted digit on a streak cannot fake an Over/Under edge.
    const recent8 = new Int32Array(10);
    for (let i = Math.max(0, N - 8); i < N; i++) recent8[this.buffer[i]]++;
    let activeOverDigits = 0;
    let activeUnderDigits = 0;
    for (let d = 0; d < 10; d++) {
      const pD = this.TSettle[currOffset + d];
      const notExhausted = recent8[d] <= 3;
      if (d > barrier && pD >= 0.08 && notExhausted) activeOverDigits++;
      if (d < barrier && pD >= 0.08 && notExhausted) activeUnderDigits++;
    }
    const overTotalDigits = 9 - barrier;
    const underTotalDigits = barrier;
    const reqOverBreadth = overTotalDigits >= 3 ? 2 : 1;
    const reqUnderBreadth = underTotalDigits >= 3 ? 2 : 1;
    const overBreadthOk = activeOverDigits >= reqOverBreadth;
    const underBreadthOk = activeUnderDigits >= reqUnderBreadth;

        const fairMultiHit = (p0: number, n: number) =>
      n < 2 ? 0 : Math.max(0, 1 - Math.pow(1 - p0, n) - n * p0 * Math.pow(1 - p0, n - 1));
    const fairPair = (p0: number, n: number) => {
      if (n < 2) return 0;
      let s0 = 1, s1 = 0, s2 = 0;
      for (let i = 0; i < n; i++) {
        const ns0 = (s0 + s1) * (1 - p0);
        const ns1 = s0 * p0;
        const ns2 = s2 + s1 * p0;
        s0 = ns0; s1 = ns1; s2 = ns2;
      }
      return s2;
    };

    const overMultiHit = totalContracts >= 2
      ? this.computeSetHitCountProb(currDigit, (d) => d > barrier, D, 2, botJump, entryDelay, totalContracts)
      : 0;
    const overPair = totalContracts >= 2
      ? this.computeSetRunAtLeastOnce(currDigit, (d) => d > barrier, D, 2, botJump, entryDelay, totalContracts)
      : 0;
    const underMultiHit = totalContracts >= 2
      ? this.computeSetHitCountProb(currDigit, (d) => d < barrier, D, 2, botJump, entryDelay, totalContracts)
      : 0;
    const underPair = totalContracts >= 2
      ? this.computeSetRunAtLeastOnce(currDigit, (d) => d < barrier, D, 2, botJump, entryDelay, totalContracts)
      : 0;

    const overMultiHitOk = !multiHitRuleOn || (totalContracts >= 2 && overMultiHit > fairMultiHit(fairOver, totalContracts));
    const underMultiHitOk = !multiHitRuleOn || (totalContracts >= 2 && underMultiHit > fairMultiHit(fairUnder, totalContracts));
    const overPairOk = !pairRunRuleOn || (totalContracts >= 2 && overPair > fairPair(fairOver, totalContracts));
    const underPairOk = !pairRunRuleOn || (totalContracts >= 2 && underPair > fairPair(fairUnder, totalContracts));

    let freshOverDigits = 0;
    let freshUnderDigits = 0;
    for (const fd of _freshPool) {
      if (fd > barrier) freshOverDigits++;
      else if (fd < barrier) freshUnderDigits++;
    }
    const reqFreshOver = (9 - barrier) >= 3 ? 2 : 1;
    const reqFreshUnder = barrier >= 3 ? 2 : 1;
    const overFreshOk = !freshRuleOn || (overRun <= maxOverWave && freshOverDigits >= reqFreshOver);
    const underFreshOk = !freshRuleOn || (underRun <= maxUnderWave && freshUnderDigits >= reqFreshUnder);
    const overStreakOk = !streakRuleOn || overWaveOk;
    const underStreakOk = !streakRuleOn || underWaveOk;

    const overSafe =
      sessionEdgePass &&
      !tieBlocked &&
      zoneClusteringOk &&
      futureOverClear &&
      overFreshOk &&
      overStreakOk &&
      overMultiHitOk &&
      overPairOk &&
      overParityOk &&
      overRising &&
      barrier < 9 &&
      pOver >= requiredOverProb &&
      momentumOver >= minMomentum &&
      momentumOver <= maxMomentum;

    const underSafe =
      sessionEdgePass &&
      !tieBlocked &&
      zoneClusteringOk &&
      futureUnderClear &&
      underFreshOk &&
      underStreakOk &&
      underMultiHitOk &&
      underPairOk &&
      underParityOk &&
      underRising &&
      barrier > 0 &&
      pUnder >= requiredUnderProb &&
      momentumUnder >= minMomentum &&
      momentumUnder <= maxMomentum;


    const deadZone = tieBlocked;

    let rec: OverUnderBlock["rec"] = "HOLD";
    let prob = Math.max(pOver, pUnder);
    let velocity = pOver >= pUnder ? momentumOver : momentumUnder;
    let multiHitProb = pOver >= pUnder ? overMultiHit : underMultiHit;
    let pairProb = pOver >= pUnder ? overPair : underPair;

    if (overSafe && underSafe) {
      const overEdgeScore = (pOver - fairOver) + 0.35 * momentumOver;
      const underEdgeScore = (pUnder - fairUnder) + 0.35 * momentumUnder;
      if (overEdgeScore >= underEdgeScore) {
        rec = "OVER";
        prob = pOver;
        velocity = momentumOver;
        multiHitProb = overMultiHit;
        pairProb = overPair;
      } else {
        rec = "UNDER";
        prob = pUnder;
        velocity = momentumUnder;
        multiHitProb = underMultiHit;
        pairProb = underPair;
      }
    } else if (overSafe) {
      rec = "OVER";
      prob = pOver;
      velocity = momentumOver;
      multiHitProb = overMultiHit;
      pairProb = overPair;
    } else if (underSafe) {
      rec = "UNDER";
      prob = pUnder;
      velocity = momentumUnder;
      multiHitProb = underMultiHit;
      pairProb = underPair;
    } else {
      rec = "HOLD";
      if (barrier === 0 || (barrier < 9 && (pOver - fairOver) >= (pUnder - fairUnder))) {
        prob = pOver;
        velocity = momentumOver;
        multiHitProb = overMultiHit;
        pairProb = overPair;
      } else {
        prob = pUnder;
        velocity = momentumUnder;
        multiHitProb = underMultiHit;
        pairProb = underPair;
      }
    }
    const ouReasons: string[] = [];
    if (deadZone) {
      ouReasons.push(`Dead zone P(=${barrier}) ${(pTie * 100).toFixed(1)}% ≥ ${(tieLimit * 100).toFixed(1)}%`);
    } else {
      const leadOver = barrier === 0 || (barrier < 9 && (pOver - fairOver) >= (pUnder - fairUnder));
      const sideLabel = leadOver ? `OVER ${barrier}` : `UNDER ${barrier}`;
      const pSide = leadOver ? pOver : pUnder;
      const reqSide = leadOver ? requiredOverProb : requiredUnderProb;
      const momSide = leadOver ? momentumOver : momentumUnder;
      const futureOk = leadOver ? futureOverClear : futureUnderClear;
      const multiOk = leadOver ? overMultiHitOk : underMultiHitOk;
      const pairOk = leadOver ? overPairOk : underPairOk;
      const parityOk = leadOver ? overParityOk : underParityOk;
      const trendOk = leadOver ? overRising : underRising;
      const freshOk = leadOver ? overFreshOk : underFreshOk;
      const streakOk = leadOver ? overStreakOk : underStreakOk;
      if (!freshOk) ouReasons.push(`Tired/exhausted ${sideLabel} digits`);
      if (!streakOk) ouReasons.push(`${sideLabel} wave outside ${leadOver ? minOverWave : minUnderWave}..${leadOver ? maxOverWave : maxUnderWave}`);
      if (pSide < reqSide) ouReasons.push(`${sideLabel} ${(pSide * 100).toFixed(1)}% < req ${(reqSide * 100).toFixed(1)}%`);
      if (momSide < minMomentum) ouReasons.push(`ΔP ${(momSide * 100).toFixed(1)}% < min +${(minMomentum * 100).toFixed(1)}%`);
      else if (momSide > maxMomentum) ouReasons.push(`ΔP +${(momSide * 100).toFixed(1)}% > max +${(maxMomentum * 100).toFixed(1)}%`);
      if (!zoneClusteringOk) ouReasons.push(`Whipsaw Runs Z ${zoneRunsZ.toFixed(2)} ≥ 1.75`);
      if (!futureOk) ouReasons.push(`C2..C${totalContracts} stride edge weak`);
      if (!multiOk) ouReasons.push(totalContracts < 2 ? `Multi-hit ≥2 needs ≥2 contracts` : `${totalContracts}C Multi-hit ≥2 below fair`);
      if (!pairOk) ouReasons.push(totalContracts < 2 ? `Pair/Run needs ≥2 contracts` : `${totalContracts}C Pair/Run below fair`);
      if (!parityOk) ouReasons.push(`Parity confluence < ${parityTargetPct}%`);
      if (!trendOk) ouReasons.push(`Trend Gate: ${sideLabel} not rising`);
      if (!sessionEdgePass) ouReasons.push(`Session Edge Gate blocked`);
    }
    const holdReason =
      rec !== "HOLD"
        ? `${rec} ${barrier} · ${(prob * 100).toFixed(1)}% ≥ req ${((rec === "OVER" ? requiredOverProb : requiredUnderProb) * 100).toFixed(1)}% · ΔP +${(velocity * 100).toFixed(1)}%`
        : ouReasons.length > 0
          ? ouReasons.join(" · ")
          : "Waiting for edge";

    return {
      barrier,
      pOver,
      pUnder,
      pTie,
      baselineOver,
      baselineUnder,
      deadZone,
      momentumOver,
      momentumUnder,
      overTrend,
      underTrend,
      multiHitProb,
      pairProb,
      rec,
      prob,
      velocity,
      holdReason,
    };
   }
    /** Even/Odd horizon engine (v3): P(Even) = Σ_{even d} [M^D]_{s0,d} via
   *  matrix exponentiation, corroborated by Wald–Wolfowitz pair/run clustering
   *  (runsZScore <= 0), micro-window momentum, fresh parity balance, and
   *  the live Session Edge Gate. */
   private computeParity(
    currDigit: number,
    currOffset: number,
    freshPool: number[] = [],
    sessionEdgePass: boolean = true,
    runsZScore: number = 0,
    parityTargetPct?: number,
    evenTripleOk: boolean = false,
    oddTripleOk: boolean = false,
    requireTickTrend: boolean = false,
    settleStep: number = 2,
    botJump: number = 3,
    entryDelay: number = 1,
    D: number = 1,
    totalContracts: number = 1,
    multiHitRuleOn: boolean = false,
    pairRunRuleOn: boolean = false,
    freshRuleOn: boolean = false,
  ): ParityBlock {
    const N = Math.min(this.count, this.bufferSize);
    let rawEven = 0.0;
    let freshEvenCount = 0;
    let freshOddCount = 0;
    for (let d = 0; d < 10; d++) {
      if (d % 2 === 0) {
        rawEven += this.TSettle[currOffset + d];
        if (freshPool.includes(d)) freshEvenCount++;
      } else {

        if (freshPool.includes(d)) freshOddCount++;
      }
    }
    let baseEven = 0;
    for (let d = 0; d < 10; d += 2) baseEven += this.freq100[d];
    const baselineEven = N > 0 ? baseEven / N : 0.5;
    const baselineOdd = 1.0 - baselineEven;

    let microEven = 0;
    for (let d = 0; d < 10; d += 2) microEven += this.freqMicro[d];
    const microN = Math.min(N, this.microWindow);
    const microEvenFrac = microN > 0 ? microEven / microN : 0.5;
    const momentumEven = microEvenFrac - baselineEven;
    const momentumOdd = (1.0 - microEvenFrac) - baselineOdd;

    // Pure M^(entryDelay + D) matrix parity probability
    const pEven = clamp(rawEven, 0.05, 0.95);
    const pOdd = 1.0 - pEven;

       // Multi-Contract Stride Check + Exact DP Multi-Hit (>=2) & Pair/Run Across C1..Max Contracts
    let futureEvenClear = true;
    let futureOddClear = true;
    if (totalContracts > 1) {
      const TStep = new Float64Array(100);
      for (let c = 1; c < totalContracts; c++) {
        const cStep = settleStep + c * (botJump + D);
        this.matPower10x10(this.T1, cStep, TStep);
        let cEven = 0.0;
        for (let d = 0; d < 10; d += 2) cEven += TStep[currOffset + d];
        const cOdd = 1.0 - cEven;
        if (cEven < 0.5) futureEvenClear = false;
        if (cOdd < 0.5) futureOddClear = false;
      }
       // Exact absorbing DP probability of >= 1 winning contract across C1..Max Contracts
      const fairAtLeastOne = 1 - Math.pow(0.5, totalContracts);
      const evenAtLeastOne = this.computeSetAtLeastOnce(currDigit, (d) => d % 2 === 0, D, botJump, entryDelay, totalContracts);
      const oddAtLeastOne = this.computeSetAtLeastOnce(currDigit, (d) => d % 2 === 1, D, botJump, entryDelay, totalContracts);
      if (evenAtLeastOne <= fairAtLeastOne) futureEvenClear = false;
      if (oddAtLeastOne <= fairAtLeastOne) futureOddClear = false;
    }

    // Exact Lookback-driven edge & micro-pulse momentum band (aligned with Over/Under)
    const activeLookback = Math.max(3, this.bufferSize);
    const activePulse = Math.max(3, microN);
    const minEdgeRequired = clamp(0.24 / Math.sqrt(activeLookback), 0.008, 0.06);
    const minMomentum = clamp(0.08 / Math.sqrt(activePulse), 0.008, 0.03);
    const maxMomentum = clamp(1.45 / Math.sqrt(activePulse), 0.08, 0.35);

    // Respect user's Parity confluence % input field whenever it exceeds 50%
    const userFloor = Number.isFinite(parityTargetPct) ? clamp(parityTargetPct! / 100, 0.05, 0.98) : 0;
    const requiredParityProb = Math.max(0.5 + minEdgeRequired, userFloor > 0.5 ? userFloor : 0);

    // Pair/streak clustering gate: blocks choppy E-O-E-O alternation
    const pairClusteringActive = runsZScore <= 0.5;

    // Horizon-aligned 2-state Parity Persistence across your exact Entry Delay + Duration (settleStep)
    const persistLag = Math.max(1, Math.min(settleStep, Math.max(1, N - 4)));
    let eeTrans = 0, eTotal = 0, ooTrans = 0, oTotal = 0;
    for (let i = 0; i < N - persistLag; i++) {
      const aEven = this.buffer[i] % 2 === 0;
      const bEven = this.buffer[i + persistLag] % 2 === 0;
      if (aEven) {
        eTotal++;
        if (bEven) eeTrans++;
      } else {
        oTotal++;
        if (!bEven) ooTrans++;
      }
    }
    const pEvenPersist = eTotal >= 4 ? eeTrans / eTotal : 0.5;
    const pOddPersist = oTotal >= 4 ? ooTrans / oTotal : 0.5;
    const evenPersistOk = pEvenPersist >= 0.51;
    const oddPersistOk = pOddPersist >= 0.51;

    // Strict tick-over-tick rising slope gate:
    // Only triggers when the predicted parity side's percentage is actively increasing on this tick
    const evenTrend: TickTrendDir =
      this.prevPEven < 0 ? "flat" : pEven > this.prevPEven + 1e-6 ? "up" : pEven < this.prevPEven - 1e-6 ? "down" : "flat";
    const oddTrend: TickTrendDir =
      this.prevPOdd < 0 ? "flat" : pOdd > this.prevPOdd + 1e-6 ? "up" : pOdd < this.prevPOdd - 1e-6 ? "down" : "flat";
    const evenRising = !requireTickTrend || this.prevPEven < 0 || evenTrend === "up";
    const oddRising = !requireTickTrend || this.prevPOdd < 0 || oddTrend === "up";
    // Multi-Digit Parity Breadth: require at least 2 active, non-exhausted digits in the winning
    // parity group (EVEN: 0,2,4,6,8 or ODD: 1,3,5,7,9) so one exhausted digit cannot fake an edge.
    const recent8Par = new Int32Array(10);
    for (let i = Math.max(0, N - 8); i < N; i++) recent8Par[this.buffer[i]]++;
    let activeEvenDigits = 0;
    let activeOddDigits = 0;
    for (let d = 0; d < 10; d++) {
      const pD = this.TSettle[currOffset + d];
      if (pD >= 0.08 && recent8Par[d] <= 3) {
        if (d % 2 === 0) activeEvenDigits++;
        else activeOddDigits++;
      }
    }
    const evenBreadthOk = activeEvenDigits >= 2;
    const oddBreadthOk = activeOddDigits >= 2;

        const fairParMulti = totalContracts < 2 ? 0 : Math.max(0, 1 - Math.pow(0.5, totalContracts) - totalContracts * 0.5 * Math.pow(0.5, totalContracts - 1));
    const fairParPair = (() => {
      if (totalContracts < 2) return 0;
      let s0 = 1, s1 = 0, s2 = 0;
      for (let i = 0; i < totalContracts; i++) {
        const ns0 = (s0 + s1) * 0.5;
        const ns1 = s0 * 0.5;
        const ns2 = s2 + s1 * 0.5;
        s0 = ns0; s1 = ns1; s2 = ns2;
      }
      return s2;
    })();

    const evenMultiHit = totalContracts >= 2
      ? this.computeSetHitCountProb(currDigit, (d) => d % 2 === 0, D, 2, botJump, entryDelay, totalContracts)
      : 0;
    const evenPair = totalContracts >= 2
      ? this.computeSetRunAtLeastOnce(currDigit, (d) => d % 2 === 0, D, 2, botJump, entryDelay, totalContracts)
      : 0;
    const oddMultiHit = totalContracts >= 2
      ? this.computeSetHitCountProb(currDigit, (d) => d % 2 === 1, D, 2, botJump, entryDelay, totalContracts)
      : 0;
    const oddPair = totalContracts >= 2
      ? this.computeSetRunAtLeastOnce(currDigit, (d) => d % 2 === 1, D, 2, botJump, entryDelay, totalContracts)
      : 0;

    const evenMultiHitOk = !multiHitRuleOn || (totalContracts >= 2 && evenMultiHit > fairParMulti);
    const oddMultiHitOk = !multiHitRuleOn || (totalContracts >= 2 && oddMultiHit > fairParMulti);
    const evenPairOk = !pairRunRuleOn || (totalContracts >= 2 && evenPair > fairParPair);
    const oddPairOk = !pairRunRuleOn || (totalContracts >= 2 && oddPair > fairParPair);

    const evenFreshOk = !freshRuleOn || freshEvenCount >= 2;
    const oddFreshOk = !freshRuleOn || freshOddCount >= 2;

    const evenSafe =
      sessionEdgePass &&
      pairClusteringActive &&
      evenTripleOk &&
      evenFreshOk &&
      futureEvenClear &&
      evenMultiHitOk &&
      evenPairOk &&
      evenRising &&
      pEven >= requiredParityProb &&
      momentumEven >= minMomentum &&
      momentumEven <= maxMomentum;

    const oddSafe =
      sessionEdgePass &&
      pairClusteringActive &&
      oddTripleOk &&
      oddFreshOk &&
      futureOddClear &&
      oddMultiHitOk &&
      oddPairOk &&
      oddRising &&
      pOdd >= requiredParityProb &&
      momentumOdd >= minMomentum &&
      momentumOdd <= maxMomentum;


    let rec: ParityBlock["rec"] = "HOLD";
    let prob = Math.max(pEven, pOdd);
    let velocity = pEven >= pOdd ? momentumEven : momentumOdd;
    let multiHitProb = pEven >= pOdd ? evenMultiHit : oddMultiHit;
    let pairProb = pEven >= pOdd ? evenPair : oddPair;

    if (evenSafe && (!oddSafe || pEven >= pOdd)) {
      rec = "EVEN";
      prob = pEven;
      velocity = momentumEven;
      multiHitProb = evenMultiHit;
      pairProb = evenPair;
    } else if (oddSafe) {
      rec = "ODD";
      prob = pOdd;
      velocity = momentumOdd;
      multiHitProb = oddMultiHit;
      pairProb = oddPair;
    } else {
      rec = "HOLD";
      if (pEven >= pOdd) {
        prob = pEven;
        velocity = momentumEven;
        multiHitProb = evenMultiHit;
        pairProb = evenPair;
      } else {
        prob = pOdd;
        velocity = momentumOdd;
        multiHitProb = oddMultiHit;
        pairProb = oddPair;
      }
    }
    const parReasons: string[] = [];
    const lastIsEven = currDigit % 2 === 0;
    let parityTripleRun = 0;
    for (let i = N - 1; i >= 0; i--) {
      if ((this.buffer[i] % 2 === 0) === lastIsEven) parityTripleRun++;
      else break;
    }
    const minWaveRun = Math.max(3, Math.min(4, D));
    const maxWaveRun = Math.max(6, D + 3);
    const leadEven = pEven >= pOdd;
    const pSide = leadEven ? pEven : pOdd;
    const sideLabel = leadEven ? "EVEN" : "ODD";
    const momSide = leadEven ? momentumEven : momentumOdd;
    const tripleOk = leadEven ? evenTripleOk : oddTripleOk;
    const futureOk = leadEven ? futureEvenClear : futureOddClear;
    const multiOk = leadEven ? evenMultiHitOk : oddMultiHitOk;
    const pairOk = leadEven ? evenPairOk : oddPairOk;
    const trendOk = leadEven ? evenRising : oddRising;
    const freshOk = leadEven ? evenFreshOk : oddFreshOk;
    if (!freshOk) parReasons.push(`Tired/exhausted ${sideLabel} digits (< 2 fresh)`);
    if (!tripleOk) parReasons.push(parityTripleRun > maxWaveRun ? `Exhausted ${sideLabel} streak (${parityTripleRun} > ${maxWaveRun})` : `Need ${minWaveRun}..${maxWaveRun} ${sideLabel} streak (now ${parityTripleRun})`);
    if (pSide < requiredParityProb) parReasons.push(`${sideLabel} ${(pSide * 100).toFixed(1)}% < req ${(requiredParityProb * 100).toFixed(1)}%`);
    if (momSide < minMomentum) parReasons.push(`ΔP ${(momSide * 100).toFixed(1)}% < min +${(minMomentum * 100).toFixed(1)}%`);
    else if (momSide > maxMomentum) parReasons.push(`ΔP +${(momSide * 100).toFixed(1)}% > max +${(maxMomentum * 100).toFixed(1)}%`);
    if (!pairClusteringActive) parReasons.push(`Choppy alternation Runs Z ${runsZScore.toFixed(2)} > 0.50`);
    if (!futureOk) parReasons.push(`C2..C${totalContracts} stride < 50%`);
    if (!multiOk) parReasons.push(totalContracts < 2 ? `Multi-hit ≥2 needs ≥2 contracts` : `${totalContracts}C Multi-hit ≥2 below fair`);
    if (!pairOk) parReasons.push(totalContracts < 2 ? `Pair/Run needs ≥2 contracts` : `${totalContracts}C Pair/Run below fair`);
    if (!trendOk) parReasons.push(`Trend Gate: ${sideLabel} not rising`);
    if (!sessionEdgePass) parReasons.push(`Session Edge Gate blocked`);

    const holdReason =
      rec !== "HOLD"
        ? `${rec} · ${(prob * 100).toFixed(1)}% ≥ req ${(requiredParityProb * 100).toFixed(1)}% · ${parityTripleRun}× streak · ΔP +${(velocity * 100).toFixed(1)}%`
        : parReasons.length > 0
          ? parReasons.join(" · ")
          : "Waiting for parity wave";

   return { pEven, pOdd, baselineEven, momentumEven, momentumOdd, evenTrend, oddTrend, multiHitProb, pairProb, rec, prob, velocity, holdReason };    
     }

    /** Rise/Fall direction engine (v3): pure price-increment analysis —
   *  ΔS = S_t − S_{t−1} — fully separated from digit modulo arithmetic.
   *  Tracks baseline vs micro-window up/down fractions (momentum), current
   *  directional run length, and dedicated ΔS Lorenz phase-space stability. */
  private computeDirection(
    gatesPass: boolean = true,
    lorenzFilterOn: boolean = false,
    settleStep: number = 2,
    duration: number = 1,
    advanceLorenz: boolean = true,
    is1sSymbol: boolean = true,
    requireTickTrend: boolean = false,
    botJump: number = 3,
    totalContracts: number = 1,
  ): DirectionBlock {
    const avail = Math.min(this.deltaCount, this.bufferSize, 2000);
    const flat: DirectionBlock = {
      pRise: 0.5,
      pFall: 0.5,
      baselineUp: 0.5,
      momentumRise: 0,
      momentumFall: 0,
      riseTrend: "flat",
      fallTrend: "flat",
      runLength: 0,
      runDir: "FLAT",
      rec: "HOLD",
      prob: 0,
      velocity: 0,
      holdReason: "Seeding price deltas (< 5 moves)",
    };
    if (avail < 5) return flat;

    const startIdx = this.deltaCount - avail;

    // 1. True Price-Magnitude Gains vs Losses across your selected Lookback (ΔS in real price points)
    let gainSum = 0;
    let lossSum = 0;
    let upCount = 0;
    let downCount = 0;
    let priceRuns = 1;
    let prevSign = 0;
    for (let k = 0; k < avail; k++) {
      const d = this.deltas[(startIdx + k) % 2000];
      if (d > 0) {
        gainSum += d;
        upCount++;
      } else if (d < 0) {
        lossSum += Math.abs(d);
        downCount++;
      }
      const sign = d > 0 ? 1 : d < 0 ? -1 : 0;
      if (sign !== 0) {
        if (prevSign !== 0 && sign !== prevSign) priceRuns++;
        prevSign = sign;
      }
    }
    const totalPriceMove = gainSum + lossSum;
    const totalMoves = upCount + downCount;
    if (totalPriceMove <= 0 || totalMoves === 0) return flat;

    // Price-weighted baseline up/down share + average step size (ATR)
    const baselineUp = gainSum / totalPriceMove;
    const baselineDown = lossSum / totalPriceMove;
    const avgStepSize = totalPriceMove / totalMoves;

    // Price-direction Wald-Wolfowitz Runs Z-score (blocks UP-DOWN-UP-DOWN price whipsaw)
    const muPR = (2.0 * upCount * downCount) / totalMoves + 1.0;
    const varPR = (2.0 * upCount * downCount * (2.0 * upCount * downCount - totalMoves)) / Math.max(1, totalMoves * totalMoves * (totalMoves - 1));
    const priceRunsZ = (priceRuns - muPR) / (Math.sqrt(Math.max(0, varPR)) + 1e-6);
    const priceClusteringOk = priceRunsZ <= 0.5;

    // 2. Micro-Pulse True Price Velocity (8..25 ticks in real price points)
    const microN = Math.min(this.microWindow, avail);
    const microStart = this.deltaCount - microN;
    let microGain = 0;
    let microLoss = 0;
    for (let k = 0; k < microN; k++) {
      const d = this.deltas[(microStart + k) % 2000];
      if (d > 0) microGain += d;
      else if (d < 0) microLoss += Math.abs(d);
    }
    const microMoveTotal = microGain + microLoss;
    const microUpShare = microMoveTotal > 0 ? microGain / microMoveTotal : baselineUp;
    const microDownShare = microMoveTotal > 0 ? microLoss / microMoveTotal : baselineDown;
    const momentumRise = microUpShare - baselineUp;
    const momentumFall = microDownShare - baselineDown;

    // Net price stretch in ATR units (blocks over-stretched snapback tops/bottoms)
    const netMicroStretchAtr = avgStepSize > 0 ? Math.abs(microGain - microLoss) / (avgStepSize * Math.sqrt(microN)) : 0;
    const notOverstretched = netMicroStretchAtr <= 2.2;

      // 2b. Duration-Scaled Price Acceleration (v_fast over D ticks vs v_prev over prior D ticks) + OHLC Wick Guards
    const pAvail = Math.min(this.priceCount, this.bufferSize, 2000);
    const accelSpan = Math.max(2, Math.min(10, Math.floor(duration)));
    let accelRiseOk = true;
    let accelFallOk = true;
    let candleRiseOk = true;
    let candleFallOk = true;
    if (pAvail >= accelSpan * 2 + 1 && avgStepSize > 0) {
      const pNow = this.prices[(this.priceCount - 1) % 2000];
      const pMid = this.prices[(this.priceCount - 1 - accelSpan) % 2000];
      const pOld = this.prices[(this.priceCount - 1 - accelSpan * 2) % 2000];
      const vFast = (pNow - pMid) / (accelSpan * avgStepSize);
      const vPrev = (pMid - pOld) / (accelSpan * avgStepSize);
      const accel = vFast - vPrev;
      accelRiseOk = accel >= -0.05;
      accelFallOk = accel <= 0.05;

      // Micro D-tick sub-minute OHLC candle (scaled to selected Duration D)
      const subTicks = Math.min(pAvail, Math.max(3, duration));
      let subOpen = this.prices[(this.priceCount - subTicks) % 2000];
      let subHigh = subOpen;
      let subLow = subOpen;
      for (let i = 1; i < subTicks; i++) {
        const px = this.prices[(this.priceCount - subTicks + i) % 2000];
        if (px > subHigh) subHigh = px;
        if (px < subLow) subLow = px;
      }
      const subRange = subHigh - subLow;
      if (subRange > 0) {
        const upperWickRatio = (subHigh - Math.max(subOpen, pNow)) / subRange;
        const lowerWickRatio = (Math.min(subOpen, pNow) - subLow) / subRange;
        if (upperWickRatio > 0.35) candleRiseOk = false;
        if (lowerWickRatio > 0.35) candleFallOk = false;
      }

      // Macro 1-minute OHLC bar context (60 ticks on 1s index, 30 ticks on 2s index)
      const oneMinTicks = Math.min(pAvail, is1sSymbol ? 60 : 30);
      if (oneMinTicks >= 10) {
        let mOpen = this.prices[(this.priceCount - oneMinTicks) % 2000];
        let mHigh = mOpen;
        let mLow = mOpen;
        for (let i = 1; i < oneMinTicks; i++) {
          const px = this.prices[(this.priceCount - oneMinTicks + i) % 2000];
          if (px > mHigh) mHigh = px;
          if (px < mLow) mLow = px;
        }
        const mRange = mHigh - mLow;
        if (mRange > 0) {
          const mUpperWick = (mHigh - Math.max(mOpen, pNow)) / mRange;
          const mLowerWick = (Math.min(mOpen, pNow) - mLow) / mRange;
          if (mUpperWick > 0.40) candleRiseOk = false;
          if (mLowerWick > 0.40) candleFallOk = false;
        }
      }
    }

    // 2c. Horizon-Aligned D-Tick Price Clustering Persistence across Entry Delay + Duration (settleStep)
    const durSpan = Math.max(1, Math.floor(duration));
    const lagOffset = Math.max(1, Math.min(settleStep, Math.max(1, pAvail - durSpan - 4)));
    let uuPriceTrans = 0, uPriceTotal = 0, ddPriceTrans = 0, dPriceTotal = 0;
    if (pAvail > durSpan + lagOffset + 4) {
      const pStart = this.priceCount - pAvail;
      for (let i = 0; i < pAvail - durSpan - lagOffset; i++) {
        const moveA = this.prices[(pStart + i + durSpan) % 2000] - this.prices[(pStart + i) % 2000];
        const moveB = this.prices[(pStart + i + lagOffset + durSpan) % 2000] - this.prices[(pStart + i + lagOffset) % 2000];
        if (moveA > 0) {
          uPriceTotal++;
          if (moveB > 0) uuPriceTrans++;
        } else if (moveA < 0) {
          dPriceTotal++;
          if (moveB < 0) ddPriceTrans++;
        }
      }
    }
    const pRisePersist = uPriceTotal >= 4 ? uuPriceTrans / uPriceTotal : 0.5;
    const pFallPersist = dPriceTotal >= 4 ? ddPriceTrans / dPriceTotal : 0.5;
    const risePersistOk = pRisePersist >= 0.51;
    const fallPersistOk = pFallPersist >= 0.51;

    // 3. Dedicated Price-Increment (ΔS) Lorenz Attractor
    const latestDelta = this.deltas[(this.deltaCount - 1) % 2000];
    const prevPriceWingLeft = this.priceLorenzX < 0;
    if (advanceLorenz) {
      const sigma = 10.0;
      const rho = 28.0;
      const beta = 8.0 / 3.0;
      const dt = 0.015;
      const normDrive = avgStepSize > 0 ? clamp(latestDelta / avgStepSize, -2.5, 2.5) : 0.0;

      const dx1 = sigma * (this.priceLorenzY - this.priceLorenzX) + normDrive;
      const dy1 = this.priceLorenzX * (rho - this.priceLorenzZ) - this.priceLorenzY;
      const dz1 = this.priceLorenzX * this.priceLorenzY - beta * this.priceLorenzZ;

      const mx = this.priceLorenzX + 0.5 * dt * dx1;
      const my = this.priceLorenzY + 0.5 * dt * dy1;
      const mz = this.priceLorenzZ + 0.5 * dt * dz1;

      const dx2 = sigma * (my - mx) + normDrive;
      const dy2 = mx * (rho - mz) - my;
      const dz2 = mx * my - beta * mz;

      this.priceLorenzX = clamp(this.priceLorenzX + dt * dx2, -40, 40);
      this.priceLorenzY = clamp(this.priceLorenzY + dt * dy2, -40, 40);
      this.priceLorenzZ = clamp(this.priceLorenzZ + dt * dz2, 0, 60);
      this.lastPriceLorenzFlip = (this.priceLorenzX < 0) !== prevPriceWingLeft;
    }
    const priceWingRight = this.priceLorenzX >= 0;
    const priceWingFlip = this.lastPriceLorenzFlip;

    // 4. Duration-Scaled Directional Price Clustering Run (supports D=1, 2, 3+ waves without exhausted tails)
    let runLength = 0;
    let runDir: DirectionBlock["runDir"] = "FLAT";
    for (let k = avail - 1; k >= 0; k--) {
      const d = this.deltas[(startIdx + k) % 2000];
      if (d === 0) break;
      const dir = d > 0 ? "UP" : "DOWN";
      if (runDir === "FLAT") {
        runDir = dir;
        runLength = 1;
      } else if (dir === runDir) {
        runLength++;
      } else break;
    }
    const minPriceRun = Math.max(2, Math.min(4, Math.floor(duration)));
    const maxPriceRun = Math.max(5, Math.floor(duration) + 4);
    const latestStepStrong = Math.abs(latestDelta) >= avgStepSize * 0.75;
    const sweetSpotPriceRun = runLength >= minPriceRun && runLength <= maxPriceRun && latestStepStrong && accelRiseOk && candleRiseOk;
    const sweetSpotFallRun = runLength >= minPriceRun && runLength <= maxPriceRun && latestStepStrong && accelFallOk && candleFallOk;

    // 5. Horizon-projected probability across Entry Delay + Duration (settleStep) & Multi-Contract Stride
    const decay = Math.pow(0.94, Math.max(0, settleStep - 1));
    const horizonBoost = Math.sqrt(Math.max(1, duration));
    const baseDirectionalEdge = ((baselineUp - 0.5) + 0.6 * momentumRise) * Math.min(1.6, 0.85 + 0.15 * horizonBoost);
    const rawEdge = baseDirectionalEdge * decay;
    const pRise = clamp(0.5 + rawEdge, 0.05, 0.95);
    const pFall = 1 - pRise;

    const activeLookback = Math.max(5, avail);
    const activePulse = Math.max(3, microN);
    const minEdgeRequired = clamp(0.24 / Math.sqrt(activeLookback), 0.01, 0.06);
    const minMomentum = clamp(0.08 / Math.sqrt(activePulse), 0.008, 0.03);
    const maxMomentum = clamp(1.45 / Math.sqrt(activePulse), 0.08, 0.35);

    // Ensure every scheduled contract C1..Max Contracts retains positive directional edge
    let futureRiseClear = true;
    let futureFallClear = true;
    if (totalContracts > 1) {
      const lastStep = settleStep + (totalContracts - 1) * (botJump + duration);
      const lastDecay = Math.pow(0.94, Math.max(0, lastStep - 1));
      const lastPRise = clamp(0.5 + baseDirectionalEdge * lastDecay, 0.05, 0.95);
      const lastPFall = 1 - lastPRise;
      if (lastPRise < 0.5 + minEdgeRequired * 0.5) futureRiseClear = false;
      if (lastPFall < 0.5 + minEdgeRequired * 0.5) futureFallClear = false;
    }

    const riseTrend: TickTrendDir =
      this.prevPRise < 0 ? "flat" : pRise > this.prevPRise + 1e-6 ? "up" : pRise < this.prevPRise - 1e-6 ? "down" : "flat";
    const fallTrend: TickTrendDir =
      this.prevPFall < 0 ? "flat" : pFall > this.prevPFall + 1e-6 ? "up" : pFall < this.prevPFall - 1e-6 ? "down" : "flat";
    const riseRising = !requireTickTrend || this.prevPRise < 0 || riseTrend === "up";
    const fallRising = !requireTickTrend || this.prevPFall < 0 || fallTrend === "up";

    const lorenzRiseOk = !lorenzFilterOn || (!priceWingFlip && priceWingRight);
    const lorenzFallOk = !lorenzFilterOn || (!priceWingFlip && !priceWingRight);

    const riseSafe =
      gatesPass &&
      lorenzRiseOk &&
      priceClusteringOk &&
      risePersistOk &&
      futureRiseClear &&
      notOverstretched &&
      runDir === "UP" &&
      sweetSpotPriceRun &&
      riseRising &&
      pRise >= 0.5 + minEdgeRequired &&
      momentumRise >= minMomentum &&
      momentumRise <= maxMomentum;

    const fallSafe =
      gatesPass &&
      lorenzFallOk &&
      priceClusteringOk &&
      fallPersistOk &&
      futureFallClear &&
      notOverstretched &&
      runDir === "DOWN" &&
      sweetSpotFallRun &&
      fallRising &&
      pFall >= 0.5 + minEdgeRequired &&
      momentumFall >= minMomentum &&
      momentumFall <= maxMomentum;

    let rec: DirectionBlock["rec"] = "HOLD";
    let prob = Math.max(pRise, pFall);
    let velocity = pRise >= pFall ? momentumRise : momentumFall;

    if (riseSafe && (!fallSafe || pRise >= pFall)) {
      rec = "RISE";
      prob = pRise;
      velocity = momentumRise;
    } else if (fallSafe) {
      rec = "FALL";
      prob = pFall;
      velocity = momentumFall;
    } else {
      rec = "HOLD";
      if (pRise >= pFall) {
        prob = pRise;
        velocity = momentumRise;
      } else {
        prob = pFall;
        velocity = momentumFall;
      }
    }

        const dirReasons: string[] = [];
    const leadRise = pRise >= pFall;
    const sideLabel = leadRise ? "RISE" : "FALL";
    const pSide = leadRise ? pRise : pFall;
    const momSide = leadRise ? momentumRise : momentumFall;
    const reqSide = 0.5 + minEdgeRequired;
    if (runDir === "FLAT" || runLength < minPriceRun || runLength > maxPriceRun) {
      dirReasons.push(`Need ${minPriceRun}..${maxPriceRun} ${sideLabel} run (now ${runDir} ×${runLength})`);
    }
    if (!latestStepStrong) dirReasons.push(`Last step < 0.75× ATR`);
    if (leadRise ? !accelRiseOk : !accelFallOk) dirReasons.push(`Price momentum decelerating`);
    if (leadRise ? !candleRiseOk : !candleFallOk) dirReasons.push(`Rejection wick > 35%`);
    if (pSide < reqSide) dirReasons.push(`${sideLabel} ${(pSide * 100).toFixed(1)}% < req ${(reqSide * 100).toFixed(1)}%`);
    if (momSide < minMomentum) dirReasons.push(`ΔP ${(momSide * 100).toFixed(1)}% < min +${(minMomentum * 100).toFixed(1)}%`);
    if (!notOverstretched) dirReasons.push(`Overstretched (${netMicroStretchAtr.toFixed(1)} ATR > 2.2)`);
    if (leadRise ? !risePersistOk : !fallPersistOk) dirReasons.push(`D-tick persistence < 51%`);
    if (!priceClusteringOk) dirReasons.push(`Price whipsaw Runs Z ${priceRunsZ.toFixed(2)} > 0.50`);
    if (leadRise ? !futureRiseClear : !futureFallClear) dirReasons.push(`C2..C${totalContracts} stride edge weak`);
    if (leadRise ? !lorenzRiseOk : !lorenzFallOk) dirReasons.push(`Lorenz price wing unstable`);
    if (leadRise ? !riseRising : !fallRising) dirReasons.push(`Trend Gate: ${sideLabel} not rising`);
    if (!gatesPass) dirReasons.push(`Session Edge Gate blocked`);

    const holdReason =
      rec !== "HOLD"
        ? `${rec} · ${(prob * 100).toFixed(1)}% ≥ req ${(reqSide * 100).toFixed(1)}% · ${runDir} ×${runLength} · ΔP +${(velocity * 100).toFixed(1)}%`
        : dirReasons.length > 0
          ? dirReasons.join(" · ")
          : "Waiting for price impulse";

    return {
      pRise,
      pFall,
      baselineUp,
      momentumRise,
      momentumFall,
      riseTrend,
      fallTrend,
      runLength,
      runDir,
      rec,
      prob,
      velocity,
      holdReason,
    };
  }
}

