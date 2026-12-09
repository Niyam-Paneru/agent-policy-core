import test from "node:test";
import assert from "node:assert/strict";

import { Journal, redactUrl, redactValue } from "../src/journal.js";
import { Dedupe } from "../src/dedupe.js";
import { createPolicyHook, createPolicyEngine } from "../src/policy.js";

const at = (iso) => ({ now: () => new Date(iso) });

test("credentials are redacted on write, never on read", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  journal.append({
    effect_key: "e1",
    phase: "effect_intent",
    payload: {
      note: "hello",
      authorization: "Bearer fake-redact-me",
      nested: { api_key: "xyz", password: "hunter2", keep: "visible" },
    },
  });

  const [record] = journal.records;
  assert.equal(record.payload.note, "hello");
  assert.equal(record.payload.authorization, "[REDACTED]");
  assert.equal(record.payload.nested.api_key, "[REDACTED]");
  assert.equal(record.payload.nested.password, "[REDACTED]");
  assert.equal(record.payload.nested.keep, "visible");
});

test("sensitive query parameters are stripped from logged URLs", () => {
  assert.equal(
    redactUrl("https://x.example/cb?token=abc123&page=2"),
    "https://x.example/cb?token=%5BREDACTED%5D&page=2",
  );
  assert.equal(redactUrl("not a url"), "[INVALID_URL]");
});

test("the ledger is append-only and round-trips through JSONL", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  journal.append({ effect_key: "e1", phase: "effect_intent" });
  journal.append({ effect_key: "e1", phase: "effect_confirmed" });

  const restored = Journal.fromJSONL(journal.toJSONL(), at("2026-09-29T10:00:00Z"));
  assert.equal(restored.records.length, 2);
  assert.equal(restored.records[0].phase, "effect_intent");
  assert.equal(restored.getEffectLatest("e1").phase, "effect_confirmed");
});

test("reading records cannot remove a confirmed effect or permit a retry", () => {
  const journal = new Journal();
  journal.append({ effect_key: "e1", phase: "effect_confirmed" });

  assert.throws(() => journal.records.pop(), TypeError);
  assert.equal(new Dedupe(journal).checkEffect("e1").reason, "duplicate_effect");
});

test("nested evidence is detached from callers and cannot be edited through reads", () => {
  const journal = new Journal();
  const entry = {
    effect_key: "e1",
    phase: "effect_confirmed",
    payload: { evidence: [{ result: "saved" }] },
    metadata: { receipt: "receipt-1" },
  };
  const record = journal.append(entry);
  entry.metadata.receipt = "changed";
  entry.payload.evidence[0].result = "changed";

  assert.equal(record.metadata.receipt, "receipt-1");
  assert.equal(record.payload.evidence[0].result, "saved");
  assert.throws(() => { record.payload.evidence[0].result = "edited"; }, TypeError);
  assert.throws(() => { journal.getEffectLatest("e1").metadata.receipt = "edited"; }, TypeError);
});

test("restored records keep the same immutability and redaction boundary", () => {
  const original = JSON.stringify({
    timestamp: "2026-09-29T10:00:00.000Z",
    effect_key: "e1",
    phase: "effect_confirmed",
    payload: { token: "fake-secret", evidence: { result: "saved" } },
  });
  const journal = Journal.fromJSONL(original);
  const record = journal.getEffectLatest("e1");

  assert.equal(record.timestamp, "2026-09-29T10:00:00.000Z");
  assert.equal(record.payload.token, "[REDACTED]");
  assert.throws(() => { record.phase = "ignored"; }, TypeError);
  assert.throws(() => { record.payload.evidence.result = "edited"; }, TypeError);
  assert.equal(new Dedupe(journal).checkEffect("e1").reason, "duplicate_effect");
});

for (const source of ["append", "JSONL import"]) {
  test(`${source} preserves and freezes own prototype-named JSON evidence`, () => {
    const json = '{"effect_key":"e1","phase":"effect_confirmed","payload":{"__proto__":{"evidence":{"result":"saved","token":"fake-secret"}}}}';
    const entry = JSON.parse(json);
    const journal = source === "append" ? new Journal() : Journal.fromJSONL(json);
    if (source === "append") journal.append(entry);
    const record = journal.getEffectLatest("e1");

    assert.equal(Object.getPrototypeOf(record.payload), Object.prototype);
    assert.equal(Object.hasOwn(record.payload, "__proto__"), true);
    assert.equal(record.payload.evidence, undefined);
    assert.equal(record.payload.__proto__.evidence.token, "[REDACTED]");
    entry.payload.__proto__.evidence.result = "changed by caller";
    assert.equal(record.payload.__proto__.evidence.result, "saved");
    assert.throws(() => { record.payload.__proto__.evidence.result = "edited"; }, TypeError);

    const serialized = JSON.parse(journal.toJSONL());
    assert.equal(Object.hasOwn(serialized.payload, "__proto__"), true);
    assert.equal(serialized.payload.__proto__.evidence.result, "saved");
    const restored = Journal.fromJSONL(journal.toJSONL()).getEffectLatest("e1");
    assert.deepEqual(restored, record);
    assert.equal(Object.getPrototypeOf(restored.payload), Object.prototype);
    assert.throws(() => { restored.payload.__proto__.evidence.result = "edited"; }, TypeError);
  });
}

test("a confirmed effect blocks a retry", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  const dedupe = new Dedupe(journal);

  journal.append({ effect_key: "e1", phase: "effect_confirmed" });
  const result = dedupe.checkEffect("e1");

  assert.equal(result.blocked, true);
  assert.equal(result.reason, "duplicate_effect");
});

test("an announced intent blocks before the outcome is known", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  const dedupe = new Dedupe(journal);

  journal.append({ effect_key: "e1", phase: "effect_intent" });
  const result = dedupe.checkEffect("e1");

  assert.equal(result.blocked, true);
  assert.equal(result.reason, "duplicate_intent");
});

test("an ambiguous effect blocks, because uncertainty is not permission to retry", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  const dedupe = new Dedupe(journal);

  journal.append({ effect_key: "e1", phase: "effect_ambiguous" });
  const result = dedupe.checkEffect("e1");

  assert.equal(result.blocked, true);
  assert.equal(result.reason, "ambiguous_side_effect");
});

test("an unknown effect key is allowed through", () => {
  const journal = new Journal();
  assert.equal(new Dedupe(journal).checkEffect("never-seen").blocked, false);
});

test("the same content cannot be posted to a different target inside the window", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  const dedupe = new Dedupe(journal);

  journal.append({
    effect_key: "e1",
    phase: "effect_confirmed",
    cross_target_content_key: "post-42",
    target_fingerprint: "site-a",
  });

  const cross = dedupe.checkCrossTarget({
    contentKey: "post-42",
    targetFingerprint: "site-b",
    windowMs: 7 * 24 * 60 * 60 * 1000,
    now: Date.parse("2026-09-29T11:00:00Z"),
  });
  assert.equal(cross.blocked, true);
  assert.equal(cross.reason, "duplicate_content_cross_target");

  const sameTarget = dedupe.checkCrossTarget({
    contentKey: "post-42",
    targetFingerprint: "site-a",
    windowMs: 7 * 24 * 60 * 60 * 1000,
    now: Date.parse("2026-09-29T11:00:00Z"),
  });
  assert.equal(sameTarget.blocked, false, "same target is handled by checkEffect");

  const afterWindow = dedupe.checkCrossTarget({
    contentKey: "post-42",
    targetFingerprint: "site-b",
    windowMs: 1000,
    now: Date.parse("2026-09-29T11:00:01Z"),
  });
  assert.equal(afterWindow.blocked, false);
});

test("a terminal task status blocks resubmission", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  const dedupe = new Dedupe(journal);

  journal.append({ task_id: "t1", task_status: "needs_review" });
  assert.equal(dedupe.checkTask("t1").blocked, true);

  const fresh = new Journal();
  assert.equal(new Dedupe(fresh).checkTask("t2").blocked, false);
});

test("the policy hook checks idempotency only after policy allows the task", () => {
  const journal = new Journal(at("2026-09-29T10:00:00Z"));
  const dedupe = new Dedupe(journal);

  const engine = createPolicyEngine({ now: () => new Date("2026-09-29T12:00:00Z") });
  const hook = createPolicyHook({
    dedupe,
    policyEngine: engine,
    now: () => Date.parse("2026-09-29T12:00:00Z"),
  });

  journal.append({
    effect_key: "e1",
    phase: "effect_confirmed",
    cross_target_content_key: "post-42",
    target_fingerprint: "site-a",
  });

  // Refused by policy: the ledger must not record this as an effect.
  const refused = hook({
    platform: "community_forum",
    action: "vote",
    execution_mode: "attended_prepare",
    target: { url: "https://forum.example.org/x", origin: "https://forum.example.org" },
  });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, "unsupported_action");
  assert.equal(journal.records.length, 1, "no record written for a policy refusal");

  // Allowed by policy, blocked by idempotency.
  const blocked = hook({
    platform: "community_forum",
    action: "reply",
    execution_mode: "attended_prepare",
    target: { url: "https://forum.example.org/x", origin: "https://forum.example.org" },
    idempotency: { cross_target_content_key: "post-42" },
    target_fingerprint: "forum.example.org",
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "duplicate_content_cross_target");
});
