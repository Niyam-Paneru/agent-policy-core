# Security model

This library is a decision boundary, not a sandbox.

Its guarantees hold only when the caller:

- invokes the policy gate before the external capability;
- maps the real target and requested capability honestly;
- treats denial and narrowed modes as binding;
- records effect intent before an external write;
- preserves ambiguous outcomes instead of blindly retrying;
- persists the append-only journal in an appropriate store.

Journal entries are expected to contain JSON-compatible data. Known sensitive keys in `payload` and recognized credential fields in `url` are redacted when records are written or imported. This does not detect secrets in arbitrary text or custom metadata.

In-memory records are copied and deeply frozen; this is not a tamper-evident storage system or an atomic reservation across workers. The library also does not provide network isolation, credential storage, browser isolation, provider authentication, usage counters, or proof that a supplied authorship marker is truthful. Those remain responsibilities of the system that embeds it.

The optional [SQLite reservation store](docs/durable-effects.md) provides atomic reservation of a scoped key within one trusted local database. It is not a sandbox or proof of an external effect. The caller must enforce the policy, preserve the actual database and stable keys, and verify external receipts. Do not automatically reinitialize a missing store or bypass it after an error.
