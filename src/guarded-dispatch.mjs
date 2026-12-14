/** Opt-in guarded execution for explicitly configured local fixtures only. */
import { createPolicyEngine, parseExactTarget } from './policy.js';
import { digestBytes } from './durable-effects.mjs';

const hash = value => digestBytes(Buffer.from(JSON.stringify(value), 'utf8'));
const fields = (value, keys) => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === keys;
const blocked = reason => ({status:'blocked', reason});

function prepare(raw, scope) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 65536) throw new TypeError('invalid request bytes');
  const data = JSON.parse(raw);
  if (!fields(data, 'action,body,execution_mode,operationId,platform,target,write_caps') ||
      typeof data.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.operationId) ||
      ![data.platform,data.action,data.execution_mode,data.body].every(x => typeof x === 'string') ||
      !fields(data.target,'origin,url') || typeof data.target.url !== 'string' ||
      typeof data.target.origin !== 'string' ||
      !fields(data.write_caps,'requested_global_daily_max,requested_site_daily_max') ||
      !Object.values(data.write_caps).every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new TypeError('invalid guarded request');
  }
  const target = parseExactTarget(data);
  if (!target.ok || target.url.href !== data.target.url || target.url.hash) return null;
  const request = Object.freeze({operationId:data.operationId, platform:data.platform,
    action:data.action, execution_mode:data.execution_mode, body:data.body,
    target:Object.freeze({origin:target.origin,url:target.url.href}),
    write_caps:Object.freeze({...data.write_caps})});
  const intent = Object.freeze({scope, key:hash(['guarded-operation/v1',request.operationId]),
    requestDigest:hash(['guarded-request/v1',scope,request.operationId,request.platform,
      request.action,request.execution_mode,request.target.url,request.body,
      request.write_caps.requested_global_daily_max,request.write_caps.requested_site_daily_max])});
  return {request,intent};
}

export function createGuardedDispatcher({ledger, scope, origins, authorize, transport, readReceipt,
  now = () => new Date()} = {}) {
  if (typeof scope !== 'string' || !/^[0-9a-f]{64}$/.test(scope) || !Array.isArray(origins) ||
      !origins.length || ![authorize,transport,readReceipt,now].every(fn => typeof fn === 'function') ||
      !ledger || typeof ledger.reserveBudgeted !== 'function') throw new TypeError('invalid dispatcher configuration');
  const allowed = new Set(origins.map(origin => {
    if (typeof origin !== 'string') throw new TypeError('invalid fixture origin');
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== 'http:' ||
        !['127.0.0.1','[::1]','localhost'].includes(url.hostname)) throw new TypeError('fixture origin required');
    return origin;
  }));
  function scoped(raw) {
    const p = prepare(raw, scope);
    if (!p || p.request.platform !== 'local_fixture' || p.request.action !== 'submit' ||
        !allowed.has(p.request.target.origin)) return null;
    return p;
  }
  function clock() {
    const instant = now();
    if (!(instant instanceof Date) || !Number.isFinite(instant.getTime())) throw new Error('invalid trusted clock');
    return new Date(instant.getTime());
  }
  function policy(p, instant) {
    return createPolicyEngine({now:()=>instant})(p.request);
  }
  async function observe(p) {
    try {
      const state = await ledger.reconcile(p.intent, intent => readReceipt(p.request,intent));
      if (state.phase === 'effect_confirmed') return {status:'confirmed', receiptDigest:state.receiptDigest};
      if (state.reason === 'not_reserved' || state.reason === 'intent_conflict') return blocked(state.reason);
      return {status:'uncertain', reason:state.reason};
    } catch {
      // Never dispatch again on an unavailable or contradictory read. If the
      // ledger itself is unavailable this write throws; the caller must stop.
      ledger.markAmbiguous(p.intent);
      return {status:'uncertain', reason:'receipt_unverified'};
    }
  }
  return Object.freeze({
    async execute(raw) {
      const p = scoped(raw);
      if (!p) return blocked('outside_fixture_scope');
      const initial = policy(p, clock());
      if (!initial.allowed) return blocked(initial.reason);
      if (initial.effectiveMode !== 'supervised_browser') return blocked('write_mode_required');
      // Synchronous, trusted approval over the exact frozen request. An agent
      // supplied field or promise is not an approval.
      if (authorize(p.request,p.intent) !== true) return blocked('approval_required');
      const instant = clock(), decision = policy(p, instant);
      if (!decision.allowed) return blocked(decision.reason);
      if (decision.effectiveMode !== 'supervised_browser') return blocked('write_mode_required');
      const grant = ledger.reserveBudgeted(p.intent, {day:instant.toISOString().slice(0,10),
        siteDigest:hash(['site/v1',p.request.target.origin]), siteMax:decision.siteMax,globalMax:decision.globalMax});
      if (!grant.granted) return blocked(grant.reason);
      // The transport's return value is never evidence of a committed effect.
      let transportReported = 'returned';
      try { await transport(p.request,p.intent); } catch { transportReported = 'threw'; }
      return {...await observe(p), transportReported};
    },
    async reconcile(raw) {
      // Trusted operator's read-only recovery, even if write authority expired.
      // This endpoint must not be exposed as an unrestricted agent read tool.
      const p = scoped(raw);
      return p ? observe(p) : blocked('outside_fixture_scope');
    },
  });
}
