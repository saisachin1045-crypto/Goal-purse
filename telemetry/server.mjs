// Minimal OTLP protobuf trace exporter for the worker runtime. No client-side credentials.
const utf8 = new TextEncoder();
function pbVarint(value) {
  const out = [];
  while (value >= 128) {out.push((value & 127) | 128); value = Math.floor(value / 128);}
  out.push(value); return out;
}
function pbBytes(field, bytes) {return [field * 8 + 2, ...pbVarint(bytes.length), ...bytes];}
function pbText(field, value) {return pbBytes(field, utf8.encode(String(value)));}
function pbAttribute(name, value) {
  const inner = typeof value === 'boolean' ? [16, value ? 1 : 0] :
    typeof value === 'number' && Number.isFinite(value) ? (() => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setFloat64(0, value, true); return [33, ...b];
    })() : pbText(1, typeof value === 'string' ? value : JSON.stringify(value));
  return [...pbText(1, name), ...pbBytes(2, inner)];
}
function pbTimestamp(field, millis) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(Math.round(millis * 1000000)), true);
  return [field * 8 + 1, ...bytes];
}
function hex(bytes) {return Array.from(bytes,x=>x.toString(16).padStart(2,'0')).join('');}
function evaluateForecast(input, output) {
  const current = input?.currentScore;
  const scoreConsistency = Array.isArray(current) && current.length === 2 &&
    current.every(x => Number.isInteger(x) && x >= 0) &&
    Number.isInteger(output?.home) && Number.isInteger(output?.away) &&
    output.home >= current[0] && output.away >= current[1];
  const probabilityValidity = typeof output?.exactScoreProbability === 'number' &&
    Number.isFinite(output.exactScoreProbability) &&
    output.exactScoreProbability >= 0 && output.exactScoreProbability <= 1;
  return {scoreConsistency, probabilityValidity};
}
function encodeForecastTrace(env, trace) {
  const traceId = crypto.getRandomValues(new Uint8Array(16));
  const rootId = crypto.getRandomValues(new Uint8Array(8));
  const at = Date.now();
  const rootTiming = trace.timing || {start:at,end:at};
  const attributes = (values) => Object.entries(values).flatMap(([k,v])=>pbBytes(9,pbAttribute(k,v)));
  function span(name,id,parent,values,timing=rootTiming) {
    return pbBytes(2, [
      ...pbBytes(1,traceId), ...pbBytes(2,id),
      ...(parent ? pbBytes(4,parent) : []), ...pbText(5,name),
      ...pbTimestamp(7,timing.start),...pbTimestamp(8,timing.end),
      ...attributes(values),...pbBytes(15,[24,1]) // OTLP Status.code = OK (field 3)
    ]);
  }
  let spans = span(trace.name,rootId,null,{
    'neatlogs.span.kind':'workflow','input.value':JSON.stringify(trace.input ?? {}),
    'output.value':JSON.stringify(trace.output ?? {}),
    'service.version':'goalpulse-telemetry-v5',
    'goalpulse.algorithm.name':'Poisson score forecast with form and live adjustments',
    'goalpulse.algorithm.version':'1',
    'goalpulse.source.commit':typeof SOURCE_COMMIT==='undefined'?'development':SOURCE_COMMIT,
    'goalpulse.llm.used':false,
    ...(trace.qaCase?{'goalpulse.qa.case':trace.qaCase}:{}),
    'goalpulse.usage.applicability':'No LLM tokens or inference charges',
    'goalpulse.timing.source':trace.forecastTiming?'browser-reported':trace.timingSource||'server-validation',
    ...(trace.forecastTiming?{'goalpulse.forecast.duration_ms':trace.forecastTiming.end-trace.forecastTiming.start}:{})
  });
  for (const item of trace.children || []) {
    const kind = item.kind || 'workflow';
    const values = {
      'neatlogs.span.kind':kind,
      'input.value':JSON.stringify(item.input ?? {}),
      'output.value':JSON.stringify(item.output ?? {})
    };
    if (typeof item.passed === 'boolean') {
      values['neatlogs.guardrail.passed'] = item.passed;
      values['goalpulse.evaluation.passed'] = item.passed;
    }
    spans.push(...span(item.name,crypto.getRandomValues(new Uint8Array(8)),rootId,values,item.timing || rootTiming));
  }
  const resource = pbBytes(1,pbAttribute('service.name',env.NEATLOGS_PROJECT || 'goalpulse'));
  const scopeSpans = pbBytes(2,spans);
  const body = Uint8Array.from(pbBytes(1,[...pbBytes(1,resource),...scopeSpans]));
  return {traceId:hex(traceId),body:Array.from(body),name:trace.name};
}
// Retry transient HTTP/network failures using exactly the same trace and span IDs.
// Permanent failures and ambiguous/partial responses must not be blindly retried.
async function sendEncodedTrace(env,packet,maxAttempts=3) {
 const base={exported:false,traceId:packet.traceId,collectorAccepted:false,detectorsVerified:false};
 if(!env?.NEATLOGS_API_KEY||!env?.NEATLOGS_ENDPOINT)
  return {...base,retryable:true,attempts:0,error:'Neatlogs server configuration missing'};
 let endpoint;
 try{
  endpoint=new URL(env.NEATLOGS_ENDPOINT);
  if(endpoint.protocol!=='https:')throw Error('HTTPS required');
  const pathname=endpoint.pathname.replace(/\/$/,'');
  endpoint.pathname=pathname.endsWith('/v1/traces')?pathname:pathname+'/v1/traces';
 }catch{return {...base,retryable:false,attempts:0,error:'Invalid Neatlogs HTTPS endpoint'}}
 let result;
 for(let attempt=1;attempt<=maxAttempts;attempt++){
  try{
   const response=await fetch(endpoint.toString(),{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(3000),
    headers:{'x-api-key':env.NEATLOGS_API_KEY,'Content-Type':'application/x-protobuf'},
    body:Uint8Array.from(packet.body)
   });
   if(!response.ok){
    const retryable=response.status===408||response.status===425||response.status===429||response.status>=500;
    result={...base,attempts:attempt,retryable,error:'Neatlogs OTLP HTTP '+response.status};
   }else{
    const receipt=new Uint8Array(await response.arrayBuffer());
    if(receipt.length)return {...base,attempts:attempt,retryable:false,error:'Neatlogs OTLP response requires partial-success inspection'};
    console.info('Neatlogs OTLP accepted',packet.traceId);
    return {...base,exported:true,collectorAccepted:true,attempts:attempt,retryable:false};
   }
  }catch{result={...base,attempts:attempt,retryable:true,error:'Neatlogs network or timeout failure'}}
  if(!result.retryable||attempt===maxAttempts)break;
  // Avoid monopolizing the Worker or exceeding the browser request deadline.
  if(typeof setTimeout==='function')await new Promise(resolve=>setTimeout(resolve,attempt*200));
 }
 console.warn('Neatlogs trace delivery failed',packet.traceId,result.error);
 return result;
}
const TRACE_PENDING='telemetry-pending-v1/';
const TRACE_RECEIPTS='telemetry-background-v1/';
async function writeBackgroundReceipt(env,packet,result,source){
 if(!env?.BUCKET)return false;
 try{
  await env.BUCKET.put(TRACE_RECEIPTS+String(9999999999999-Date.now()).padStart(13,'0')+'-'+packet.traceId,
   JSON.stringify({at:Date.now(),workflow:packet.name,source,...result}));
  return true;
 }catch{return false}
}
async function exportForecastTrace(env,trace,{background=false}={}){
 const packet=encodeForecastTrace(env||{},trace);
 let result=await sendEncodedTrace(env,packet);
 if(result.retryable&&env?.BUCKET){
  try{
   await env.BUCKET.put(TRACE_PENDING+packet.traceId,JSON.stringify({packet,rounds:0,nextAt:Date.now()+60000}));
   result={...result,queued:true};
  }catch{result={...result,queued:false,queueError:'Retry queue storage unavailable'}}
 }
 if(background)result={...result,evidenceSaved:await writeBackgroundReceipt(env,packet,result,'background')};
 return result;
}
// Bound recovery work per request. Retain the same encoded packet across runs.
async function retryQueuedTraces(env,limit=2){
 if(!env?.BUCKET)return [];
 const receipts=[];
 try{
  const page=await env.BUCKET.list({prefix:TRACE_PENDING,limit:Math.max(limit,20)});
  for(const object of page.objects.filter(x=>x.key.startsWith(TRACE_PENDING))){
   if(receipts.length>=limit)break;
   const stored=await readObject(env.BUCKET,object.key);
   if(!stored||stored.nextAt>Date.now())continue;
   const {packet}=stored;
   let result=await sendEncodedTrace(env,packet,1);
   const rounds=stored.rounds+1;
   if(result.exported||!result.retryable||rounds>=8){
    // Save the final accepted/dead-letter outcome before removing the queue entry.
    if(await writeBackgroundReceipt(env,packet,{...result,queued:false,exhausted:rounds>=8&&!result.exported},'retry'))
     await env.BUCKET.delete(object.key);
    else result={...result,queued:true,queueError:'Receipt storage unavailable'};
   }else{
    await env.BUCKET.put(object.key,JSON.stringify({packet,rounds,nextAt:Date.now()+Math.min(3600000,60000*2**rounds)}));
    result={...result,queued:true};
    await writeBackgroundReceipt(env,packet,result,'retry');
   }
   receipts.push(result);
  }
 }catch{receipts.push({exported:false,error:'Pending telemetry queue unavailable'})}
 return receipts;
}
function browserTraceConfig() {return '';}
