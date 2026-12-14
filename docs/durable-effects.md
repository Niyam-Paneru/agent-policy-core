# Durable effect reservations (optional)

An external write can succeed even when its response never arrives. Retrying because a worker restarted is not safe. This optional local SQLite adapter records intent in a committed transaction before returning permission to attempt a write.

## Run the demonstration

Use Node.js 22.13 or later with its built-in node:sqlite module. The original policy and in-memory journal remain compatible with Node 20; the optional adapter requires the newer runtime.

```powershell
node examples/durable-effect.js
node --test test/effect-store.test.js
npm test
```

The example performs no network requests. It creates a disposable database and synthetic booking file, loses the response, reopens the store, refuses a second reservation, and confirms the booking only after reading the persisted bytes.

## Integrate

1. Check the original policy, approvals, and usage caps. A reservation cannot grant permissions that the policy denied.
2. At explicit first-time initialization, call EffectStore.create(path). On every later startup, call EffectStore.open(path). Keep the database outside the repository in a trusted local directory. Never silently create a fresh database when an existing one is missing or corrupt.
3. Call reserve({ scope, effectKey, payloadDigest }) before any external write. Use a stable, opaque account scope and effect key; hash the exact canonical operation bytes using SHA-256. Do not generate a new key just because the result of a prior attempt is unknown.
4. Only the worker that receives allowed: true may attempt the authorized operation. A denial or thrown exception permits no write. A network library's automatic retries must also be constrained.
5. Use inspect to recover the reservation after restart. Use settle with its scope, key, payload digest and reservation ID. Mark unresolved outcomes effect_ambiguous; mark effect_confirmed only with a digest of attributable receipt evidence independently checked against the actual provider or persisted world.
6. Reconcile pending effects without resending. No automatic expiry or release exists. A changed payload under the same key is a conflict. Confirmed evidence cannot be downgraded.

The store uses a unique scoped key and BEGIN IMMEDIATE to serialize check-and-insert. Permission is returned only after COMMIT. The adapter does not perform network actions or establish whether a remote provider committed. The current phase and receipt digest are stored, not a full audit-event history.

## Scope and migration

This is a local, single-database coordination primitive for trusted callers. All workers must share the same actual database on a supported local filesystem. It does not authenticate callers, guarantee exactly-once external execution, bind the subsequent network request automatically, or protect against direct database tampering, deletion, stale backup restoration or inconsistent key construction. A crash after reserving but before attempting a write can leave an intent unresolved; this is a deliberate safety/availability tradeoff.

Do not switch a running integration to an empty store: historical effect keys must first be reconciled and migrated by the application. Automatic migration and external receipt verification are not provided. Treat database errors as stop signals, not permission to fall back to the in-memory journal. Retain the existing provider-level idempotency contract where available.

## Evidence

Linux, Node 22.16.0: all 34 original and 14 new tests passed. Four of the five new history cases failed before the fix. The new adapter tests exercise distinct processes competing for a single reservation, an actual process exit after one synthetic write, restart, key/payload conflicts, settlement validation, locked and missing databases, and malformed stored receipt evidence. Ten additional two-process race runs passed. The local demonstration passed and all source files passed syntax checks. Windows, Node 20 runtime regression, real provider integration, remote CI and physical power-loss behavior were not verified in this run.

References: [AWS Builders' Library: making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/), [SQLite transactions](https://sqlite.org/lang_transaction.html), [Node.js SQLite API](https://nodejs.org/docs/latest-v22.x/api/sqlite.html).
