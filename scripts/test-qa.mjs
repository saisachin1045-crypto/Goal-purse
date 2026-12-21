import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
execFileSync(process.execPath,['scripts/build.mjs'],{stdio:'inherit'});
const code=fs.readFileSync('dist/server/index.js','utf8');
const worker=(await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))).default;
const saved=new Map();let failWrite=false,failRead=false,collectorOk=true;
const bucket={put:async(k,v)=>{if(failWrite)throw Error('write');saved.set(k,v)},get:async k=>saved.has(k)?{json:async()=>JSON.parse(saved.get(k))}:null,list:async({prefix=''}={})=>{if(failRead)throw Error('read');return {objects:[...saved.keys()].filter(key=>key.startsWith(prefix)).sort().map(key=>({key})),truncated:false}}};
const env={BUCKET:bucket,NEATLOGS_API_KEY:'private-test-key',NEATLOGS_ENDPOINT:'https://collector.example',FLASHSCORE_FSIGN:'private-feed-key'};
const originalFetch=globalThis.fetch;
globalThis.fetch=async()=>({ok:collectorOk,status:collectorOk?200:503,arrayBuffer:async()=>new Uint8Array().buffer});
async function post(name,probability,score=[0,0],origin='https://example.test'){
 return worker.fetch(new Request('https://example.test/api/telemetry/forecast',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify({qaCase:name,input:{fixture:'QA471201',currentScore:score},output:{home:1,away:1,exactScoreProbability:probability}})}),env,{});
}
try{
 for(const [name,p,score] of [['valid-probability',.5,[0,0]],['invalid-probability',1.2,[0,0]],['score-regression',.5,[2,1]]]){
  const response=await post(name,p,score);const body=await response.json();assert.equal(response.status,200);assert.equal(body.checksMatchExpected,true);assert.equal(body.evidenceSaved,true);assert.equal(body.detectorsVerified,false);assert.equal(body.evalsVerified,false);
 }
 assert.equal(saved.size,3);
 for(let i=0;i<30;i++){
  const at=1_700_000_000_000+i*86_400_000;
  const record={id:'Archive'+String(i).padStart(4,'0'),at,settledAt:at+3_600_000,stage:'Scheduled',startScore:[0,0],referenceLeft:[1.2,1.1],review:{factors:[1,1]},prediction:[1,1],final:i%5===0?[2,1]:[1,1],lowScoreV1:[1,1]};
  saved.set('done/'+record.id,JSON.stringify(record));
 }
 const status=await worker.fetch(new Request('https://example.test/api/qa'),env,{});const raw=await status.text();assert.ok(!raw.includes('private-test-key'));assert.ok(!raw.includes('private-feed-key'));assert.equal(JSON.parse(raw).records.length,3);
 const qaBody=JSON.parse(raw);assert.equal(qaBody.diagnostics.records,30);assert.equal(qaBody.diagnostics.locked.graded,30);assert.equal(qaBody.diagnostics.latest.length,15);
 assert.equal((await post('valid-probability',.5,[0,0],'https://evil.example')).status,403);
 collectorOk=false;const rejected=await post('valid-probability',.5);assert.equal(rejected.status,502);assert.equal((await rejected.json()).evidenceSaved,true);
 failWrite=true;collectorOk=true;const unsaved=await post('valid-probability',.5);assert.equal(unsaved.status,200);assert.equal((await unsaved.json()).evidenceSaved,false);
 failRead=true;const unavailable=await worker.fetch(new Request('https://example.test/api/qa'),env,{});assert.match((await unavailable.json()).historyError,/could not/);
 const page=await worker.fetch(new Request('https://example.test/qa'),env,{});assert.equal(page.status,200);const pageHtml=await page.text();assert.match(pageHtml,/Forecast QA dashboard/);assert.match(pageHtml,/Forecast learning/);
 console.log('QA tests passed: cases, history, secrets excluded, origin rejection, collector/storage failure isolation, page route');
}finally{globalThis.fetch=originalFetch}
