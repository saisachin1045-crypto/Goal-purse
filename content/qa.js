const el=id=>document.getElementById(id);
let snapshot=null,sessionResults=[];
const cases=[
 {name:'valid-probability',label:'Valid probability · 0.5',input:{fixture:'QAValid1',currentScore:[0,0]},output:{home:2,away:1,exactScoreProbability:.5},expected:{scoreConsistency:true,probabilityValidity:true}},
 {name:'invalid-probability',label:'Invalid probability · 1.2',input:{fixture:'QAInvalid1',currentScore:[0,0]},output:{home:2,away:1,exactScoreProbability:1.2},expected:{scoreConsistency:true,probabilityValidity:false}},
 {name:'score-regression',label:'Score below current score',input:{fixture:'QAScore1',currentScore:[2,1]},output:{home:1,away:1,exactScoreProbability:.5},expected:{scoreConsistency:false,probabilityValidity:true}}
];
function node(tag,text,cls){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n}
const verdict=v=>v===true?'Pass':v===false?'Fail':'Missing';
const checks=v=>v?verdict(v.scoreConsistency)+' / '+verdict(v.probabilityValidity):'Missing';
function table(headers,rows){const t=node('table'),head=node('tr');headers.forEach(x=>head.append(node('th',x)));t.append(head);rows.forEach(row=>{const tr=node('tr');row.forEach(x=>tr.append(node('td',String(x))));t.append(tr)});return t}
function render(){
 if(!snapshot)return;
 const h=el('health');h.replaceChildren();
 for(const [key,label] of Object.entries({collectorEndpoint:'Collector endpoint',collectorCredential:'Collector credential',feedCredential:'Match feed credential',storage:'Evidence storage'})){
  const c=node('div',label,'card');c.append(node('strong',snapshot.configuration[key]?'Configured':'Missing',snapshot.configuration[key]?'good':'bad'));h.append(c);
 }
 const latest=snapshot.records[0];const c=node('div','Latest recorded export','card');c.append(node('strong',latest?(latest.exported?'Accepted':'Failed'):'No evidence',latest?.exported?'good':'muted'));h.append(c);
 const pending=snapshot.pending;
 el('pending').textContent=snapshot.backgroundError||(pending?'Pending retries: '+pending.count+(pending.truncated?' (at least)':''):'Retry queue status unavailable');
 const background=snapshot.background||[];
 el('background').replaceChildren(background.length?table(['Recorded','Workflow','Delivery','Attempts','Trace ID'],background.map(r=>[new Date(r.at).toLocaleString(),r.workflow,r.exported?'Accepted':r.queued?'Queued':r.error||'Not confirmed',r.attempts??'—',r.traceId||'—'])):node('p','No background delivery receipts yet.'));
 const diagnostics=el('diagnostics'),d=snapshot.diagnostics;diagnostics.replaceChildren();
 if(!d?.available)diagnostics.append(node('p',d?.reason||'Archive diagnostics unavailable.','bad'));
 else{
  const locked=d.locked,fmt=value=>value==null?'Unavailable':(100*value).toFixed(2)+'%';
  diagnostics.append(table(['Archive','Settled forecasts','Exact hits','Exact accuracy','Mean goal error'],[['Locked originals',locked.graded,locked.hits,fmt(locked.accuracy),locked.meanAbsoluteGoalError?.toFixed(3)??'Unavailable'],...Object.entries(d.shadows||{}).map(([name,value])=>['Shadow · '+name,value.graded,value.hits,fmt(value.accuracy),value.meanAbsoluteGoalError?.toFixed(3)??'Unavailable'])]));
  const e=d.chronologicalEvaluation;
  if(!e?.available)diagnostics.append(node('p','Out-of-sample adjustment unavailable: '+(e?.reason||'insufficient evidence')+' Training '+(e?.training??'—')+' · validation '+(e?.validation??'—')+'.','notice'));
  else diagnostics.append(node('p','Untouched validation: baseline '+e.baseline.hits+'/'+e.baseline.graded+' ('+fmt(e.baseline.accuracy)+') · candidate '+e.candidate.hits+'/'+e.candidate.graded+' ('+fmt(e.candidate.accuracy)+') · '+e.percentagePointChange.toFixed(2)+' pp · '+(e.promote?'eligible for review':'not promoted')+'.','notice'));
  if(d.latest?.length)diagnostics.append(table(['Fixture','Stage','Predicted','Final','Residual','Result'],d.latest.map(r=>[r.id,r.stage,r.prediction.join('–'),r.final.join('–'),r.residual.join(' / '),r.hit?'Hit':'Miss'])));
 }
 el('algorithm').textContent=snapshot.algorithm;el('commit').textContent='Deployed source: '+snapshot.sourceCommit;
 const history=el('history');history.replaceChildren();
 if(snapshot.historyError)history.append(node('p',snapshot.historyError,'bad'));
 if(!snapshot.records.length)history.append(node('p','No stored receipts yet. Run the regression cases or generate a forecast in the match centre.'));
 for(const r of snapshot.records){const d=node('details');d.append(node('summary',new Date(r.at).toLocaleString()+' · '+(r.qaCase||r.input.fixture)+' · export '+(r.exported?'accepted':'failed')));d.append(node('p','Score check: '+verdict(r.evaluations?.scoreConsistency)+' · Probability check: '+verdict(r.evaluations?.probabilityValidity)));d.append(node('p','Forecast calculation: '+(r.forecastDurationMs==null?'Not measured':r.forecastDurationMs.toFixed(3)+' ms')+' · Trace ID: '+(r.traceId||'None returned')));d.append(node('pre',JSON.stringify(r,null,2)));history.append(d)}
 const groups=new Map();for(const r of snapshot.records){const g=groups.get(r.sourceCommit)||{count:0,accepted:0,tested:0,matched:0};g.count++;g.accepted+=Number(!!r.exported);if(r.qaCase){g.tested++;g.matched+=Number(r.checksMatchExpected===true)}groups.set(r.sourceCommit,g)}
 el('comparison').replaceChildren(groups.size?table(['Source commit','Receipts','Accepted exports','Regression checks matched'],[...groups].map(([k,v])=>[k.slice(0,12),v.count,v.accepted,v.matched+' / '+v.tested])):node('p','No deployment evidence yet.'));
}
async function refresh(){const r=await fetch('/api/qa',{cache:'no-store'});if(!r.ok)throw Error('Could not load telemetry health (HTTP '+r.status+').');snapshot=await r.json();render()}
function renderCases(){el('cases').replaceChildren(...sessionResults.map(r=>{const tr=node('tr');[r.label,checks(r.expected),checks(r.receipt?.evaluations),r.error||((r.matched)?'Matched expected':'Mismatch'),r.receipt?.collectorAccepted?'Accepted':r.receipt?.error||'Not confirmed'].forEach(v=>tr.append(node('td',v)));return tr}))}
el('run').onclick=async()=>{
 el('run').disabled=true;sessionResults=[];renderCases();el('status').textContent='Running controlled cases…';
 try{for(const c of cases){try{
 const response=await fetch('/api/telemetry/forecast',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({qaCase:c.name,input:c.input,output:c.output})});
 const receipt=await response.json();const matched=Object.keys(c.expected).every(k=>receipt.evaluations?.[k]===c.expected[k]);
 sessionResults.push({...c,httpStatus:response.status,receipt,matched});
 }catch(e){sessionResults.push({...c,error:e.message,matched:false})}renderCases()}
 await refresh();el('status').textContent=sessionResults.filter(r=>r.matched).length+'/3 regression checks matched; '+sessionResults.filter(r=>r.receipt?.collectorAccepted).length+'/3 exports accepted. '+sessionResults.filter(r=>r.receipt?.evidenceSaved).length+'/3 receipts stored.';
 }catch(e){el('status').textContent=e.message}finally{el('run').disabled=false}
};
el('refresh').onclick=async()=>{try{await refresh();el('status').textContent='Evidence refreshed.'}catch(e){el('status').textContent=e.message}};
el('download').onclick=()=>{
 const report={title:'GoalPulse QA evidence',generatedAt:new Date().toISOString(),reproduction:['Open /qa on the listed deployment.','Select Run 3 regression cases.','Compare expected and actual guardrails; inspect collector receipt and trace ID.'],severity:'Untriaged; assess impact before filing.',neatlogsExecution:'Unverified',sessionResults,snapshot};
 const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));const a=node('a');a.href=url;a.download='goalpulse-qa-evidence.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
refresh().then(()=>{el('status').textContent='Ready.'}).catch(e=>{el('status').textContent=e.message});
