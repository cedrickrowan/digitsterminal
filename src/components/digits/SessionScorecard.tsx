import { memo } from "react";
import type { AppConfig, Signal } from "@/lib/deriv/types";
interface Props {
  signals: Signal[];
  cfg?: AppConfig;
  sessionTicks?: number;
  onResetSession?: () => void;
}

/** Compare realized outcomes with each signal's stored expected probability.
 *  New entries carry the Navigator's modeled multi-contract win probability;
 *  older entries without it fall back to the market's fair single-contract rate. */
function defaultExpectedFor(s: Signal): number {
  const market = s.market ?? "matches";
  if (market === "differs") return 0.9;
  if (market === "evenodd" || market === "risefall") return 0.5;
  if (market === "overunder") {
    const sideStr = typeof s.side === "string" ? s.side.trim().toUpperCase() : "";
    const match = sideStr.match(/(\d)/);
    const b = match ? Number(match[1]) : Math.max(0, Math.min(9, Math.round(Number(s.predicted ?? 4))));
    return sideStr.includes("UNDER") ? b / 10 : (9 - b) / 10;
  }
  return 0.1;
}

function SessionScorecardImpl({ signals, cfg, sessionTicks, onResetSession }: Props) {
  const resolved = signals.filter((s) => s.result === "win" || s.result === "loss");
  const wins = resolved.reduce((a, s) => a + (s.result === "win" ? 1 : 0), 0);
  const losses = resolved.length - wins;
  const realized = resolved.length ? wins / resolved.length : 0;
  const expected = resolved.length
    ? resolved.reduce(
        (a, s) => a + (typeof s.expected === "number" && Number.isFinite(s.expected) ? s.expected : defaultExpectedFor(s)),
        0,
      ) / resolved.length
    : 0;
     const edge = realized - expected;

  // Dynamic Lookback & Contract-Stride Cycle Budget (computed strictly from active UI inputs)
  const lookback = Math.max(2, Math.round(cfg?.lookback ?? 90));
  const delay = Math.max(0, Number(cfg?.navThresholds?.entryDelayTicks ?? 1));
  const dur = Math.max(1, Math.round(cfg?.duration ?? 1));
  const jump = Math.max(0, Number(cfg?.navThresholds?.botJumpTicks ?? 3));
  const runs = Math.min(20, Math.max(1, Math.floor(Number(cfg?.navThresholds?.maxContracts ?? 5))));
  const clusterSpan = delay + dur + (runs - 1) * (jump + dur);
  const signalCap = Math.max(4, Math.round((lookback / Math.max(1, clusterSpan)) * 2.2));
  const tickCap = lookback * 2;
  const elapsedTicks = Math.max(0, sessionTicks ?? 0);

  const sigPct = signalCap > 0 ? resolved.length / signalCap : 0;
  const tickPct = tickCap > 0 ? elapsedTicks / tickCap : 0;
  const maxPct = Math.max(sigPct, tickPct);
  const exhausted = maxPct >= 1;
  const aging = !exhausted && maxPct >= 0.8;

  const Row = ({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" }) => (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[10px] text-muted-foreground">{label}</span>
      <span
        className={`font-mono text-[10px] tabular-nums ${
          tone === "good" ? "text-success" : tone === "bad" ? "text-danger" : ""
        }`}
      >
        {value}
      </span>
    </div>
  );

  return (
    <div className="rounded-md border border-border bg-card px-3 py-2">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[10px] uppercase tracking-widest text-cyan">Session scorecard</span>
        <div className="flex items-center gap-1.5">
          {cfg && (
            <span
              title={`Cluster span: ${clusterSpan} ticks · Signal cap: ${signalCap} · Buffer turnover cap: ${tickCap} ticks`}
              className={`rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase ${
                exhausted
                  ? "border-danger bg-danger/15 text-danger font-bold"
                  : aging
                    ? "border-warning text-warning"
                    : "border-success/60 text-success"
              }`}
            >
              {exhausted ? "BUFFER EXHAUSTED" : aging ? "AGING BUFFER" : "FRESH CYCLE"}
            </span>
          )}
          <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
            {resolved.length}/{signalCap} sig · {elapsedTicks}/{tickCap}t
          </span>
          {onResetSession && (
            <button
              type="button"
              onClick={onResetSession}
              className="rounded border border-input px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground hover:text-foreground"
            >
              Reset
            </button>
          )}
        </div>
      </div>
      {resolved.length === 0 ? (
        <div className="py-2 text-center font-mono text-[10px] text-muted-foreground">
          no settled simulated entries yet
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-x-4 gap-y-0.5">
            <Row label="Wins" value={`${wins}`} tone="good" />
            <Row label="Losses" value={`${losses}`} tone="bad" />
            <Row label="Realized hit rate" value={`${(realized * 100).toFixed(1)}%`} />
            <Row label="Expected (avg)" value={`${(expected * 100).toFixed(1)}%`} />
            <Row
              label="Edge vs expected"
              value={`${edge >= 0 ? "+" : ""}${(edge * 100).toFixed(1)}%`}
              tone={edge >= 0 ? "good" : "bad"}
            />
            <Row
              label="Open entries"
              value={`${signals.filter((s) => s.result === undefined && typeof s.entryTick === "number" && !s.reason?.includes("voided")).length}`}
            />
          </div>
          {wins > 0 && (() => {
            const counts = new Map<number, number>();
            for (const s of resolved) {
              if (s.result === "win") {
                const c = s.winContract ?? 1;
                counts.set(c, (counts.get(c) ?? 0) + 1);
              }
            }
            const maxSlot = Math.max(runs, ...Array.from(counts.keys()));
            const slots: string[] = [];
            for (let c = 1; c <= maxSlot; c++) {
              slots.push(`C${c}:${counts.get(c) ?? 0}`);
            }
            return (
              <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border pt-1 font-mono text-[10px]">
                <span className="shrink-0 text-muted-foreground">Wins by contract</span>
                <span className="text-right text-success tabular-nums">{slots.join(" · ")}</span>
              </div>
            );
          })()}
        </>
      )}
    </div>
  );
}

export const SessionScorecard = memo(SessionScorecardImpl);
