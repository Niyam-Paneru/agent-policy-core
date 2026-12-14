import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The existing library still runs on Node 20; only the optional adapter needs
// node:sqlite. Do not swallow errors in the adapter itself on supported Node.
let DatabaseSync, EffectStore;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch (error) {
  if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
}
if (DatabaseSync) ({ EffectStore } = await import("../src/effect-store.js"));
const options = { skip: !EffectStore && "optional node:sqlite unavailable" };
const input = { scope: "tenant-a", effectKey: "booking-1", payloadDigest: "a".repeat(64) };
const receiptDigest = "b".repeat(64);

const cleanups = new WeakMap();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "effect-store-"));
  const path = join(dir, "effects.db");
  const stack = [];
  cleanups.set(t, stack);
  t.after(async () => {
    try {
      for (const cleanup of stack.reverse()) await cleanup();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return { dir, path };
}
function using(t, store) {
  cleanups.get(t).push(() => store.close());
  return store;
}

const workerCode = `
import { EffectStore } from ${JSON.stringify(new URL("../src/effect-store.js", import.meta.url).href)};
import { appendFileSync } from 'node:fs';
const [path, mode, syntheticFile] = process.argv.slice(1);
const store = EffectStore.open(path);
const input = ${JSON.stringify(input)};
if (mode === 'race') {
  console.log('ready');
  await new Promise(resolve => process.stdin.once('data', resolve));
  process.stdin.pause();
}
const decision = store.reserve(input);
if (mode === 'crash') {
  if (!decision.allowed) process.exit(74);
  appendFileSync(syntheticFile, 'synthetic-booking\\n');
  process.exit(73); // committed effect, worker dies before recording a receipt
}
console.log(JSON.stringify(decision));
store.close();
`;

function worker(t, path) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, path, "race"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  // Attach listeners before either worker is released. The close event includes
  // all captured stdout and stderr, including a final short JSON write.
  const closed = once(child, "close");
  cleanups.get(t).push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("worker did not become ready")), 5000);
    child.stdout.on("data", () => {
      if (out.includes("ready\n")) { clearTimeout(timeout); resolve(); }
    });
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("close", code => { clearTimeout(timeout); if (!out.includes("ready\n")) reject(new Error(`worker closed ${code}: ${err}`)); });
  });
  return {
    ready,
    release() { child.stdin.end("go\n"); },
    async result() {
      const [code] = await closed;
      assert.equal(code, 0, err);
      return JSON.parse(out.trim().split("\n").at(-1));
    },
  };
}

test("a reservation survives restart and is scoped to the account", options, t => {
  const { path } = fixture(t);
  const store = EffectStore.create(path);
  const first = store.reserve(input);
  assert.equal(first.allowed, true);
  assert.equal(first.reservation.phase, "effect_intent");
  store.close();
  const restarted = using(t, EffectStore.open(path));
  assert.deepEqual(restarted.inspect(input), first.reservation);
  assert.deepEqual(restarted.reserve(input), { allowed: false, reason: "duplicate_intent", phase: "effect_intent" });
  assert.equal(restarted.reserve({ ...input, scope: "tenant-b" }).allowed, true);
  assert.equal(restarted.reserve({ ...input, payloadDigest: receiptDigest }).reason, "effect_key_conflict");
});

test("uncertainty remains blocked, confirmed evidence cannot be downgraded", options, t => {
  const { path } = fixture(t);
  const store = using(t, EffectStore.create(path));
  const { reservation } = store.reserve(input);
  const ambiguous = { ...reservation, phase: "effect_ambiguous" };
  assert.equal(store.settle(ambiguous).changed, true);
  assert.equal(store.settle(ambiguous).changed, false);
  assert.equal(store.reserve(input).reason, "ambiguous_side_effect");
  const confirmed = { ...reservation, phase: "effect_confirmed", receiptDigest };
  assert.equal(store.settle(confirmed).changed, true);
  assert.equal(store.settle(confirmed).changed, false);
  assert.equal(store.settle(ambiguous).reservation.phase, "effect_confirmed");
  assert.throws(() => store.settle({ ...confirmed, receiptDigest: "c".repeat(64) }), /receipt_conflict/);
  assert.equal(store.reserve(input).reason, "duplicate_effect");
  const raw = using(t, new DatabaseSync(path));
  const row = raw.prepare("SELECT phase, receipt_digest, count(*) AS n FROM effects").get();
  assert.equal(row.phase, "effect_confirmed");
  assert.equal(row.receipt_digest, receiptDigest);
  assert.equal(row.n, 1);
});

test("settlement requires the matching reservation, payload and receipt", options, t => {
  const { path } = fixture(t);
  const store = using(t, EffectStore.create(path));
  const { reservation } = store.reserve(input);
  const valid = { ...reservation, phase: "effect_confirmed", receiptDigest };
  for (const change of [{ scope: "other" }, { effectKey: "other" }, { payloadDigest: "c".repeat(64) }, { reservationId: "wrong" }]) {
    assert.throws(() => store.settle({ ...valid, ...change }), /reservation_mismatch/);
  }
  assert.throws(() => store.settle({ ...valid, receiptDigest: null }), /invalid_receipt_digest/);
  assert.throws(() => store.settle({ ...valid, phase: "effect_intent" }), /invalid_settlement/);
  assert.deepEqual(store.inspect(input), reservation);
});

test("two independent workers can win only one reservation", { ...options, timeout: 15000 }, async t => {
  const { path } = fixture(t);
  EffectStore.create(path).close();
  const a = worker(t, path), b = worker(t, path);
  await Promise.all([a.ready, b.ready]);
  a.release(); b.release();
  const results = await Promise.all([a.result(), b.result()]);
  assert.equal(results.filter(r => r.allowed).length, 1);
  assert.equal(results.find(r => !r.allowed).reason, "duplicate_intent");
  const db = using(t, new DatabaseSync(path));
  assert.equal(db.prepare("SELECT count(*) AS n FROM effects").get().n, 1);
});

test("a real worker exit after a synthetic effect does not authorize a retry", options, t => {
  const { path, dir } = fixture(t);
  const file = join(dir, "synthetic-bookings.txt");
  EffectStore.create(path).close();
  const dead = spawnSync(process.execPath, ["--input-type=module", "-e", workerCode, path, "crash", file], { encoding: "utf8", timeout: 10000 });
  assert.equal(dead.status, 73, dead.stderr);
  const recovered = using(t, EffectStore.open(path));
  const retry = recovered.reserve(input);
  assert.equal(retry.allowed, false);
  assert.equal(retry.reason, "duplicate_intent");
  assert.equal(readFileSync(file, "utf8"), "synthetic-booking\n");
  assert.equal(recovered.inspect(input).receiptDigest, null);
});

test("database lock failure returns no permission and creates no reservation", options, t => {
  const { path } = fixture(t);
  const store = using(t, EffectStore.create(path, { busyTimeoutMs: 0 }));
  const lock = using(t, new DatabaseSync(path));
  lock.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => store.reserve(input), /locked|busy/i);
  } finally { lock.exec("ROLLBACK"); }
  assert.equal(store.inspect(input), null);
  assert.equal(store.reserve(input).allowed, true);
});

test("missing, invalid and existing databases never silently reset", options, t => {
  const { path, dir } = fixture(t);
  assert.throws(() => EffectStore.open(path), /ENOENT/);
  assert.equal(existsSync(path), false);
  const store = EffectStore.create(path);
  store.reserve(input);
  store.close();
  assert.throws(() => EffectStore.create(path), /EEXIST/);
  const restored = using(t, EffectStore.open(path));
  assert.equal(restored.reserve(input).allowed, false);
  const wrong = join(dir, "wrong.db");
  writeFileSync(wrong, "not a database");
  assert.throws(() => EffectStore.open(wrong));
  const unrelated = join(dir, "unrelated.db");
  new DatabaseSync(unrelated).close();
  assert.throws(() => EffectStore.open(unrelated), /unsupported_effect_store/);
});

test("malformed identifiers and digests do not create rows", options, t => {
  const { path } = fixture(t);
  const store = using(t, EffectStore.create(path));
  for (const change of [{ scope: "" }, { effectKey: "../unsafe" }, { payloadDigest: "bad" }, { payloadDigest: 42 }]) {
    assert.throws(() => store.reserve({ ...input, ...change }), /invalid_/);
  }
  const raw = using(t, new DatabaseSync(path));
  assert.equal(raw.prepare("SELECT count(*) AS n FROM effects").get().n, 0);
});

test("a malformed persisted receipt fails closed", options, t => {
  const { path } = fixture(t);
  const store = using(t, EffectStore.create(path));
  const { reservation } = store.reserve(input);
  store.settle({ ...reservation, phase: "effect_confirmed", receiptDigest });
  const raw = using(t, new DatabaseSync(path));
  raw.prepare("UPDATE effects SET receipt_digest=?").run("z".repeat(64));
  assert.throws(() => store.reserve(input), /invalid_stored_receipt_digest/);
});
