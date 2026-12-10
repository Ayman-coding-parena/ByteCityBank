# Night Watch automated evaluation

Run from the repository root with Node.js 20. Install the project dependencies with `npm ci`.

## Run the checks

| Command | What it does |
|---|---|
| `npm run test:all` | Discovers and runs every available dataset case against the actual backend. |
| `npm run test:category -- --category ordering` | Runs cases with the category or tag `ordering`. |
| `npm run test:case -- --id verdict-outoforder` | Runs one case by its stable ID. |
| `npm run test:night0` | Replays the original Night 0 fixture and compares the full JSON bodies. |
| `npm run test:concurrency` | Runs the 30-request burst and parallel-session isolation cases. |
| `npm run test:stress` | Runs the imported Verdict burst case. |
| `npm run fuzz` | Runs the existing 20-shuffle load harness as a separate check. |
| `npm run datasets:validate` | Checks dataset structure and reports missing oracles. |
| `npm run test:framework` | Self-tests the evaluator against controlled responses. |
| `npm run test:report` | Recreates the HTML report for the latest completed run. |

By default the evaluator starts a fresh Fastify process on an ephemeral loopback port for each case. This isolates the ledger, holds, freezes, event history, rulesets, and replay cache. Use `npm run test:all -- --base-url http://127.0.0.1:3000` to test an already-running instance. External runs consistently namespace session IDs in structured event requests. A raw JSON request with a session ID requires the isolated local mode so its bytes can be preserved. Malformed raw JSON is sent as supplied.

Copy `.env.test.example` to `.env.test` for persistent settings. Existing environment variables take precedence. The defaults use `GET /health`, `POST /decide`, an 8-second request timeout, a 90-second readiness timeout, and four cases in parallel. Set `HEALTH_PATH`, `DECIDE_PATH`, `REQUEST_TIMEOUT_MS`, `HEALTH_TIMEOUT_MS`, and `TEST_CONCURRENCY` to override them. Case concurrency leaves each declared wave intact.

## Dataset sources and scheduling

Default discovery reads the tracked Night 0 fixture and recursively scans the repository’s `testdata/` and `datasets/` directories when present. Add `--data PATH` one or more times to replace the default roots, or set `DATASET_PATHS` with the platform path separator. Unreadable files, unsupported formats, malformed cases, and duplicate case IDs appear in the report. A filtered run still reports discovery errors.

The repository includes the unchanged official fixture and eight generated suites exported from the portable Verdict package. The snapshot preserves the original independent expected outputs, together with the 30 ms wave stagger and explicit delays from Verdict. Replay of the official Night 0 fixture uses its `[4, 3]` wave order and the repository’s established 50 ms stagger.

To regenerate the synthetic snapshot from the original source, point the exporter at the directory containing the portable `verdict` package:

```sh
python -B scripts/export-verdict-datasets.py /path/to/verdict_portable
```

The exporter uses the portable package’s independent Python oracle. The tested backend supplies the actual responses for the report.

## Add a dataset

Use a JSON manifest with `"format": "night-watch-eval/v1"` and a `cases` array, or use JSONL/NDJSON with one case object per line. Each case has an `id`, `category`, optional `tags`, and one or more `lanes`. Lanes execute concurrently. Each lane is a list of groups, and the next group starts after the current group completes. All steps in a group can overlap. Step start time is its `delayMs` plus its index multiplied by the group’s `staggerMs`.

```json
{
  "format": "night-watch-eval/v1",
  "cases": [{
    "id": "basic-health",
    "category": "basic-api",
    "lanes": [[{
      "steps": [{
        "id": "health",
        "request": { "endpoint": "health" },
        "expected": { "status": 200, "body": { "status": "ok" } }
      }]
    }]]
  }]
}
```

For /decide, set `request.json` to the exact JSON payload or `request.raw` to the raw body string. Sequential states such as balance after a verdict can be verified through a later probe step. A case-level assertion such as `{"step":"probe","path":["balance_after"],"equals":480}` checks that probe’s response. An assertion can use `"absent":true` to require a missing property. Record unobservable private state with `{"unavailable":"reason"}`, which makes the case oracle-pending. Use `oracleIssues` to record known problems with expected outputs and `skip` to record a deliberate exclusion. Cases are required unless they explicitly set `required` to `false`.

JSON comparisons ignore object key order and preserve array order and length. Missing values and `null` differ. Numbers use exact JavaScript equality, and the validator rejects unsafe integer oracles. Full body comparison is the default. An explicit `"mode":"partial"` allows extra object properties. The imported `"verdict"` mode checks the source oracle’s scored fields, permits omitted or null balance on non-money responses, and requires a nonempty explanation for money responses. Explanation wording remains free-form in that profile.

## Interpret the results

Each run writes `summary.json`, `results.json`, `failures.json`, `category-summary.json`, and `report.html` inside a unique run folder under `test-results/`. Use `TEST_RESULTS_DIR` to change the location. The HTML report includes category summaries and expandable case details. Results retain the dataset, event sequence when available, request, HTTP result, timing, and exact mismatch paths.

A mismatch in an HTTP response is a model failure. Dataset, transport, isolation, and runner problems are reported separately as errors. Missing expected results or unavailable state probes are reported as `ORACLE_PENDING`. Overall PASS requires at least one passing case, no failures or errors, and no required skipped or pending cases. The pass-rate denominator includes every reported result, including dataset errors.
