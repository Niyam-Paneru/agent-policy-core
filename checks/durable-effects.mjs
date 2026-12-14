import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DurableEffects, digestBytes } from '../src/durable-effects.mjs';
import { booking, provider } from '../examples/durable-provider.mjs';

const childScript = fileURLToPath(new URL('../examples/durable-worker.mjs', import.meta.url));
const hash = text => digestBytes(Buffer.from(text));
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'durable-effects-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const ledger = join(dir, 'ledger.db'), world = join(dir, 'world.db');
  const store = DurableEffects.create(ledger), id = store.id;
  store.close();
  provider(world, true).close();
  return {ledger, world, id, open: () => DurableEffects.open(ledger, id)};
}
function child(t, f, mode, barrier = 'none') {
  const p = fork(childScript, [f.ledger, f.id, f.world, mode, barrier], {stdio: ['ignore','ignore','inherit','ipc']});
  t.after(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); });
  return p;
}
async function message(p) {
  return Promise.race([once(p, 'message').then(([value]) => value),
    once(p, 'exit').then(([code, signal]) => { throw new Error('unexpected child exit: ' + code + ' ' + signal); })]);
}
function rows(f) {
  const db = new DatabaseSync(f.ledger, {readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return db.prepare('SELECT phase,receipt_digest FROM effect_events ORDER BY seq').all().map(r => ({...r}));
  } finally { db.close(); }
}
function count(f) {
  const db = new DatabaseSync(f.world, {readOnly:true});
  try { return db.prepare('SELECT count(*) AS n FROM bookings').get().n; }
  finally { db.close(); }
}
async function reconcile(f, intent = booking) {
  const store = f.open(), world = provider(f.world);
  try { return await store.reconcile(intent, x => world.read(x)); }
  finally { world.close(); store.close(); }
}

if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node 22.16+ required');

test('competing workers: split check/write can duplicate, atomic reserve cannot', {timeout:20000}, async t => {
  for (const mode of ['unsafe','safe']) {
    const f = setup(t), workers = Array.from({length: 6}, () => child(t,f,mode));
    const ready = await Promise.all(workers.map(message));
    assert.ok(ready.every(r => r === 'ready'));
    const replies = workers.map(message), exits = workers.map(p => once(p,'exit'));
    workers.forEach(p => p.send('go'));
    const outcomes = await Promise.all(replies);
    for (const [code] of await Promise.all(exits)) assert.equal(code,0);
    assert.equal(count(f), mode === 'unsafe' ? 6 : 1);
    assert.equal(outcomes.filter(x => x === 'wrote').length, mode === 'unsafe' ? 6 : 1);
    if (mode === 'safe') {
      assert.equal((await reconcile(f)).phase,'effect_confirmed');
      assert.deepEqual(rows(f).map(r=>r.phase),['effect_intent','effect_confirmed']);
      assert.equal(count(f),1);
    }
  }
});

test('actual SIGKILL at four boundaries; retry never duplicates a committed booking', {timeout:20000}, async t => {
  for (const [barrier, expected, phase] of [
    ['before-reserve',0,null], ['after-reserve',0,'effect_intent'],
    ['after-write',1,'effect_intent'], ['after-confirm',1,'effect_confirmed'],
  ]) {
    const f = setup(t), p = child(t,f,'safe',barrier);
    assert.equal(await message(p),'ready');
    const checkpoint = message(p); p.send('go');
    assert.equal(await checkpoint,barrier);
    const exit = once(p,'exit'); p.kill('SIGKILL');
    assert.deepEqual(await exit,[null,'SIGKILL']);
    assert.equal(count(f),expected);
    assert.equal(rows(f).at(-1)?.phase ?? null,phase);
    const retry = child(t,f,'safe');
    assert.equal(await message(retry),'ready');
    const reply = message(retry), done = once(retry,'exit'); retry.send('go');
    assert.equal(await reply,phase === null ? 'wrote' : 'blocked');
    assert.equal((await done)[0],0);
    const recovered = await reconcile(f);
    assert.equal(count(f),barrier === 'after-reserve' ? 0 : 1);
    assert.equal(recovered.phase,barrier === 'after-reserve' ? 'effect_ambiguous' : 'effect_confirmed');
    const store = f.open();
    try { assert.equal(store.reserve(booking).granted,false); } finally { store.close(); }
  }
});

test('scope isolation and changed request under the same key', async t => {
  const f=setup(t), s=f.open();
  try {
    assert.equal(s.reserve(booking).granted,true);
    const changed={...booking,requestDigest:hash('Book 11:00')};
    assert.equal(s.reserve(changed).reason,'intent_conflict');
    assert.equal((await s.reconcile(changed,()=>{throw Error('must not read')})).reason,'intent_conflict');
    assert.equal(s.reserve({...booking,scope:hash('tenant-B')}).granted,true);
    assert.equal(rows(f).length,2);
  } finally {s.close();}
});

test('missing or conflicting evidence never releases a reservation', async t => {
  const f=setup(t), s=f.open();
  try {
    assert.equal(s.reserve(booking).granted,true);
    await assert.rejects(s.reconcile(booking,()=>{throw Error('unavailable')}),/unavailable/);
    assert.equal(s.inspect(booking).phase,'effect_intent');
    assert.equal((await s.reconcile(booking,()=>null)).phase,'effect_ambiguous');
    for (const receipt of [{...booking,receiptDigest:'bad'},
      {...booking,scope:hash('other'),receiptDigest:hash('r')},
      {...booking,requestDigest:hash('changed'),receiptDigest:hash('r')},
      {...booking,key:hash('other'),receiptDigest:hash('r')},
      {...booking,receiptDigest:hash('r'),payload:'extra'}]) {
      await assert.rejects(s.reconcile(booking,()=>receipt));
      assert.equal(s.reserve(booking).reason,'ambiguous_side_effect');
    }
    const world=provider(f.world);
    try {world.write(booking);world.write(booking);await assert.rejects(s.reconcile(booking,x=>world.read(x)),/inconsistent/);}
    finally {world.close();}
    assert.equal(s.inspect(booking).phase,'effect_ambiguous');
    assert.deepEqual(rows(f).map(r=>r.phase),['effect_intent','effect_ambiguous']);
  } finally {s.close();}
});

test('late authoritative receipt reconciles, stale missing read cannot demote', async t => {
  const f=setup(t), s=f.open(), world=provider(f.world);
  try {
    s.reserve(booking);
    let resolve;
    const late=s.reconcile(booking,()=>new Promise(r=>{resolve=r;}));
    assert.equal((await s.reconcile(booking,()=>null)).phase,'effect_ambiguous');
    world.write(booking);
    assert.equal((await s.reconcile(booking,x=>world.read(x))).phase,'effect_confirmed');
    resolve(null);
    assert.equal((await late).phase,'effect_confirmed');
    assert.equal(s.markAmbiguous(booking).phase,'effect_confirmed');
    assert.equal(s.reserve(booking).reason,'duplicate_effect');
    assert.equal(rows(f).length,3);
  } finally {world.close();s.close();}
});

test('two conflicting authoritative reads do not silently overwrite evidence', async t => {
  const f=setup(t), s=f.open();
  try {
    s.reserve(booking);
    let resolve;
    const late=s.reconcile(booking,()=>new Promise(r=>{resolve=r;}));
    await s.reconcile(booking,()=>({...booking,receiptDigest:hash('first')}));
    resolve({...booking,receiptDigest:hash('other')});
    await assert.rejects(late,/conflicting confirmed receipt/);
    assert.equal(s.inspect(booking).receiptDigest,hash('first'));
  } finally {s.close();}
});

test('missing, replacement and conflicting provisioned ledger fail closed', t => {
  const f=setup(t), s=f.open();s.reserve(booking);s.close();
  assert.throws(()=>DurableEffects.create(f.ledger),/EEXIST/);
  assert.throws(()=>DurableEffects.open(f.ledger,hash('wrong')),/identity/);
  renameSync(f.ledger,f.ledger+'.old');
  assert.throws(()=>f.open());assert.equal(existsSync(f.ledger),false);
  DurableEffects.create(f.ledger).close();
  assert.throws(()=>f.open(),/identity/);
});

test('typed inputs and append-only storage', async t => {
  const f=setup(t), s=f.open();
  try {
    for (const invalid of [null,{}, {...booking,key:''}, {...booking,raw:'payload'}, {...booking,scope:1}]) {
      assert.throws(()=>s.reserve(invalid),TypeError);
    }
    assert.equal((await s.reconcile(booking,()=>{throw Error('must not read')})).reason,'not_reserved');
    assert.equal(s.reserve(booking).granted,true);
    const db = new DatabaseSync(f.ledger);
    try {
      assert.throws(()=>db.exec('DELETE FROM effect_events'),/append only/);
      assert.throws(()=>db.exec('UPDATE effect_events SET receipt_digest=NULL'),/append only/);
    } finally { db.close(); }
    assert.deepEqual(rows(f).map(r=>r.phase),['effect_intent']);
  } finally {s.close();}
});

test('wrong database is refused without changing its journal mode', t => {
  const f=setup(t), wrong=f.ledger+'.unrelated';
  const db=new DatabaseSync(wrong);
  db.exec('CREATE TABLE unrelated (n INTEGER); INSERT INTO unrelated VALUES (17)');
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
  assert.throws(()=>DurableEffects.open(wrong,f.id),/identity/);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
  assert.equal(db.prepare('SELECT n FROM unrelated').get().n,17);
  db.close();
});
