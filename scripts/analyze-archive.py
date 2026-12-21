"""Read GoalPulse's immutable archive and report reproducible forecast metrics.

Accepts a fresh Sites ``get_site`` JSON object on stdin. Credentials are kept
in process memory and never written to disk or included in output.
"""
from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import sys
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from zoneinfo import ZoneInfo


SITE = json.loads(sys.stdin.readline())
ORIGIN = SITE["current_live_url"].rstrip("/")
AUTH = {"OAI-Sites-Authorization": "Bearer " + SITE["siwc_bypass_bearer_token"]}
IST = ZoneInfo("Asia/Kolkata")


def request_json(path: str, *, method: str = "GET"):
    request = urllib.request.Request(
        ORIGIN + path,
        data=b"" if method == "POST" else None,
        method=method,
        headers=AUTH,
    )
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.load(response)
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(1 << attempt)


feed = request_json("/api/fixtures")
fixtures = feed.get("data", feed.get("fixtures", []))
finished = [m for m in fixtures if m.get("status") == "finished" and m.get("stage") == "Finished"]


def audit(match):
    try:
        record = request_json("/api/audit/" + match["id"], method="POST")
        return match, record, None
    except Exception as error:  # keep one failure from hiding the rest of the archive
        return match, None, type(error).__name__


with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
    rows = list(pool.map(audit, finished))

now = dt.datetime.now(IST)
day = now.date() - dt.timedelta(days=1)
day_start = dt.datetime.combine(day, dt.time.min, IST).timestamp()
day_end = day_start + 86400


def exact(predicted, actual):
    return (
        isinstance(predicted, list)
        and isinstance(actual, list)
        and len(predicted) == len(actual) == 2
        and all(isinstance(x, int) for x in predicted + actual)
        and predicted == actual
    )


def goal_hit(predicted, actual):
    return isinstance(predicted, int) and isinstance(actual, int) and predicted == actual


def metric():
    return {"hits": 0, "misses": 0, "denominator": 0}


def add(out, hit):
    out["denominator"] += 1
    out["hits" if hit else "misses"] += 1


score = metric()
periods = {"first_half": metric(), "second_half": metric(), "total_goals": metric()}
checkpoints = defaultdict(metric)
shadows = {
    "lowScoreV1": {"baseline": metric(), "candidate": metric()},
    "comparableV1": {"baseline": metric(), "candidate": metric()},
}
missing = Counter()
graded = []
day_fixtures = 0

for match, record, error in rows:
    start = match.get("start")
    in_day = isinstance(start, (int, float)) and day_start <= start < day_end
    if not in_day:
        continue
    day_fixtures += 1
    if error:
        missing["audit_request_failed"] += 1
        continue
    if not record or not record.get("prediction"):
        missing["missing_locked_forecast"] += 1
        continue
    final = record.get("final")
    if not final:
        missing["incomplete_outcome"] += 1
        continue
    add(score, exact(record.get("prediction"), final))
    graded.append({"match": match, "record": record})
    if isinstance(record.get("lowScoreV1"), list):
        add(shadows["lowScoreV1"]["baseline"], exact(record.get("prediction"), final))
        add(shadows["lowScoreV1"]["candidate"], exact(record["lowScoreV1"], final))
    comparable = record.get("comparableV1", {}).get("score") if isinstance(record.get("comparableV1"), dict) else None
    if isinstance(comparable, list):
        add(shadows["comparableV1"]["baseline"], exact(record.get("prediction"), final))
        add(shadows["comparableV1"]["candidate"], exact(comparable, final))

    break_score = record.get("breakScore")
    if isinstance(break_score, list) and len(break_score) == 2 and all(isinstance(x, int) for x in break_score):
        actual_first = sum(break_score)
        actual_second = sum(final) - actual_first
    else:
        actual_first = actual_second = None

    scheduled = next((c for c in record.get("checks", []) if c.get("stage") == "Scheduled"), None)
    if scheduled and isinstance(scheduled.get("periods"), list) and len(scheduled["periods"]) == 3:
        predicted_first, predicted_second, predicted_total = scheduled["periods"]
        if actual_first is not None:
            add(periods["first_half"], goal_hit(predicted_first, actual_first))
            add(periods["second_half"], goal_hit(predicted_second, actual_second))
        else:
            missing["missing_half_time_outcome"] += 1
        add(periods["total_goals"], goal_hit(predicted_total, sum(final)))
    else:
        missing["missing_prematch_period_forecast"] += 1

    for check in record.get("checks", []):
        if check.get("stage") == "Scheduled":
            continue
        minute = check.get("minute")
        start_score = check.get("startScore")
        prediction = check.get("prediction")
        if not isinstance(minute, int) or not isinstance(start_score, list) or not isinstance(prediction, list):
            missing["incomplete_checkpoint"] += 1
            continue
        bucket = 5 * (minute // 5)
        add(checkpoints[str(bucket)], exact(prediction, final))


def finish(out):
    denominator = out["denominator"]
    out["accuracy"] = round(100 * out["hits"] / denominator, 2) if denominator else None
    return out


for value in [score, *periods.values(), *checkpoints.values(), *(v for pair in shadows.values() for v in pair.values())]:
    finish(value)

latest = []
for match, record, error in rows:
    if error or not record or not record.get("final") or not record.get("prediction"):
        continue
    pred, final = record["prediction"], record["final"]
    latest.append({
        "id": match["id"], "league": match.get("league"),
        "home": match.get("home"), "away": match.get("away"),
        "predicted": pred, "final": final,
        "home_residual": final[0] - pred[0], "away_residual": final[1] - pred[1],
        "total_residual": sum(final) - sum(pred), "hit": pred == final,
        "forecast_at": record.get("at"), "settled_at": record.get("settledAt"),
        "model_factors": record.get("factors"), "review": record.get("review"),
    })
latest.sort(key=lambda x: (x["settled_at"] or 0, x["forecast_at"] or 0))
latest = latest[-15:]

residuals = {
    "n": len(latest),
    "mean_home": round(sum(x["home_residual"] for x in latest) / len(latest), 3) if latest else None,
    "mean_away": round(sum(x["away_residual"] for x in latest) / len(latest), 3) if latest else None,
    "mean_total": round(sum(x["total_residual"] for x in latest) / len(latest), 3) if latest else None,
    "underpredicted_total": sum(x["total_residual"] > 0 for x in latest),
    "overpredicted_total": sum(x["total_residual"] < 0 for x in latest),
}

print(json.dumps({
    "site_version": SITE.get("latest_version_number"),
    "feed_at": feed.get("at"),
    "report_day_ist": str(day),
    "finished_fixture_count_kickoff_proxy": day_fixtures,
    "exact_score": {**score, "gap_to_80_percentage_points": None if score["accuracy"] is None else round(80 - score["accuracy"], 2)},
    "periods": periods,
    "checkpoints": dict(sorted(checkpoints.items(), key=lambda item: int(item[0]))),
    "locked_shadow_comparisons": shadows,
    "missing": missing,
    "latest_graded": latest,
    "latest_residuals": residuals,
    "coverage": {"feed_finished": len(finished), "audits_attempted": len(rows)},
}, indent=2, default=dict))
