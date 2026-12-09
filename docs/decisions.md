# Decisions

## Default deny

Unknown platforms, actions, and unlisted modes are denied. Browser permission requires an exact reviewed origin; generic forms can retain only preparation/manual modes without one. “The model probably knows what I meant” is not a permission source.

## Permission decays

Reviewed evidence has an age. When it gets stale, autonomy narrows instead of silently continuing forever.

## Ambiguous is a first-class outcome

If the system knows it intended an effect but cannot prove whether it landed, a replay is blocked.

## Human provenance matters

Some actions require a human-authored provenance marker. The gate checks that supplied marker; an integrating application must establish whether it is truthful.

## Redact before persistence

Secrets should be removed before they reach the journal. A log-cleanup job after the fact is an apology, not a control.

> If a policy layer can surprise you, it is trying too hard.
