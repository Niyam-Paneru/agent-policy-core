# Agent Policy Core — local guide

[Back to the project](README.md)

## Try the decision walkthrough

With Git and Node.js 20+, run the bundled scenarios. The examples use a fixed clock and local data.

```sh
git clone https://github.com/Niyam-Paneru/agent-policy-core.git
cd agent-policy-core
npm run demo
```

| What you try | Decision you’ll see |
| --- | --- |
| Request an unknown platform | `unsupported_platform` |
| Ask for browser access outside the grant | `mode_not_allowed` |
| Repeat a write with an unresolved effect | `ambiguous_side_effect` |
| Repeat a confirmed effect | `duplicate_effect` |

## Where to put the checks

Check the [policy](src/policy.js) against the requested origin, action and mode. Then check the [effect key](src/dedupe.js) and record intent **before** calling a tool. The [walkthrough](examples/walkthrough.js) exercises both decisions. An early return is much more useful on this side of the network request.

The sample registry has illustrative domains and fixed review dates. The caller owns key construction, transport, durable storage, cross-worker coordination and enforcement of the returned caps. The included journal is in memory.

Run `npm test` from the repository root. [Decision table](docs/decision-table.md) · [Invariants](docs/invariants.md) · [Verification](docs/verification.md) · [Security boundary](SECURITY.md)

## Optional durable effect reservations

For a local multi-process or restart-safe reservation store, use Node 22.13+ and the [durable effect guide](docs/durable-effects.md). Run `node examples/durable-effect.js` to see an offline lost-response recovery. This is opt-in; the original in-memory interface is unchanged.


### Invalid-input behavior

A missing or invalid review-clock sample makes evidence stale; safe preparation may remain available, but supervised execution does not. Review dates must represent real calendar dates. Invalid explicit write-cap values yield a zero cap rather than the local maximum. Honor the returned caps before any write. For cross-target duplicate checks, invalid window or clock values stop the action, as does a matching historical effect whose timestamp cannot be interpreted. Use numeric zero only when deliberately disabling that optional window.


### Journal data boundary

Append and JSONL import now require plain JSON record objects with finite numbers, dense arrays and enumerable own data properties. Invalid effect keys and values that would be discarded or changed by JSON serialization are refused before append. The journal accepts at most 64 nested levels and 100,000 copied values per record. Redaction still applies after copying. A malformed key passed to the effect duplicate check returns a blocked decision rather than a new effect. Convert application-specific values (for example Date or Map) to an explicit JSON representation before logging. Accessors and non-JSON objects are not a supported input contract; this is not a sandbox against hostile JavaScript or proxies. Existing JSONL logs that fail the new validation require manual inspection, not a silent reset.
