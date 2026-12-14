# Verification

Requires Node.js 20+ and has no runtime dependencies.

Run the same checks used by CI:

```bash
for file in src/*.js; do node --check "$file"; done
npm test
npm run demo
```

Windows PowerShell:

```powershell
Get-ChildItem src/*.js | ForEach-Object { node --check $_.FullName }
npm test
npm run demo
```

Expected result: each command exits successfully. `npm test` exercises the authorization and effect-state boundaries; `npm run demo` runs the decision walkthrough.

Journal regressions check that reading the record list cannot erase a confirmed effect, nested evidence cannot be edited through returned objects, caller-owned objects remain detached, and JSONL imports retain the same immutability and redaction boundary.

CircleCI also checks that the public boundary documents exist: `docs/invariants.md`, `docs/failure-modes.md`, `docs/verification.md`, `SECURITY.md`, and `PROVENANCE.md`.

The optional durable store requires Node 22.13+ with node:sqlite. On a runtime without that built-in module, its specific tests are skipped, not counted as passes. The original suite and new in-memory history cases still run. See [durable effect guide](durable-effects.md#evidence) for the exact local test scope and remaining limitations.


## Fail-closed policy boundary regression

Local Linux, Node 22.16.0, exact source from the durable-reservations branch: 31 of 46 new regression cases failed before the fix; all 46 passed afterwards. Full suite: 94 passed, zero failed or skipped. Source syntax checks and the synthetic lost-response example also passed. No external effects, dependencies or paid compute.

Invalid, unavailable or non-Date review clocks and non-finite or negative freshness limits are stale. Review dates must be real UTC calendar dates, not normalized impossible dates. Only directly defined registry entries grant authority. Explicit malformed write caps narrow to zero; an omitted cap retains its reviewed default. A caller must still enforce the returned caps. The optional cross-target dedupe window is disabled only by numeric zero; invalid timing returns invalid_dedupe_timing, and a matching effect with an unparseable timestamp returns unknown_effect_time. These denials require reconciliation, not a blind retry. Valid exact expiry boundaries and preparation-only fallback retain their existing behavior.

References: [JavaScript Date parsing and calendar bounds](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date), [own vs inherited properties](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/hasOwn).

This was a local regression run, not an independent reviewer, remote CI, Windows or external-provider acceptance test. The caller owns the clock source and must prevent trustworthy-looking but incorrect time samples; this pure evaluator does not maintain a durable clock history.


## Journal serialization regression (December 14, 2026)

Linux, Node 22.16.0. The 94 existing tests passed on the hash-matched parent. Of 22 new cases, 21 failed on the old source; all 116 tests passed on the changed source. Tests cover lossy JSON values, accessor rejection without invocation, cycles, sparse arrays, invalid effect identities, malformed JSONL records, and round-trip equality with redaction and detached immutable evidence. This was a local synthetic test run, not remote CI, Node 20 execution, Windows verification, independent review, or external-provider acceptance. The existing durable SQLite adapter is unchanged.

Reference: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/stringify (serialization behavior).
