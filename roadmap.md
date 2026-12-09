- [x] Restore the ENSEMBLE - BAYESIAN FUSION panel and collapsible analytics detail.
- [x] Restore persistent live countdown rows and refresh them at 30 fps.
- [x] Cancel lead-up audio on new ticks, non-READY states, expired windows, disconnects, and resets; validate eligibility before firing.
- [ ] Align Navigator and legacy alert eligibility, renew the 700 ms window for fresh READY results, and reject stale/gapped feeds.
- [ ] Show the top Matches prediction and its landing confidence in the fusion card, with countdown rows; keep the selected digit card directly below.
- [ ] Normalize Over/Under side probabilities and remove Kelly/ruin calculations and the two excluded 1s symbols.
- [ ] Verify the signed-in live alert flow; preview is currently restricted to the login screen, so authenticated end-to-end confirmation is blocked.
- [ ] Unify legacy and Navigator triggers into one configurable strict-AND rules panel, including entropy, anti-repeat, frequency-envelope, and D-step Markov rules.
- [ ] Implement Over/Under boundary and middle-barrier probability structures, clamping, tie HOLD rules, and market-specific recommendation confluence.
- [ ] Make ARM gate every audio and visual alert; invert Differs trigger semantics and streamline worker processing without duplicating analysis.
- [ ] Add concrete regression tests and run project tests plus build diagnostics; report any verification limits honestly.

### Current worker and probability repair
- [ ] Restore navigator slope state and gate Lorenz stepping to new live ticks.
- [ ] Reseed digit history without duplication and preserve matching price history for Rise/Fall.
- [ ] Correct pre-arrival Hurst normalization and preserve the last worker context on seed/lookback recomputes.
- [ ] Verify selected-duration landing probabilities and configured entry-delay/bot-jump DP behavior.
- [ ] Resolve existing compile errors and run focused navigator tests.
- [ ] Complete the read-only full-file analysis audit and identify unused or unwired code; make no source removals before separate approval.
