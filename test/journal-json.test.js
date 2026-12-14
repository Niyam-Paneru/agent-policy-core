import test from "node:test";
import assert from "node:assert/strict";
import { Journal } from "../src/journal.js";
import { Dedupe } from "../src/dedupe.js";

const clock = { now: () => new Date("2026-12-14T00:00:00Z") };
const effect = { effect_key: "e1", phase: "effect_confirmed" };
const extra = [1, 2]; extra.note = "not serialized";
const sparse = Array(2); sparse[1] = 1;
const cyclic = {}; cyclic.self = cyclic;
const hidden = Object.defineProperty({}, "evidence", { value: 1 });
const symbolic = { [Symbol("evidence")]: 1 };
for (const [label, value] of [
  ["NaN", NaN], ["Infinity", Infinity], ["negative zero", -0],
  ["Map", new Map([["x", 1]])], ["Set", new Set([1])],
  ["Date", new Date()], ["BigInt", 1n], ["nested undefined", { x: undefined }],
  ["sparse array", sparse], ["array metadata", extra], ["cyclic", cyclic],
  ["hidden property", hidden], ["symbol key", symbolic],
]) {
  test(`rejects ${label} before appending evidence`, () => {
    const journal = new Journal(clock);
    assert.throws(() => journal.append({ ...effect, metadata: value }), TypeError);
    assert.equal(journal.records.length, 0);
  });
}

test("accessors are rejected without executing them", () => {
  let reads = 0;
  const entry = { ...effect, get payload() { reads++; return { safe: true }; } };
  const journal = new Journal(clock);
  assert.throws(() => journal.append(entry), TypeError);
  assert.equal(reads, 0);
  assert.equal(journal.records.length, 0);
});

for (const key of [undefined, null, "", "  ", 42, {}]) {
  test(`invalid effect identity cannot be persisted or treated as a new operation: ${String(key)}`, () => {
    const journal = new Journal(clock);
    assert.throws(() => journal.append({ ...effect, effect_key: key }), TypeError);
    assert.equal(journal.records.length, 0);
    assert.deepEqual(new Dedupe(journal).checkEffect(key), { blocked: true, reason: "invalid_effect_key" });
  });
}

test("JSONL imports reject non-records and keyless effects", () => {
  for (const data of ["null", "[]", "42", '{"phase":"effect_confirmed"}', '{"effect_key":"e1","phase":"effect_confirmed","metadata":1e999}']) {
    assert.throws(() => Journal.fromJSONL(data, clock), TypeError);
  }
});

test("valid nested evidence remains detached, redacted and round-trip stable", () => {
  const journal = new Journal(clock);
  const entry = JSON.parse('{"effect_key":"e1","phase":"effect_confirmed","payload":{"__proto__":{"a":1},"token":"fake","data":[1,null,true,""]},"metadata":{"ratio":1.25}}');
  const record = journal.append(entry);
  entry.metadata.ratio = 99;
  assert.equal(record.metadata.ratio, 1.25);
  assert.equal(record.payload.token, "[REDACTED]");
  assert.equal(Object.hasOwn(record.payload, "__proto__"), true);
  assert.deepEqual(Journal.fromJSONL(journal.toJSONL(), clock).records, journal.records);
  assert.equal(new Dedupe(journal).checkEffect("e1").blocked, true);
});
