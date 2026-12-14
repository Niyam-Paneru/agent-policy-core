# Invariants

These are the rules the implementation is not allowed to “optimize away.”

1. **Unknown capability → deny.** A new tool, origin, or action does not inherit permission from something similar.
2. **Stale evidence never widens authority.** Expired review can narrow a grant or deny it; it cannot create new autonomy.
3. **Ambiguous effect → no automatic replay.** Once intent exists without confirmed outcome, the next step is verification.
4. **Required provenance markers are checked.** A missing or conflicting marker is denied. Authenticating authorship remains the caller's responsibility.
5. **Known sensitive fields are redacted before persistence.** Pattern matching is not a guarantee that arbitrary text contains no secret.
6. **Policy runs before transport.** A tool call is not created first and justified later.

The public tests cover the decision boundary. Provider/browser integrations belong outside this core.


## Journal decisions cannot regress

The original in-memory deduper inspected only the most recent record for
an effect or task. A diagnostic appended after effect_confirmed incorrectly
made that effect eligible again; a delayed queued status reopened a done
task. These counterexamples were reproduced on the exact previous blobs.

Effect decisions now retain the strongest historical evidence for the same
nonempty string key: confirmed, then ambiguous, then intent. An existing
key with no recognized phase is blocked as unknown_effect_state; an invalid
key is blocked as invalid_effect_key. Only a genuinely unseen valid key is
eligible. Terminal task statuses remain blocking even if later progress
records arrive. The raw latest-record journal APIs remain unchanged for
inspection. No reset or rearming protocol is introduced.

Node 22.16.0 on Linux: four of the first five regression tests failed on the
old implementation. After the fix, all 42 selected tests passed: 15 original
dedupe tests, six new tests and 21 durable reservation/guarded dispatch tests.
The bounded oracle enumerates all 780 nonempty phase histories of length
one through four over five possible record phases; each is checked in memory
and after JSONL round-trip (1,560 decisions). Unrelated keys are included.
The separate original policy-only suite was not rerun; its source was unchanged.
The in-memory journal is still not a cross-process reservation or a trusted
persistence boundary. External integration, Windows and independent review
remain unverified.
