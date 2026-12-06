# Read-Only Repository Audit

## Goal
Produce a line-referenced **Verified / Issue Found** report for the seven requested audit areas, preserving the intentional behavior that other markets may continue producing signals without firing alerts.

## Audit scope
- Inventory all tracked project files and inspect the recent correction changes; use the latest ten commits as the correction window unless the repository history identifies a clearer boundary.
- Trace UI inputs through normalization/storage, worker calculations, trigger decisions, entry scheduling, settlement tracking, and Session Scorecard aggregation.
- Read the complete `computeOverUnder`, `computeParity`, `computeDirection`, hit-count/run-DP functions, `ring.ts`, `derivClient.ts`, `triggers.ts`, and `navigator.rules.test.ts`.
- Inspect the RxJS tick pipeline and determine whether any delivery/coalescing path can skip a contract settlement tick.
- Check existing tests, run the focused rules test, perform a TypeScript no-emit check and production build, and report exact outputs and any verification limits.

## Reporting rules
- No source changes during this audit. Findings must cite exact paths and line ranges, distinguish verified behavior from untested assumptions, and preserve Item #1.
- Evaluate strict input fidelity separately for UI-entered values, persisted values, calculations, and displayed scorecard expectations; identify defaults, clamps, caps, or fallback values rather than treating them as intentional without proof.
- Compare the prediction DP's settlement schedule against the live/simulated tick evaluator for the requested zero-delay/zero-jump, delay-one/jump-three, and custom cases, across each supported market type.
- If a defect is proven, report its evidence only; do not repair it without a separate user request.

## Technical details
- Use repository history and read-only searches to establish the recent-change set and preserve the other-market signal path.
- Use the project's available Bun scripts/tests and `tsc --noEmit`; record exact command output. Do not claim live Deriv execution timing or market settlement behavior without an observable test.