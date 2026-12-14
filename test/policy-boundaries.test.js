import test from "node:test";
import assert from "node:assert/strict";
import { createPolicyEngine, createPolicyHook, evidenceIsStale } from "../src/policy.js";
import { getPlatformPolicy, POLICY_REGISTRY } from "../src/registry.js";
import { Journal } from "../src/journal.js";
import { Dedupe } from "../src/dedupe.js";

const DAY = 86_400_000;
const NOW = new Date("2026-09-29T00:00:00Z");
const task = (over = {}) => ({
  platform: "generic_form", action: "submit", execution_mode: "supervised_browser",
  target: { origin: "https://forms.example.gov", url: "https://forms.example.gov/x" }, ...over,
});

for (const [label, now] of [
  ["invalid Date", () => new Date(NaN)],
  ["missing clock value", () => undefined],
  ["null clock", () => null],
  ["numeric clock", () => NOW.getTime()],
  ["non-Date object", () => ({ getTime: () => NOW.getTime() })],
  ["throwing clock", () => { throw new Error("clock unavailable"); }],
]) {
  test(`unknown review time fails closed: ${label}`, () => {
    const engine = createPolicyEngine({ now });
    const denied = engine(task());
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "policy_evidence_stale");
    const fallback = engine(task({ execution_mode: "attended_prepare" }));
    assert.equal(fallback.allowed, true);
    assert.equal(fallback.policyEvidenceStale, true);
  });
}

for (const age of [NaN, Infinity, -Infinity, -1, "90", null, 1e308]) {
  test(`malformed freshness limit is stale: ${String(age)}`, () => {
    assert.equal(evidenceIsStale({ reviewed_at: "2026-09-10" }, NOW, age), true);
    assert.equal(createPolicyEngine({ now: () => NOW, evidenceMaxAgeDays: age })(task()).allowed, false);
  });
}

for (const day of ["2026-02-29", "2026-02-30", "2026-04-31", "2026-09-00", "2026-13-01", "2026-9-10", 20260910]) {
  test(`invalid review calendar date is stale: ${day}`, () => {
    assert.equal(evidenceIsStale({ reviewed_at: day }, NOW, 365), true);
  });
}

test("valid leap day and exact freshness boundary retain the documented grant", () => {
  const evidence = { reviewed_at: "2024-02-29" };
  const day = new Date("2024-02-29T00:00:00Z");
  assert.equal(evidenceIsStale(evidence, day, 0), false);
  assert.equal(evidenceIsStale(evidence, new Date(day.getTime() - 1), 0), true);
  assert.equal(evidenceIsStale(evidence, new Date(day.getTime() + 90 * DAY), 90), false);
  assert.equal(evidenceIsStale(evidence, new Date(day.getTime() + 90 * DAY + 1), 90), true);
});

for (const platform of ["constructor", "__proto__", "toString", ["generic_form"], null]) {
  test(`non-platform does not inherit a grant: ${String(platform)}`, () => {
    assert.equal(getPlatformPolicy(platform), null);
    assert.deepEqual(createPolicyEngine({ now: () => NOW })(task({ platform })), {
      allowed: false, reason: "unsupported_platform", effectiveMode: "manual_only",
    });
  });
}

test("a grant inherited through the registry prototype does not authorize a task", () => {
  const registry = { ...POLICY_REGISTRY, platforms: Object.create(POLICY_REGISTRY.platforms) };
  const decision = createPolicyEngine({ registry, now: () => NOW })(task());
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "unsupported_platform");
});

for (const cap of ["0", null, NaN, Infinity, false, {}]) {
  test(`explicit malformed write cap narrows to zero: ${String(cap)}`, () => {
    const engine = createPolicyEngine({ now: () => NOW });
    const decision = engine(task({ write_caps: { requested_site_daily_max: cap, requested_global_daily_max: cap } }));
    assert.equal(decision.siteMax, 0);
    assert.equal(decision.globalMax, 0);
  });
}

test("valid cap requests preserve omitted defaults, zero and clamping", () => {
  const engine = createPolicyEngine({ now: () => NOW });
  const baseline = engine(task());
  assert.equal(baseline.siteMax, baseline.localSiteMax);
  assert.equal(baseline.globalMax, baseline.localGlobalMax);
  const narrow = engine(task({ write_caps: { requested_site_daily_max: 2.9, requested_global_daily_max: 0 } }));
  assert.equal(narrow.siteMax, 2);
  assert.equal(narrow.globalMax, 0);
});

const cross = { contentKey: "message-1", targetFingerprint: "tenant-b", windowMs: DAY, now: NOW.getTime() };
function journalWith(timestamp = NOW.toISOString()) {
  const journal = new Journal();
  journal.append({ timestamp, phase: "effect_confirmed", effect_key: "e1", cross_target_content_key: "message-1", target_fingerprint: "tenant-a" });
  return journal;
}

for (const now of [NaN, Infinity, -Infinity, "2026-09-29", null]) {
  test(`invalid duplicate-check clock cannot permit replay: ${String(now)}`, () => {
    assert.equal(new Dedupe(journalWith()).checkCrossTarget({ ...cross, now }).blocked, true);
  });
}
for (const windowMs of [NaN, Infinity, -1, "86400000", null]) {
  test(`invalid duplicate-check window cannot permit replay: ${String(windowMs)}`, () => {
    assert.equal(new Dedupe(journalWith()).checkCrossTarget({ ...cross, windowMs }).blocked, true);
  });
}

test("matching historical effect with invalid timestamp requires reconciliation", () => {
  const dedupe = new Dedupe(journalWith("not a timestamp"));
  assert.equal(dedupe.checkCrossTarget(cross).blocked, true);
  assert.equal(dedupe.checkCrossTarget({ ...cross, contentKey: "another" }).blocked, false);
  assert.equal(dedupe.checkCrossTarget({ ...cross, windowMs: 0 }).blocked, false);
});

test("policy hook denies if its clock throws or returns no sample", () => {
  const engine = createPolicyEngine({ now: () => NOW });
  const input = task({ idempotency: { cross_target_content_key: cross.contentKey }, target_fingerprint: cross.targetFingerprint });
  for (const now of [() => undefined, () => { throw Error("clock unavailable"); }]) {
    const hook = createPolicyHook({ dedupe: new Dedupe(journalWith()), policyEngine: engine, now });
    const result = hook(input);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "invalid_dedupe_timing");
  }
});
