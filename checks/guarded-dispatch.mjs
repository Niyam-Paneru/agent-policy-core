import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DurableEffects } from '../src/durable-effects.mjs';
import { createGuardedDispatcher } from '../src/guarded-dispatch.mjs';
import { hash,SITE,OTHER,WHEN,request,provider } from './guarded-fixture.mjs';

function setup(t, ceilings = {globalMax:4,siteMax:3}) {
  const dir=mkdtempSync(join(tmpdir(),'guarded-'));
  const path=join(dir,'ledger.db'),worldPath=join(dir,'world.db');
  const provision=DurableEffects.createBudgeted(path,ceilings),id=provision.id;provision.close();
  provider(worldPath,true).close();
  const open=()=>DurableEffects.openBudgeted(path,id);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {path,worldPath,id,open};
}
function withDb(path,fn,readOnly=true) {
  const db=new DatabaseSync(path,{readOnly});try{return fn(db);}finally{db.close();}
}
function counts(f) {
  const ledger=withDb(f.path,db=>({
    intents:db.prepare("SELECT count(*) AS n FROM effect_events WHERE phase='effect_intent'").get().n,
    confirmed:db.prepare("SELECT count(*) AS n FROM effect_events WHERE phase='effect_confirmed'").get().n,
    admissions:db.prepare('SELECT count(*) AS n FROM dispatch_admissions').get().n,
    integrity:db.prepare('PRAGMA integrity_check').get().integrity_check}));
  return {...ledger,world:withDb(f.worldPath,db=>db.prepare('SELECT count(*) AS n FROM bookings').get().n)};
}
function guard(f,t,over={}) {
  const ledger=f.open(),world=provider(f.worldPath);
  t.after(()=>{world.close();ledger.close();});
  return createGuardedDispatcher({ledger,scope:hash('tenant-A'),origins:[SITE,OTHER],
    authorize:()=>true,transport:(r,i)=>world.write(r,i),readReceipt:(r,i)=>world.read(r,i),
    now:()=>new Date(WHEN),...over});
}
const limits=(global,site)=>({write_caps:{requested_global_daily_max:global,requested_site_daily_max:site}});
const location=origin=>({target:{origin,url:origin+'/book'}});

function launch(t,f,index,scenario) {
  const p=fork(fileURLToPath(new URL('./guarded-worker.mjs',import.meta.url)),
    [f.path,f.id,f.worldPath,String(index),scenario],{stdio:['ignore','ignore','inherit','ipc']});
  const messages=[], waiters=[];
  p.on('message',m=>waiters.length?waiters.shift()(m):messages.push(m));
  const exit=new Promise(resolve=>p.once('exit',(code,signal)=>resolve({code,signal})));
  function receive() {
    if(messages.length)return Promise.resolve(messages.shift());
    return Promise.race([new Promise(resolve=>waiters.push(resolve)),exit.then(x=>{throw Error('unexpected exit '+JSON.stringify(x));})]);
  }
  t.after(async()=>{if(p.exitCode===null&&p.signalCode===null)p.kill('SIGKILL');await exit;});
  return {p,exit,receive};
}

test('real policy denies preparation, stale reviews, unsupported targets and absent approval before any reservation',async t=>{
  const f=setup(t);let called=0;
  const g=guard(f,t,{authorize:()=>{called++;return false;},transport:()=>{throw Error('must never execute');}});
  assert.equal((await g.execute(request('x',{execution_mode:'manual_only'}))).reason,'write_mode_required');
  assert.equal((await g.execute(request('x',{execution_mode:'attended_prepare'}))).reason,'mode_not_allowed');
  assert.equal((await g.execute(request('x',{action:'read'}))).reason,'outside_fixture_scope');
  assert.equal((await g.execute(request('x',location('http://127.0.0.1:49102')))).reason,'outside_fixture_scope');
  assert.equal((await g.execute(request('x',{platform:'generic_form',...location('https://forms.example.gov')}))).reason,'outside_fixture_scope');
  assert.equal((await g.execute(request('x',{target:{origin:SITE,url:OTHER+'/book'}}))).reason,'outside_fixture_scope');
  assert.equal((await g.execute(request('x'))).reason,'approval_required');assert.equal(called,1);
  const stale=guard(f,t,{now:()=>new Date('2027-01-01'),authorize:()=>{throw Error('not reached');}});
  assert.equal((await stale.execute(request('x'))).reason,'policy_evidence_stale');
  const promise=guard(f,t,{authorize:()=>Promise.resolve(true)});
  assert.equal((await promise.execute(request('x'))).reason,'approval_required');
  const noTime=guard(f,t,{now:()=>new Date(NaN)});
  await assert.rejects(noTime.execute(request('x')),/clock/);
  assert.deepEqual(counts(f),{intents:0,confirmed:0,admissions:0,integrity:'ok',world:0});
});

test('approval and transport see the exact immutable request; changed payload conflicts',async t=>{
  const f=setup(t);let approved,approvedIntent,transports=0;
  const world=provider(f.worldPath);t.after(()=>world.close());
  const g=guard(f,t,{authorize:(r,i)=>{approved=r;approvedIntent=i;assert.throws(()=>r.target.url=OTHER+'/x');return true;},
    transport:(r,i)=>{assert.equal(r,approved);assert.equal(i,approvedIntent);transports++;world.write(r,i);}});
  assert.equal((await g.execute(request('x'))).status,'confirmed');
  assert.equal((await g.execute(request('x'))).reason,'duplicate_effect');
  assert.equal((await g.execute(request('x',{body:'Book 11:00'}))).reason,'intent_conflict');
  assert.equal((await g.execute(request('x',location(OTHER)))).reason,'intent_conflict');
  assert.equal(transports,1);assert.equal(counts(f).world,1);assert.equal(counts(f).admissions,1);
});

test('a returned success is not a receipt, but a committed write with a thrown reply can be verified',async t=>{
  const f=setup(t);
  const phantom=guard(f,t,{transport:()=>({success:true})});
  const a=await phantom.execute(request('phantom'));
  assert.equal(a.status,'uncertain');assert.equal(a.transportReported,'returned');
  assert.equal((await phantom.execute(request('phantom'))).reason,'ambiguous_side_effect');
  const world=provider(f.worldPath);t.after(()=>world.close());
  const lost=guard(f,t,{transport:(r,i)=>{world.write(r,i);throw Error('reply lost');}});
  const b=await lost.execute(request('lost'));
  assert.equal(b.status,'confirmed');assert.equal(b.transportReported,'threw');
  assert.deepEqual(counts(f),{intents:2,confirmed:1,admissions:2,integrity:'ok',world:1});
});

test('receipt lookup failure consumes quota and recovery does not call transport',async t=>{
  const f=setup(t),g=guard(f,t,{readReceipt:()=>{throw Error('unavailable');}});
  assert.equal((await g.execute(request('x',limits(1,1)))).reason,'receipt_unverified');
  assert.equal((await g.execute(request('y',limits(1,1)))).reason,'global_cap_reached');
  const r=guard(f,t,{transport:()=>{throw Error('unexpected transport');},now:()=>new Date('2027-01-01')});
  assert.equal((await r.reconcile(request('x',limits(1,1)))).status,'confirmed');
  assert.equal((await r.reconcile(request('unreserved'))).reason,'not_reserved');
  assert.equal(counts(f).admissions,1);assert.equal(counts(f).world,1);
});

test('site limits cross tenants; global limits cross origins; new day does not rearm old keys',async t=>{
  const f=setup(t);let day=WHEN;const now=()=>new Date(day);
  const a=guard(f,t,{now}),b=guard(f,t,{scope:hash('tenant-B'),now});
  assert.equal((await a.execute(request('a',limits(2,1)))).status,'confirmed');
  assert.equal((await b.execute(request('a',limits(2,1)))).reason,'site_cap_reached');
  assert.equal((await b.execute(request('a',{...limits(2,1),...location(OTHER)}))).status,'confirmed');
  assert.equal((await a.execute(request('b',limits(2,1)))).reason,'global_cap_reached');
  day='2026-10-02T00:00:00Z';
  assert.equal((await a.execute(request('a',limits(2,1)))).reason,'duplicate_effect');
  assert.equal((await a.execute(request('b',limits(2,1)))).status,'confirmed');
  day=WHEN;assert.equal((await a.execute(request('c',limits(2,1)))).reason,'clock_regressed');
  assert.equal(counts(f).world,3);assert.equal(counts(f).admissions,3);
});

test('ten concurrent workers on two sites cannot overspend a four-write global quota',{timeout:20000},async t=>{
  const f=setup(t),children=Array.from({length:10},(_,i)=>launch(t,f,i,i<5?'race':'race-other'));
  assert.deepEqual(await Promise.all(children.map(c=>c.receive())),Array(10).fill('ready'));
  const pending=children.map(c=>c.receive());children.forEach(c=>c.p.send('go'));
  const results=await Promise.all(pending);for(const c of children)assert.deepEqual(await c.exit,{code:0,signal:null});
  assert.equal(results.filter(r=>r.status==='confirmed').length,4);
  assert.equal(results.filter(r=>r.status==='blocked').length,6);
  for(const r of results.filter(r=>r.status==='blocked'))assert.ok(['site_cap_reached','global_cap_reached'].includes(r.reason));
  assert.deepEqual(counts(f),{intents:4,confirmed:4,admissions:4,integrity:'ok',world:4});
  const groups=withDb(f.worldPath,db=>db.prepare('SELECT url,count(*) AS n FROM bookings GROUP BY url').all());
  assert.ok(groups.every(r=>r.n<=3));assert.equal(groups.length,2);
});

test('actual SIGKILL after provider commit leaves quota and intent durable; no duplicate write',{timeout:15000},async t=>{
  const f=setup(t),c=launch(t,f,0,'crash');assert.equal(await c.receive(),'ready');
  const pending=c.receive();c.p.send('go');assert.equal(await pending,'committed');
  c.p.kill('SIGKILL');assert.deepEqual(await c.exit,{code:null,signal:'SIGKILL'});
  assert.deepEqual(counts(f),{intents:1,confirmed:0,admissions:1,integrity:'ok',world:1});
  const g=guard(f,t,{scope:hash('tenant-0')});
  assert.equal((await g.execute(request('op-0'))).reason,'duplicate_intent');
  assert.equal((await g.reconcile(request('op-0'))).status,'confirmed');
  assert.deepEqual(counts(f),{intents:1,confirmed:1,admissions:1,integrity:'ok',world:1});
});

test('atomic admission failure rolls back the intent and never calls transport',async t=>{
  const f=setup(t),g=guard(f,t);
  withDb(f.path,db=>db.exec("CREATE TRIGGER broken_admission BEFORE INSERT ON dispatch_admissions BEGIN SELECT RAISE(ABORT,'injected admission failure'); END"),false);
  await assert.rejects(g.execute(request('x')),/injected admission failure/);
  assert.deepEqual(counts(f),{intents:0,confirmed:0,admissions:0,integrity:'ok',world:0});
  withDb(f.path,db=>db.exec('DROP TRIGGER broken_admission'),false);
  assert.equal((await g.execute(request('x'))).status,'confirmed');assert.equal(counts(f).admissions,1);
});

test('v1 and budgeted ledgers cannot silently cross-open or bypass the budget',t=>{
  const f=setup(t),s=f.open();try{
    assert.throws(()=>DurableEffects.open(f.path,f.id),/identity/);
    assert.throws(()=>s.reserve({scope:hash('s'),key:hash('k'),requestDigest:hash('r')}),/requires reserveBudgeted/);
    const legacy=DurableEffects.create(f.path+'.v1');try{
      assert.throws(()=>DurableEffects.openBudgeted(f.path+'.v1',legacy.id),/identity/);
      const intent={scope:hash('s'),key:hash('k'),requestDigest:hash('r')};
      assert.throws(()=>legacy.reserveBudgeted(intent,{}),/budgeted ledger required/);
      assert.equal(legacy.reserve(intent).granted,true);assert.equal(legacy.reserve(intent).reason,'duplicate_intent');
    }finally{legacy.close();}
  }finally{s.close();}
});

test('malformed requests, zero quota and expiration during approval fail without writes',async t=>{
  const f=setup(t),g=guard(f,t);
  for(const bad of ['{',JSON.stringify({operationId:'x'}),request('x',limits(-1,1)),request('x',{body:4}),request('x',{extra:'unknown'})])await assert.rejects(g.execute(bad));
  assert.equal((await g.execute(request('x',limits(0,1)))).reason,'global_cap_reached');
  assert.equal((await g.execute(request('x',limits(1,0)))).reason,'site_cap_reached');
  let instant=WHEN;
  const expired=guard(f,t,{now:()=>new Date(instant),authorize:()=>{instant='2027-01-01';return true;}});
  assert.equal((await expired.execute(request('x'))).reason,'policy_evidence_stale');
  assert.equal(counts(f).world,0);assert.equal(counts(f).admissions,0);
});


test('persisted operator ceilings cannot be raised by a task or fresh process',async t=>{
  const f=setup(t,{globalMax:2,siteMax:1});
  const a=guard(f,t),b=guard(f,t,{scope:hash('tenant-B')});
  assert.equal((await a.execute(request('a',limits(10,10)))).status,'confirmed');
  assert.equal((await b.execute(request('a',limits(10,10)))).reason,'site_cap_reached');
  assert.equal((await b.execute(request('a',{...limits(10,10),...location(OTHER)}))).status,'confirmed');
  assert.equal((await a.execute(request('b',{...limits(10,10),...location(OTHER)}))).reason,'global_cap_reached');
  assert.deepEqual(counts(f),{intents:2,confirmed:2,admissions:2,integrity:'ok',world:2});
});

test('operator ceilings are explicit, immutable, and invalid provisioning does not create a file',t=>{
  const f=setup(t,{globalMax:2,siteMax:1});
  const extra=f.path+'.invalid';
  for(const bad of [undefined,null,{}, {globalMax:true,siteMax:1},{globalMax:2,siteMax:-1}, {globalMax:2,siteMax:1,extra:3}]){
    assert.throws(()=>DurableEffects.createBudgeted(extra,bad),TypeError);
  }
  withDb(f.path,db=>{
    assert.deepEqual({...db.prepare('SELECT global_max,site_max FROM dispatch_limits WHERE id=1').get()},{global_max:2,site_max:1});
    assert.throws(()=>db.exec('UPDATE dispatch_limits SET global_max=10'),/immutable limits/);
    assert.throws(()=>db.exec('DELETE FROM dispatch_limits'),/immutable limits/);
  },false);
  const zero=DurableEffects.createBudgeted(extra,{globalMax:0,siteMax:1});
  try {assert.equal(zero.reserveBudgeted({scope:hash('s'),key:hash('k'),requestDigest:hash('r')},
    {day:'2026-10-01',siteDigest:hash('a'),globalMax:10,siteMax:10}).reason,'global_cap_reached');}
  finally {zero.close();}
});
