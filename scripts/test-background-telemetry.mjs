import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const map=new Map(), calls=[], waits=[];
const bucket={
 async get(key){const v=map.get(key);return v?{json:async()=>JSON.parse(v.value)}:null},
 async put(key,value,options){if(failSample&&key.startsWith('samples/'))throw Error('sample store unavailable');if(options?.onlyIf&&map.has(key))return null;map.set(key,{value,metadata:options?.customMetadata});return {}},
 async delete(key){map.delete(key)},
 async list({prefix='',limit=1000}={}){const rows=[...map].filter(([key])=>key.startsWith(prefix)).sort(([a],[b])=>a.localeCompare(b));return {objects:rows.slice(0,limit).map(([key,val])=>({key,customMetadata:val.metadata})),truncated:false}}
};
let mode='ok', feedStage='Scheduled', now=Date.now(), failSample=false, duplicateFeed=false, delayHistory=false;
class MockDate extends Date {static now(){return now}}
const start=Math.floor(now/1000)+3600;
const fixture=()=>({id:'Fixture1',home:'Home',away:'Away',homeId:'home',awayId:'away',start,hg:feedStage==='Finished'?2:0,ag:feedStage==='Finished'?1:0,breakHome:1,breakAway:0,league:'Synthetic league',status:feedStage==='Finished'?'finished':feedStage==='Second half'?'live':'upcoming',stage:feedStage});
const previous=()=>[{id:'History1',start:start-86400,home:'home',away:'away',hg:2,ag:1}];
const env={BUCKET:bucket,FLASHSCORE_FSIGN:'feed-test',NEATLOGS_API_KEY:'private-test',NEATLOGS_ENDPOINT:'https://collector.example/v1/traces'};
const context={console,crypto:webcrypto,TextEncoder,URL,AbortSignal,Response,Request,Date:MockDate,Map,assets:{},backup:{},fixtures:()=>duplicateFeed?[fixture(),fixture()]:[fixture()],previous,matchStats:()=>({}),
 fetch:async(url,options)=>{
 if(String(url).includes('collector.example')){
  assert.equal(String(url),'https://collector.example/v1/traces','must not append a duplicate path');
  calls.push(Array.from(options.body));
  return {ok:mode==='ok',status:mode==='ok'?200:mode==='permanent'?401:503,arrayBuffer:async()=>new Uint8Array().buffer};
 }
 assert.equal(options.headers['x-fsign'],'feed-test');if(delayHistory&&String(url).includes('df_hh_1_'))now=(start+1)*1000;return {ok:true,text:async()=>''};
 }};
vm.createContext(context);
vm.runInContext(['content/forecast.js','worker/audit.mjs','telemetry/server.mjs','worker/qa.mjs','worker/router.mjs'].map(p=>fs.readFileSync(p,'utf8')).join('\n').replace('export default {','globalThis.worker = {'),context);
const ctx={waitUntil:p=>waits.push(p)};
async function request(path,method='POST'){
 const r=await context.worker.fetch(new Request('https://example.test'+path,{method}),env,ctx);
 await Promise.all(waits.splice(0));return {status:r.status,data:await r.json()};
}
const first=await request('/api/audit/Fixture1');
assert.equal(first.status,200);assert.ok(first.data.prediction);assert.ok(map.has('open/Fixture1'));
assert.equal(first.data.fixture.league,'Synthetic league');assert.equal(first.data.model.version,'2');
assert.equal(calls.length,1,'new direct audit must export');
const saved=map.get('open/Fixture1').value;
await request('/api/audit/Fixture1');
assert.equal(calls.length,1,'read of existing original must not create duplicate event');
assert.equal(map.get('open/Fixture1').value,saved,'original remains immutable');
mode='transient';const collection=await request('/api/collect');
assert.equal(collection.status,200);assert.equal(collection.data.results[0].status,'forecast already archived');
assert.equal(collection.data.telemetry.exported,false);assert.equal(collection.data.telemetry.queued,true);
assert.equal(collection.data.telemetry.attempts,3);
assert.deepEqual(calls.at(-1),calls.at(-2));assert.deepEqual(calls.at(-2),calls.at(-3));
const pending=[...map].find(([k])=>k.startsWith('telemetry-pending-v1/'));
assert.ok(pending);const packet=JSON.parse(pending[1].value).packet;
mode='ok';now+=61000;
await request('/api/collect');
assert.ok(!map.has(pending[0]),'successful retry removes pending entry');
assert.ok(calls.some(w=>JSON.stringify(w)===JSON.stringify(packet.body)),'retry must reuse the exact packet');
feedStage='Finished';now=(start+7200)*1000;
duplicateFeed=true;
failSample=true;
const interrupted=await request('/api/collect');
assert.equal(interrupted.data.total,1,'collector total must count unique IDs');
assert.equal(interrupted.data.results.length,1,'duplicate feed IDs must be processed once');
assert.equal(interrupted.data.results[0].status,'retry next run');
assert.ok(map.has('open/Fixture1'),'retain original while derived settlement writes are pending');
const firstFinal=map.get('done/Fixture1').value;
failSample=false;
const settlement=await request('/api/collect');
assert.equal(map.get('done/Fixture1').value,firstFinal,'retry must reuse the persisted final');
assert.equal(settlement.status,200);assert.equal(settlement.data.results[0].status,'graded');
assert.ok(map.has('done/Fixture1'));assert.equal(map.has('open/Fixture1'),false);
assert.deepEqual(JSON.parse(map.get('done/Fixture1').value).prediction,JSON.parse(saved).prediction);
const sample=[...map].find(([key])=>key.startsWith('samples/'));
assert.equal(JSON.parse(sample[1].metadata.example).settledAt,now);
const settledAt=JSON.parse(map.get('done/Fixture1').value).settledAt;
await request('/api/collect');
assert.equal(JSON.parse(map.get('done/Fixture1').value).settledAt,settledAt,'repeat collection must not rewrite a settled record');
const before=calls.length;mode='permanent';const permanent=await request('/api/collect');
assert.equal(permanent.status,200);assert.equal(permanent.data.telemetry.attempts,1);
assert.equal(permanent.data.telemetry.queued,undefined);assert.equal(calls.length,before+1);
const qa=await request('/api/qa','GET');
assert.equal(qa.status,200);assert.ok(qa.data.background.some(r=>r.source==='retry'&&r.exported));
assert.equal(qa.data.pending.count,0);assert.ok(!JSON.stringify(qa.data).includes('private-test'));
console.log('Background tests passed: direct audit, immutable original, collection, retry packet identity, queue recovery, settlement, permanent failure, QA receipt visibility.');

map.clear();
feedStage='Scheduled';
duplicateFeed=false;
now=(start-1)*1000;
// Expire caches while keeping the synthetic kickoff in the future.
vm.runInContext('memory.clear()',context);
delayHistory=true;
const crossed=await request('/api/audit/Fixture1');
assert.equal(crossed.data,null);
assert.equal(map.has('open/Fixture1'),false,'a forecast computed after kickoff must not be locked as pre-match');
assert.equal(map.has('checks/Fixture1/Scheduled-0'),false);
console.log('Archive regression passed: deduplication, recoverable writes, and kickoff crossing.');

delayHistory=false;
feedStage='Second half';
now=(start+65*60)*1000;
vm.runInContext('memory.clear()',context);
const live=await request('/api/collect');
assert.equal(live.data.results[0].status,'checkpoint saved','a live-only record is not a pre-match lock');
const liveOriginal=map.get('open/Fixture1').value;
assert.equal(JSON.parse(liveOriginal).stage,'Second half');
await request('/api/collect');
assert.equal(map.get('open/Fixture1').value,liveOriginal,'the live baseline remains immutable');
now=(start+115*60)*1000;
const late=await request('/api/collect');
assert.equal(late.data.results[0].status,'forecast unavailable');
assert.equal(late.data.results[0].reason,'live clock beyond estimated regulation');
assert.equal(map.get('open/Fixture1').value,liveOriginal);
console.log('Live regression passed: checkpoint capture, immutable baseline, and explicit clock coverage.');
