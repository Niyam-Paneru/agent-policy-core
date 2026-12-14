/** IPC-controlled, disposable crash/race worker for tests only. */
import { DurableEffects } from '../src/durable-effects.mjs';
import { booking, provider } from './durable-provider.mjs';
import { once } from 'node:events';

const [ledger, id, worldPath, mode, barrier] = process.argv.slice(2);
const store=DurableEffects.open(ledger,id), world=provider(worldPath);
const allowedBefore = mode === 'unsafe' && store.inspect(booking).reason === 'not_reserved';
async function pause(name) {
  if (barrier === name) {
    process.send(name);
    await once(process,'message');
    throw new Error('test should have killed the worker');
  }
}
try {
  process.send('ready');
  await once(process,'message');
  await pause('before-reserve');
  const allowed = mode === 'unsafe' ? allowedBefore : store.reserve(booking).granted;
  await pause('after-reserve');
  if (allowed) {
    world.write(booking);
    await pause('after-write');
    if (barrier === 'after-confirm') await store.reconcile(booking,x=>world.read(x));
    await pause('after-confirm');
  }
  process.send(allowed ? 'wrote' : 'blocked');
} finally {
  world.close();store.close();process.disconnect();
}
