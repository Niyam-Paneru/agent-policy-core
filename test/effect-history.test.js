import test from "node:test";
import assert from "node:assert/strict";
import { Journal } from "../src/journal.js";
import { Dedupe } from "../src/dedupe.js";

for (const [phase, reason] of [
  ["effect_intent", "duplicate_intent"],
  ["effect_ambiguous", "ambiguous_side_effect"],
  ["effect_confirmed", "duplicate_effect"],
]) {
  test(`${phase} cannot be erased by a later note, including after import`, () => {
    const journal = new Journal();
    journal.append({ effect_key: "booking-1", phase });
    journal.append({ effect_key: "other", phase: "effect_confirmed" });
    journal.append({ effect_key: "booking-1", phase: "review_note" });
    for (const ledger of [journal, Journal.fromJSONL(journal.toJSONL())]) {
      const decision = new Dedupe(ledger).checkEffect("booking-1");
      assert.equal(decision.blocked, true);
      assert.equal(decision.reason, reason);
      assert.equal(decision.record.phase, phase);
      assert.equal(new Dedupe(ledger).checkEffect("unseen").blocked, false);
    }
  });
}

test("a note alone is not evidence of an effect", () => {
  const journal = new Journal();
  journal.append({ effect_key: "booking-1", phase: "review_note" });
  assert.equal(new Dedupe(journal).checkEffect("booking-1").blocked, false);
});

test("the latest recognized effect phase still describes the decision", () => {
  const journal = new Journal();
  for (const phase of ["effect_intent", "effect_ambiguous", "effect_confirmed", "review_note"]) {
    journal.append({ effect_key: "booking-1", phase });
  }
  assert.equal(new Dedupe(journal).checkEffect("booking-1").reason, "duplicate_effect");
});
