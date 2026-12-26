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
