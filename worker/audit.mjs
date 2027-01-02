const auditHeaders={'Cache-Control':'no-store'};
let lastReconcile=0;
async function readObject(bucket,key){
 const object=await bucket.get(key);return object?object.json():null;
}
// Review one original forecast per fixture and compare equivalent match stages.
async function addReviewCase(bucket,r,start){
 const expected=r.referenceLeft??(r.stage==='Scheduled'?r.baseLeft?.map((x,i)=>x*(r.factors?.[i]??1)):null);
 if(!expected||!expected.every(x=>Number.isFinite(x)&&x>=0)||!r.final)return;
 const actual=r.final.map((v,i)=>v-r.startScore[i]);
 const sample={expected,actual,hit:r.prediction.join()===r.final.join(),start,at:r.at,settled:r.settledAt??null};
 const key='review-v1/'+r.stage+'/'+String(9999999999-start).padStart(10,'0')+'/'+r.id;
 await bucket.put(key,'',{onlyIf:{etagDoesNotMatch:'*'},customMetadata:{sample:JSON.stringify(sample)}});
}
function assessCases(rows){
 const factors=[1,1],n=rows.length;
 const bias=factors.map((_,i)=>rows.reduce((a,r)=>a+r.actual[i]-r.expected[i],0)/Math.max(1,n));
 const review={n,misses:rows.filter(r=>!r.hit).length,bias,factors,applied:false};
 if(n<15)return review;
 const train=rows.slice(0,10),test=rows.slice(10);
 // Use only training outcomes known before every validation prediction.
 if(!train.every(r=>r.settled&&r.settled<Math.min(...test.map(v=>v.at))))return review;
 const candidate=factors.map((_,i)=>Math.max(.9,Math.min(1.1,(10+train.reduce((a,r)=>a+r.actual[i],0))/(10+train.reduce((a,r)=>a+r.expected[i],0)))));
 function metrics(f){
  let loss=0,error=0,hits=0;
  for(const r of test){
   const mu=r.expected.map((x,i)=>x*f[i]);
   loss+=mu.reduce((a,x,i)=>a+x-r.actual[i]*Math.log(Math.max(x,1e-10)),0);
   error+=Math.abs(mu[0]+mu[1]-r.actual[0]-r.actual[1]);
   hits+=Number(mu.every((x,i)=>Math.floor(x)===r.actual[i]));
  }
  return {loss,error,hits};
 }
 const base=metrics(factors),trial=metrics(candidate);
 review.test={base,trial};
 if(trial.loss<base.loss&&trial.error<base.error&&trial.hits>=base.hits){review.factors=candidate;review.applied=true}
 return review;
}
async function recentReview(bucket,stage){
 const latest=await bucket.list({prefix:'review-v1/'+stage+'/',limit:150,include:['customMetadata']});
 const cases=latest.objects.map(x=>JSON.parse(x.customMetadata.sample)).reverse();
 const test=cases.slice(-5),before=Math.min(...test.map(x=>x.at));
 const prior=cases.slice(0,-5).filter(x=>x.settled&&x.settled<before).slice(-10);
 return assessCases(prior.length===10?[...prior,...test]:cases.slice(-15));
}
function sameFixture(record,m){
 if(record.id!==m.id)return false;
 const f=record.fixture;
 return !f||['homeId','awayId'].every(k=>!f[k]||f[k]===m[k]);
}
function isRegulation(m){
 return m.stage==='Finished'&&m.status==='finished'&&Number.isSafeInteger(m.start)&&m.start>0&&
  [m.hg,m.ag].every(v=>Number.isSafeInteger(v)&&v>=0);
}
function observedBreak(checks,final,settledAt){
 const half=checks.filter(c=>c.stage==='Half-time'&&c.minute===45&&Number.isFinite(c.at)&&c.at<settledAt);
 if(half.length!==1)return null;
 const score=half[0].startScore;
 return Array.isArray(score)&&score.length===2&&score.every((v,i)=>Number.isInteger(v)&&v>=0&&v<=final[i])?score:null;
}
async function persistResult(bucket,m){
 // A previously incomplete raw row can be supplemented without replacing it.
 let key='results/'+m.id;
 const save=()=>bucket.put(key,JSON.stringify(m),{onlyIf:{etagDoesNotMatch:'*'}});
 if(await save())return true;
 let prior=await readObject(bucket,key);
 if(!prior||['homeId','awayId','start'].some(k=>prior[k]!=null&&prior[k]!==m[k]))return false;
 if(!isRegulation(prior)){
  key='regulation-v1/'+m.id;
  if(await save())return true;
  prior=await readObject(bucket,key);
 }
 return !!prior&&['homeId','awayId','start','hg','ag'].every(k=>prior[k]===m[k]);
}
async function finishRecord(bucket,record,m,events=[],resultSaved=false){
 if(!isRegulation(m)||!sameFixture(record,m)||m.hg<record.startScore[0]||m.ag<record.startScore[1])return;
 if(!resultSaved&&!await persistResult(bucket,m))return;
 const final=[m.hg,m.ag];
 const settledAt=Date.now();
 const done={...record,settledAt,final,breakScore:[m.breakHome,m.breakAway],
  breakSource:m.breakSource??null,second:m.second??null,
  outcome:{matchStart:m.start,league:m.league,home:m.home,away:m.away}};
 // The final is first-writer-wins. Retry derived writes from the persisted final
 // so an interrupted settlement remains recoverable without changing the grade.
 const inserted=await bucket.put('done/'+m.id,JSON.stringify(done),{onlyIf:{etagDoesNotMatch:'*'}});
 const settled=inserted?done:await readObject(bucket,'done/'+m.id);
 if(!settled||!sameFixture(settled,m)||settled.final?.[0]!==m.hg||settled.final?.[1]!==m.ag)return;
 const matchStart=settled.outcome?.matchStart??settled.fixture?.start??m.start;
 if(Number.isFinite(matchStart)&&Number.isFinite(settled.settledAt)){
  const example={vector:settled.vector,final:settled.final,startScore:settled.startScore,baseLeft:settled.baseLeft,
   forecastAt:settled.at,settledAt:settled.settledAt,matchStart,stage:settled.stage,league:settled.fixture?.league??settled.outcome?.league??m.league};
  await bucket.put('samples/'+String(9999999999-matchStart).padStart(10,'0')+'/'+m.id,'',{onlyIf:{etagDoesNotMatch:'*'},customMetadata:{example:JSON.stringify(example)}});
  await addReviewCase(bucket,settled,matchStart);
 }
 if(inserted){
  events.push({name:'Settle archived forecast',input:{fixture:m.id,forecastAt:record.at,prediction:record.prediction},output:forecastResultComparison(done)});
 }
 await bucket.delete('open/'+m.id);
 return settled;
}
async function recoverArchivedSettlement(bucket,record,events){
 // History rows have scores but no regulation status. Recover only from
 // a previously persisted regulation result with verified fixture identity.
 const m=await readObject(bucket,'regulation-v1/'+record.id)??await readObject(bucket,'results/'+record.id);
 const fixture=record.fixture;
 if(!m||!fixture?.homeId||!fixture?.awayId||fixture.start!==m.start||
    !sameFixture(record,m)||!isRegulation(m)||record.at>=m.start*1000)return;
 return finishRecord(bucket,record,m,events);
}
async function reconcile(bucket,rows,events=[]){
 const matches=new Map(uniqueFixtures(rows).filter(m=>validFixtureId(m.id)).map(m=>[m.id,m]));
 let cursor;
 do{
  const page=await bucket.list({prefix:'open/',cursor,limit:500});
  for(const item of page.objects){
   const m=matches.get(item.key.slice(5));
   if(m&&(m.conflict||!isRegulation(m)))continue;
   const record=await readObject(bucket,item.key);
   if(!record)continue;
   if(m)await finishRecord(bucket,record,m,events);
   else await recoverArchivedSettlement(bucket,record,events);
  }
  cursor=page.truncated?page.cursor:undefined;
 }while(cursor)
}
// Shadow pre-match model. Only the four lowest score cells are reweighted.
function lowScorePick(home,away){
 const rho=-Math.min(.08,.9/Math.max(home,away,.001));
 const correction=[[1-home*away*rho,1+home*rho],[1+away*rho,1-rho]];
 function masses(rate){
  const values=[Math.exp(-rate)];
  for(let n=1;n<=Math.max(2,Math.floor(rate));n++)values.push(values[n-1]*rate/n);
  return values;
 }
 const homes=masses(home),aways=masses(away);
 let best=-1,pick;
 homes.forEach((p,i)=>aways.forEach((q,j)=>{
  const weight=p*q*(correction[i]?.[j]??1);
  if(weight>best){best=weight;pick=[i,j]}
 }));
 return pick;
}
// Smooth observed score frequencies with the team's Poisson score distribution.
function comparableScore(home,away,examples,baseline){
 const observations=examples.filter(x=>x.vector[2]===0&&x.startScore.every(v=>v===0));
 if(observations.length<10)return null;
 const candidates=new Map([[baseline.join(),{score:baseline,count:0}]]);
 for(const {final} of observations){
  const key=final.join();
  const cell=candidates.get(key)??{score:final,count:0};
  cell.count++;
  candidates.set(key,cell);
 }
 function mass(rate,k){
  let p=Math.exp(-rate);
  for(let i=1;i<=k;i++)p*=rate/i;
  return p;
 }
 let best=baseline,highest=-1;
 for(const {score,count} of candidates.values()){
  const weight=30*mass(home,score[0])*mass(away,score[1])+count;
  if(weight>highest){highest=weight;best=score}
 }
 return {score:best,games:observations.length};
}
async function audit(bucket,id,env,events=[]){
 if(!bucket)return Response.json({error:'Forecast storage unavailable'},{status:503});
 const done=await readObject(bucket,'done/'+id);
 let record=await readObject(bucket,'open/'+id);
 if(done){
  // A failure after the final write can leave the learning indexes incomplete.
  // Resume from the saved result and keep the original outcome and timestamp.
  if(record&&record.id===done.id&&record.at===done.at&&record.stage===done.stage)
   await recoverArchivedSettlement(bucket,record,events);
  return auditedResponse(bucket,done);
 }
 const feed=await readFeed('f_1_0_0_en_1',2000,fixtures,env);
 const m=uniqueFixtures(feed.data).find(g=>g.id===id);
 if(m?.conflict||(record&&m&&!sameFixture(record,m)))return Response.json({collectionSkip:'fixture identity conflict'},{headers:auditHeaders});
 // Complete only the exact snapshot stored with a successful lock. Never
 // create a historical checkpoint by recalculating from a newer feed.
 if(record?.initialCheck)await ensureInitialCheck(bucket,record);
 if(m?.stage==='Scheduled'&&m.start*1000<=feed.at)
  return Response.json({...record,collectionSkip:'kickoff passed without live update'},{headers:auditHeaders});
 if(record&&(!m||!['First half','Half-time','Second half'].includes(m.stage))){
  const settled=m?await finishRecord(bucket,record,m,events):await recoverArchivedSettlement(bucket,record,events);
  record=settled??record;
  return auditedResponse(bucket,record);
 }
 if(!m||!['Scheduled','First half','Half-time','Second half'].includes(m.stage))return Response.json(null,{headers:auditHeaders});
 const pre=m.stage==='Scheduled',second=m.stage==='Second half';
 const skip=(reason)=>Response.json(record?{...record,collectionSkip:reason}:{collectionSkip:reason},{headers:auditHeaders});
 if(!Number.isSafeInteger(m.start)||m.start<=0)return skip('fixture kickoff unavailable');
 if(!record&&pre&&await readObject(bucket,'checks/'+id+'/Scheduled-0'))
  return skip('unpaired pre-match checkpoint');
 if(!m.homeId||!m.awayId||m.homeId===m.awayId)return skip('team identity unavailable');
 if(pre?m.status!=='upcoming'||feed.at>=m.start*1000:m.status!=='live'||feed.at<m.start*1000)return skip('stage and kickoff disagree');
 const n=pre?0:m.stage==='Half-time'?45:Math.max(second?45:0,Math.min(second?90:45,Math.floor((feed.at/1000-m.start)/60)-(second?15:0)));
 const h=pre?0:m.hg,a=pre?0:m.ag;
 if(h==null||a==null)return skip('live score unavailable');
 // Without a provider clock, elapsed wall time cannot establish a late checkpoint.
 if(n>=90)return skip('live clock beyond estimated regulation');
 // Store the estimated minute and its fixed five-minute bucket. Half-time
 // is a distinct observation, never a substitute for a second-half forecast.
 const slot=5*Math.floor(n/5);
 const key='checks/'+id+'/'+m.stage+'-'+(slot/5);
 if(record){const prior=await readObject(bucket,key);if(prior)return Response.json({...record,currentReview:prior.review,currentInputs:prior},{headers:auditHeaders})}
 const history=await readFeed('df_hh_1_'+id,1800000,previous,env);
 const games=await archivedForm(bucket,m,history.data);
 const prior=games.filter(g=>g.id!==id&&g.start+10800<m.start);
 const historyCounts=[m.homeId,m.awayId].map(team=>prior.filter(g=>g.home===team||g.away===team).length);
 if(historyCounts.includes(0))return skip(historyCounts.every(v=>v===0)?'both teams lack history':historyCounts[0]?'away history unavailable':'home history unavailable');
 const analysis=rateAnalysis(m,games);
 if(!analysis)return skip('forecast inputs unavailable');
 const rates=analysis.rates;
 const league=await leagueBaseline(m);
 const blended=blendLeague(rates,league);
 const vector=featureVector(blended,n,h,a);
 // A historical outcome is eligible only when it was already settled at this
 // forecast timestamp. This prevents future results from leaking into rates.
 const examples=await learningExamples(bucket,vector,feed.at);
 const learned=learnedAdjustment(vector,examples);
 const share=halfShare(feed.data,m).share,left=splitForecast({...m,hg:h,ag:a},n,...rates,share).left;
 let stats=null;
 if(!pre)try{
  const measured=await readFeed('df_st_1_'+id,15000,matchStats,env);
  stats={...measured,id,score:[h,a],stage:m.stage};
 }catch{}
 const live=liveRates(blended.map((v,i)=>v*learned.factors[i]),stats,{...m,hg:h,ag:a},n);
 const review=await recentReview(bucket,m.stage);
 const adjusted=live.rates.map((v,i)=>v*review.factors[i]);
 const best=scoreForecast(h,a,...adjusted,90*(1-left)).scores[0];
 const split=splitForecast({...m,hg:h,ag:a},n,...adjusted,share);
 const periods=scoreScenario(split,best);
 const check={review,league,factors:learned.factors,minute:n,slot,stage:m.stage,startScore:[h,a],periods,remaining:best.home+best.away-h-a,at:feed.at,prediction:[best.home,best.away],exactScoreProbability:best.probability};
 if(!record){
   const candidate={id,initialCheck:check,inputs:{historyCounts,form:analysis.form,opponent:analysis.opponent,share,historyAt:history.at},review,referenceLeft:live.rates.map(v=>v*left),...(pre?{lowScoreV1:lowScorePick(...adjusted),comparableV1:comparableScore(...adjusted,examples,[best.home,best.away])}:{}),liveUsed:live.used,stats,at:feed.at,minute:n,stage:m.stage,startScore:[h,a],prediction:[best.home,best.away],exactScoreProbability:best.probability,vector,league,baseLeft:blended.map(v=>v*left),...learned,
    fixture:{home:m.home,away:m.away,homeId:m.homeId,awayId:m.awayId,league:m.league,start:m.start},
    model:{name:'GoalPulse Poisson form/opponent model',version:'2',parameters:{formWeight:.65,opponentWeight:.35,leagueWeight:league ? .1 : 0,nearestDistance:2,nearestLimit:30,learningFactorMin:.8,learningFactorMax:1.2}}};
   // One conditional write owns both the original and its period forecast.
   // The secondary checkpoint index can fail or race without changing either.
   const lockedAt=Date.now();
   if(pre&&lockedAt>=m.start*1000)return Response.json(null,{headers:auditHeaders});
   candidate.lockedAt=lockedAt;
   const inserted=await bucket.put('open/'+id,JSON.stringify(candidate),{onlyIf:{etagDoesNotMatch:'*'}});
   if(!inserted){
    const winner=await readObject(bucket,'done/'+id)||await readObject(bucket,'open/'+id);
    if(!winner)throw Error('Lock winner missing');
    if(winner.initialCheck&&!winner.final)await ensureInitialCheck(bucket,winner);
    return Response.json(winner,{headers:auditHeaders});
   }
   record=candidate;
   events.push({name:pre?'Lock original forecast':'Save initial live forecast',input:{fixture:id,stage:m.stage,minute:n,currentScore:[h,a],forecastAt:feed.at},output:{prediction:record.prediction,exactScoreProbability:best.probability}});
 }
 const savedCheck=await storeCheck(bucket,key,check);
 if(savedCheck){
  const input={fixture:id,stage:m.stage,minute:n,currentScore:[h,a],forecastAt:feed.at};
  const output={home:best.home,away:best.away,exactScoreProbability:best.probability,periods};
  const evaluations=evaluateForecast(input,output);
  events.push({name:'Save forecast checkpoint',input,output:{...output,evaluations}});
  events.push({name:'Forecast score consistency',kind:'guardrail',passed:evaluations.scoreConsistency,input,output:{passed:evaluations.scoreConsistency,predictedScore:[best.home,best.away]}});
  events.push({name:'Forecast probability validity',kind:'guardrail',passed:evaluations.probabilityValidity,input:{fixture:id,probability:best.probability},output:{passed:evaluations.probabilityValidity}});
 }
 const current=savedCheck?check:await readObject(bucket,key);
 return Response.json({...record,currentReview:current?.review,currentInputs:current},{headers:auditHeaders});
}
async function storeCheck(bucket,key,check){
 return bucket.put(key,JSON.stringify(check),{onlyIf:{etagDoesNotMatch:'*'},customMetadata:{check:JSON.stringify(check)}});
}
async function ensureInitialCheck(bucket,record){
 const c=record.initialCheck;
 const key='checks/'+record.id+'/'+c.stage+'-'+Math.floor(c.minute/5);
 if(!await readObject(bucket,key))await storeCheck(bucket,key,c);
}

async function auditedResponse(bucket,record){
 if(!record.final)return Response.json(record,{headers:auditHeaders});
 const list=await bucket.list({prefix:'checks/'+record.id+'/',include:['customMetadata']});
 const checks=list.objects.map(item=>JSON.parse(item.customMetadata.check));
 if(record.initialCheck&&!checks.some(c=>c.at===record.at&&c.stage===record.stage))checks.push(record.initialCheck);
 checks.sort((a,b)=>a.at-b.at);
 // Older breakScore values may hold second-half goals. Expose observed
 // half-time evidence separately without overwriting any archived field.
 const observedHalfTime=observedBreak(checks,record.final,record.settledAt);
 return Response.json({...record,checks,observedHalfTime},{headers:auditHeaders});
}

const seasonCache=new Map();
async function leagueBaseline(m){
 const code={'GERMANY: Bundesliga':'bl1','GERMANY: 2. Bundesliga':'bl2'}[m.league];
 if(!code)return null;
 const date=new Date(m.start*1000),year=date.getUTCFullYear()-(date.getUTCMonth()<6?1:0);
 async function season(y){
  const key=code+'/'+y,hit=seasonCache.get(key);
  if(hit&&Date.now()-hit.at<3600000)return hit.games;
  const response=await fetch('https://api.openligadb.de/getmatchdata/'+key,{signal:AbortSignal.timeout(4000)});
  if(!response.ok)throw Error('Unavailable season');
  const games=await response.json();
  if(!Array.isArray(games))throw Error('Invalid season');
  seasonCache.set(key,{at:Date.now(),games});return games;
 }
 const sets=await Promise.allSettled([season(year),season(year-1)]);
 const prior=sets.flatMap(s=>s.status==='fulfilled'?s.value:[]).filter(g=>g.matchIsFinished&&Date.parse(g.matchDateTimeUTC)+3*3600000<m.start*1000).sort((a,b)=>Date.parse(b.matchDateTimeUTC)-Date.parse(a.matchDateTimeUTC));
 const results=prior.map(g=>(g.matchResults||[]).find(r=>r.resultTypeID===2||r.resultTypeKind==='final')).filter(r=>r&&Number.isInteger(r.pointsTeam1)&&Number.isInteger(r.pointsTeam2)).slice(0,100);
 if(results.length<12)return null;
 return {games:results.length,rates:['pointsTeam1','pointsTeam2'].map(k=>results.reduce((v,r)=>v+r[k],0)/results.length)};
}

// Paginate all saved outcomes, retaining only the closest candidates in memory.
async function learningExamples(bucket,vector,forecastAt){
 let cursor,closest=[];
 do{
  const page=await bucket.list({prefix:'samples/',cursor,limit:500,include:['customMetadata']});
  for(const item of page.objects){
   try{
    const example=JSON.parse(item.customMetadata.example);
    if(!Number.isFinite(example.settledAt)||example.settledAt>=forecastAt)continue;
    const distance=example.vector.reduce((v,x,i)=>v+(x-vector[i])**2,0);
    if(Number.isFinite(distance)&&distance<=2)closest.push({example,distance});
   }catch{}
  }
  closest.sort((a,b)=>a.distance-b.distance);closest=closest.slice(0,30);
  cursor=page.truncated?page.cursor:undefined;
 }while(cursor)
 return closest.map(p=>p.example);
}
async function indexResult(bucket,m){
 if(m?.stage!=='Finished'||m.status!=='finished'||!m.homeId||!m.awayId||!Number.isFinite(m.start)||![m.hg,m.ag].every(v=>Number.isInteger(v)&&v>=0))return false;
 const game={id:m.id,start:m.start,home:m.homeId,away:m.awayId,hg:m.hg,ag:m.ag};
 const stamp=String(9999999999-m.start).padStart(10,'0');
 await Promise.all([m.homeId,m.awayId].map(id=>bucket.put('team-form/'+id+'/'+stamp+'/'+m.id,'',{customMetadata:{game:JSON.stringify(game)}})));
 return true;
}
async function archivedForm(bucket,m,feedGames){
 if(!bucket||!m)return feedGames;
 const games=new Map(feedGames.map(g=>[g.id,g]));
 await Promise.all([m.homeId,m.awayId].filter(Boolean).map(async id=>{
  const page=await bucket.list({prefix:'team-form/'+id+'/',limit:100,include:['customMetadata']});
  for(const item of page.objects){
   const g=JSON.parse(item.customMetadata.game);
   if(g.id!==m.id&&g.start+10800<m.start)games.set(g.id,g);
  }
 }));
 return [...games.values()].sort((a,b)=>b.start-a.start);
}
async function backfillForm(bucket,after){
 const page=await bucket.list({prefix:'results/',cursor:after||undefined,limit:30});
 const indexed=await Promise.all(page.objects.map(async item=>indexResult(bucket,await readObject(bucket,item.key))));
 return {processed:indexed.length,indexed:indexed.filter(Boolean).length,next:page.truncated?page.cursor:null};
}
function halfTimeResultConflict(record,m){
 const trustedSources=['observed','score-minus-second'];
 const archived=record?.breakScore;
 const incoming=[m.breakHome,m.breakAway];
 const valid=score=>Array.isArray(score)&&score.length===2&&
  score.every((value,i)=>Number.isSafeInteger(value)&&value>=0&&value<=record.final[i]);
 if(!record?.final||!trustedSources.includes(record.breakSource)||!trustedSources.includes(m.breakSource)||
    !valid(archived)||!valid(incoming)||archived.every((value,i)=>value===incoming[i]))return null;
 return {archived,incoming,archivedSource:record.breakSource,incomingSource:m.breakSource};
}
function forecastResultComparison(record) {
 if (!record?.final || !record.prediction) return null;
 const [home, away] = record.prediction;
 const [finalHome, finalAway] = record.final;
 if (![home, away, finalHome, finalAway].every(Number.isInteger)) return null;
 return {
  forecastAt: record.at, forecastStage: record.stage, forecastMinute: record.minute,
  predictedScore: home+'-'+away, finalScore: finalHome+'-'+finalAway,
  exactScoreHit: home===finalHome && away===finalAway,
  outcomeHit: Math.sign(home-away)===Math.sign(finalHome-finalAway),
  totalGoalsAbsoluteError: Math.abs(home+away-finalHome-finalAway)
 };
}
function validFixtureId(id){
 return typeof id==='string'&&/^[A-Za-z0-9]{6,12}$/.test(id);
}
function uniqueFixtures(matches){
 const ids=new Map();
 for(const m of matches){
  const prior=ids.get(m.id);
  if(!prior)ids.set(m.id,m);
  else if(['homeId','awayId','start','stage','status','hg','ag'].some(k=>m[k]!==prior[k]))
   ids.set(m.id,{...prior,conflict:true});
  else if(prior.breakSource&&m.breakSource&&
          ['breakHome','breakAway'].some(k=>m[k]!==prior[k])){
   // Both rows agree on regulation but disagree on the period split.
   ids.set(m.id,{...prior,breakHome:null,breakAway:null,breakSource:null,second:null});
  }
 }
 return [...ids.values()];
}
async function sweep(bucket,after,env,events=[],liveOnly=false){
 if(!bucket)throw Error('Storage unavailable');
 const feed=await readFeed('f_1_0_0_en_1',2000,fixtures,env);
 const unique=uniqueFixtures(feed.data);
 const fixturesToProcess=unique.filter(m=>validFixtureId(m.id)&&(!liveOnly||m.status==='live'));
 const rows=fixturesToProcess.filter(m=>m.id>after);
 // Use the same ordinal order for selection and continuation.
 rows.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 const batch=rows.slice(0,6);
 const results=await Promise.all(batch.map(async m=>{
  try{
   if(m.conflict)return {id:m.id,status:'fixture identity conflict'};
   if(m.status==='finished'){
    if(!isRegulation(m))return {id:m.id,status:'awaiting regulation result'};
    const record=await readObject(bucket,'open/'+m.id);
    if(record&&!sameFixture(record,m))return {id:m.id,status:'fixture identity conflict'};
    const done=await readObject(bucket,'done/'+m.id);
    if(done&&(!sameFixture(done,m)||done.final?.[0]!==m.hg||done.final?.[1]!==m.ag))return {id:m.id,status:'result conflict'};
    if(!await persistResult(bucket,m))return {id:m.id,status:'result conflict'};
    await indexResult(bucket,m);
    const settled=record ? await finishRecord(bucket,record,m,events,true) : done;
    const locked=settled?.stage==='Scheduled'&&settled.at>0&&settled.at<m.start*1000&&
      (settled.lockedAt??settled.at)<Math.min(m.start,settled.fixture?.start??m.start)*1000;
    const comparison=locked?forecastResultComparison(settled):null;
    const halfTimeConflict=halfTimeResultConflict(settled,m);
    return {id:m.id,status:comparison?'graded':settled?'result archived without eligible forecast':record?'awaiting regulation result':'result archived',
      ...(comparison?{comparison}:{}),...(halfTimeConflict?{halfTimeConflict}:{})};
   }
   const fixtureEvents=[];
   const response=await audit(bucket,m.id,env,fixtureEvents),record=await response.json();
   events.push(...fixtureEvents);
   const locked=fixtureEvents.some(e=>e.name==='Lock original forecast');
   const checkpoint=fixtureEvents.some(e=>e.name==='Save forecast checkpoint');
   return {id:m.id,status:locked?'forecast saved':checkpoint?'checkpoint saved':record?.collectionSkip?'forecast unavailable':record?.prediction?'forecast already archived':'insufficient data or unsupported stage',
    ...(record?.collectionSkip?{reason:record.collectionSkip}:{})};
  }catch{return {id:m.id,status:'retry next run'}}
 }));
 const invalidIds=unique.filter(m=>!validFixtureId(m.id)).length;
 const result={at:Date.now(),total:fixturesToProcess.length,invalidIds,results,next:rows.length>batch.length?batch.at(-1).id:null};
 await bucket.put(liveOnly?'system/last-live-sweep':'system/last-sweep',JSON.stringify(result));
 return result;
}
