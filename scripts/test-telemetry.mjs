import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {TextEncoder,TextDecoder} from 'node:util';

const calls=[];
const context={
  crypto:webcrypto,TextEncoder,URL,AbortSignal,Uint8Array,DataView,BigInt,Date,console,
  fetch:async (url,options)=>{
    calls.push({url:String(url),options});
    return {ok:true,status:200,arrayBuffer:async()=>new Uint8Array().buffer};
  }
};
vm.runInNewContext(fs.readFileSync('telemetry/server.mjs','utf8')+
  '\n globalThis.testHooks={evaluateForecast,exportForecastTrace};',context);
const {evaluateForecast,exportForecastTrace}=context.testHooks;
const input={fixture:'04LowRUP',currentScore:[0,0]};
const good={home:2,away:1,exactScoreProbability:.09};
const bad={home:2,away:1,exactScoreProbability:1.2};
assert.equal(evaluateForecast(input,good).scoreConsistency,true);
assert.equal(evaluateForecast(input,good).probabilityValidity,true);
assert.equal(evaluateForecast(input,bad).probabilityValidity,false,
  'A deliberately invalid probability MUST fail the evaluation');
assert.equal(evaluateForecast(input,{...good,home:-1}).scoreConsistency,false);
const result=await exportForecastTrace(
  {NEATLOGS_API_KEY:'test-only',NEATLOGS_ENDPOINT:'https://collector.example',
   NEATLOGS_PROJECT:'goalpulse-test'},
  {name:'GoalPulse browser forecast',input,output:bad,
   children:[{name:'Forecast probability validity',kind:'guardrail',
     passed:false,input:bad.exactScoreProbability,output:bad}]}
);
assert.equal(result.exported,true);
assert.equal(result.detectorsVerified,false);
assert.match(result.traceId,/^[0-9a-f]{32}$/);
assert.equal(calls[0].url,'https://collector.example/v1/traces');
assert.equal(calls[0].options.headers['Content-Type'],'application/x-protobuf');
assert.equal(calls[0].options.headers['x-api-key'],'test-only');
assert.ok(calls[0].options.body.length>100);

// Decode the OTLP body and check the guardrail result arrives as AnyValue.bool_value (field 2),
// not int_value (field 3): NeatLogs reads neatlogs.guardrail.passed as a boolean.
function readFields(bytes){
  const out=[];let i=0;
  const varint=()=>{let v=0,m=1,b;do{b=bytes[i++];v+=(b&127)*m;m*=128}while(b&128);return v};
  while(i<bytes.length){
    const tag=varint(),field=Math.floor(tag/8),wire=tag%8;
    if(wire===0)out.push({field,wire,value:varint()});
    else if(wire===1){out.push({field,wire,value:bytes.slice(i,i+8)});i+=8}
    else if(wire===2){const n=varint();out.push({field,wire,value:bytes.slice(i,i+n)});i+=n}
    else throw new Error('Unexpected wire type '+wire);
  }
  return out;
}
const sub=(fields,n)=>fields.filter(f=>f.field===n).map(f=>readFields(f.value));
const text=b=>new TextDecoder().decode(b);
const spans=sub(readFields(Uint8Array.from(calls[0].options.body)),1)
  .flatMap(rs=>sub(rs,2)).flatMap(ss=>sub(ss,2));
const guardrail=spans.find(s=>s.some(f=>f.field===5&&text(f.value)==='Forecast probability validity'));
assert.ok(guardrail,'guardrail span exported');
const attrs=Object.fromEntries(sub(guardrail,9).map(kv=>[
  text(kv.find(f=>f.field===1).value),readFields(kv.find(f=>f.field===2).value)[0]]));
assert.deepEqual(attrs['neatlogs.guardrail.passed'],{field:2,wire:0,value:0},
  'neatlogs.guardrail.passed MUST be encoded as bool_value=false');
assert.equal(attrs['neatlogs.span.kind'].field,1,'span kind stays a string');
console.log('Telemetry self-test passed: valid/invalid evaluation + mocked OTLP export, guardrail.passed encoded as bool');
