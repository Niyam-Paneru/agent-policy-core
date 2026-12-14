/** Optional Node 22.16+ durable effect reservation; no network transport. */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';

const HEX = /^[0-9a-f]{64}$/;
const REASONS = Object.freeze({effect_intent: 'duplicate_intent',
  effect_ambiguous: 'ambiguous_side_effect', effect_confirmed: 'duplicate_effect'});

export function digestBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('expected exact bytes');
  return createHash('sha256').update(bytes).digest('hex');
}

function hex(value) {
  if (typeof value !== 'string' || !HEX.test(value)) throw new TypeError('expected SHA-256 hex');
  return value;
}

function intentOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'key,requestDigest,scope') {
    throw new TypeError('expected scope, key and requestDigest');
  }
  return Object.freeze({scope: hex(value.scope), key: hex(value.key),
    requestDigest: hex(value.requestDigest)});
}

function connection(path, expectedId = null) {
  if (typeof path !== 'string' || !path || !lstatSync(path).isFile()) {
    throw new Error('expected existing regular ledger file');
  }
  const db = new DatabaseSync(path, {timeout: 3000});
  try {
    // Check identity before changing persistent settings on an existing file.
    if (expectedId !== null) {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 1) throw new Error('ledger identity mismatch');
      const ids = db.prepare('SELECT id FROM ledger_meta LIMIT 2').all();
      if (ids.length !== 1 || ids[0].id !== expectedId) throw new Error('ledger identity mismatch');
    }
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') {
      throw new Error('WAL required');
    }
    db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
    throw error;
  }
}

const SCHEMA = `CREATE TABLE ledger_meta (id TEXT NOT NULL) STRICT;
CREATE TABLE effect_events (
  seq INTEGER PRIMARY KEY,
  scope TEXT NOT NULL, effect_key TEXT NOT NULL, request_digest TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('effect_intent','effect_ambiguous','effect_confirmed')),
  receipt_digest TEXT,
  CHECK((phase='effect_confirmed') = (receipt_digest IS NOT NULL)),
  UNIQUE(scope,effect_key,phase)
) STRICT;
CREATE TRIGGER no_update BEFORE UPDATE ON effect_events BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER no_delete BEFORE DELETE ON effect_events BEGIN SELECT RAISE(ABORT,'append only'); END;
PRAGMA user_version=1;`;

export class DurableEffects {
  #db;
  #id;
  constructor(db, id) { this.#db = db; this.#id = id; }
  get id() { return this.#id; }
  close() { this.#db.close(); }

  // Only explicit provisioning can create a ledger. Never use create on retry.
  static create(path) {
    if (typeof path !== 'string' || !path || path === ':memory:') throw new TypeError('file required');
    closeSync(openSync(path, 'wx', 0o600));
    const db = connection(path);
    const id = randomBytes(32).toString('hex');
    try {
      transaction(db, () => {
        db.exec(SCHEMA);
        db.prepare('INSERT INTO ledger_meta VALUES (?)').run(id);
      });
      return new DurableEffects(db, id);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // Pin the ID separately from the database. A newly provisioned ledger is not recovery.
  static open(path, expectedId) {
    hex(expectedId);
    return new DurableEffects(connection(path, expectedId), expectedId);
  }

  #latest(intent) {
    const rows = this.#db.prepare('SELECT request_digest,phase,receipt_digest FROM effect_events WHERE scope=? AND effect_key=? ORDER BY seq LIMIT 4').all(intent.scope, intent.key);
    let previous = null;
    for (const row of rows) {
      const phase = row.phase;
      if ((!previous && phase !== 'effect_intent') ||
          (previous && (previous.phase === 'effect_confirmed' || phase === 'effect_intent' ||
            previous.phase === phase || previous.request_digest !== row.request_digest))) {
        throw new Error('invalid ledger history');
      }
      hex(row.request_digest);
      if (phase === 'effect_confirmed') hex(row.receipt_digest);
      else if (!Object.hasOwn(REASONS, phase) || row.receipt_digest !== null) throw new Error('invalid ledger history');
      previous = row;
    }
    if (rows.length > 3) throw new Error('invalid ledger history');
    return previous;
  }

  #append(intent, phase, receipt = null) {
    this.#db.prepare('INSERT INTO effect_events(scope,effect_key,request_digest,phase,receipt_digest) VALUES (?,?,?,?,?)')
      .run(intent.scope, intent.key, intent.requestDigest, phase, receipt);
  }

  #decision(intent, row) {
    if (!row) return {granted: false, reason: 'not_reserved'};
    if (row.request_digest !== intent.requestDigest) return {granted: false, reason: 'intent_conflict'};
    return {granted: false, reason: REASONS[row.phase], phase: row.phase,
      receiptDigest: row.receipt_digest};
  }

  // The check and durable intent insert are one transaction. Exactly one caller
  // receives permission to try transport for this identity. Not an authorization gate.
  reserve(value) {
    const intent = intentOf(value);
    return transaction(this.#db, () => {
      const row = this.#latest(intent);
      if (row) return this.#decision(intent, row);
      this.#append(intent, 'effect_intent');
      return {granted: true, phase: 'effect_intent'};
    });
  }

  inspect(value) {
    const intent = intentOf(value);
    return this.#decision(intent, this.#latest(intent));
  }

  markAmbiguous(value) {
    const intent = intentOf(value);
    return transaction(this.#db, () => {
      const row = this.#latest(intent);
      if (!row || row.request_digest !== intent.requestDigest || row.phase !== 'effect_intent') {
        return this.#decision(intent, row);
      }
      this.#append(intent, 'effect_ambiguous');
      return this.#decision(intent, {request_digest: intent.requestDigest,
        phase: 'effect_ambiguous', receipt_digest: null});
    });
  }

  // Trusted adapter must READ the authoritative provider, not echo a tool claim.
  // No network operation is performed by this library. A missing receipt never rearms.
  async reconcile(value, readReceipt) {
    const intent = intentOf(value);
    if (typeof readReceipt !== 'function') throw new TypeError('receipt reader required');
    const state = this.inspect(intent);
    if (state.reason === 'not_reserved' || state.reason === 'intent_conflict' ||
        state.phase === 'effect_confirmed') return state;
    const receipt = await readReceipt(intent);
    if (receipt === null) return this.markAmbiguous(intent);
    if (typeof receipt !== 'object' || Array.isArray(receipt) ||
        Object.keys(receipt).sort().join(',') !== 'key,receiptDigest,requestDigest,scope' ||
        receipt.scope !== intent.scope || receipt.key !== intent.key ||
        receipt.requestDigest !== intent.requestDigest) throw new Error('receipt identity mismatch');
    const proof = hex(receipt.receiptDigest);
    return transaction(this.#db, () => {
      const row = this.#latest(intent);
      if (!row || row.request_digest !== intent.requestDigest) return this.#decision(intent, row);
      if (row.phase === 'effect_confirmed') {
        if (row.receipt_digest !== proof) throw new Error('conflicting confirmed receipt');
        return this.#decision(intent, row);
      }
      this.#append(intent, 'effect_confirmed', proof);
      return this.#decision(intent, {request_digest: intent.requestDigest,
        phase: 'effect_confirmed', receipt_digest: proof});
    });
  }
}
