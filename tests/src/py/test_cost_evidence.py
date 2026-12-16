from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


def load(name: str):
    spec = importlib.util.spec_from_file_location(
        f"agent_executor_cost_evidence_{name}", Path(__file__).resolve().parents[3] / "src/py" / f"{name}.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TELEMETRY = load("telemetry")
POLICY = load("conductor_policy")


class SummaryEvidenceSignalTests(unittest.TestCase):
    def write_result(self, folder: Path, name: str, value: dict) -> None:
        run = folder / name
        run.mkdir(parents=True)
        (run / "result.json").write_text(json.dumps(value), encoding="utf-8")

    def test_completion_verification_acceptance_and_unknown_remain_separate(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            self.write_result(
                runs,
                "completed-unverified",
                {
                    "task_archetype": "debug-invariants",
                    "task_category": "bugfix",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "COMPLETE",
                    "task_outcome": "complete",
                    "verification": {"status": "skipped"},
                },
            )
            self.write_result(
                runs,
                "verified-not-accepted",
                {
                    "task_archetype": "debug-invariants",
                    "task_category": "bugfix",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "completed",
                    "task_outcome": "complete",
                    "verification": {"passed": True, "status": "passed"},
                },
            )
            self.write_result(
                runs,
                "explicitly-accepted",
                {
                    "task_archetype": "debug-invariants",
                    "task_category": "bugfix",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "review": {"task_outcome": "ACCEPTED", "verification": {"status": "passed"}},
                },
            )
            self.write_result(
                runs,
                "failed-verification",
                {
                    "task_archetype": "debug-invariants",
                    "task_category": "bugfix",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "COMPLETE",
                    "verification": {"passed": False},
                },
            )
            self.write_result(
                runs,
                "unknown-outcome",
                {
                    "task_archetype": "debug-invariants",
                    "task_category": "bugfix",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "mystery",
                },
            )
            self.write_result(
                runs,
                "not-run",
                {
                    "task_archetype": "debug-invariants",
                    "task_category": "bugfix",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "native_handoff",
                    "task_outcome": "not_run",
                },
            )
            summary = TELEMETRY.summarize_runs(runs)

        group = summary["groups"][0]
        self.assertEqual(group["task_category"], "bugfix")
        self.assertEqual(group["task_categories"], ["bugfix"])
        self.assertEqual(group["quality_runs"], 5)
        self.assertEqual(group["accepted_runs"], 4)
        self.assertEqual(group["completed_runs"], 3)
        self.assertEqual(group["externally_verified_runs"], 2)
        self.assertEqual(group["verification_failed_runs"], 1)
        self.assertEqual(group["verification_unknown_runs"], 2)
        self.assertEqual(group["explicitly_accepted_runs"], 1)
        self.assertEqual(group["explicit_acceptance_rate"], 0.2)
        self.assertEqual(group["unknown_runs"], 1)

    def test_task_category_metadata_survives_grouping(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            self.write_result(
                runs,
                "one",
                {
                    "task_archetype": "structural-refactor",
                    "task_spec": {"category": "migration"},
                    "engine": "claude",
                    "model": "claude-best",
                    "effort": "high",
                    "status": "completed",
                    "task_outcome": "complete",
                },
            )
            summary = TELEMETRY.summarize_runs(runs)

        group = summary["groups"][0]
        self.assertEqual(group["task_archetype"], "structural-refactor")
        self.assertEqual(group["task_category"], "migration")
        self.assertEqual(group["task_categories"], ["migration"])


class AcceptedOutcomeCostEvidenceTests(unittest.TestCase):
    def state(self) -> dict:
        return {
            "task_id": "task-evidence",
            "status": "accepted",
            "task_spec": {"task_category": "bugfix"},
            "runs": [
                {"run_id": "r1", "kind": "implementation"},
                {"run_id": "r2", "kind": "correction"},
            ],
            "cost_ledger": {
                "r1": {
                    "api_reference_estimate": {
                        "estimated_usd": 0.25,
                        "gaps": [],
                        "kind": "standard_api_reference_for_reported_usage",
                    },
                    "native_estimate_usd": 0,
                    "duration_seconds": 0,
                    "executor_attempts": [{}, {}, {}],
                },
                "r2": {
                    "api_reference_estimate": 0,
                    "native_estimate_usd": 0.5,
                    "duration_seconds": 12,
                    "execution_retries": 1,
                },
            },
            "decisions": [{"run_id": "r2", "decision": "accept", "review_minutes": 0}],
        }

    def test_structured_and_legacy_estimates_including_zero_aggregate(self) -> None:
        cost = POLICY.accepted_outcome_cost(self.state(), brief_bytes={"r1": 0, "r2": 4})
        self.assertTrue(cost["accepted"])
        self.assertEqual(cost["task_category"], "bugfix")
        self.assertEqual(cost["api_reference_estimate_usd"], 0.25)
        self.assertEqual(cost["native_estimate_usd"], 0.5)
        self.assertEqual(cost["duration_seconds"], 12.0)
        self.assertEqual(cost["context_transfer_bytes"], 4.0)
        self.assertEqual(cost["parent_review_minutes"], 0.0)
        self.assertEqual(cost["missing"], [])
        self.assertEqual(cost["attempts"], {"total": 2, "retries": 4, "settled": 2})

    def test_all_zero_costs_are_known_zero_not_missing(self) -> None:
        state = self.state()
        state["cost_ledger"]["r1"]["api_reference_estimate"] = {"estimated_usd": 0}
        state["cost_ledger"]["r2"]["api_reference_estimate"] = 0.0
        cost = POLICY.accepted_outcome_cost(state)
        self.assertEqual(cost["api_reference_estimate_usd"], 0.0)
        self.assertNotIn("api_reference_estimate", cost["missing"])

    def test_structured_missing_estimate_stays_unknown(self) -> None:
        state = self.state()
        state["cost_ledger"]["r2"]["api_reference_estimate"] = {
            "estimated_usd": None,
            "gaps": ["model_has_no_verified_tariff"],
        }
        cost = POLICY.accepted_outcome_cost(state)
        self.assertIsNone(cost["api_reference_estimate_usd"])
        self.assertIn("api_reference_estimate", cost["missing"])

    def test_legacy_tariff_estimate_key_is_normalized_when_estimate_key_absent(self) -> None:
        state = self.state()
        entry = state["cost_ledger"]["r2"]
        del entry["api_reference_estimate"]
        entry["tariff_estimate"] = {"estimated_usd": 0.1}
        cost = POLICY.accepted_outcome_cost(state)
        self.assertEqual(cost["api_reference_estimate_usd"], 0.35)
        self.assertEqual(cost["missing"], [])

    def test_settle_records_structured_estimate_and_retry_count(self) -> None:
        state = {"budget": {"limit": 2, "reserved": {"req": 1}, "used": 0}, "cost_ledger": {}}
        run = {"run_id": "r1", "request_id": "req", "kind": "implementation"}
        result = {
            "status": "completed",
            "tariff_estimate": {"estimated_usd": 0, "gaps": []},
            "usage": {"native_cost_usd": 0},
            "duration_seconds": 1.5,
            "executor_attempts": [{}, {}],
        }
        POLICY.settle(state, run, result)
        entry = state["cost_ledger"]["r1"]
        self.assertEqual(entry["api_reference_estimate"], {"estimated_usd": 0, "gaps": []})
        self.assertEqual(entry["execution_retries"], 1)
        self.assertEqual(state["budget"]["used"], 1)


if __name__ == "__main__":
    unittest.main()
