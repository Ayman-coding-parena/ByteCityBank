"""Snapshot the portable Verdict suites using their independent Python oracle."""

import argparse
import itertools
import json
import sys
from pathlib import Path


CATEGORIES = {
    "Validation": ("validation", ["basic-api"]),
    "Idempotency": ("idempotency", ["ruleset-updates"]),
    "OutOfOrder": ("ordering", []),
    "Concurrency": ("concurrency", ["stress"]),
    "Ledger_Taka": ("ledger", ["holds", "freeze", "consequences"]),
    "Facts_Features": ("features", []),
    "Rule_Engine": ("rules", ["ruleset-updates"]),
    "Isolation": ("isolation", ["concurrency"]),
}


def export(portable: Path, output: Path) -> None:
    sys.path.insert(0, str(portable.resolve()))
    from verdict.suites import build_all_suites

    cases = []
    for suite in build_all_suites(None):
        if suite.name == "Night_0":
            continue  # The runner reads the unmodified official fixture directly.
        category, tags = CATEGORIES[suite.name]
        steps = []
        for index, step in enumerate(suite.steps, 1):
            step_data = {
                "id": f"delivery-{index:03}",
                "label": step.label,
                "sequence": step.seq,
                "delayMs": round(step.delay_before_s * 1000),
                "request": {"raw": step.raw_body} if step.raw_body is not None else {"json": step.event},
                "expected": {
                    "status": step.expected_status,
                    "mode": "verdict",
                    **({"body": step.expected_body} if step.expected_body is not None else {}),
                },
                "source": {"dimension": step.dimension, "takaLabel": step.taka_label},
            }
            steps.append((step, step_data))

        if suite.parallel_sessions:
            lanes = {}
            for step, data in steps:
                lanes.setdefault(step.session_id, []).append({"steps": [data]})
            schedule = list(lanes.values())
        else:
            groups = []
            # A non-wave step is a separate barrier, even beside other non-wave steps.
            for key, items in itertools.groupby(steps, lambda pair: pair[0].wave_group or pair[1]["id"]):
                batch = list(items)
                groups.append({
                    "staggerMs": 30 if batch[0][0].wave_group else 0,
                    "steps": [data for _, data in batch],
                })
            schedule = [groups]
        cases.append({
            "id": "verdict-" + suite.name.lower().replace("_", "-"),
            "category": category,
            "tags": tags,
            "description": suite.description,
            "lanes": schedule,
        })

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({
        "format": "night-watch-eval/v1",
        "source": "Verdict portable suites.py and independent oracle.py; wave timing from runner.py",
        "cases": cases,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Exported {len(cases)} generated suites to {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("portable", type=Path)
    parser.add_argument("output", type=Path, nargs="?", default=Path("testdata/generated/verdict.json"))
    args = parser.parse_args()
    export(args.portable, args.output)
