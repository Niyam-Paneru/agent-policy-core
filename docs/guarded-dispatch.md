# Guarded dispatch: policy, approval, quota and effect evidence

This optional extension combines the original policy evaluator with the
durable reservation ledger. It admits only explicitly configured local
synthetic fixture submissions. There is no real browser or network adapter.
The Node 20+ policy core and v1 reservation API remain available unchanged
in behavior; the SQLite extension requires Node 22.16+.

## Run the evidence

From the repository root on Linux with Node 22.16+:

```sh
node --test checks/durable-effects.mjs checks/guarded-dispatch.mjs
node --test --test-name-pattern="ten concurrent workers" checks/guarded-dispatch.mjs
```

No package installation, account, external connection or persistent test
database is required. The second command runs ten real child processes
against two independent disposable SQLite files: one ledger and a
deliberately non-idempotent synthetic booking provider.

## The execution path

1. Parse a bounded JSON request into an immutable, strictly shaped request.
   Require the exact configured loopback HTTP origin, local_fixture platform
   and submit action. The core policy must allow supervised_browser mode.
2. Ask a trusted synchronous approval callback about the exact frozen
   request and its intent. A request field, promise, preparation mode or
   read action cannot authorize a write.
3. Recheck the trusted clock and core policy after approval. The durable
   ledger atomically checks the scoped operation identity, UTC daily counts,
   and both policy-derived and provisioned operator limits.
4. Only the caller granted the reservation invokes the synthetic transport
   once. A storage error must prevent dispatch. Charge attempted operations
   before transport; ambiguous effects do not refund that charge.
5. Read authoritative provider evidence. A returned success string is not
   proof; a thrown response does not prove failure. Missing or conflicting
   evidence remains uncertain. Read-only reconciliation never calls the
   write transport.

The original ledger's v1 format is unchanged. Provision a separate v2
budgeted ledger once and retain its random ID independently:

```js
import { DurableEffects } from './src/durable-effects.mjs';

const ledger = DurableEffects.createBudgeted('./new-guarded-ledger.db', {
  globalMax: 4, siteMax: 3
});
console.log(ledger.id); // retain in trusted configuration
ledger.close();
```

Use a new filename, never recreate a ledger on retry, and reopen with
DurableEffects.openBudgeted(path, expectedId). A v1 caller cannot open a
v2 ledger or bypass its admissions table through reserve(). No migration
or automatic quota reset is provided.

The immutable operator ceilings apply across every cooperating worker and
scope using that ledger. Site ceilings count admissions to the same
canonical origin; the global ceiling counts all admitted submissions.
Each request can narrow the current threshold but cannot raise the
persisted ceiling or policy maximum. A new UTC day permits new operations,
not a replay of an old identity. Day rollback below the latest admitted
day is refused. The v2 schema uses append-only event and admission tables.
BEGIN IMMEDIATE couples count checks, intent insertion and quota charge
in a single SQLite transaction.

## Actual verification — 14 December 2026

The unfinished local integration was recovered and retested. All 19
existing integration/reservation tests passed. A new negative control
proved that a lower operator-intended ceiling was not persisted: a second
same-site request was admitted when it should have been blocked. The
repaired version requires explicit ceilings at provisioning, checks them
within the reservation transaction, and rejects ordinary SQL update/delete
of the ceiling row. Invalid provisioning does not create the database.

Linux, Node v22.16.0, SQLite 3.49.1:
- 21/21 tests passed (9 durable reservation + 12 guarded dispatch).
- Five additional complete runs: 105/105 test-group executions, no failures
  or skips. Each used fresh databases, real concurrency and crash boundaries.
- Syntax checks passed for all available core, adapter and test modules.
- Ten workers across two sites, global limit four: exactly four synthetic
  booking rows, four committed reservations and four quota charges.
- Two-site limit one and global limit two: requests for ten writes cannot
  increase either limit. Reopened connections share the stored ceilings.
- SIGKILL after provider commit: one booking, one intent and one charge
  survive. A retry is blocked and a separate read confirms the existing
  effect. No second write.
- Injected admission-table failure: neither reservation nor charge commits;
  transport is not invoked. The corrected database admits a later attempt.
- False-success transport, lost reply, receipt lookup failure, expiry
  during approval, conflicting payload/target, malformed requests, zero
  quota, stale policy, incorrect ledger version and missing approval are
  exercised by the tests. Independent SQL queries check actual rows and
  integrity, not just the API return value.

Tested blob identities:
- src/durable-effects.mjs: 8cb9f5ea92937530efc7b5c21be44939677e8f52
- src/guarded-dispatch.mjs: d07575a3cf2387cc706b62b0e8f82d78f682cf87
- checks/guarded-dispatch.mjs: 3ab3bc144ad247e609e4f963032db39181f6aa31
- checks/guarded-fixture.mjs: 350f0addf5d283559fe0b3536e6255fb1fcb08cc
- checks/guarded-worker.mjs: f6144d11b202764a74a8bf91d728053985e6f91c
- checks/durable-effects.mjs: 2f95de601c6f28dcbe4d283281fb4a8b48f5f16e

## Boundaries

This is a reference execution path, not a security sandbox or permission to
use external sites. Trusted application code must own the dispatcher,
ledger, clock, approval and provider adapters. The caller must establish
the semantic operation ID and stable tenant scope, avoid minting alternate
IDs or origin aliases to evade quotas, retain the ledger identity, and keep
a single trusted ledger. A caller who bypasses the dispatcher, opens a
different ledger, falsifies a receipt or tampers with SQLite is outside the
guarantee. Hashes are not anonymization. The application must not expose
the trusted reconciliation interface as an unrestricted agent read tool.

Approval covers the parsed frozen fields, not raw JSON formatting, and
does not authenticate the approving human. There is no distributed lease,
external-provider atomicity, real-time revocation during an in-flight
transport, or automatic refund/retry of an uncertain effect. Counts are
admitted operations per UTC admission day, not a measurement of external
completion timestamps. Clock input is trusted. A write admitted shortly
before midnight can finish later. The existing v1 ledger must not be
discarded when moving an actual workload to v2; a safe migration would
need separate reconciliation.

The tests are synthetic; the fixed clock uses the public fixture policy's
review interval rather than changing the real clock. Original core test
files were not rerun, though the core source was unchanged and the new
tests exercise actual core policy decisions. Windows, real integrations,
hardware power loss and independent reviewer verification remain untested.
No network calls, live submissions, deployments or paid compute occurred.

References: [SQLite transactions](https://sqlite.org/lang_transaction.html),
[SQLite isolation](https://sqlite.org/isolation.html),
[Node 22.17 SQLite API](https://nodejs.org/download/release/v22.17.0/docs/api/sqlite.html).
