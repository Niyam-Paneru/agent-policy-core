# Agent Policy Core

“Send it once” is a simple instruction until the network says “maybe.”

This JavaScript library checks whether a tool has permission for a requested action and whether it already tried that write. A local walkthrough lets you see a refusal before anything is sent.

**[Try the decisions](RUN.md#try-the-decision-walkthrough)** · [Read the decision table](docs/decision-table.md)

Try the same write twice. If the first attempt has an unknown outcome, the journal flags the uncertainty. If the first one was confirmed, it flags a duplicate. Your application decides how to recover and where to persist the journal.

[Durable effect reservations: crash recovery and cross-worker duplicate prevention](docs/durable-effects.md) · Optional Node 22.16+ SQLite adapter.

[Guarded dispatch: combine policy, exact approval, persistent quotas and effect verification](docs/guarded-dispatch.md).
