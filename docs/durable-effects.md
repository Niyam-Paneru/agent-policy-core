# Durable effects: one intent, one transport attempt

The original policy engine and in-memory journal remain unchanged. This optional
Node.js adapter closes the check-then-write race between cooperating processes
using a local SQLite ledger. It does not grant authorization or implement an
external provider.

## Reproduce the failure and recovery

Linux x86-64, Node.js 22.16+ with built-in node:sqlite; no npm dependencies.
Use a trusted checkout. All demonstrations create and remove temporary
databases. The original Node 20+ core does not import the optional adapter.

```sh
node examples/durable-demo.mjs
node --test checks/durable-effects.mjs
```

Expected demo output:

```text
Provider committed. Worker killed before recording a receipt.
Actual booking rows: 1
Retry: duplicate_intent
Authoritative read: effect_confirmed
Final booking rows: 1
Next retry: duplicate_effect
```

The test provider is deliberately non-idempotent: its table has no unique
operation constraint. Two transports really create two rows. The test
controller starts six independent workers, waits until each has inspected
the state, then releases them. A non-atomic check/write control creates six
rows. Atomic reservation creates exactly one. This is a local negative control,
not a measurement of a live provider or a claim that the original library
promised cross-worker atomicity.

## Integration contract

1. Run the original policy and any human authorization checks first. An
   attended-prepare decision is not permission to send. The caller must
   enforce the approved action, origin, mode and usage caps.
2. Provision a fresh private ledger once with DurableEffects.create(path).
   Persist its returned id in separately trusted configuration. Reopen with
   DurableEffects.open(path, expectedId); a missing or differently initialized
   ledger must stop dispatch, not prompt automatic creation.
3. Construct one stable scope and effect key for the intended business
   operation, and a request digest over its exact canonical parameters.
   All three values are lowercase SHA-256 hex. Use digestBytes on explicitly
   chosen bytes. Canonicalization, tenant scoping, authorization and stable
   key selection belong to the caller. Never mint a new key just to bypass
   a block. Hashes alone do not anonymize low-entropy data.
4. Call reserve(intent). Only the worker receiving granted=true may attempt
   the authorized transport, once. Every other result, or thrown storage
   error, means stop. If the transport is uncertain, call markAmbiguous.
   Do not enable automatic transport retries against a non-idempotent provider.
5. Reconcile by calling reconcile(intent, trustedReceiptReader). This
   adapter must perform an authoritative, read-only lookup and check the
   expected effect and cardinality. Return null for unknown/not observed,
   or exactly {scope,key,requestDigest,receiptDigest} for verified evidence.
   Never turn a tool's success string into an authoritative receipt. Missing
   evidence cannot rearm the reservation. An error or identity mismatch must
   not trigger a write. A confirmed receipt is terminal in this ledger.

The separate provider fixture and its worker demonstrate steps 2–5 with
synthetic booking rows. There is intentionally no outbound adapter. To
exercise the public API without running a transport:

```js
import { DurableEffects, digestBytes } from './src/durable-effects.mjs';

// Provision once; retain the id outside the ledger.
const store = DurableEffects.create('./new-private-ledger.db');
const hash = text => digestBytes(Buffer.from(text, 'utf8'));
const intent = {
  scope: hash('synthetic-tenant'),
  key: hash('synthetic-operation-1'),
  requestDigest: hash('Book 10:00'),
};
console.log(store.reserve(intent)); // granted: true (no transport performed)
console.log(store.reserve(intent)); // duplicate_intent
store.close();
```

## Architecture and failure model

- BEGIN IMMEDIATE serializes the intent lookup and insertion in a single
  SQLite transaction. A worker is granted only after commit returns.
- WAL and synchronous=FULL are required. Each operation stores at most
  three events: intent, optional ambiguity, confirmation. Existing events
  are not updated or deleted. No event payload or destination URL is stored.
- Requests with the same scoped key but different request digests conflict.
  Confirmations bind all three fields and a receipt digest. In-flight
  receipt reads are checked again inside the transaction before confirmation.
- A stale missing read cannot demote a confirmed operation; simultaneous
  conflicting confirmations are rejected. No time-based lease expiry can
  reopen an unresolved intent.
- The independent local provider and the ledger deliberately use separate
  databases. An external write and ledger confirmation are not a shared
  atomic transaction. A crash after intent but before transport can leave
  the effect blocked indefinitely: that is the safety/liveness trade-off.

Design references: [SQLite isolation](https://sqlite.org/isolation.html),
[SQLite synchronous modes](https://sqlite.org/pragma.html#pragma_synchronous),
[Node SQLite API](https://nodejs.org/api/sqlite.html), and
[AWS Builders' Library: Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/).

## Actual checks — 14 December 2026

Node v22.16.0, SQLite 3.49.1, Linux. The nine new test groups ran without
skips or failures (about 0.99 seconds in the last local run). Independent
SQL queries verified the provider row counts and ledger history.

| Worker killed | Actual rows at interruption | Recovery |
| --- | ---: | --- |
| Before reserve | 0 | A new reservation can write one row |
| After reserve, before transport | 0 | Blocked; absent evidence remains ambiguous |
| After transport commit | 1 | Blocked; authoritative read confirms |
| After confirmation | 1 | Blocked as duplicate |

Ten additional consecutive runs of the complete new suite passed: 90/90 test-group executions, zero failures or skips. Each run created fresh temporary databases and repeated both six-worker contention scenarios and all four SIGKILL boundaries. The demo was rerun successfully afterward. These repetitions are a stress check, not statistically independent reliability trials.

The suite also rejects duplicate provision, incorrect ledger identity,
missing/replacement files, wrong database without journal-mode changes,
different tenant/request identities, missing or conflicting receipts,
malformed inputs and update/delete attempts on historical records.
A late receipt can resolve uncertainty without another write.

Tested blobs:
- src/durable-effects.mjs: f448b8053572ceb09bcb3e4c3bfb2e75982546db
- checks/durable-effects.mjs: 2f95de601c6f28dcbe4d283281fb4a8b48f5f16e
- examples/durable-provider.mjs: 5847837fa7875da67edc1ab83bc3d9e30e96ccb9
- examples/durable-worker.mjs: bf4d48bd4149e0010980fe9c2ffe65fd5667c3f5
- examples/durable-demo.mjs: 23b0eb1fe3927331c7b2541dace5c08006259dff

## Limitations

This is an opt-in local library, not a complete exactly-once delivery
protocol. Cooperating callers must share the same trusted filesystem and
ledger, use stable keys, obey the grant and issue at most one transport per
grant. The adapter cannot prevent a caller from bypassing the gate, forging
a trusted callback, or independently repeating a transport. It does not
authenticate receipts or provide distributed storage coordination. It does
not defend against an attacker able to modify or replace the database or
its parent directory, and an old backup bearing the same ledger ID must
not be restored into service without reconciliation. No automatic expiry
or cleanup; the ledger grows with new operations. Treat unavailable storage
or reconciliation as a stop. Node SQLite is experimental in the tested
runtime; the optional checks are separate from the Node 20+ core suite.

Physical power-loss behavior, Windows, the full historical core test suite,
live integrations and fresh independent review have not been verified in
this change. No actual bookings, messages, payments, paid compute, or
deployments are involved.
