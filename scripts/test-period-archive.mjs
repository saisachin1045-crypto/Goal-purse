import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {fixtures} from '../worker/feed.mjs';

const kickoff=1800000000;
const row=(stage,h=0,a=0,period='',id='Match001')=>
 'AA÷'+id+'¬AE÷Hosts¬AF÷Guests¬PX÷Home1¬PY÷Away1¬AD÷'+kickoff+'¬AC÷'+stage+
 '¬AB÷'+(stage===1?1:stage===3?3:2)+'¬AG÷'+h+'¬AH÷'+a+period;
const history='KP÷History1¬KC÷1799900000¬UQ÷Home1¬UO÷Away1¬KU÷2¬KT÷1';
function harness(){
 const db=new Map(), faults=new Set();
 const bucket={
  async put(key,value,opts={}){
   if(faults.delete(key))throw new Error('interrupted');
   if(opts.onlyIf?.etagDoesNotMatch==='*'&&db.has(key))return null;
   db.set(key,{value,customMetadata:opts.customMetadata});return {};
  },
  async get(key){const obj=db.get(key);return obj?{json:async()=>JSON.parse(obj.value)}:null},
  async delete(key){db.delete(key)},
  async list({prefix}){return {truncated:false,objects:[...db].filter(([k])=>k.startsWith(prefix)).map(([key,o])=>({key,customMetadata:o.customMetadata}))}}
 };
 let now=kickoff*1000-60000,feed=row(1),prior=history;
 class Clock extends Date{static now(){return now}}
 const context=vm.createContext({Request,Response,Date:Clock,AbortSignal,URL,TextEncoder,crypto:webcrypto,console,
  fetch:async url=>new Response(String(url).includes('df_hh_')?prior:String(url).includes('df_st_')?'':feed)});
 const source=fs.readFileSync('dist/server/index.js','utf8').replaceAll('export function ','function ').replace('export default {','globalThis.worker={');
 vm.runInContext(source,context);
 async function request(path='/api/collect?after=',method='POST'){
  const res=await context.worker.fetch(new Request('https://example.test'+path,{method}),{BUCKET:bucket,FLASHSCORE_FSIGN:'synthetic'},{waitUntil(){}});
  assert.equal(res.status,200);return res.json();
 }
 return {db,faults,request,read:k=>JSON.parse(db.get(k).value),
  set:(line,min,priorGames=history)=>{feed=line;now=1000*(kickoff+min*60);prior=priorGames;vm.runInContext('memory.clear()',context)}};
}

test('Second-period goals are subtracted, with missing, partial and impossible scores suppressed',()=>{
 const split=line=>{const m=fixtures(line)[0];return [m.breakHome,m.breakAway,m.breakSource]};
 assert.deepEqual(split(row(3,3,0,'¬BC÷2¬BD÷0')),[1,0,'score-minus-second']);
 assert.deepEqual(split(row(3,2,3,'¬BC÷1¬BD÷2')),[1,1,'score-minus-second']);
 assert.deepEqual(split(row(38,1,2)),[1,2,'observed']);
 for(const v of [row(3,1,0),row(3,2,1,'¬BC÷1'),row(3,1,1,'¬BC÷2¬BD÷0'),row(10,3,2,'¬BC÷1¬BD÷1')])
  assert.deepEqual(split(v),[null,null,null]);
});
test('An interrupted index never changes a lock. Only real sampled buckets are present after settlement',async()=>{
 const h=harness(),path='/api/audit/Match001',live='/api/collect?live=1&after=';
 h.faults.add('checks/Match001/Scheduled-0');
 assert.equal((await h.request()).results[0].status,'retry next run');
 const original=h.read('open/Match001');
 assert.ok(original.lockedAt<kickoff*1000);
 assert.deepEqual(original.inputs.historyCounts,[1,1]);
 assert.equal((await h.request(live)).total,0);
 h.set(row(12),6);
 assert.equal((await h.request(live)).results[0].status,'checkpoint saved');
 assert.deepEqual(h.read('checks/Match001/Scheduled-0'),original.initialCheck);
 h.set(row(12,1),9);
 assert.equal((await h.request(live)).results[0].status,'forecast already archived');
 h.set(row(12,1),10);await h.request(live);
 h.set(row(38,1),47);await h.request(live);
 h.set(row(13,1,0,'¬BC÷0¬BD÷0'),61);await h.request(live);
 assert.deepEqual(h.read('open/Match001'),original);
 h.set(row(3,3,'', ''),110);
 assert.equal((await h.request()).results[0].status,'awaiting regulation result');
 assert.ok(!h.db.has('done/Match001'));
 h.set(row(3,3,0,'¬BC÷2¬BD÷0'),111);
 assert.equal((await h.request()).results[0].status,'graded');
 const done=await h.request(path);
 assert.deepEqual(done.checks.map(c=>[c.stage,c.slot,c.minute]),[['Scheduled',0,0],['First half',5,6],['First half',10,10],['Half-time',45,45],['Second half',45,46]]);
 assert.deepEqual(done.observedHalfTime,[1,0]);
 assert.deepEqual(done.breakScore,[1,0]);
 assert.deepEqual(done.prediction,original.prediction);
 h.set(row(3,4,0),115);
 assert.equal((await h.request()).results[0].status,'result conflict');
 assert.equal(h.read('results/Match001').hg,3);
 assert.deepEqual(await h.request(path),done);
});
test('Concurrent collection selects one immutable original and one checkpoint',async()=>{
 const h=harness();
 const responses=await Promise.all([h.request(),h.request()]);
 assert.equal(responses.filter(x=>x.results[0].status==='forecast saved').length,1);
 const r=h.read('open/Match001');
 assert.deepEqual(h.read('checks/Match001/Scheduled-0'),r.initialCheck);
 assert.deepEqual(r.initialCheck.prediction,r.prediction);
});
test('Duplicate conflicts, missing history, stale schedule and live-only records stay out of pre-match grades',async()=>{
 const h=harness();
 h.set(row(1)+'~'+row(3,1,2),-60);
 assert.equal((await h.request()).results[0].status,'fixture identity conflict');
 h.set(row(1),-45,history.replace('Home1','Other'));
 assert.equal((await h.request()).results[0].reason,'home history unavailable');
 h.set(row(1),1);
 assert.match((await h.request()).results[0].reason,/kickoff passed/);
 assert.equal(h.db.has('open/Match001'),false);
 h.set(row(12),4);await h.request();
 h.set(row(3,1,0),110);
 const v=(await h.request()).results[0];
 assert.equal(v.status,'result archived without eligible forecast');
 assert.equal(v.comparison,undefined);
 assert.equal(h.read('done/Match001').stage,'First half');
});
test('Receipt check avoids the full model scan',async()=>{
 const r=await harness().request('/api/qa?receipts=1','GET');
 assert.equal(r.pending.count,0);assert.equal(r.diagnostics,undefined);
});

test('A corrected half-time score is reported while the original archive and final grade are preserved',async()=>{
 const h=harness();
 await h.request();
 h.set(row(3,3,0,'¬BC÷2¬BD÷0'),110);
 assert.equal((await h.request()).results[0].status,'graded');
 const original=await h.request('/api/audit/Match001');
 h.set(row(3,3,0,'¬BC÷1¬BD÷0'),111);
 const result=(await h.request()).results[0];
 assert.equal(result.status,'graded');
 assert.equal(result.comparison.finalScore,'3-0');
 assert.deepEqual(result.halfTimeConflict,{archived:[1,0],incoming:[2,0],
  archivedSource:'score-minus-second',incomingSource:'score-minus-second'});
 assert.deepEqual(await h.request('/api/audit/Match001'),original);
 assert.equal(h.read('results/Match001').breakHome,1);
 h.set(row(3,3,0),112);
 assert.equal((await h.request()).results[0].halfTimeConflict,undefined);
});

test('Archive audit recovers a saved regulation result after the fixture leaves the feed',async()=>{
 const h=harness(),path='/api/audit/Match001';
 await h.request();
 const original=h.read('open/Match001');
 h.faults.add('done/Match001');
 h.set(row(3,2,0,'¬BC÷1¬BD÷0'),110);
 assert.equal((await h.request()).results[0].status,'retry next run');
 const result=h.read('results/Match001');
 h.set(row(1,0,0,'','Match002'),120);
 const stale={...result,start:result.start+3600};
 h.db.set('results/Match001',{value:JSON.stringify(stale)});
 assert.equal((await h.request(path)).final,undefined);
 h.db.set('results/Match001',{value:JSON.stringify(result)});
 const settled=await h.request(path);
 assert.deepEqual(settled.final,[2,0]);
 assert.deepEqual(settled.prediction,original.prediction);
 assert.deepEqual(h.read('results/Match001'),result);
 assert.deepEqual(await h.request(path),settled);
 assert.equal(h.db.has('open/Match001'),false);
});

test('An audit completes interrupted learning writes after the final is already saved',async()=>{
 const h=harness(),path='/api/audit/Match001';
 await h.request();
 const sample='samples/'+String(9999999999-kickoff).padStart(10,'0')+'/Match001';
 h.faults.add(sample);
 h.set(row(3,2,0,'¬BC÷1¬BD÷0'),110);
 assert.equal((await h.request()).results[0].status,'retry next run');
 const final=h.read('done/Match001');
 assert.ok(h.db.has('open/Match001'));
 assert.ok(!h.db.has(sample));
 h.set(row(1,0,0,'','Match002'),120);
 const result=await h.request(path);
 assert.deepEqual(result.final,final.final);
 assert.equal(result.settledAt,final.settledAt);
 assert.deepEqual(h.read('done/Match001'),final);
 assert.ok(h.db.has(sample));
 assert.ok(!h.db.has('open/Match001'));
 assert.deepEqual(await h.request(path),result);
});

test('Disagreeing duplicate half-time scores do not change the regulation grade',async()=>{
 const first=row(3,3,0,'¬BC÷2¬BD÷0'),second=row(3,3,0,'¬BC÷1¬BD÷0');
 for(const feed of [first+'~'+second,second+'~'+first,first+'~'+second+'~'+first]){
  const h=harness();
  await h.request();
  h.set(feed,110);
  const batch=await h.request();
  assert.equal(batch.results.length,1);
  assert.equal(batch.results[0].status,'graded');
  const settled=await h.request('/api/audit/Match001');
  assert.deepEqual(settled.final,[3,0]);
  assert.deepEqual(settled.breakScore,[null,null]);
  assert.equal(settled.breakSource,null);
 }
});
