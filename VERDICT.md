# Night Watch Verdict Tool

Local automated evaluator & score calculator for the **BYTE CITY AI Hackathon — Mission 01: Night Watch** (`Night_Watch_Problem_Statement.pdf` & `Night_Watch_Rule_Language.pdf`).

Zero third-party dependencies — runs on **Python 3.10+** standard library only (no `pip install` needed).

---

## Quick Start

### Option A: Single-File Portable Bundle (`verdict_portable.pyz`)
Copy `verdict_portable.pyz` to any laptop where your API server is running (it already embeds `Night_Watch_Night_0.json`):

```bash
# 1. Start your API server first (e.g. on port 8000)
# 2. Run the full 9-dimension evaluation:
python verdict_portable.pyz --url http://localhost:8000
```

### Option B: Source / Extracted ZIP (`verdict.py` + `verdict/`)
If you extracted `verdict_portable.zip` (or are running from the project root):

```bash
python verdict.py --url http://localhost:8000
```

### Verify the Tool Itself (`--self-test`)
Starts an internal spec-compliant reference server on an ephemeral localhost port and runs all suites against it:

```bash
python verdict_portable.pyz --self-test
```

---

## Common Commands

```bash
# Test only the official Night 0 practice file first
python verdict_portable.pyz --url http://localhost:8000 --only Night_0

# Test specific suites only
python verdict_portable.pyz --url http://localhost:8000 --only Validation Idempotency OutOfOrder

# Test a deployed HTTPS service
python verdict_portable.pyz --url https://your-service.example.com

# Test an API running on another laptop over the same Wi-Fi/LAN
# (Note: bind the other laptop's server to 0.0.0.0, e.g. --host 0.0.0.0 --port 8000)
python verdict_portable.pyz --url http://192.168.x.x:8000

# Save full detailed JSON report and show up to 100 failed checks
python verdict_portable.pyz --url http://localhost:8000 --json-report report.json --max-failures 100
```

---

## CLI Flags

| Flag | Description |
| :--- | :--- |
| `--url <BASE_URL>` | Base URL of your API exposing `GET /health` and `POST /decide`. |
| `--only <SUITE ...>` | Run only selected suites (see list below). Untested dimensions show `N/A`. |
| `--night0 <PATH>` | Custom path to `Night_Watch_Night_0.json` (defaults to `problem_set/Night_Watch_Night_0.json`, with embedded fallback). |
| `--json-report <PATH>` | Export complete score breakdown, latency stats, and failures to JSON. |
| `--max-failures <N>` | Maximum number of failed checks printed in terminal (default: `30`). |
| `--no-proxy` | Bypass system HTTP/HTTPS proxy for all requests (loopback/LAN IPs bypass automatically). |
| `--insecure` | Skip TLS certificate verification (useful for self-signed local HTTPS). |
| `--self-test` | Run all suites against the internal reference engine (`100.00 / 100` sanity check). |

---

## Test Suites & 9 Scoring Dimensions

The full run sends **118 HTTP requests** (`741` individual field checks + Taka Saved calculation) across 9 suites covering all official scoring dimensions:

| Suite (`--only` name) | Requests | What It Tests |
| :--- | :---: | :--- |
| `Night_0` | 7 | Exact replay of `Night_Watch_Night_0.json` (status, decision, reasons, matched rules, `balance_after`, `facts`, OOO wave `[4, 3]`). |
| `Validation` | 15 | All `400` errors (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`) and verifies `400` does **not** consume `seq`. |
| `Idempotency` | 9 | Duplicate replay (including replaying pre-`RULES_UPDATE` responses unchanged) and `409 PAYLOAD_MISMATCH`. |
| `OutOfOrder` | 7 | Out-of-order burst reordering, `1500ms` `gap_timeout_ms`, and `409 STALE_SEQ` on late copy of a dropped `seq`. |
| `Concurrency` | 32 | 30 concurrent money-out requests hitting a single account (checks atomic balance updates and `INSUFFICIENT_FUNDS`). |
| `Ledger_Taka` | 14 | `INTERNAL` transfers, `HOLD` + `ANALYST_VERDICT` (`LEGIT`/`FRAUD`), `confirmed_fraud`, `hold_capacity_per_hour` across Dhaka hours, `FREEZE`, money-in on frozen account, and **Taka Saved**. |
| `Facts_Features` | 12 | Built-in facts, inclusive/exclusive time windows `[t-W, t]`, missing key behavior, disabled-rule fact exclusion, no leaked `event.*`. |
| `Rule_Engine` | 6 | `bool` vs `int` strict typing, `neq`/`not` on missing facts, Bangla Unicode NFC `contains_any`, priority tie-breaking by `id`, unknown facts as missing, `RULES_UPDATE` history. |
| `Isolation` | 16 | 4 simultaneous sessions sharing identical `A-100` / `C-100` / `X-100` IDs to detect cross-session state leaks. |

### Official Dimension Weights (100 Marks)

| Dimension | Marks |
| :--- | :---: |
| Facts & features | 18 |
| Rule engine | 14 |
| Concurrency | 12 |
| Out-of-order handling | 12 |
| Consequences (Taka) | 12 |
| Ledger | 10 |
| Idempotency | 9 |
| Validation | 7 |
| Isolation | 6 |
| **Total** | **100** |

Per dimension formula: `marks * (passed_checks / total_checks)`
Taka formula: `Saved = Taka_fraud_held_or_declined - 1.5 * Taka_legit_held_or_declined`, normalized against the reference engine (`0..1`) * `12`.

---

## Troubleshooting

- **Connection refused / `GET /health` failed**: Make sure your API server is running and returns HTTP `200` with `{"status": "ok"}` on `GET /health`.
- **Timeouts (`> 8000 ms`)**: The grader enforces an `8s` limit per `/decide` request. Note that `OutOfOrder` intentionally triggers a `1500ms` `gap_timeout_ms` wait (`max_ms` ~ `1510ms` is normal).
- **Testing across laptops on Wi-Fi**: Start your API bound to `0.0.0.0` (not `127.0.0.1`), allow the port in Windows Firewall if prompted, and pass `http://<SERVER_LAPTOP_IP>:<PORT>` to `--url`.
- **Proxy error (`Direct IP access is not allowed`)**: Localhost and LAN IP addresses bypass system proxies automatically; use `--no-proxy` if testing through a custom hostname.
