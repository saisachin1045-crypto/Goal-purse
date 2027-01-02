"""Read GoalPulse's immutable archive and report reproducible forecast metrics.

Accepts a fresh Sites ``get_site`` JSON object on stdin. Credentials are kept
in process memory and never written to disk or included in output.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import json
import sys
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path
from zoneinfo import ZoneInfo


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--snapshot", type=Path, help="Credential-free JSON with feed and audit rows")
options = parser.parse_args()
SITE = {} if options.snapshot else json.loads(sys.stdin.readline())
ORIGIN = SITE["current_live_url"].rstrip("/") if SITE else None
AUTH = {"OAI-Sites-Authorization": "Bearer " + SITE["siwc_bypass_bearer_token"]} if SITE else {}
IST = ZoneInfo("Asia/Kolkata")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


client = urllib.request.build_opener(NoRedirect())


def request_json(path: str, *, method: str = "GET"):
    request = urllib.request.Request(
        ORIGIN + path,
        data=b"" if method == "POST" else None,
        method=method,
        headers=AUTH,
    )
    for attempt in range(3):
        try:
            with client.open(request, timeout=60) as response:
                return json.load(response)
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(1 << attempt)


snapshot = json.loads(options.snapshot.read_text(encoding="utf-8")) if options.snapshot else None
feed = snapshot["feed"] if snapshot is not None else request_json("/api/fixtures")
fixtures = feed.get("data", feed.get("fixtures", []))
finished = list({m["id"]: m for m in fixtures if m.get("status") == "finished"}.values())


def audit(match):
    try:
        record = request_json("/api/audit/" + match["id"], method="POST")
        return match, record, None
    except Exception as error:  # keep one failure from hiding the rest of the archive
        return match, None, type(error).__name__


regulation = [m for m in finished if m.get("stage") == "Finished"]
if snapshot is None:
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        audited = {match["id"]: (record, error) for match, record, error in pool.map(audit, regulation)}
else:
    audited = {fixture_id: (record, error) for fixture_id, record, error in snapshot["rows"]}
rows = [(match, *audited.get(match["id"], (None, "Audit unavailable")))
        for match in finished]

now = dt.datetime.fromtimestamp(feed["at"] / 1000, IST)
day = now.date() - dt.timedelta(days=1)
day_start = dt.datetime.combine(day, dt.time.min, IST).timestamp()
day_end = day_start + 86400


def score_pair(value):
    return isinstance(value, list) and len(value) == 2 and all(type(x) is int and x >= 0 for x in value)


def exact(predicted, actual):
    return score_pair(predicted) and score_pair(actual) and predicted == actual


def goal_hit(predicted, actual):
    return isinstance(predicted, int) and isinstance(actual, int) and predicted == actual


def metric():
    return {"hits": 0, "misses": 0, "denominator": 0}


def add(out, hit):
    out["denominator"] += 1
    out["hits" if hit else "misses"] += 1


score = metric()
periods = {"first_half": metric(), "second_half": metric(), "total_goals": metric()}
# One observation per fixture and bucket. Separate stoppage time and the break.
checkpoints = {(m, "First half" if m < 45 else "Second half"): metric()
               for m in range(0, 90, 5)}
checkpoints[45, "Half-time"] = metric()
checkpoints[45, "First half"] = metric()
leagues = defaultdict(lambda: {"score": metric(), "home_residual": [], "away_residual": [], "total_residual": []})
prediction_modes = Counter()
evidence_coverage = Counter()
model_versions = Counter()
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
    if match.get("stage") != "Finished":
        missing["finished_without_separate_regulation_score"] += 1
        continue
    if error:
        missing["audit_request_failed"] += 1
        continue
    if not record or not score_pair(record.get("prediction")):
        missing["missing_locked_forecast"] += 1
        continue
    final = record.get("final")
    if record.get("id") != match["id"] or not score_pair(final) or final != [match.get("hg"), match.get("ag")]:
        missing["incomplete_or_conflicting_outcome"] += 1
        continue
    # A live-only forecast can still have independently gradable checkpoints.
    seen = set()
    half = []
    settled = record.get("settledAt") or 0
    for c in sorted(record.get("checks", []), key=lambda c: c.get("at") or 0):
        stage, minute = c.get("stage"), c.get("minute")
        if stage == "Scheduled":
            continue
        at = c.get("at")
        slot = (5 * (minute // 5), stage) if type(minute) is int else None
        if (slot not in checkpoints or (stage in ("First half", "Half-time") and minute > 45)
                or (stage == "Half-time" and minute != 45)
                or not isinstance(at, (int, float)) or not start*1000 <= at < settled
                or not score_pair(c.get("startScore")) or not score_pair(c.get("prediction"))):
            missing["incomplete_checkpoint"] += 1
            continue
        if stage == "Half-time":
            half.append(c["startScore"])
        if slot not in seen:
            add(checkpoints[slot], exact(c["prediction"], final))
            seen.add(slot)

    at = record.get("at")
    lock = record.get("lockedAt", at)
    if (record.get("stage") != "Scheduled" or not isinstance(at, (int, float))
            or not isinstance(lock, (int, float)) or not 0 < at <= lock < start*1000
            or lock >= (record.get("fixture", {}).get("start") or start)*1000):
        missing["unverified_pre_kickoff_lock"] += 1
        continue
    add(score, exact(record.get("prediction"), final))
    graded.append({"match": match, "record": record})
    league = leagues[match.get("league") or "Unknown"]
    add(league["score"], exact(record.get("prediction"), final))
    league["home_residual"].append(final[0] - record["prediction"][0])
    league["away_residual"].append(final[1] - record["prediction"][1])
    league["total_residual"].append(sum(final) - sum(record["prediction"]))
    prediction_modes["-".join(map(str, record["prediction"]))] += 1
    evidence_coverage["league_baseline"] += int(isinstance(record.get("league"), dict))
    evidence_coverage["live_statistics_used"] += int(record.get("liveUsed") is True)
    evidence_coverage["fixture_metadata"] += int(isinstance(record.get("fixture"), dict))
    evidence_coverage["model_metadata"] += int(isinstance(record.get("model"), dict))
    model_versions[str(record.get("model", {}).get("version", "legacy-unversioned"))] += 1
    if isinstance(record.get("lowScoreV1"), list):
        add(shadows["lowScoreV1"]["baseline"], exact(record.get("prediction"), final))
        add(shadows["lowScoreV1"]["candidate"], exact(record["lowScoreV1"], final))
    comparable = record.get("comparableV1", {}).get("score") if isinstance(record.get("comparableV1"), dict) else None
    if isinstance(comparable, list):
        add(shadows["comparableV1"]["baseline"], exact(record.get("prediction"), final))
        add(shadows["comparableV1"]["candidate"], exact(comparable, final))

    # Legacy breakScore can contain second-half goals. Use only explicitly
    # sourced period data and withhold grades if independent values disagree.
    break_evidence = list(half)
    if match.get("breakSource") in ("observed", "score-minus-second"):
        break_evidence.append([match.get("breakHome"), match.get("breakAway")])
    if record.get("breakSource") in ("observed", "score-minus-second"):
        break_evidence.append(record.get("breakScore"))
    valid_breaks = {tuple(pair) for pair in break_evidence
                    if score_pair(pair) and all(b <= f for b, f in zip(pair, final))}
    if len(valid_breaks) > 1:
        missing["conflicting_half_time_evidence"] += 1
    actual_first = sum(next(iter(valid_breaks))) if len(valid_breaks) == 1 else None
    actual_second = sum(final) - actual_first if actual_first is not None else None

    # The lock owns its initial forecast even if the secondary index failed.
    original = record.get("initialCheck")
    candidates = ([original] if isinstance(original, dict) else []) + record.get("checks", [])
    scheduled = next((c for c in candidates if c.get("stage") == "Scheduled"
                      and c.get("at") == record["at"]
                      and c.get("prediction") == record["prediction"]), None)
    if scheduled and isinstance(scheduled.get("periods"), list) and len(scheduled["periods"]) == 3:
        predicted_first, predicted_second, predicted_total = scheduled["periods"]
        if actual_first is not None and all(type(v) is int and v >= 0 for v in (predicted_first, predicted_second)):
            add(periods["first_half"], goal_hit(predicted_first, actual_first))
            add(periods["second_half"], goal_hit(predicted_second, actual_second))
        else:
            missing["unverified_half_time_or_missing_period_prediction"] += 1
        if type(predicted_total) is int and predicted_total >= 0:
            add(periods["total_goals"], goal_hit(predicted_total, sum(final)))
        else:
            missing["missing_total_prediction"] += 1
    else:
        missing["missing_prematch_period_forecast"] += 1


def finish(out):
    denominator = out["denominator"]
    out["accuracy"] = round(100 * out["hits"] / denominator, 2) if denominator else None
    return out


for value in [score, *periods.values(), *checkpoints.values(), *(v for pair in shadows.values() for v in pair.values())]:
    finish(value)

league_breakdown = {}
for name, values in leagues.items():
    finish(values["score"])
    n = values["score"]["denominator"]
    league_breakdown[name] = {
        **values["score"],
        "mean_home_residual": round(sum(values["home_residual"]) / n, 3),
        "mean_away_residual": round(sum(values["away_residual"]) / n, 3),
        "mean_total_residual": round(sum(values["total_residual"]) / n, 3),
    }
league_breakdown = dict(sorted(league_breakdown.items(), key=lambda item: (-item[1]["denominator"], item[0])))

latest = []
for entry in graded:
    match, record = entry["match"], entry["record"]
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
    "stale": bool(feed.get("stale")),
    "report_day_ist": str(day),
    "finished_fixture_count_kickoff_proxy": day_fixtures,
    "exact_score": {**score, "gap_to_80_percentage_points": None if score["accuracy"] is None else round(80 - score["accuracy"], 2)},
    "periods": periods,
    "checkpoints": {f"{stage} {minute}": metrics for (minute, stage), metrics in sorted(checkpoints.items())},
    "locked_shadow_comparisons": shadows,
    "league_breakdown": league_breakdown,
    "prediction_modes": dict(prediction_modes.most_common()),
    "evidence_coverage": {**evidence_coverage, "graded": score["denominator"]},
    "model_versions": dict(model_versions),
    "missing": missing,
    "latest_graded": latest,
    "latest_residuals": residuals,
    "coverage": {"feed_finished": len(finished), "regulation_fixtures": len(regulation), "audits_available": sum(m["id"] in audited for m in regulation)},
}, indent=2, default=dict))
