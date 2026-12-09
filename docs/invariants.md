# Invariants

These are the rules the implementation is not allowed to “optimize away.”

1. **Unknown capability → deny.** A new tool, origin, or action does not inherit permission from something similar.
2. **Stale evidence never widens authority.** Expired review can narrow a grant or deny it; it cannot create new autonomy.
3. **Ambiguous effect → no automatic replay.** Once intent exists without confirmed outcome, the next step is verification.
4. **Required provenance markers are checked.** A missing or conflicting marker is denied. Authenticating authorship remains the caller's responsibility.
5. **Known sensitive fields are redacted before persistence.** Pattern matching is not a guarantee that arbitrary text contains no secret.
6. **Policy runs before transport.** A tool call is not created first and justified later.

The public tests cover the decision boundary. Provider/browser integrations belong outside this core.
