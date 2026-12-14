/** Child for disposable concurrent-worker and crash tests. */
import { once } from 'node:events';
import { DurableEffects } from '../src/durable-effects.mjs';
import { createGuardedDispatcher } from '../src/guarded-dispatch.mjs';
import { hash, SITE, OTHER, WHEN, request, provider } from './guarded-fixture.mjs';
const [path,id,worldPath,index,scenario] = process.argv.slice(2);
const ledger=DurableEffects.openBudgeted(path,id), world=provider(worldPath);
try {
  const guard=createGuardedDispatcher({ledger,scope:hash('tenant-'+index),origins:[SITE,OTHER],
    authorize:()=>true,now:()=>new Date(WHEN),readReceipt:(r,i)=>world.read(r,i),
    transport:async(r,i)=>{
      world.write(r,i);
      if(scenario==='crash') {
        process.send('committed');
        await once(process,'message');
        throw Error('expected process death');
      }
    }});
  process.send('ready');
  await once(process,'message');
  const origin=scenario==='race-other'?OTHER:SITE;
  process.send(await guard.execute(request('op-'+index,{target:{origin,url:origin+'/book'}})));
} finally {world.close();ledger.close();process.disconnect();}
