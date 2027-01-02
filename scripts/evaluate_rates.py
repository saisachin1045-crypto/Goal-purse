"""Offline, paired evaluation of pre-match rate scaling.

Accept three chronological lists of deduplicated, eligible observations
(train, validation, test) on stdin. Each row has id, at, kickoff, settledAt
(UTC milliseconds), prediction, final and rates (paired home/away values).
Use rates available at forecast time only. Never update the archive.
"""
import json
import math
import sys



def evaluate(rows, factors=None):
    n = len(rows)
    if not n:
        raise ValueError("No eligible examples")
    hits = error = improved = lost = 0
    for row in rows:
        base, final = row["prediction"], row["final"]
        guess = base if factors is None else [
            math.floor(rate * factor) for rate, factor in zip(row["rates"], factors)
        ]
        hits += guess == final
        improved += guess == final and base != final
        lost += guess != final and base == final
        error += sum(abs(x-y) for x, y in zip(guess, final))
    return dict(n=n, hits=hits, misses=n-hits, accuracy=hits/n, mae=error/(2*n),
                gained=improved, lost=lost)


def compare(splits):
    train, val, test = (splits[key] for key in ("train", "validation", "test"))
    if not train or not val or not test:
        raise ValueError("Empty partition")
    seen = set()
    for split in (train, val, test):
        for row in split:
            if row["id"] in seen:
                raise ValueError("Duplicate fixture")
            seen.add(row["id"])
            if not 0 < row["at"] < row["kickoff"] < row["settledAt"]:
                raise ValueError("Unverified forecast timeline")
            if len(row["rates"]) != 2 or not all(math.isfinite(x) and x >= 0 for x in row["rates"]):
                raise ValueError("Unknown rate")
            for pair in (row["prediction"], row["final"]):
                if len(pair) != 2 or not all(type(x) is int and x >= 0 for x in pair):
                    raise ValueError("Invalid score")
    # Purge labels unknown when the next block was forecast.
    t0, t1 = len(train), len(val)
    train = [r for r in train if r["settledAt"] < min(v["at"] for v in val)]
    val = [r for r in val if r["settledAt"] < min(v["at"] for v in test)]
    if len(train) < 20 or len(val) < 10 or len(test) < 10:
        raise ValueError("Insufficient chronologically separated records")
    # A fixed prior of 100 goals per side pulls estimates towards no change.
    scale = [max(.90, min(1.10, (100+sum(r["final"][i] for r in train)) /
                 (100+sum(r["rates"][i] for r in train)))) for i in range(2)]
    trials = []
    for fraction in (.5, 1.):
        factors = [1+fraction*(x-1) for x in scale]
        trials.append(dict(factors=factors, **evaluate(val, factors)))
    # Select on validation only. Report the selected proposal even when it loses.
    chosen = max(trials, key=lambda x: (x["hits"], -x["mae"]))
    base_val = evaluate(val)
    baseline = evaluate(test)
    candidate = evaluate(test, chosen["factors"])
    return dict(purged=[t0-len(train), t1-len(val)], training=evaluate(train),
                validation=base_val, trials=trials, factors=chosen["factors"],
                baseline=baseline, candidate=candidate,
                change_pp=100*(candidate["accuracy"]-baseline["accuracy"]),
                validation_improved=chosen["hits"] > base_val["hits"] and chosen["mae"] <= base_val["mae"])


if __name__ == "__main__":
    print(json.dumps(compare(json.load(sys.stdin)), indent=2, allow_nan=False))
