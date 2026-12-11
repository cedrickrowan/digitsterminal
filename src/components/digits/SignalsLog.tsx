import { memo } from "react";
import type { Signal } from "@/lib/deriv/types";

function formatSpot(price: number | undefined, pip: number | undefined) {
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return null;
  const decimals = typeof pip === "number" && pip >= 0 ? pip : 2;
  const s = price.toFixed(decimals);
  return (
    <>
      {s.slice(0, -1)}
      <span className="font-bold text-cyan">{s.slice(-1)}</span>
    </>
  );
}

function SignalsLogImpl({ signals }: { signals: Signal[] }) {
  return (
    <div className="rounded-md border border-border bg-card px-3 py-2 text-xs">
      <div className="mb-1 flex items-center justify-between">
        <span className="font-semibold">Signals</span>
        <span className="font-mono text-[10px] text-muted-foreground">Entry → Exit Spot</span>
      </div>
      {signals.length === 0 && <div className="text-muted-foreground">No signals yet.</div>}
      <ul className="space-y-1.5">
        {signals.slice(-8).reverse().map((s) => {
          const tickOffset =
            typeof s.exitTick === "number" && typeof s.entryTick === "number"
              ? s.exitTick - s.entryTick
              : null;
          return (
            <li key={s.id} className="rounded border border-border/50 bg-background/40 px-2 py-1">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">
                  <span className="text-muted-foreground">
                    {new Date(s.ts).toLocaleTimeString()}
                  </span>{" "}
                  · {s.reason}
                </span>
                <span
                  className={
                    s.result === "win"
                      ? "shrink-0 font-semibold text-success"
                      : s.result === "loss"
                        ? "shrink-0 font-semibold text-danger"
                        : "shrink-0 text-muted-foreground"
                  }
                >
                  {s.result ? s.result.toUpperCase() : s.mode.toUpperCase()}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                <span>
                  Entry: {formatSpot(s.entryPrice, s.pip) ?? "—"}
                  {" → "}
                 Exit: {formatSpot(s.exitPrice, s.pip) ?? (s.result || s.reason?.includes("voided") ? "—" : "pending…")}
                </span>
                <span>
                  {s.resolvedDigit !== undefined
                    ? `Exit digit ${s.resolvedDigit}${tickOffset !== null ? ` (+${tickOffset}t)` : ""}`
                    : `Target ${s.predicted}`}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export const SignalsLog = memo(SignalsLogImpl);

