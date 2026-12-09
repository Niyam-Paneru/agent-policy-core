# Agent Policy Core

Giving an agent a key to one room doesn't give it permission to move into the entire building. Apparently, that needs to be written down in code, too.

This JavaScript library checks the grant for the requested action and separately checks whether the effect may already exist. A valid permission doesn't make an unresolved write safe to repeat.

## Try the decision walkthrough

Requires **Node.js 20+**. The project has no dependencies to install.

```sh
git clone https://github.com/Niyam-Paneru/agent-policy-core.git
cd agent-policy-core
npm run demo
```

The [walkthrough](examples/walkthrough.js) uses synthetic targets and a fixed clock. It makes no network requests. Among its results:

```text
unknown platform          DENY   unsupported_platform
requested supervised_browser   DENY   mode_not_allowed
effect_intent             BLOCK  duplicate_intent
effect_ambiguous          BLOCK  ambiguous_side_effect
effect_confirmed          BLOCK  duplicate_effect
```

Spacing and color depend on the terminal. Run `npm test` for the behavior suite; [verification](docs/verification.md) explains the checks.

## Permission and effects are separate checks

| Evidence | Decision | Reason |
| --- | --- | --- |
| Origin, action, or mode doesn't match the grant | Deny | Permission has actual boundaries |
| Review evidence has expired | Deny browser mode; permit only listed preparation/manual modes | Old review cannot grant fresh autonomy |
| Requested write cap exceeds the local limit | Return a clamped cap | The caller still enforces usage counts |
| Grant is valid; no earlier effect recorded | Eligible to proceed | The first attempt can be authorized |
| Earlier effect is an unresolved intent | Block duplicate intent | We may already have acted |
| Earlier effect was confirmed | Block duplicate effect | Doing it twice is not an improvement |
| Earlier effect is ambiguous | Stop; verify externally | Unknown isn't the same as failed |

The code checks the exact URL origin, not an address that merely *looks* friendly. In an integration, check both the policy result and the effect journal before calling a tool. A policy result alone says nothing about whether the effect already happened.

The bundled [registry](src/registry.js) contains **illustrative policy entries**, example domains, and fixed review dates. It is not evidence of permission on a live service. The fixed demo clock keeps the examples reproducible; an engine using today's date can correctly find those entries stale.

## Where the rules are

[registry.js](src/registry.js) defines example grants; [policy.js](src/policy.js) checks admission and scope; [dedupe.js](src/dedupe.js) checks duplicate/unresolved effects; [journal.js](src/journal.js) keeps redacted, immutable records in memory. See [tests](test/), [invariants](docs/invariants.md), [failure modes](docs/failure-modes.md), and the [retry walkthrough](docs/walkthrough.md).

For an integration, call `createPolicyEngine()` for the grant and `Dedupe.checkEffect(effectKey)` for the effect. `createPolicyHook()` adds the cross-target content check; it does **not** replace `checkEffect()`. Record intent before transport, then record the observed outcome. The caller owns effect-key construction, persistence, and atomic coordination between workers.

## What isn't included

No Chrome driver, provider client, credentials, deployment, or reliable external-effect observer comes with this library. The returned caps are limits for the caller to enforce, not counters. A provenance marker is supplied data, not proof of authorship. Redaction covers recognized payload keys and URL fields; arbitrary text and custom metadata need caller-side handling.

The library can refuse a risky retry. It cannot stop you from wiring it in *after* the real tool call, where it would be a beautifully tested decoration. [Security](SECURITY.md) · [provenance](PROVENANCE.md).
