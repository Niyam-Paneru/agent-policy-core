/** Show a committed booking with a lost reply, using only temporary databases. */
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DurableEffects } from '../src/durable-effects.mjs';
import { booking, provider } from './durable-provider.mjs';

const root=mkdtempSync(join(tmpdir(),'effect-demo-'));
let child, store, world;
try {
  const ledger=join(root,'ledger.db'), path=join(root,'world.db');
  store=DurableEffects.create(ledger);const id=store.id;store.close();store=null;
  provider(path,true).close();
  child=fork(fileURLToPath(new URL('./durable-worker.mjs',import.meta.url)),
    [ledger,id,path,'safe','after-write'],{stdio:['ignore','ignore','inherit','ipc']});
  const receive=()=>Promise.race([once(child,'message').then(([m])=>m),
    once(child,'exit').then(()=>{throw new Error('unexpected exit');})]);
  if(await receive()!=='ready')throw new Error('not ready');
  const cut=receive();child.send('go');
  if(await cut!=='after-write')throw new Error('missed checkpoint');
  const exited=once(child,'exit');child.kill('SIGKILL');
  if((await exited)[1]!=='SIGKILL')throw new Error('unexpected exit');
  console.log('Provider committed. Worker killed before recording a receipt.');
  store=DurableEffects.open(ledger,id);world=provider(path);
  console.log('Actual booking rows:',world.count());
  const retry=store.reserve(booking);
  if(retry.granted)throw new Error('unsafe retry granted');
  console.log('Retry:',retry.reason);
  const verified=await store.reconcile(booking,x=>world.read(x));
  if(verified.phase!=='effect_confirmed'||world.count()!==1)throw new Error('reconciliation failed');
  console.log('Authoritative read:',verified.phase);
  console.log('Final booking rows:',world.count());
  console.log('Next retry:',store.reserve(booking).reason);
} finally {
  if(child && child.exitCode===null && child.signalCode===null){const end=once(child,'exit');child.kill('SIGKILL');await end;}
  world?.close();store?.close();rmSync(root,{recursive:true,force:true});
}
