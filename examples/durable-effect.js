/** Local-only example: a successful synthetic write whose reply was lost. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPolicyEngine } from "../src/policy.js";
import { EffectStore } from "../src/effect-store.js";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const dir = mkdtempSync(join(tmpdir(), "durable-effect-demo-"));
const db = join(dir, "effects.db"), world = join(dir, "synthetic-bookings.txt");
let store;
try {
  // The original policy example uses fixed review dates. No network is opened.
  const policy = createPolicyEngine({ now: () => new Date("2026-09-29T12:00:00Z") });
  const decision = policy({ platform: "local_fixture", action: "submit", execution_mode: "supervised_browser",
    target: { url: "http://127.0.0.1:8787/", origin: "http://127.0.0.1:8787" } });
  assert.equal(decision.allowed, true);
  const bytes = Buffer.from("synthetic-booking-1\n");
  const input = { scope: "synthetic-account", effectKey: "booking-1", payloadDigest: sha256(bytes) };
  store = EffectStore.create(db);
  const initial = store.reserve(input);
  assert.equal(initial.allowed, true);
  console.log("Policy allowed; durable intent committed.");
  appendFileSync(world, bytes);
  console.log("Synthetic booking written; reply lost before settlement.");
  store.close();
  store = undefined;

  store = EffectStore.open(db);
  const retry = store.reserve(input);
  assert.equal(retry.allowed, false);
  console.log(`Restarted worker: ${retry.reason}`);
  // Read actual synthetic state, not the success message. A real integration
  // would need a provider-specific, attributable receipt or read-back.
  const persisted = readFileSync(world);
  assert.deepEqual(persisted, bytes);
  const pending = store.inspect(input);
  store.settle({ ...pending, phase: "effect_confirmed", receiptDigest: sha256(persisted) });
  assert.equal(store.reserve(input).reason, "duplicate_effect");
  console.log("Reconciled from persisted bytes: one booking; further retry blocked.");
} finally {
  store?.close();
  rmSync(dir, { recursive: true, force: true });
}
