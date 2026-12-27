import {test} from 'node:test';
import {execFileSync} from 'node:child_process';

test('Collector follows cursors, retries three times, separates receipts and audits a new lock',()=>{
 execFileSync('python3',['-B','-c',String.raw`
import contextlib, io, json, runpy, sys, time, urllib.request
from unittest.mock import patch
class Stub:
    calls = []
    def open(self, req, timeout):
        assert req.method=="POST" and req.headers['Oai-sites-authorization']=="Bearer mock"
        url = req.full_url.split('/api/')[1]
        self.calls.append(url)
        n = len(self.calls)
        if n<=3:
            raise TimeoutError()
        if n==8:
            assert url=="audit/Match001"
            return io.BytesIO(b'{"id":"Match001","at":1,"prediction":[1,0]}')
        cursor = "" if n==4 else "Match00"+str(n-4)
        assert url=="collect?after="+cursor
        t = [{"collectorAccepted":True},{"queued":True},{"error":"OTLP HTTP 401"},{}][n-4]
        fixture = "Match00"+str(n-3)
        return io.BytesIO(json.dumps(dict(total=4,results=[dict(id=fixture,status="forecast saved")],
          telemetry=t,next=fixture if n<7 else None)).encode())
out=io.StringIO()
with patch("builtins.input",return_value='{"current_live_url":"https://example.test","siwc_bypass_bearer_token":"mock"}'),patch.object(time,"sleep"),patch.object(urllib.request,"build_opener",return_value=Stub()),contextlib.redirect_stdout(out):
    runpy.run_path("scripts/collect-feed.py")
assert "mock" not in out.getvalue()
lines=list(map(json.loads,out.getvalue().splitlines()))
assert lines[-1]["readback"]=="Match001"
assert lines[-2]["trace_delivery"]=={"accepted":1,"rejected":1,"pending":1,"unverifiable":1}
`]);
});
test('Scorecard grades only paired pre-match locks, counts live-only coverage and ignores ambiguous half fields',()=>{
 execFileSync('python3',['-B','-c',String.raw`
import io,json,runpy,contextlib
from unittest.mock import patch
start=1798380000
k=start*1000
feed=dict(at=1798400197767,data=[dict(id=i,stage="Finished",status="finished",start=start,hg=3,ag=0) for i in ("Match001","Match002","Match003")])
def response(req,timeout):
    if req.full_url.endswith("fixtures"):
        return io.BytesIO(json.dumps(feed).encode())
    i=req.full_url.split("/")[-1]
    checks=[dict(stage="Scheduled",at=k-1,prediction=[3,0],periods=[1,2,3])]
    if i=="Match001":
        checks.append(dict(stage="Half-time",at=k+2700000,minute=45,startScore=[1,0],prediction=[3,0]))
    if i=="Match002":
        checks=[dict(stage="First half",at=k+300000,minute=5,startScore=[0,0],prediction=[2,1])]*2
    return io.BytesIO(json.dumps(dict(id=i,stage=checks[0]["stage"],at=checks[0]["at"],checks=checks,prediction=checks[0]["prediction"],settledAt=k+7200000,final=[3,0],breakScore=[2,0])).encode())
out=io.StringIO()
with patch("sys.stdin",io.StringIO('{"current_live_url":"https://example.test","siwc_bypass_bearer_token":"mock"}')),patch("urllib.request.OpenerDirector.open",side_effect=response),contextlib.redirect_stdout(out):
    runpy.run_path("scripts/analyze-archive.py")
r=json.loads(out.getvalue())
assert r['exact_score']['hits']==2 and r['finished_fixture_count_kickoff_proxy']==3
assert r['periods']['first_half']['hits']==1 and r['periods']['second_half']['denominator']==1
assert r['checkpoints']['First half 5']['misses']==1 and r['checkpoints']['First half 40']['accuracy'] is None
`]);
});
