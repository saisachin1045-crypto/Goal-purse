# GoalPulse

[Open the live football dashboard](https://goalpulse-football-lab.saisachin1045.chatgpt.site)

Build with `node scripts/build.mjs` and check with `node scripts/validate-artifact.mjs`. The server needs a worker runtime, a `BUCKET` object storage binding and the `FLASHSCORE_FSIGN` feed credential. The live archive resides on Sites.

## Neatlogs telemetry

Browser forecasts now POST to the same-origin `/api/telemetry/forecast` route. The worker exports OTLP protobuf to `NEATLOGS_ENDPOINT/v1/traces` with the private `NEATLOGS_API_KEY` header `x-api-key`. Configure `NEATLOGS_PROJECT` as the service name. Do not put the API key in browser JavaScript or public environment variables.

The route returns `exported`, `traceId`, `collectorAccepted`, `detectorsVerified:false`, and per-forecast `evaluations`. A successful response means the collector accepted the export; it does **not** establish that Neatlogs detectors or server-side evals have run. A failing local guardrail is explicitly tagged `neatlogs.guardrail.passed=false`; inspect its status in Neatlogs after ingestion.

Run `node scripts/test-telemetry.mjs`, `node scripts/build.mjs`, and `node scripts/validate-artifact.mjs` before publishing the generated `dist` directory to the existing Site. The test uses a mocked collector and deliberately invalid probability (1.2); it does not transmit a real trace.

After publishing, open a fixture and inspect the browser console for `GoalPulse OTLP export accepted`. Confirm that the same trace ID appears in Neatlogs, with three spans (workflow, score consistency, probability validity). To test a failing evaluation against real Neatlogs, send a controlled QA fixture with probability 1.2 from an authorized same-origin context. Do not claim a detector ran until the Neatlogs UI shows the detector/eval result for that trace.

Forecast input and output use the Neatlogs SDK attributes `input.value` and `output.value` on the root and validation spans. Earlier exports used unrecognized attribute names; existing ingested rows are not rewritten by this change.

## Background telemetry and reliability

The collection loop exports one receipt per batch with the processed fixture statuses, checkpoint and original-lock events, and settlement comparisons. A direct audit exports only newly saved checkpoint/lock or settlement events, not repeated archive reads. Automatic reconciliation emits settlement events. The model and immutable original archive are not rewritten. A trace failure never invalidates successfully saved forecasts.

Nearest-match learning accepts only samples whose outcomes were settled before the new forecast timestamp. New immutable locks record fixture identity, league, kickoff, model version, and parameters; settled learning samples record forecast, kickoff, and settlement timestamps. Legacy samples without settlement provenance are excluded from rate adjustment.

Transient network errors, 408/425/429 and 5xx responses are retried up to three attempts using the same encoded trace/span IDs. Exhausted transient failures are persisted under a separate R2 queue; later collection invocations retry pending packets with bounded exponential backoff and record final outcomes. Permanent/ambiguous responses are reported without blind retries. The private /qa dashboard shows recent background delivery receipts and queued counts; collector acceptance is not verification of Neatlogs UI indexing, detectors or Evals.

Run all tests after building: `node scripts/build.mjs && for t in scripts/test-*.mjs; do node "$t" || exit 1; done && node scripts/validate-artifact.mjs`.

## Archive checks and five-minute collection

The normal collector follows every cursor. For live matches only, supply the same fresh Site JSON on stdin to `python3 scripts/collect-feed.py --live`. The live option needs the matching worker revision. One invocation records the currently observable time bucket. Five-minute coverage needs a caller at least that frequent. An hourly run cannot fill the gaps. The minute is estimated from kickoff and stage. First-half stoppage, half-time and the second-half restart have separate keys.

The original record owns the initial prediction, period forecast and input summary. Subsequent attempts can restore its checkpoint index from that immutable snapshot. No new prediction is reconstructed for older records. A conflicting result or team identity needs source review. A missing regulation score stays ungraded. The audit reports the observed break separately. The match summary can infer the break from full score minus second-period goals. The daily report uses only observed half-time checkpoints for period grades.

The receipts-only route `GET /api/qa?receipts=1` avoids scanning settled forecasts. Receipt acceptance does not establish dashboard or detector visibility.

## Offline validation

Run `node scripts/build.mjs`, every `scripts/test-*.mjs` with Node, then `node scripts/validate-artifact.mjs`. The tests also use Python 3. No live credentials are required.

`python3 scripts/evaluate_rates.py` reads chronological train, validation and test groups on stdin. Use one pre-match row per fixture with verified kickoff, forecast and settlement times, original predicted score, regulation score and original adjusted scoring rates. The script removes earlier outcomes unavailable at the next forecast cutoff, selects a bounded rate change on validation, and compares it to the archived predictions on the same test fixtures. It changes no production parameters.
