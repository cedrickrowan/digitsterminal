import type { EngineResult } from "./navigator";
import type { AppConfig, NavRuleToggles, NavThresholds } from "./types";

export type AlertDecisionConfig = Pick<
  AppConfig,
  "symbol" | "market" | "duration" | "predictDigit" | "barrier"
> & Partial<Pick<AppConfig, "navRules" | "navThresholds">>;

export interface FeedSafetyInput {
  connected: boolean;
  staleGap: boolean;
  symbol: string;
  rttMs: number;
  lastArrivalAt: number;
  now: number;
  gapBudgetMs: number;
}

export function pingLimitForSymbol(symbol: string): number {
  return /^1HZ\d+V$/.test(symbol) ? 350 : 500;
}

export function isFeedSafe(input: FeedSafetyInput): boolean {
  const pingLimit = pingLimitForSymbol(input.symbol);
  const age = input.now - input.lastArrivalAt;
  return (
    input.connected &&
    !input.staleGap &&
    input.rttMs > 0 &&
    Number.isFinite(input.rttMs) &&
    input.rttMs < pingLimit &&
    input.lastArrivalAt > 0 &&
    age >= 0 &&
    age <= input.gapBudgetMs
  );
}

export function alertDecisionSignature(
  config: AlertDecisionConfig,
  rules: NavRuleToggles | undefined = config.navRules,
  thresholds: NavThresholds | undefined = config.navThresholds,
): string {
  const normalizedThresholds = thresholds
    ? {
        ...thresholds,
        entryDelayTicks: Number(thresholds.entryDelayTicks ?? 1),
        botJumpTicks: Number(thresholds.botJumpTicks ?? 3),
      }
    : null;

   const sortedRuleEntries = rules
    ? Object.keys(rules)
        .sort()
        .map((k) => [k, rules[k as keyof NavRuleToggles]])
    : null;
  const sortedThrEntries = normalizedThresholds
    ? Object.keys(normalizedThresholds)
        .sort()
        .map((k) => [k, normalizedThresholds[k as keyof NavThresholds]])
    : null;

  return JSON.stringify([
    config.symbol,
    config.market,
    config.duration,
    config.predictDigit,
    config.barrier,
    sortedRuleEntries,
    sortedThrEntries,
  ]);
}

export function isNavigatorAlertEligible(
  result: EngineResult | null,
  config: AlertDecisionConfig,
  feedSafe: boolean,
  currentTickId?: number,
): boolean {
  if (
    !result ||
    !feedSafe ||
    result.alertDecision !== "READY / MANUAL ALERT" ||
    result.symbol !== config.symbol ||
    result.market !== config.market ||
    result.selectedDuration !== config.duration ||
    result.decisionSignature !== alertDecisionSignature(config) ||
    (currentTickId !== undefined && result.tickId !== currentTickId) ||
    result.bufferFilled < result.bufferSize
  ) {
    return false;
  }

    if (config.market === "matches" || config.market === "differs") {
    return result.navTargetDigit === config.predictDigit;
  }
  return true;
}


