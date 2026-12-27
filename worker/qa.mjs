const qaCases={
 'valid-probability':{scoreConsistency:true,probabilityValidity:true},
 'invalid-probability':{scoreConsistency:true,probabilityValidity:false},
 'score-regression':{scoreConsistency:false,probabilityValidity:true}
};
async function saveTelemetryEvidence(env,entry){
 if(!env?.BUCKET)return false;
 try{
  const key='qa-telemetry-v1/'+String(9999999999999-entry.at).padStart(13,'0')+'-'+crypto.randomUUID()+'.json';
  await env.BUCKET.put(key,JSON.stringify(entry));return true;
 }catch{return false}
}
function archivedExpected(record){
 const review=record?.review?.factors??[1,1];
 if(Array.isArray(record?.referenceLeft)&&record.referenceLeft.every(Number.isFinite))
  return record.referenceLeft.map((value,i)=>value*(review[i]??1));
 if(Array.isArray(record?.baseLeft)&&record.baseLeft.every(Number.isFinite))
  return record.baseLeft.map((value,i)=>value*(record.factors?.[i]??1)*(review[i]??1));
 return null;
}
function adjustedScore(record,factors=[1,1]){
 const expected=archivedExpected(record);
 if(!expected||!Array.isArray(record.startScore)||record.startScore.length!==2)return null;
 return expected.map((value,i)=>record.startScore[i]+Math.floor(Math.max(0,value*factors[i])));
}
function scoreMetrics(rows,predict){
 let hits=0,absoluteError=0,graded=0;
 for(const record of rows){
  const prediction=predict(record);
  if(!prediction||!Array.isArray(record.final)||record.final.length!==2)continue;
  graded++;hits+=Number(prediction[0]===record.final[0]&&prediction[1]===record.final[1]);
  absoluteError+=Math.abs(prediction[0]-record.final[0])+Math.abs(prediction[1]-record.final[1]);
 }
 return {hits,graded,accuracy:graded?hits/graded:null,meanAbsoluteGoalError:graded?absoluteError/(2*graded):null};
}
async function modelDiagnostics(bucket){
 if(!bucket)return {available:false,reason:'Forecast storage unavailable.'};
 let cursor,records=[];
 do{
  const page=await bucket.list({prefix:'done/',cursor,limit:500});
  const values=await Promise.all(page.objects.filter(x=>x.key.startsWith('done/')).map(x=>readObject(bucket,x.key)));
  records.push(...values.filter(record=>record?.id&&record?.prediction&&record?.final));
  cursor=page.truncated?page.cursor:undefined;
 }while(cursor&&records.length<2000)
 records=[...new Map(records.map(record=>[record.id,record])).values()].sort((a,b)=>(a.at??0)-(b.at??0));
 const latest=records.slice(-15).map(record=>({id:record.id,stage:record.stage,prediction:record.prediction,final:record.final,
  residual:[record.final[0]-record.prediction[0],record.final[1]-record.prediction[1]],hit:record.prediction.join()===record.final.join()}));
 const locked=scoreMetrics(records,record=>record.prediction);
 const shadows={lowScoreV1:scoreMetrics(records.filter(r=>r.lowScoreV1),r=>r.lowScoreV1),
  comparableV1:scoreMetrics(records.filter(r=>r.comparableV1?.score),r=>r.comparableV1.score)};
 if(records.length<25)return {available:true,records:records.length,locked,shadows,latest,
  chronologicalEvaluation:{available:false,reason:'At least 25 settled forecasts are required.'}};
 const validation=records.slice(-Math.max(5,Math.floor(records.length*.2)));
 const validationStart=Math.min(...validation.map(r=>r.at??Infinity));
 const training=records.slice(0,-validation.length).filter(r=>r.settledAt&&r.settledAt<validationStart&&archivedExpected(r));
 const comparableValidation=validation.filter(r=>archivedExpected(r));
 if(training.length<20||comparableValidation.length<5)return {available:true,records:records.length,locked,shadows,latest,
  chronologicalEvaluation:{available:false,training:training.length,validation:comparableValidation.length,
   reason:'Insufficient outcomes known before the untouched validation forecasts.'}};
 const grid=[.8,.85,.9,.95,1,1.05,1.1,1.15,1.2];
 let candidate={factors:[1,1],...scoreMetrics(training,r=>adjustedScore(r))};
 for(const home of grid)for(const away of grid){
  const trial=scoreMetrics(training,r=>adjustedScore(r,[home,away]));
  if(trial.hits>candidate.hits||(trial.hits===candidate.hits&&trial.meanAbsoluteGoalError<candidate.meanAbsoluteGoalError))candidate={factors:[home,away],...trial};
 }
 const baseline=scoreMetrics(comparableValidation,r=>r.prediction);
 const tested=scoreMetrics(comparableValidation,r=>adjustedScore(r,candidate.factors));
 return {available:true,records:records.length,locked,shadows,latest,chronologicalEvaluation:{available:true,
  training:training.length,validation:comparableValidation.length,baseline,candidate:{...tested,factors:candidate.factors},
  percentagePointChange:100*(tested.accuracy-baseline.accuracy),promote:tested.hits>baseline.hits&&tested.meanAbsoluteGoalError<=baseline.meanAbsoluteGoalError}};
}
async function qaStatus(env,receiptsOnly=false){
 const configuration={collectorEndpoint:!!env?.NEATLOGS_ENDPOINT,collectorCredential:!!env?.NEATLOGS_API_KEY,feedCredential:!!env?.FLASHSCORE_FSIGN,storage:!!env?.BUCKET};
 let records=[],historyError=null;
 if(env?.BUCKET)try{
  const page=await env.BUCKET.list({prefix:'qa-telemetry-v1/',limit:30});
  records=(await Promise.all(page.objects.filter(x=>x.key.startsWith('qa-telemetry-v1/')).map(async x=>{const obj=await env.BUCKET.get(x.key);return obj?obj.json():null}))).filter(Boolean);
 }catch{historyError='Telemetry history could not be read.'}
 else historyError='Telemetry history storage is unavailable.';
 let background=[],pending=null,backgroundError=null;
 if(env?.BUCKET)try{
  const page=await env.BUCKET.list({prefix:TRACE_RECEIPTS,limit:30});
  background=(await Promise.all(page.objects.filter(x=>x.key.startsWith(TRACE_RECEIPTS)).map(x=>readObject(env.BUCKET,x.key)))).filter(Boolean);
  const queue=await env.BUCKET.list({prefix:TRACE_PENDING,limit:100});
  pending={count:queue.objects.filter(x=>x.key.startsWith(TRACE_PENDING)).length,truncated:!!queue.truncated};
 }catch{backgroundError='Background delivery history could not be read.'}
 if(receiptsOnly)return Response.json({background,pending,backgroundError,detectorsVerified:false},{headers:{'Cache-Control':'no-store'}});
 let diagnostics;
 try{diagnostics=await modelDiagnostics(env?.BUCKET)}catch{diagnostics={available:false,reason:'Forecast diagnostics could not be read.'}}
 return Response.json({background,pending,backgroundError,sourceCommit:typeof SOURCE_COMMIT==='undefined'?'development':SOURCE_COMMIT,configuration,records,historyError,historyLimit:30,diagnostics,detectorsVerified:false,evalsVerified:false,algorithm:'Statistical Poisson forecast; LLM tokens and inference costs are not applicable.'},{headers:{'Cache-Control':'no-store'}});
}
