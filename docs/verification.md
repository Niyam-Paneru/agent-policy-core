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
