/**
 * Idempotency.
 *
 * The interesting decision is in `checkEffect`. A system that only blocks on
 * `effect_confirmed` will happily retry a request whose outcome it never
 * learned -- and retrying an unconfirmed external write is how you post the same
 * thing twice.
 *
 * So three phases are hard blocks:
 *
 *   effect_intent    - we said we were going to do this
 *   effect_confirmed - we know it succeeded
 *   effect_ambiguous - we do not know whether it succeeded
 *
 * `effect_ambiguous` is the one that matters. Uncertainty is treated as a
 * positive reason to stop, not as permission to try again.
 */

// Stronger evidence cannot be undone by a later, weaker observation.
const EFFECT_BLOCKS = new Map([
  ["effect_intent", { strength: 1, reason: "duplicate_intent" }],
  ["effect_ambiguous", { strength: 2, reason: "ambiguous_side_effect" }],
  ["effect_confirmed", { strength: 3, reason: "duplicate_effect" }],
]);

const TERMINAL_TASK_STATUSES = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_review",
]);

export class Dedupe {
  constructor(journal) {
    this.journal = journal;
  }

  checkEffect(effectKey) {
    if (typeof effectKey !== "string" || !effectKey) {
      return { blocked: true, reason: "invalid_effect_key" };
    }
    const records = this.journal.records;
    let evidence = null;
    let strength = -1;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (record.effect_key !== effectKey) continue;
      const block = EFFECT_BLOCKS.get(record.phase);
      const rank = block?.strength ?? 0;
      if (rank <= strength) continue;
      evidence = record;
      strength = rank;
      if (strength === 3) break;
    }
    if (!evidence) return { blocked: false };
    return {
      blocked: true,
      reason: EFFECT_BLOCKS.get(evidence.phase)?.reason ?? "unknown_effect_state",
      phase: evidence.phase,
      record: evidence,
    };
  }

  checkTask(taskId) {
    const records = this.journal.records;
    let latest = null;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (record.task_id !== taskId || !record.task_status) continue;
      latest ??= record;
      if (TERMINAL_TASK_STATUSES.has(record.task_status)) {
        return { blocked: true, reason: "duplicate_effect", record };
      }
    }
    return latest ? { blocked: false, record: latest } : { blocked: false };
  }

  /**
   * Blocks the same content being posted to a *different* target inside the
   * dedupe window. Re-posting one thing across several communities is still one
   * piece of work, not several, and it is a strong signal of automation.
   *
   * Note the explicit `target_fingerprint === target` exclusion: sending the
   * same content twice to the same target is caught by `checkEffect`, not here.
   */
  checkCrossTarget({ contentKey, targetFingerprint, windowMs, now = Date.now() }) {
    if (!windowMs || windowMs <= 0) return { blocked: false };

    const cutoff = now - windowMs;
    const records = this.journal.records;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (record.phase !== "effect_confirmed" && record.phase !== "effect_ambiguous") {
        continue;
      }
      if (record.cross_target_content_key !== contentKey) continue;
      if (record.target_fingerprint === targetFingerprint) continue;
      const time = Date.parse(record.timestamp);
      if (Number.isFinite(time) && time >= cutoff) {
        return {
          blocked: true,
          reason: "duplicate_content_cross_target",
          record,
        };
      }
    }
    return { blocked: false };
  }
}
