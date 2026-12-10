# Night Watch — Real-Time Transaction Risk & Fraud Decision Engine
 
**Event:** Byte City — AI Hackathon (Mission 01: Online Preliminary Round)  
**Host:** Department of CSE, RUET (RUET CSE Fest 2K27)  
**Architecture:** Single-process, in-memory deterministic banking ledger + natural-language rule compiler & evaluator

---

## 1. Overview

**Night Watch** is a high-throughput HTTP decision API built for real-time banking transaction monitoring. It ingests sequential session events (`SESSION_START`, `RULES_UPDATE`, money-in/money-out transactions, and `ANALYST_VERDICT`), compiles human-authored plain-English policy rules into an AST (Abstract Syntax Tree), computes sliding-window behavioral features strictly in Asia/Dhaka (`+06:00`) event time, and enforces atomic balance, hold, freeze, and idempotency guarantees.

### Key Capabilities
- **Natural-Language Rule Compilation:** Translates plain-English fraud rules into deterministic JSON AST conditions (`all`, `any`, `not`, comparison/membership/string/missing operators) using a hybrid LLM + local deterministic compiler pipeline with schema validation, cross-checking, and SHA-256 caching.
- **Out-of-Order & Idempotent Gatekeeper:** Handles concurrent, duplicated, and out-of-order event arrivals per session via SHA-256 canonical payload hashing, sequence buffering, single-flight draining, and configurable gap timeouts.
- **Deterministic Banking & Verdict Engine:** Synchronously processes credits, debits, temporary holds, hourly hold capacity limits, account freezes, and analyst verdicts (`FRAUD` / `LEGIT`) that release or capture holds and update known fraud payee lists.
- **Comprehensive Evaluation & Replay Suite:** Includes replay harnesses (`Night_Watch_Night_0.json`), synthetic dataset generators (`testdata/generated`), verdict dataset exporters, and concurrency fuzzers.

---

## 2. Tech Stack

- **Runtime & Language:** Node.js 22+, TypeScript (`tsconfig.json`), Python 3 (for verdict dataset export scripting)
- **Web Framework:** Fastify (`server.ts` with custom raw string body parsing)
- **State & Storage:** Single-process, in-memory session store (`Map` / `Set`) — zero external database overhead
- **Testing & Evaluation:** Built-in `node:test` runner, custom HTTP harness, replay & fuzzing tools, and multi-dataset evaluation CLI

---

## 3. Repository Structure

```text
├── scripts/
│   └── export-verdict-datasets.py   # Exports structured datasets for analyst verdict & edge-case testing
├── src/
│   ├── rules/
│   │   ├── compile.ts              # Parallel LLM rule compiler with timeout, retry, validation & SHA-256 cache
│   │   ├── evaluate.ts             # AST condition evaluator & multi-rule decision combiner
│   │   ├── keywords.txt            # Canonical keyword table, operators, and desk conventions
│   │   ├── local-compile.ts        # Deterministic fallback / local rule parser
│   │   ├── night-zero-examples.ts  # Few-shot calibration examples from Night 0
│   │   ├── phrases.ts              # Enum, operator, and desk-phrase mappings
│   │   └── provider.ts             # OpenAI-compatible LLM chat completion client
│   ├── bank.ts                     # Synchronous ledger, holds, capacity limits, freezes & analyst verdicts
│   ├── events.ts                   # Event routing and lifecycle helpers
│   ├── features.ts                 # Sliding-window f.* feature registry & built-in/event fact resolver
│   ├── gatekeeper.ts               # Per-session sequencing, canonical hashing, deduplication & gap timer
│   ├── server.ts                   # Fastify HTTP server (GET /health, POST /decide)
│   ├── time.ts                     # Fixed +06:00 (Asia/Dhaka) timestamp parsing & calendar boundary math
│   ├── type.ts / types.ts          # Core shared TypeScript contracts and AST interfaces
│   └── validate.ts                 # Strict schema, enum, type, and timestamp validator (400 responses)
├── test/
│   ├── eval/                       # Evaluation framework (CLI, workers, dataset runners, comparison & reports)
│   ├── testdata/generated/         # Generated synthetic night & verdict test datasets
│   ├── Night_Watch_Night_0.json    # Reference test scenario
│   ├── fuzz.ts                     # Concurrency, out-of-order wave, duplicate & balance invariant fuzzer
│   ├── http-harness.ts             # HTTP test client wrapper
│   ├── night-watch.test.ts         # Core unit & integration test suite
│   └── replay.ts                   # Deterministic Night 0 & out-of-order wave replay runner
├── .env.test.example               # Example environment configuration
├── package.json                    # Dependencies and npm scripts
├── tsconfig.json                   # TypeScript compiler configuration
├── README-testing.md               # Detailed guide for running eval, replay, and fuzz suites
└── README.md                       # Project documentation
```

---

## 4. Setup & Running Locally

### Prerequisites
- **Node.js** `v22+` and `npm`
- **Python 3** (optional, only needed to run `scripts/export-verdict-datasets.py`)

### Installation
```bash
git clone <YOUR_GITHUB_REPO_URL>
cd <REPO_FOLDER>
npm install
```

### Environment Variables
Create a `.env` file in the root directory (do **not** commit `.env`; see `.env.test.example` for reference):

```env
PORT=3000
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=your_api_key_here
LLM_MODEL=gpt-4o-mini
LLM_FALLBACK_MODEL=gpt-4o-mini
```

| Variable | Description |
| :--- | :--- |
| `PORT` | Port Fastify binds to on `0.0.0.0` (defaults to `3000`). |
| `LLM_BASE_URL` | Base URL for the OpenAI-compatible chat completions endpoint. |
| `LLM_API_KEY` | API key for the LLM provider (kept strictly in environment variables). |
| `LLM_MODEL` | Primary model used for compiling natural-language rules. |
| `LLM_FALLBACK_MODEL` | Optional fallback model used if the first compilation attempt fails validation. |

### Build & Start
```bash
# Type-check / build TypeScript
npm run build

# Start the production server
npm start
```

### Verify Health Endpoint
```bash
curl -i http://localhost:3000/health
# Expected: HTTP/1.1 200 OK -> {"status":"ok"}
```

---

## 5. System Architecture & Pipeline

Every request to `POST /decide` flows through a strict, deterministic pipeline:

```text
POST /decide (raw JSON string)
  │
  ├─► 1. Validation (validate.ts)
  │     Checks JSON syntax, envelope fields, event type, required fields, types, and +06:00 timestamps.
  │     Invalid requests return HTTP 400 immediately without mutating state or consuming a seq.
  │
  ├─► 2. Gatekeeper & Ordering (gatekeeper.ts)
  │     • Computes SHA-256 over canonical JSON (deep-sorted keys).
  │     • Duplicate seq + identical hash  -> returns the original in-flight or resolved promise.
  │     • Duplicate seq + different hash  -> returns HTTP 409 PAYLOAD_MISMATCH.
  │     • seq < nextSeq or seq in gaveUp  -> returns HTTP 409 STALE_SEQ.
  │     • Starts rule compilation immediately for SESSION_START / RULES_UPDATE.
  │     • Buffers out-of-order events and runs a single-flight drain loop with a gap timer
  │       (default gap_timeout_ms = 1500 ms) so missing sequences never deadlock a session.
  │
  ├─► 3. Rule Compilation (rules/compile.ts, local-compile.ts, provider.ts)
  │     • Compiles enabled rules in parallel (up to 12 concurrent calls, 3s per-call timeout, 6s total budget).
  │     • Validates AST operators, nesting, value types, and fact names against keywords.txt.
  │     • Cross-checks numbers, quoted strings, freeze/stop flags, and decisions against rule text.
  │     • Caches verified compilations by SHA-256 of rule text; returns 422 COMPILATION_FAILED on unreadable rulesets.
  │
  ├─► 4. Feature Extraction & Evaluation (features.ts, time.ts, rules/evaluate.ts)
  │     • Computes all required f.* sliding-window features, built-ins, and event.<path> facts using
  │       Asia/Dhaka (+06:00) event timestamps.
  │     • Evaluates enabled rules sorted by (priority ASC, id code-point ASC) and stops on matching stop rules.
  │
  └─► 5. Synchronous Banking & Verdict Engine (bank.ts)
        • Enforces frozen account checks, available balance checks, hourly hold capacity caps,
          and account freeze actions before appending the processed event to session history.
```

---

## 6. Analyst Verdict System & Test Datasets

### Analyst Verdict Lifecycle (`bank.ts`)
When an `ANALYST_VERDICT` event arrives referencing a prior `ref_seq`:
1. **Open Hold Resolution:** Looks up an open hold created by `ref_seq`:
   - **`FRAUD`:** Releases the reserved hold back to the sender's available balance without crediting any receiver.
   - **`LEGIT`:** Captures the held funds permanently and, if the transaction was an `INTERNAL` transfer, credits the receiving account's available balance.
2. **Fraud Payee Intelligence:** Independently of hold state, if `ref_seq` corresponds to any processed `TRANSFER` in session history and the verdict is `FRAUD`, the payee identifier is added to `session.fraudPayees`, enabling downstream rules (e.g., known-fraud-payee checks) to trigger on future transactions.
3. **Response:** Returns a standard plain `ACK` (`{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}`) and records the verdict in session history.

### Generated Datasets & Evaluation Harness (`scripts/`, `test/`)
To thoroughly verify edge cases beyond the baseline `Night_Watch_Night_0.json` dataset:
- **Verdict Dataset Exporter (`scripts/export-verdict-datasets.py`):** Generates targeted multi-sequence scenarios testing open hold captures (`LEGIT`), hold releases (`FRAUD`), internal receiver crediting, closed/non-existent `ref_seq` handling, and post-verdict `fraudPayees` propagation.
- **Synthetic Night Datasets (`test/testdata/generated/`):** Covers all event types, boundary timestamps (`[t - W, t]`), Dhaka midnight/hour rollovers, `includeCurrent` semantics, missing values, and hourly hold capacity saturation.
- **Automated Testing Suite (`test/`):**
  - `npm test` — Runs unit and integration tests (`night-watch.test.ts` and `framework.test.ts`).
  - `test/replay.ts` — Replays `Night_Watch_Night_0.json` including concurrent out-of-order waves (`4, 3` vs `3, 4`) and diffs every response field and `facts` value.
  - `test/fuzz.ts` — Stress-tests sessions with concurrent debits, duplicate retries, dropped packets, and multi-session isolation to guarantee zero negative balances and deterministic outcomes.
  - `test/eval/cli.ts` — Runs batch evaluations across generated datasets and produces comparison reports (`report.ts`).

---

## 7. Key Design Decisions & Assumptions

1. **Event-Time Determinism (`time.ts`):** All sliding windows (`[t - W, t]`, inclusive on both ends), `first_seen_days` calendar day counts, and hourly hold capacity buckets are calculated strictly from the event's `+06:00` timestamp—never from the host OS clock.
2. **Multi-Rule Decision Combination (`rules/evaluate.ts`):** When multiple rules match without an early `stop`, the final decision follows severity precedence (`DECLINE > HOLD > APPROVE`), `reason_codes` collects distinct non-`NONE` reasons in evaluation order, and `freezeRule` is true if any matched `DECLINE` rule specifies `freeze: true`.
3. **Missing Value Semantics:** Any leaf comparison on a missing, `null`, or type-mismatched fact evaluates to `false` (including `neq` and `not_in`), except `is_missing` which evaluates to `true`. `not` negates the inner boolean result. Booleans and numbers are strictly distinct types.
4. **Unknown Facts:** Any feature or window outside the canonical keyword table compiles to `unknown.<name>` (resolving to missing) rather than guessing a lookalike feature.
5. **Hold Capacity Override:** If a transaction evaluates to `HOLD` but the event's Dhaka date+hour has already reached `hold_capacity_per_hour`, the decision converts to `APPROVE` with `reason_codes: ["HOLD_CAPACITY_EXCEEDED"]` while preserving `matched_rules`.

---

## 8. AI Tools, Models & Credits

In accordance with the **Byte City Official Rulebook**:

- **AI Coding Assistants Used:**
  - **ChatGPT / Claude / Gemini (LLM Coding Assistants):** Used during the hackathon window to scaffold module interfaces, draft unit/fuzz test cases, and refine prompt engineering and documentation. All generated code was reviewed, integrated, and verified by the team.
- **AI Models Used at Runtime:**
  - **OpenAI-Compatible Chat Models (e.g., `gpt-4o-mini` / configured `LLM_MODEL`):** Used exclusively at rule-compilation time (`SESSION_START` and `RULES_UPDATE`) to translate plain-English fraud rules into validated JSON ASTs. Transaction evaluation and ledger execution are 100% deterministic code.
- **Open-Source Libraries & Frameworks:**
  - **Fastify** — HTTP server framework
  - **TypeScript** & **Node.js (`node:test`, `node:crypto`)** — Core runtime, typing, hashing, and test runner
  - **Night Watch Problem Statement, Rule Language Specification & `Night_Watch_Night_0.json`** — Provided by the RUET CSE Fest 2K27 Problem-Setting Team.
