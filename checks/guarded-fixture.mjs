/** Synthetic provider and request factory, shared by the test and child process. */
import { DatabaseSync } from 'node:sqlite';
import { digestBytes } from '../src/durable-effects.mjs';

export const hash = text => digestBytes(Buffer.from(text));
export const SITE = 'http://127.0.0.1:49100';
export const OTHER = 'http://127.0.0.1:49101';
export const WHEN = '2026-10-01T12:00:00Z';
export function request(operationId, over = {}) {
  return JSON.stringify({operationId,platform:'local_fixture',action:'submit',
    execution_mode:'supervised_browser',target:{origin:SITE,url:SITE+'/book'},body:'Book 10:00',
    write_caps:{requested_global_daily_max:4,requested_site_daily_max:3},...over});
}
export function provider(path, create = false) {
  const db = new DatabaseSync(path, {timeout:3000});
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  if (create) db.exec('CREATE TABLE bookings(id INTEGER PRIMARY KEY,scope TEXT,k TEXT,digest TEXT,body TEXT,url TEXT) STRICT');
  return {
    // Intentionally no deduplication in the provider.
    write(r,i) { db.prepare('INSERT INTO bookings(scope,k,digest,body,url) VALUES(?,?,?,?,?)')
      .run(i.scope,i.key,i.requestDigest,r.body,r.target.url); },
    read(r,i) {
      const rows=db.prepare('SELECT * FROM bookings WHERE scope=? AND k=? LIMIT 2').all(i.scope,i.key);
      if (!rows.length) return null;
      const row=rows[0];
      if (rows.length!==1 || row.digest!==i.requestDigest || row.body!==r.body || row.url!==r.target.url) {
        throw new Error('conflicting world evidence');
      }
      return {...i,receiptDigest:hash('booking:'+row.id)};
    },
    close() { db.close(); },
  };
}
