import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal } from '../src/journal.js';
import { Dedupe } from '../src/dedupe.js';

const states = ['effect_intent', 'effect_ambiguous', 'effect_confirmed', 'diagnostic', undefined];
const rank = new Map(states.slice(0,3).map((phase,i)=>[phase,i+1]));
const reason = ['unknown_effect_state','duplicate_intent','ambiguous_side_effect','duplicate_effect'];

function* histories(length, prefix=[]) {
  if (!length) { yield prefix; return; }
  for (const state of states) yield* histories(length-1, [...prefix,state]);
}

test('confirmed effect survives a later unrelated annotation', () => {
  const journal=new Journal();
  const evidence=journal.append({effect_key:'e',phase:'effect_confirmed',payload:{proof:'saved'}});
  journal.append({effect_key:'e',phase:'diagnostic'});
  const result=new Dedupe(journal).checkEffect('e');
  assert.equal(result.blocked,true);
  assert.equal(result.reason,'duplicate_effect');
  assert.equal(result.record,evidence);
  assert.equal(journal.getEffectLatest('e').phase,'diagnostic');
});

test('all 780 bounded histories preserve the strongest effect evidence after import', () => {
  let count=0;
  for(let size=1;size<=4;size++) for(const phases of histories(size)) {
    const journal=new Journal({now:()=>new Date('2026-10-01T00:00:00Z')});
    for(const phase of phases) {
      journal.append({effect_key:'e',phase});
      journal.append({effect_key:'other',phase:'effect_confirmed'});
    }
    const strength=Math.max(...phases.map(p=>rank.get(p)??0));
    for(const saved of [journal,Journal.fromJSONL(journal.toJSONL())]) {
      const actual=new Dedupe(saved).checkEffect('e');
      assert.equal(actual.blocked,true,JSON.stringify(phases));
      assert.equal(actual.reason,reason[strength],JSON.stringify(phases));
      assert.equal(actual.record.effect_key,'e');
      assert.deepEqual(new Dedupe(saved).checkEffect('new'),{blocked:false});
    }
    count++;
  }
  assert.equal(count,780);
});

test('late progress events cannot reopen a terminal task', () => {
  for(const terminal of ['done','failed','cancelled','needs_review']) {
    const journal=new Journal();
    journal.append({task_id:'t',task_status:'running'});
    const evidence=journal.append({task_id:'t',task_status:terminal});
    journal.append({task_id:'t',task_status:'queued'});
    journal.append({task_id:'t',metadata:{note:'late observation'}});
    assert.deepEqual(new Dedupe(journal).checkTask('t'),{blocked:true,reason:'duplicate_effect',record:evidence});
    assert.equal(new Dedupe(Journal.fromJSONL(journal.toJSONL())).checkTask('t').blocked,true);
  }
});

test('in-progress or unseen task stays eligible without a terminal record', () => {
  const journal=new Journal();
  const record=journal.append({task_id:'t',task_status:'running'});
  journal.append({task_id:'other',task_status:'done'});
  assert.deepEqual(new Dedupe(journal).checkTask('t'),{blocked:false,record});
  assert.deepEqual(new Dedupe(journal).checkTask('unseen'),{blocked:false});
});

test('malformed effect phase never grants a replay', () => {
  const journal=new Journal();
  journal.append({effect_key:'e',phase:{unexpected:true}});
  assert.equal(new Dedupe(journal).checkEffect('e').reason,'unknown_effect_state');
});

test('a missing or malformed operation key cannot authorize execution', () => {
  const dedupe=new Dedupe(new Journal());
  for(const key of [undefined,null,'',false,0,{}]) {
    assert.deepEqual(dedupe.checkEffect(key),{blocked:true,reason:'invalid_effect_key'});
  }
});
