"""Collect the full feed or just current live slots (--live) using a fresh Site JSON on stdin."""
import http.client
import json
import re
import sys
import time
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


client = urllib.request.build_opener(NoRedirect())
live_only = "--live" in sys.argv
site = json.loads(input())
origin = site["current_live_url"].rstrip("/")
token = site["siwc_bypass_bearer_token"]


def post(path):
    request = urllib.request.Request(
        origin + path, data=b"", method="POST",
        headers={"OAI-Sites-Authorization": "Bearer " + token})
    for attempt in range(4):
        try:
            with client.open(request, timeout=90) as response:
                return json.load(response)
        except (OSError, ValueError, http.client.HTTPException) as exc:
            code = getattr(exc, "code", None)
            if attempt == 3 or (code and code < 500 and code not in (408, 425, 429)):
                raise
            time.sleep(2**attempt)


def delivery_status(receipt):
    if receipt.get("collectorAccepted") is True:
        return "accepted"
    if receipt.get("queued") is True:
        return "pending"
    if receipt.get("rejected") is True or re.search(r"HTTP [45]\d\d", receipt.get("error") or ""):
        return "rejected"
    return "unverifiable"


cursor = ""
counts = {}
delivery = dict.fromkeys(("accepted", "pending", "rejected", "unverifiable"), 0)
saved = None
while True:
    path = "/api/collect?after=" + urllib.parse.quote(cursor)
    result = post(path + ("&live=1" if live_only else ""))
    if result.get("invalidIds"):
        print(json.dumps({"invalid_fixture_ids": result["invalidIds"]}))
    for row in result["results"]:
        status = row["status"]
        if status == "forecast saved" and saved is None:
            saved = row["id"]
        if row.get("reason") or status in ("forecast saved", "fixture identity conflict", "result conflict", "retry next run"):
            print(json.dumps({"id": row["id"], "status": status, "reason": row.get("reason")}))
        counts[status] = counts.get(status, 0) + 1
    receipt = result.get("telemetry") or {}
    delivery[delivery_status(receipt)] += 1
    print(json.dumps({"processed": sum(counts.values()), "total": result["total"], "counts": counts,
                      "trace_delivery": delivery, "latest_trace_id": receipt.get("traceId")}), flush=True)
    next_cursor = result["next"]
    if next_cursor is None:
        break
    if not re.fullmatch("[A-Za-z0-9]{6,12}", next_cursor) or next_cursor <= cursor:
        raise RuntimeError("Invalid collector cursor")
    cursor = next_cursor

if saved is not None:
    if not re.fullmatch("[A-Za-z0-9]{6,12}", saved):
        raise RuntimeError("Invalid saved id")
    audit = post("/api/audit/" + saved)
    if not audit or audit.get("id") != saved or not audit.get("at") or len(audit.get("prediction") or []) != 2:
        raise RuntimeError("Could not verify original forecast")
    print(json.dumps({"readback": saved, "at": audit["at"], "prediction": audit["prediction"]}))
