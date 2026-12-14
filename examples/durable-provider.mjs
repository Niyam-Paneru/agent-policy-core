/** Deliberately non-idempotent local fixture. Never connect to a real provider. */
import { DatabaseSync } from 'node:sqlite';
import { digestBytes } from '../src/durable-effects.mjs';

const hash = text => digestBytes(Buffer.from(text, 'utf8'));
export const booking = Object.freeze({scope: hash('synthetic-tenant-A'),
  key: hash('synthetic-booking-1'), requestDigest: hash('Book 10:00')});

export function provider(path, create = false) {
  const db = new DatabaseSync(path, {timeout: 3000});
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  if (create) db.exec('CREATE TABLE bookings (id INTEGER PRIMARY KEY, scope TEXT, effect_key TEXT, request_digest TEXT) STRICT');
  return {
    write(intent) {
      // No UNIQUE constraint: two deliveries create two bookings.
      db.prepare('INSERT INTO bookings(scope,effect_key,request_digest) VALUES(?,?,?)')
        .run(intent.scope, intent.key, intent.requestDigest);
    },
    read(intent) {
      const rows = db.prepare('SELECT id,request_digest FROM bookings WHERE scope=? AND effect_key=? ORDER BY id LIMIT 2')
        .all(intent.scope, intent.key);
      if (!rows.length) return null;
      if (rows.length !== 1 || rows[0].request_digest !== intent.requestDigest) throw new Error('provider evidence inconsistent');
      return {...intent, receiptDigest: hash('fixture-booking:' + rows[0].id)};
    },
    count() { return db.prepare('SELECT count(*) AS n FROM bookings').get().n; },
    close() { db.close(); },
  };
}
