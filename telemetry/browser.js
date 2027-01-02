let lastForecastTrace, lastForecastReceipt, displayedForecastSignature;
function showForecastReceipt(signature,message){
 if(signature===displayedForecastSignature){const panel=document.getElementById('forecastTrace');if(panel)panel.textContent=message}
}
const pendingForecastTraces = new Set();
async function recordBrowserForecast(input, best, timing, details={}) {
  const output = {...details,home: best.home, away: best.away, exactScoreProbability: best.probability};
  const signature = JSON.stringify([input, output]);
  displayedForecastSignature=signature;
  if(lastForecastTrace===signature){showForecastReceipt(signature,'Forecast trace: '+lastForecastReceipt.traceId);return}
  showForecastReceipt(signature,'Saving forecast trace…');
  if(pendingForecastTraces.has(signature))return;
  pendingForecastTraces.add(signature);
  try {
    const response = await fetch('/api/telemetry/forecast', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({input, output, timing})
    });
    const receipt = await response.json();
    if (!response.ok || !receipt.exported || !receipt.traceId)
      throw Error(receipt.error || 'Trace export not confirmed (HTTP ' + response.status + ')');
    lastForecastTrace = signature;lastForecastReceipt=receipt;
    showForecastReceipt(signature,'Forecast trace: '+receipt.traceId);
    console.info('GoalPulse OTLP export accepted', {traceId:receipt.traceId, evaluations:receipt.evaluations,
      note:'Collector acknowledgment does not prove Neatlogs detectors executed'});
  } catch (error) {
    showForecastReceipt(signature,'Forecast trace could not be saved. '+error.message);
    console.warn('Browser forecast trace failed', error.message);
  } finally {
    pendingForecastTraces.delete(signature);
  }
}
