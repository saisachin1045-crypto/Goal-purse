const memory=new Map();
async function readFeed(key,ttl,parse,env){
  const prior=memory.get(key);
  if(prior && Date.now()-prior.at<ttl) return prior;
  const response=await fetch('https://global.flashscore.ninja/2/x/feed/'+key,{headers:{'x-fsign':env.FLASHSCORE_FSIGN,'Referer':'https://www.flashscore.com/','Accept':'*/*'},cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(!response.ok) throw Error('Flashscore returned HTTP '+response.status);
  const body=await response.text();
  if(body.trimStart().startsWith('<')) throw Error('Unexpected Flashscore response');
  const result={at:Date.now(),data:parse(body)};
  if(memory.size>256) memory.clear();
  memory.set(key,result);
  return result;
}
export default {async fetch(request,env,ctx){
  const path=new URL(request.url).pathname;
  if(path in assets) return new Response((path==='/live.js'?browserTraceConfig(env):'')+assets[path],{headers:{'Content-Type':path.endsWith('.js')?'text/javascript; charset=utf-8':'text/html; charset=utf-8'}});
  if(path==='/api/qa' && request.method==='GET')return qaStatus(env,new URL(request.url).searchParams.get('receipts')==='1');
  if(path==='/api/telemetry/forecast' && request.method==='POST'){
    const origin=request.headers.get('Origin');
    const ownOrigin=new URL(request.url).origin;
    const fetchSite=request.headers.get('Sec-Fetch-Site');
    if((origin && origin!==ownOrigin)||(fetchSite && !['same-origin','none'].includes(fetchSite)))
      return Response.json({error:'Cross-origin telemetry denied'},{status:403});
    if(!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json'))
      return Response.json({error:'Expected JSON telemetry'},{status:415});
    if(Number(request.headers.get('Content-Length')||0)>8192)
      return Response.json({error:'Telemetry payload too large'},{status:413});
    let data;
    try {
      const raw=await request.text();
      if(raw.length>8192)return Response.json({error:'Telemetry payload too large'},{status:413});
      data=JSON.parse(raw);
    } catch {return Response.json({error:'Invalid JSON'},{status:400})}
    const input=data?.input,output=data?.output;
    if(!input || typeof input!=='object'||Array.isArray(input)||!output||typeof output!=='object'||
       typeof input.fixture!=='string'||!/^[A-Za-z0-9]{6,12}$/.test(input.fixture)||
       !Array.isArray(input.currentScore)||input.currentScore.length!==2||
       !input.currentScore.every(x=>Number.isInteger(x)&&x>=0&&x<100)||
       !Number.isInteger(output.home)||!Number.isInteger(output.away)||
       !Number.isFinite(output.exactScoreProbability)||
       output.home<0||output.home>100||output.away<0||output.away>100)
      return Response.json({error:'Invalid forecast telemetry fields'},{status:400});
    const validationStart=Date.now();
    const evaluations=evaluateForecast(input,output);
    const validationEnd=Date.now();
    const supplied=data.timing;
    const forecastTiming=supplied && Number.isFinite(supplied.start) && Number.isFinite(supplied.end) &&
      supplied.end>=supplied.start && supplied.end-supplied.start<=60000 &&
      Math.abs(validationStart-supplied.end)<=300000 ? {start:supplied.start,end:supplied.end} : null;
    const timing={start:Math.min(forecastTiming?.start??validationStart,validationStart),end:Math.max(forecastTiming?.end??validationEnd,validationEnd)};
    const result=await exportForecastTrace(env,{
      name:'GoalPulse browser forecast',input,output,timing,forecastTiming,
      qaCase:Object.hasOwn(qaCases,data.qaCase)?data.qaCase:null,
      children:[
        {name:'Forecast score consistency',kind:'guardrail',
          input:{currentScore:{home:input.currentScore[0],away:input.currentScore[1]},predictedScore:{home:output.home,away:output.away}},
          output:{passed:evaluations.scoreConsistency,rule:'Predicted scores must be integers at least as large as the current scores',reason:evaluations.scoreConsistency?'Prediction is consistent with the current score':'Prediction is below the current score or is invalid'},
          passed:evaluations.scoreConsistency,timing:{start:validationStart,end:validationEnd}},
        {name:'Forecast probability validity',kind:'guardrail',
          input:{exactScoreProbability:output.exactScoreProbability,unit:'fraction',allowedRange:[0,1]},
          output:{passed:evaluations.probabilityValidity,rule:'Probability must be a finite number between 0 and 1',reason:evaluations.probabilityValidity?'Probability is within range':'Probability is outside the allowed range'},
          passed:evaluations.probabilityValidity,timing:{start:validationStart,end:validationEnd}}
      ]
    });
    const qaCase=Object.hasOwn(qaCases,data.qaCase)?data.qaCase:null;
    const expected=qaCase?qaCases[qaCase]:null;
    const evidence={at:Date.now(),sourceCommit:typeof SOURCE_COMMIT==='undefined'?'development':SOURCE_COMMIT,
      input,output,evaluations,qaCase,expected,
      checksMatchExpected:expected?Object.keys(expected).every(k=>evaluations[k]===expected[k]):null,
      forecastDurationMs:forecastTiming?forecastTiming.end-forecastTiming.start:null,
      timingSource:forecastTiming?'browser-reported':'server-validation',...result,evalsVerified:false};
    const evidenceSaved=await saveTelemetryEvidence(env,evidence);
    return Response.json({...evidence,evidenceSaved},{status:result.exported?200:502,headers:{'Cache-Control':'no-store'}});
  }
  if(/^\/api\/audit\/[A-Za-z0-9]{6,12}$/.test(path)&&request.method==='POST'){
   try{
    const events=[],start=Date.now(),id=path.split('/').pop();
    const response=await audit(env?.BUCKET,id,env,events);
    if(events.length){
     const send=exportForecastTrace(env,{name:'GoalPulse forecast audit',input:{fixture:id},output:{events:events.length},children:events,timing:{start,end:Date.now()},timingSource:'server-archive'},{background:true});
     if(ctx?.waitUntil)ctx.waitUntil(send);else await send;
    }
    return response;
   }catch{return Response.json({error:'Forecast archive unavailable'},{status:503})}
  }
  if(/^\/api\/stats\/[A-Za-z0-9]{6,12}$/.test(path)){
   try{
    const id=path.split('/').pop();
    const [feed,stats]=await Promise.all([readFeed('f_1_0_0_en_1',2000,fixtures,env),readFeed('df_st_1_'+id,15000,matchStats,env)]);
    const m=feed.data.find(g=>g.id===id);
    return Response.json({id,at:stats.at,data:stats.data,score:m?[m.hg,m.ag]:[],stage:m?.stage},{headers:{'Cache-Control':'no-store'}});
   }catch{return Response.json({error:'Live statistics unavailable'},{status:503})}
  }
  if(path==='/api/backfill-form'&&request.method==='POST'){
   const result=await backfillForm(env.BUCKET,new URL(request.url).searchParams.get('after'));
   return Response.json(result);
  }
  if(path==='/api/collect'&&request.method==='POST'){
   const after=new URL(request.url).searchParams.get('after')||'';
   if(!/^[a-zA-Z0-9]{0,12}$/.test(after))return Response.json({error:'Invalid cursor'},{status:400});
   try{
    const events=[],start=Date.now();
    const liveOnly=new URL(request.url).searchParams.get('live')==='1';
    const result=await sweep(env?.BUCKET,after,env,events,liveOnly);
    const summary=result.results.reduce((counts,row)=>(counts[row.status]=(counts[row.status]||0)+1,counts),{});
    // A collector problem must not turn a successful archival operation into a failure.
    let telemetry;
    try{
     telemetry=await exportForecastTrace(env,{name:'GoalPulse forecast collection',input:{after,fixtureCount:result.results.length},
      output:{statuses:summary,next:result.next,feedTotal:result.total},timing:{start,end:Date.now()},timingSource:'server-collection',
      children:[...events,...result.results.map(row=>({name:row.comparison?'Compare forecast with final score':'Process fixture',input:{fixture:row.id},output:{status:row.status,...row.comparison}}))]},{background:true});
    }catch{telemetry={exported:false,error:'Telemetry export unavailable'}}
    const pending=retryQueuedTraces(env);
    if(ctx?.waitUntil)ctx.waitUntil(pending);else await pending;
    return Response.json({...result,telemetry},{headers:{'Cache-Control':'no-store'}})}
   catch{return Response.json({error:'Collection unavailable'},{status:503})}
  }
  let key,parse,ttl;
  if(path==='/api/live'||path==='/api/fixtures'){ key='f_1_0_0_en_1';parse=fixtures;ttl=2000; }
  else if(/^\/api\/history\/[A-Za-z0-9]{6,12}$/.test(path)){key='df_hh_1_'+path.split('/').pop();parse=previous;ttl=1800000;}
  else return new Response('Page not found',{status:404});
  function project(result){
    if(path!=='/api/live') return result;
    return {...result,data:result.data.filter(m=>(m.status??'live')==='live')};
  }
  try {const fresh=await readFeed(key,ttl,parse,env);
   if(path.startsWith('/api/history/')&&env?.BUCKET){
    const fixturesFeed=await readFeed('f_1_0_0_en_1',2000,fixtures,env);
    const match=fixturesFeed.data.find(m=>m.id===path.split('/').pop());
    return Response.json({...fresh,data:await archivedForm(env.BUCKET,match,fresh.data)},{headers:{'Cache-Control':'no-store'}});
   }
   if(key==='f_1_0_0_en_1'&&env?.BUCKET&&ctx&&Date.now()-lastReconcile>60000){
    lastReconcile=Date.now();
    ctx.waitUntil((async()=>{
     const events=[],start=Date.now();
     await reconcile(env.BUCKET,fresh.data,events);
     if(events.length)await exportForecastTrace(env,{name:'GoalPulse automatic settlement',input:{fixtureCount:fresh.data.length},
      output:{settled:events.length},children:events,timing:{start,end:Date.now()},timingSource:'server-settlement'},{background:true});
    })());
   }
   return Response.json(project(fresh),{headers:{'Cache-Control':'no-store'}});}
  catch(e){
    const last=memory.get(key)||backup[key];
    if(last) return Response.json(project({...last,stale:true,error:'Refresh unavailable'}), {headers:{'Cache-Control':'no-store'}});
    return Response.json({error:'Flashscore is unavailable. Try again shortly.'},{status:503});
  }
}};
