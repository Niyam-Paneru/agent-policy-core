/** Optional local durable reservation adapter (Node >= 22.13 with node:sqlite).
 * The reservation commits before permission is returned. It never authorizes
 * a second attempt for the same scoped key, even if the outcome is unknown.
 * This module does not perform, verify or retry external effects.
 */
import { randomUUID } from "node:crypto";
import { closeSync, openSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const APPLICATION_ID = 0x41504345; // APCE
const VERSION = 1;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const SELECT = `SELECT scope, effect_key AS effectKey,
  payload_digest AS payloadDigest, reservation_id AS reservationId,
  phase, receipt_digest AS receiptDigest FROM effects WHERE scope=? AND effect_key=?`;
const SCHEMA = `CREATE TABLE effects (
  scope TEXT NOT NULL,
  effect_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  reservation_id TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL CHECK(phase IN ('effect_intent','effect_ambiguous','effect_confirmed')),
  receipt_digest TEXT,
  PRIMARY KEY(scope,effect_key),
  CHECK(length(payload_digest)=64),
  CHECK((phase='effect_confirmed' AND receipt_digest IS NOT NULL AND length(receipt_digest)=64)
    OR (phase!='effect_confirmed' AND receipt_digest IS NULL))
) STRICT;`;

function identifier(value, name) {
  if (typeof value !== "string" || !ID.test(value)) throw new TypeError(`invalid_${name}`);
}
function digest(value, name) {
  if (typeof value !== "string" || !DIGEST.test(value)) throw new TypeError(`invalid_${name}`);
}
function key({ scope, effectKey }) {
  identifier(scope, "scope");
  identifier(effectKey, "effect_key");
}
function filename(path) {
  if (typeof path !== "string" || !path.trim() || path === ":memory:") throw new TypeError("invalid_database_path");
  return resolve(path);
}
function validateTimeout(busyTimeoutMs) {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60_000) {
    throw new TypeError("invalid_busy_timeout");
  }
}
function connect(path, busyTimeoutMs) {
  validateTimeout(busyTimeoutMs);
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class EffectStore {
  #db;

  constructor(db) {
    this.#db = db;
  }

  /** Explicit initialization only. Never truncate or reset a previous store. */
  static create(path, { busyTimeoutMs = 5000 } = {}) {
    const file = filename(path);
    validateTimeout(busyTimeoutMs);
    // The directory is trusted and local. Do not create a new store on restart.
    closeSync(openSync(file, "wx", 0o600));
    const db = connect(file, busyTimeoutMs);
    const store = new EffectStore(db);
    try {
      store.#transaction(() => {
        db.exec(SCHEMA);
        db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${VERSION};`);
      });
      return store;
    } catch (error) {
      store.close();
      // Leave a failed initialization on disk; do not silently retry or reset.
      throw error;
    }
  }

  static open(path, { busyTimeoutMs = 5000 } = {}) {
    const file = filename(path);
    if (!statSync(file).isFile()) throw new Error("invalid_database_file");
    const db = connect(file, busyTimeoutMs);
    try {
      if (db.prepare("PRAGMA application_id").get().application_id !== APPLICATION_ID ||
          db.prepare("PRAGMA user_version").get().user_version !== VERSION) {
        throw new Error("unsupported_effect_store");
      }
      db.prepare(SELECT); // Missing or incompatible table is a hard error.
      return new EffectStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  #transaction(fn) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      // Never return permission when a database operation or commit fails.
      try { this.#db.exec("ROLLBACK"); } catch { /* original error is decisive */ }
      throw error;
    }
  }

  #read(scope, effectKey) {
    const row = this.#db.prepare(SELECT).get(scope, effectKey);
    if (!row) return null;
    digest(row.payloadDigest, "stored_payload_digest");
    identifier(row.reservationId, "stored_reservation_id");
    if (row.phase === "effect_confirmed") digest(row.receiptDigest, "stored_receipt_digest");
    else if (!["effect_intent", "effect_ambiguous"].includes(row.phase) || row.receiptDigest !== null) {
      throw new Error("invalid_stored_effect");
    }
    return Object.freeze({ ...row });
  }

  inspect(input) {
    key(input);
    return this.#read(input.scope, input.effectKey);
  }

  reserve(input) {
    const { scope, effectKey, payloadDigest } = input;
    key({ scope, effectKey });
    digest(payloadDigest, "payload_digest");
    return this.#transaction(() => {
      const previous = this.#read(scope, effectKey);
      if (previous) {
        const reason = previous.payloadDigest !== payloadDigest ? "effect_key_conflict" :
          previous.phase === "effect_confirmed" ? "duplicate_effect" :
          previous.phase === "effect_ambiguous" ? "ambiguous_side_effect" : "duplicate_intent";
        return { allowed: false, reason, phase: previous.phase };
      }
      const reservationId = randomUUID();
      this.#db.prepare("INSERT INTO effects VALUES (?,?,?,?, 'effect_intent', NULL)")
        .run(scope, effectKey, payloadDigest, reservationId);
      return { allowed: true, reservation: this.#read(scope, effectKey) };
    });
  }

  /** Only record an outcome the caller has actually established. A digest is
   * a reference to evidence, not verification of the provider's state. */
  settle(input) {
    const { scope, effectKey, payloadDigest, reservationId, phase, receiptDigest = null } = input;
    key({ scope, effectKey });
    digest(payloadDigest, "payload_digest");
    identifier(reservationId, "reservation_id");
    if (phase === "effect_confirmed") digest(receiptDigest, "receipt_digest");
    else if (phase !== "effect_ambiguous" || receiptDigest !== null) throw new TypeError("invalid_settlement");
    return this.#transaction(() => {
      const previous = this.#read(scope, effectKey);
      if (!previous || previous.reservationId !== reservationId || previous.payloadDigest !== payloadDigest) {
        throw new Error("reservation_mismatch");
      }
      if (previous.phase === "effect_confirmed") {
        if (phase === "effect_confirmed" && previous.receiptDigest !== receiptDigest) throw new Error("receipt_conflict");
        return { changed: false, reservation: previous }; // never downgrade a confirmation
      }
      if (previous.phase === phase) return { changed: false, reservation: previous };
      this.#db.prepare("UPDATE effects SET phase=?, receipt_digest=? WHERE scope=? AND effect_key=?")
        .run(phase, receiptDigest, scope, effectKey);
      return { changed: true, reservation: this.#read(scope, effectKey) };
    });
  }

  close() { this.#db.close(); }
}
