// Navigator trigger-rule verification (run: bun src/lib/deriv/navigator.rules.test.ts)
// Covers: strict AND over enabled rules, configurable thresholds (>= semantics),
// alerts targeting the user-selected digit (never an autonomous top-pick),
// the fixed ping gates (<350ms 1s / <500ms plain), and the no-rules fallback.
import { DigitsEngine, type EngineResult } from "./navigator";
import type { NavRuleToggles, NavThresholds } from "./types";

let failures = 0;
function check(name: string, cond: boolean, extra = "") {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name} ${extra}`);
  }
}

const D = 3;
// 25-tick buffer: [0,1,2,3]×6 + [7] — no adjacent repeats, so 0/1/4/5/6/8/9
// stay fresh while 2/3/7 are tired (they sit inside the recent window).
const digits: number[] = [];
for (let i = 0; i < 24; i++) digits.push(i % 4);
digits.push(7);
const prices = digits.map((_, i) => 1000 + i * 0.01);

const allOff: NavRuleToggles = {
  // Legacy 7
  ensemble: false,
  markov: false,
  streak: false,
  prob: false,
  sequence: false,
  cold: false,
  deviation: false,
  // Navigator 11
  multiHit: false,
  pairRun: false,
  landing: false,
  freshness: false,
  parity: false,
  barrier: false,
  lowEntropy: false,
  antiRepeat: false,
  frequencyEnvelope: false,
  markovD: false,
  hurstFilter: false,
  macroConfluence: false,
  lorenzStable: false,
};

const thr: NavThresholds = {
  // Legacy 7
  triggerEnsembleAbove: 22,
  triggerMarkovAbove: 18,
  triggerStreak: 3,
  triggerProbBelow: 8,
  triggerSequenceAbove: 20,
  triggerColdProbBelow: 10,
  triggerDeviationPct: 4,
  // Navigator 11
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
  requireTickTrend: false,
};

function run(target: number, rules: NavRuleToggles, thresholds = thr, symbol = "R_100", rtt = 100): EngineResult {
  const eng = new DigitsEngine(25);
  const r = eng.evaluateSnapshot(digits, prices, {
    price: prices[prices.length - 1],
    pip: 2,
    epoch: 0,
    duration: D,
    symbol,
    rttMs: rtt,
    market: "matches",
    barrier: 4,
    predictDigit: target,
    navRules: rules,
    navThresholds: {
      ...thresholds,
      entryDelayTicks: Number(thresholds?.entryDelayTicks ?? 1),
      botJumpTicks: Number(thresholds?.botJumpTicks ?? 3),
    },
  });

  if (!r) throw new Error("engine returned null");
  return r;
}

function markovTargetProbability(target: number, horizon: number): number {
  const transitions = Array.from({ length: 10 }, () => new Array<number>(10).fill(1));
  for (let i = 0; i < digits.length - 1; i++) {
    transitions[digits[i]][digits[i + 1]]++;
  }
  for (const row of transitions) {
    const total = row.reduce((sum, probability) => sum + probability, 0);
    for (let i = 0; i < row.length; i++) row[i] /= total;
  }

  let state = new Array<number>(10).fill(0);
  state[digits[digits.length - 1]] = 1;
  for (let step = 0; step < horizon; step++) {
    const next = new Array<number>(10).fill(0);
    for (let from = 0; from < 10; from++) {
      for (let to = 0; to < 10; to++) {
        next[to] += state[from] * transitions[from][to];
      }
    }
    state = next;
  }
  return state[target];
}

function markovParityProbability(digits: number[], horizon: number): number {
  const transitions = Array.from({ length: 10 }, () => new Array<number>(10).fill(1));
  for (let i = 0; i < digits.length - 1; i++) {
    transitions[digits[i]][digits[i + 1]]++;
  }
  for (const row of transitions) {
    const total = row.reduce((sum, probability) => sum + probability, 0);
    for (let i = 0; i < row.length; i++) row[i] /= total;
  }

  let state = new Array<number>(10).fill(0);
  state[digits[digits.length - 1]] = 1;
  for (let step = 0; step < horizon; step++) {
    const next = new Array<number>(10).fill(0);
    for (let from = 0; from < 10; from++) {
      for (let to = 0; to < 10; to++) {
        next[to] += state[from] * transitions[from][to];
      }
    }
    state = next;
  }
  return state.reduce((sum, probability, digit) => sum + (digit % 2 === 0 ? probability : 0), 0);
}

console.log("Digits Navigator trigger rules");
const base = run(0, allOff);
if (!base) {
  console.error("engine returned null — test setup broken");
  process.exit(1);
}
const p0 = base.digits[0].multiHitProb;
console.log(`  measured P(≥2 hits of digit 0 in D=${D}) = ${(p0 * 100).toFixed(2)}%`);

check("all twenty rule lines are reported", base.navRuleHits.length === 20 && base.navRuleHits.every((h) => !!h.label));
check("no rules enabled → HOLD / NO SIGNAL (no hidden floor)", base.navRulesEnabled === false && base.alertDecision === "HOLD / NO SIGNAL");
check("target digit is the user's selection (0)", base.navTargetDigit === 0 && base.navTargetFresh === true);

const matchesDefaultMarketEngine = new DigitsEngine(25);
const matchesDefaultMarket = matchesDefaultMarketEngine.evaluateSnapshot(digits, prices, {
  price: prices[prices.length - 1],
  pip: 2,
  epoch: 1,
  duration: D,
  symbol: "R_100",
  rttMs: 100,
  barrier: 4,
  predictDigit: 0,
  navRules: { ...allOff, multiHit: true },
  navThresholds: { ...thr, multiHitPct: Math.max(0, Math.floor(p0 * 100)) },
});
check(
  "omitted market uses Matches rules and returns READY when selected rules pass",
  matchesDefaultMarket?.market === "matches" &&
    matchesDefaultMarket.navTargetDigit === 0 &&
    matchesDefaultMarket.alertDecision === "READY / MANUAL ALERT",
);

const differsDigits = Array.from({ length: 25 }, (_, i) => (i % 9) + 1);
const differsPrices = differsDigits.map((_, i) => 1000 + i * 0.01);
const differsInput = {
  price: differsPrices[differsPrices.length - 1],
  pip: 2,
  epoch: 1,
  duration: 1,
  symbol: "R_100",
  rttMs: 100,
  market: "differs" as const,
  barrier: 4,
  predictDigit: 0,
  navThresholds: { ...thr, entryDelayTicks: 1, botJumpTicks: 3, maxContracts: 1 },
};
const differsNoRulesEngine = new DigitsEngine(25);
const differsNoRules = differsNoRulesEngine.evaluateSnapshot(differsDigits, differsPrices, {
  ...differsInput,
  navRules: allOff,
});
check(
  "Differs with no enabled trigger rules returns HOLD / NO SIGNAL",
  differsNoRules?.navRulesEnabled === false && differsNoRules.alertDecision === "HOLD / NO SIGNAL",
);
const differsPassingRuleEngine = new DigitsEngine(25);
const differsPassingRule = differsPassingRuleEngine.evaluateSnapshot(differsDigits, differsPrices, {
  ...differsInput,
  navRules: { ...allOff, landing: true },
  navThresholds: { ...differsInput.navThresholds, differsProbabilityCeilingPct: 100 },
});
check(
  "Differs can become READY when its built-in gates and enabled rule pass",
  differsPassingRule?.navRuleHits.some((hit) => hit.rule === "landing" && hit.pass) === true &&
    differsPassingRule.alertDecision === "READY / MANUAL ALERT",
);
const differsFailingRuleEngine = new DigitsEngine(25);
const differsFailingRule = differsFailingRuleEngine.evaluateSnapshot(differsDigits, differsPrices, {
  ...differsInput,
  navRules: { ...allOff, markov: true },
  navThresholds: { ...differsInput.navThresholds, triggerMarkovAbove: 0 },
});
check(
  "a failing enabled Differs rule blocks otherwise eligible signal",
  differsFailingRule?.navRuleHits.some((hit) => hit.rule === "markov" && !hit.pass) === true &&
    differsFailingRule.alertDecision === "HOLD / RULES NOT MET",
);

// Configurable multi-hit threshold: >= semantics, flips READY exactly at the set %.
const rMultiOn = run(0, { ...allOff, multiHit: true }, { ...thr, multiHitPct: Math.max(0, Math.floor(p0 * 100)) });
check("multi-hit ≥ set threshold → READY", rMultiOn.alertDecision === "READY / MANUAL ALERT");
const rMultiHigh = run(0, { ...allOff, multiHit: true }, { ...thr, multiHitPct: Math.min(100, Math.ceil(p0 * 100) + 1) });
check("multi-hit below threshold → HOLD / RULES NOT MET", rMultiHigh.alertDecision === "HOLD / RULES NOT MET");

// Strict AND: freshness must block a tired target even though the engine's
// own top-pick (a fresh digit) would otherwise qualify.
const rTired = run(3, { ...allOff, multiHit: true, freshness: true }, { ...thr, multiHitPct: Math.max(0, Math.floor(p0 * 100)) });
check("tired target blocked by freshness rule", rTired.alertDecision === "HOLD / RULES NOT MET");
check("tired target reported as not fresh", rTired.navTargetDigit === 3 && rTired.navTargetFresh === false);
check("engine top-pick is a fresh digit, not the tired target", rTired.topTargetDigit !== 3 && rTired.freshPool.includes(rTired.topTargetDigit));
const freshHit = rTired.navRuleHits.find((h) => h.rule === "freshness");
check("freshness rule marked failing for digit 3", !!freshHit && freshHit.enabled && !freshHit.pass);

// Strict AND: one passing rule + one failing enabled rule → HOLD.
const rAnd = run(0, { ...allOff, multiHit: true, landing: true }, { ...thr, multiHitPct: Math.max(0, Math.floor(p0 * 100)), landingPct: 100 });
check("one failing enabled rule blocks READY (strict AND)", rAnd.alertDecision === "HOLD / RULES NOT MET");

// Fixed ping gates: 1s indices < 350ms, plain indices < 500ms.
const r1sUnsafe = run(0, { ...allOff, multiHit: true }, { ...thr, multiHitPct: Math.max(0, Math.floor(p0 * 100)) }, "1HZ10V", 400);
check("1s index: 400ms RTT fails the 350ms gate", r1sUnsafe.pingThresholdMs === 350 && !r1sUnsafe.latencyGatePassed && r1sUnsafe.alertDecision === "HOLD / UNSAFE LATENCY");
const rPlainOk = run(0, { ...allOff, multiHit: true }, { ...thr, multiHitPct: Math.max(0, Math.floor(p0 * 100)) }, "R_100", 400);
check("plain index: 400ms RTT passes the 500ms gate", rPlainOk.pingThresholdMs === 500 && rPlainOk.latencyGatePassed && rPlainOk.alertDecision === "READY / MANUAL ALERT");
const rNoRtt = run(0, { ...allOff, multiHit: true }, thr, "R_100", NaN);
check("missing RTT fails closed", !rNoRtt.latencyGatePassed && rNoRtt.alertDecision === "HOLD / UNSAFE LATENCY");

const overUnderReadyDigits = [9, 1, 9, 8, 1, 2, 1, 4, 7, 5, 9, 7, 2, 7, 5, 5, 9, 9, 0, 2, 7, 9, 5, 7, 9];
const overUnderReadyPrices = overUnderReadyDigits.map((_, i) => 1000 + i * 0.01);
const overUnderInput = {
  price: overUnderReadyPrices[overUnderReadyPrices.length - 1],
  pip: 2,
  epoch: 1,
  duration: 1,
  symbol: "R_100",
  rttMs: 100,
  market: "overunder" as const,
  barrier: 4,
  predictDigit: 4,
  navThresholds: { ...thr, barrierPct: 50, entryDelayTicks: 0, botJumpTicks: 0, maxContracts: 1 },
};
const overUnderBarrierEngine = new DigitsEngine(25);
const overUnderBarrierResult = overUnderBarrierEngine.evaluateSnapshot(
  overUnderReadyDigits,
  overUnderReadyPrices,
  { ...overUnderInput, navRules: { ...allOff, barrier: true } },
);
const overUnderBarrierRule = overUnderBarrierResult?.navRuleHits.find((hit) => hit.rule === "barrier");
check(
  "O/U barrier rule reports the selected O/U recommendation, not the hidden digit target",
  !!overUnderBarrierResult?.overUnder &&
    overUnderBarrierResult.overUnder.rec === "OVER" &&
    !!overUnderBarrierRule?.pass &&
    overUnderBarrierResult.alertDecision === "READY / MANUAL ALERT",
);
const overUnderFailedRuleEngine = new DigitsEngine(25);
const overUnderFailedRuleResult = overUnderFailedRuleEngine.evaluateSnapshot(
  overUnderReadyDigits,
  overUnderReadyPrices,
  {
    ...overUnderInput,
    navRules: { ...allOff, barrier: true, ensemble: true },
    navThresholds: { ...overUnderInput.navThresholds, triggerEnsembleAbove: 101 },
  },
);
check(
  "a digit-target rule on the hidden Predict digit does not block an O/U recommendation",
  overUnderFailedRuleResult?.overUnder?.rec === "OVER" &&
    overUnderFailedRuleResult.navRuleHits.some((hit) => hit.rule === "ensemble" && !hit.pass) &&
    overUnderFailedRuleResult.alertDecision === "READY / MANUAL ALERT",
);
const overUnderZoneRuleEngine = new DigitsEngine(25);
const overUnderZoneRuleResult = overUnderZoneRuleEngine.evaluateSnapshot(
  overUnderReadyDigits,
  overUnderReadyPrices,
  {
    ...overUnderInput,
    navRules: { ...allOff, barrier: true, hurstFilter: true },
    navThresholds: { ...overUnderInput.navThresholds, hurstMinEdge: 1 },
  },
);
check(
  "a failing zone-level rule (Hurst) still blocks O/U",
  overUnderZoneRuleResult?.alertDecision === "HOLD / RULES NOT MET",
);
const weakPersistenceDigits = [2, 6, 5, 3, 8, 7, 0, 2, 3, 0, 8, 9, 4, 2, 1, 9, 2, 9, 0, 4, 4, 6, 4, 6, 8];
const weakPersistencePrices = weakPersistenceDigits.map((_, i) => 1000 + i * 0.01);
const weakPersistenceEngine = new DigitsEngine(25);
const weakPersistenceResult = weakPersistenceEngine.evaluateSnapshot(
  weakPersistenceDigits,
  weakPersistencePrices,
  {
    ...overUnderInput,
    price: weakPersistencePrices[weakPersistencePrices.length - 1],
    navRules: allOff,
  },
);
check(
  "O/U recommendation is held when barrier-zone persistence is below fair + 1%",
  weakPersistenceResult?.overUnder?.rec === "HOLD" &&
    weakPersistenceResult.overUnder.holdReason.includes("persistence below fair + 1%"),
);

// Delay=0, Jump=0, Duration=5, Max Contracts=5 settles at T+5,10,15,20,25 —
// identical tick indices to Delay=4, Jump=4, Duration=1, Max Contracts=5.
const engDur5ZeroDelay = new DigitsEngine(25);
const rDur5ZeroDelay = engDur5ZeroDelay.evaluateSnapshot(digits, prices, {
  price: prices[prices.length - 1],
  pip: 2,
  epoch: 0,
  duration: 5,
  symbol: "R_100",
  rttMs: 100,
  market: "matches",
  barrier: 4,
  predictDigit: 0,
  navRules: { ...allOff, multiHit: true },
  navThresholds: { ...thr, entryDelayTicks: 0, botJumpTicks: 0, maxContracts: 5, multiHitPct: 0 },
});
const engDur1Jump4 = new DigitsEngine(25);
const rDur1Jump4 = engDur1Jump4.evaluateSnapshot(digits, prices, {
  price: prices[prices.length - 1],
  pip: 2,
  epoch: 0,
  duration: 1,
  symbol: "R_100",
  rttMs: 100,
  market: "matches",
  barrier: 4,
  predictDigit: 0,
  navRules: { ...allOff, multiHit: true },
  navThresholds: { ...thr, entryDelayTicks: 4, botJumpTicks: 4, maxContracts: 5, multiHitPct: 0 },
});
check(
  "Delay=0, Jump=0, Duration=5 matches exact T+5,10,15,20,25 settlement schedule",
  !!rDur5ZeroDelay && !!rDur1Jump4 &&
    Math.abs(rDur5ZeroDelay.digits[0].atLeastOneHitProb - rDur1Jump4.digits[0].atLeastOneHitProb) < 1e-12 &&
    Math.abs(rDur5ZeroDelay.digits[0].multiHitProb - rDur1Jump4.digits[0].multiHitProb) < 1e-12,
);

const delayMarkov = run(
  0,
  allOff,
  { ...thr, entryDelayTicks: 2, maxContracts: 1 },
);
const markovRule = delayMarkov.navRuleHits.find((hit) => hit.rule === "markov");
const settlementMarkovRule = delayMarkov.navRuleHits.find((hit) => hit.rule === "markovD");
check(
  "Markov rule uses the same settlement horizon as Settlement Markov (no +1/+2 mismatch)",
  !!markovRule && !!settlementMarkovRule &&
    Math.abs(markovRule.metric! - settlementMarkovRule.metric!) < 1e-10 &&
    markovRule.detail.startsWith("M^5 "),
);
check(
  "settlement Markov reports and uses entry delay plus duration",
  !!settlementMarkovRule &&
    Math.abs(settlementMarkovRule.metric! - markovTargetProbability(0, 5) * 100) < 1e-10 &&
    settlementMarkovRule.detail.startsWith("M^5 "),
);
const zeroDelayMarkov = run(0, allOff, { ...thr, entryDelayTicks: 0, maxContracts: 1 });
const zeroDelayMarkovRule = zeroDelayMarkov.navRuleHits.find((hit) => hit.rule === "markov");
const zeroDelaySettleRule = zeroDelayMarkov.navRuleHits.find((hit) => hit.rule === "markovD");
check(
  "zero-delay Markov settles at T+Duration (M^3), same as Settlement Markov",
  !!zeroDelayMarkovRule && !!zeroDelaySettleRule &&
    Math.abs(zeroDelayMarkovRule.metric! - zeroDelaySettleRule.metric!) < 1e-10 &&
    zeroDelayMarkovRule.detail.startsWith("M^3 "),
);

const oneContractEngine = new DigitsEngine(25);
const oneContractResult = oneContractEngine.evaluateSnapshot(digits, prices, {
  price: prices[prices.length - 1],
  pip: 2,
  epoch: 0,
  duration: 5,
  symbol: "R_100",
  rttMs: 100,
  market: "matches",
  barrier: 4,
  predictDigit: 0,
  navRules: { ...allOff, multiHit: true, pairRun: true },
  navThresholds: { ...thr, entryDelayTicks: 1, botJumpTicks: 3, maxContracts: 1 },
});
if (!oneContractResult) throw new Error("single-contract test setup returned null");
const oneContractMultiHit = oneContractResult.navRuleHits.find((h) => h.rule === "multiHit");
const oneContractPairRun = oneContractResult.navRuleHits.find((h) => h.rule === "pairRun");
check(
  "one contract has no multi-hit or pair opportunities",
  oneContractResult.digits[0].multiHitProb === 0 &&
    oneContractResult.digits[0].pairProb === 0,
);
check(
  "multi-hit and pair rules are non-blocking and reported N/A at one contract",
  oneContractMultiHit?.pass === true &&
    oneContractMultiHit.detail.includes("N/A") &&
    oneContractPairRun?.pass === true &&
    oneContractPairRun.detail.includes("N/A"),
);

const oneTickMultiContractEngine = new DigitsEngine(25);
const oneTickMultiContractResult = oneTickMultiContractEngine.evaluateSnapshot(digits, prices, {
  price: prices[prices.length - 1],
  pip: 2,
  epoch: 0,
  duration: 1,
  symbol: "R_100",
  rttMs: 100,
  market: "matches",
  barrier: 4,
  predictDigit: 0,
  navRules: allOff,
  navThresholds: { ...thr, entryDelayTicks: 1, botJumpTicks: 2, maxContracts: 4 },
});
check(
  "D=1 consecutive probability includes all configured contract settlements",
  !!oneTickMultiContractResult &&
    Math.abs(
      oneTickMultiContractResult.digits[0].consecProb -
        oneTickMultiContractResult.digits[0].atLeastOneHitProb,
    ) < 1e-12,
);

const parityEngine = new DigitsEngine(25);
const parityResult = parityEngine.evaluateSnapshot(digits, prices, {
  price: prices[prices.length - 1],
  pip: 2,
  epoch: 0,
  duration: 1,
  symbol: "R_100",
  rttMs: 100,
  market: "evenodd",
  barrier: 4,
  predictDigit: 0,
  navRules: allOff,
  navThresholds: { ...thr, parityPct: 90, maxContracts: 1 },
});
check(
  "Even/Odd applies the parity threshold without the parity-rule checkbox",
  parityResult?.evenOdd?.holdReason.includes("req 90.0%") === true,
);

const parityRuleMetrics = (market: "matches" | "differs", target: number) => {
  const engine = new DigitsEngine(25);
  return engine.evaluateSnapshot(digits, prices, {
    price: prices[prices.length - 1],
    pip: 2,
    epoch: 0,
    duration: 1,
    symbol: "R_100",
    rttMs: 100,
    market,
    barrier: 4,
    predictDigit: target,
    navRules: { ...allOff, parity: true },
    navThresholds: { ...thr, entryDelayTicks: 1, maxContracts: 1 },
  });
};
const matchesEvenParity = parityRuleMetrics("matches", 0);
const differsEvenParity = parityRuleMetrics("differs", 0);
const matchesOddParity = parityRuleMetrics("matches", 1);
const differsOddParity = parityRuleMetrics("differs", 1);
check(
  "Matches parity confluence scores the selected digit's parity",
  matchesEvenParity?.navRuleHits.find((hit) => hit.rule === "parity")?.metric === matchesEvenParity?.evenOdd?.pEven &&
    matchesOddParity?.navRuleHits.find((hit) => hit.rule === "parity")?.metric === matchesOddParity?.evenOdd?.pOdd,
);
check(
  "Differs parity confluence scores the parity opposite its selected digit",
  differsEvenParity?.navRuleHits.find((hit) => hit.rule === "parity")?.metric === differsEvenParity?.evenOdd?.pOdd &&
    differsOddParity?.navRuleHits.find((hit) => hit.rule === "parity")?.metric === differsOddParity?.evenOdd?.pEven,
);

const parityBiasedDigits = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 2 : 4));
const parityBiasedPrices = parityBiasedDigits.map((_, i) => 1000 + i * 0.01);
const parityBiasedEngine = new DigitsEngine(200);
const parityBiasedResult = parityBiasedEngine.evaluateSnapshot(parityBiasedDigits, parityBiasedPrices, {
  price: parityBiasedPrices[parityBiasedPrices.length - 1],
  pip: 2,
  epoch: 0,
  duration: 1,
  symbol: "R_100",
  rttMs: 100,
  market: "evenodd",
  barrier: 4,
  predictDigit: 2,
  navRules: allOff,
  navThresholds: { ...thr, entryDelayTicks: 0, maxContracts: 1 },
});
const expectedParity = markovParityProbability(parityBiasedDigits, 1);
check(
  "Even/Odd probability preserves exact matrix values above 95% without display clamping",
  !!parityBiasedResult?.evenOdd &&
    expectedParity > 0.95 &&
    Math.abs(parityBiasedResult.evenOdd.pEven - expectedParity) < 1e-12,
);

const recomputeEngine = new DigitsEngine(25);
recomputeEngine.seed(digits);
recomputeEngine.seedPrices(prices);
const recomputeInput = {
  price: prices[prices.length - 1] + 0.01,
  pip: 2,
  epoch: 1,
  tickId: 26,
  digit: 9,
  duration: 3,
  symbol: "R_100",
  rttMs: 100,
  market: "matches" as const,
  barrier: 4,
  predictDigit: 0,
  navRules: allOff,
  navThresholds: { ...thr, entryDelayTicks: 1, maxContracts: 5 },
};
const firstCompute = recomputeEngine.calculate(recomputeInput);
const repeatedCompute = recomputeEngine.calculate({ ...recomputeInput, recomputeOnly: true });
check(
  "same-tick recompute does not advance KL EMA or CUSUM",
  !!firstCompute &&
    !!repeatedCompute &&
    firstCompute.adaptiveKlThreshold === repeatedCompute.adaptiveKlThreshold &&
    firstCompute.cusum === repeatedCompute.cusum &&
    firstCompute.cusumShift === repeatedCompute.cusumShift,
);

const hurstDigits: number[] = [];
let randomState = 17;
for (let i = 0; i < 100; i++) {
  randomState = (randomState * 48271) % 2147483647;
  hurstDigits.push(randomState % 10);
}
const hurstEngine = new DigitsEngine(100);
const hurstResult = hurstEngine.evaluateSnapshot(
  hurstDigits,
  hurstDigits.map((_, i) => 1000 + i * 0.01),
  {
    price: 1000.99,
    pip: 2,
    epoch: 0,
    duration: 1,
    symbol: "R_100",
    rttMs: 100,
    market: "matches",
    barrier: 4,
    predictDigit: 0,
    navRules: allOff,
    navThresholds: { ...thr, maxContracts: 1 },
  },
);
check(
  "bias-adjusted Hurst is centered near 0.5 for deterministic IID-like input",
  hurstResult !== null && Math.abs(hurstResult.hurstH - 0.5) < 0.15,
);

if (failures > 0) {
  console.error(`${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("all navigator rule checks passed");
