import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import assert from 'node:assert/strict';

function data(){
 const block=(start,n)=>Array.from({length:n},(_,i)=>({id:String(start+i),
  at:start,kickoff:start+100,settledAt:start+200,rates:[.99,1.2],prediction:[0,1],final:[1,1]}));
 return {train:block(1000,32),validation:block(2000,12),test:block(3000,12)};
}
function score(rows){
 return JSON.parse(execFileSync('python3',['-B','scripts/evaluate_rates.py'],{input:JSON.stringify(rows),stdio:'pipe'}));
}
test('An unseen outcome cannot affect fitting or selection',()=>{
 const rows=data();rows.train.forEach(r=>{r.final=[2,1]});
 const first=score(rows);
 assert.equal(first.candidate.hits,12);
 rows.test.forEach(r=>{r.final=[0,1]});
 const second=score(rows);
 assert.deepEqual(second.factors,first.factors);
 assert.equal(second.candidate.hits,0);
 assert.equal(second.baseline.hits,12);assert.equal(second.change_pp,-100);
});
test('Leakage filter purges settlements at or after the next forecast',()=>{
 const rows=data();rows.train[0].settledAt=2000;rows.validation[1].settledAt=3001;
 assert.deepEqual(score(rows).purged,[1,1]);
});
test('Duplicate IDs and forecasts made at kickoff fail closed',()=>{
 const rows=data();rows.test.push(rows.train[0]);assert.throws(()=>score(rows),/Duplicate fixture/);
 rows.test.pop();rows.train[0].at=rows.train[0].kickoff;
 assert.throws(()=>score(rows),/Unverified forecast timeline/);
});
