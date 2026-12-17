from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock


def load(name: str):
    spec = importlib.util.spec_from_file_location(
        f"agent_executor_{name}", Path(__file__).resolve().parents[3] / "src/py" / f"{name}.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TELEMETRY = load("telemetry")
ROUTES = load("routes")
FAMILIES = load("families")


class TelemetrySummaryTests(unittest.TestCase):
    def write_result(self, folder: Path, name: str, value: dict) -> None:
        run = folder / name
        run.mkdir(parents=True)
        (run / "result.json").write_text(json.dumps(value), encoding="utf-8")

    def test_opencode_variant_takes_precedence_over_effort(self):
        with tempfile.TemporaryDirectory() as root:
            for index, variant in enumerate(("high", "max", "high")):
                self.write_result(
                    Path(root),
                    str(index),
                    {
                        "model": "shared",
                        "engine": "opencode",
                        "variant": variant,
                        "effort": {"bound": None if index == 0 else "high"},
                        "status": "COMPLETE",
                    },
                )
            rows = TELEMETRY.summarize_runs(Path(root))["groups"]
            self.assertEqual({r["effort"]: r["runs"] for r in rows}, {"high": 2, "max": 1})

    def test_same_model_profiles_and_legacy_receipts_keep_separate_health(self):
        with tempfile.TemporaryDirectory() as root:
            for index, scope in enumerate(("a", "b", None)):
                self.write_result(
                    Path(root),
                    str(index),
                    {
                        "model": "shared",
                        "engine": "codex",
                        "profile_scope": scope,
                        "status": "FAILED" if index == 0 else "COMPLETE",
                    },
                )
            rows = TELEMETRY.summarize_runs(Path(root))["groups"]
            self.assertEqual({r.get("profile_scope"): r["accepted_runs"] for r in rows}, {"a": 0, "b": 1, None: 1})

    def test_summarize_groups_receipts_and_computes_rates_and_median(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            self.write_result(
                runs,
                "one",
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "requested_model": "gpt:sol",
                    "effort": {"bound": "high"},
                    "status": "COMPLETE",
                    "verification": {"passed": True},
                    "duration_ms": 1000,
                },
            )
            self.write_result(
                runs,
                "two",
                {
                    "role": "debug-invariants",
                    "route": {
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "requested_model": "gpt:sol",
                        "effort": "high",
                    },
                    "review": {"task_outcome": "ACCEPTED", "verification": {"status": "passed"}},
                    "resumed_from": "earlier-result.json",
                    "attempts": 1,
                    "elapsed_ms": 3000,
                },
            )
            self.write_result(
                runs,
                "three",
                {
                    "task_archetype": "debug-invariants",
                    "request": {"engine": "codex", "model": "gpt-6-sol", "effort": "high"},
                    "status": "FAILED",
                    "executor_attempts": [{}, {}],
                    "duration_seconds": 5,
                },
            )
            self.write_result(
                runs,
                "four",
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "COMPLETE",
                    "verification": {"passed": False},
                    "timing": {"duration_ms": 2000},
                },
            )

            summary = TELEMETRY.summarize_runs(runs)

        self.assertEqual(summary["runs"], 4)
        self.assertEqual(summary["skipped_results"], 0)
        self.assertEqual(
            summary["groups"],
            [
                {
                    "task_archetype": "debug-invariants",
                    "task_category": None,
                    "task_categories": [],
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "runs": 4,
                    "quality_runs": 4,
                    "accepted_runs": 3,
                    "first_pass_runs": 2,
                    "first_pass_rate": 0.5,
                    "accepted_rate": 0.75,
                    "completed_runs": 2,
                    "completion_rate": 0.5,
                    "externally_verified_runs": 2,
                    "verification_failed_runs": 1,
                    "verification_unknown_runs": 1,
                    "external_verification_rate": 0.5,
                    "explicitly_accepted_runs": 1,
                    "explicit_acceptance_rate": 0.25,
                    "unknown_runs": 0,
                    "wilson_lb_95": 0.300642,
                    "rolling_14d_runs": 4,
                    "rolling_14d_success_rate": 0.75,
                    "rolling_14d_wilson_lower_bound": 0.300642,
                    "degraded": False,
                    "degradation_drop": 0.0,
                    "median_duration_ms": 2500.0,
                    "requested_models": ["gpt:sol"],
                }
            ],
        )

    def test_non_quality_outcomes_do_not_penalize_wilson_lower_bound_or_accepted_rate(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            for idx in range(4):
                self.write_result(
                    runs,
                    f"good-{idx}",
                    {
                        "task_archetype": "debug-invariants",
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "effort": "high",
                        "status": "COMPLETE",
                    },
                )
            for idx, non_quality in enumerate(
                ("dry_run", "native_handoff", "not_run", "preflight_failed", "provider_quota_exhausted")
            ):
                self.write_result(
                    runs,
                    f"non-quality-{idx}",
                    {
                        "task_archetype": "debug-invariants",
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "effort": "high",
                        "status": non_quality,
                    },
                )
            self.write_result(
                runs,
                "native-handoff-not-run",
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "native_handoff",
                    "task_outcome": "not_run",
                },
            )
            self.write_result(
                runs,
                "completed-not-run",
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt-6-sol",
                    "effort": "high",
                    "status": "completed",
                    "task_outcome": "not_run",
                },
            )
            summary = TELEMETRY.summarize_runs(runs)

        group = summary["groups"][0]
        self.assertEqual(group["runs"], 11)
        self.assertEqual(group["quality_runs"], 4)
        self.assertEqual(group["accepted_runs"], 4)
        self.assertEqual(group["accepted_rate"], 1.0)
        self.assertAlmostEqual(group["wilson_lb_95"], round(TELEMETRY.wilson_lower_bound(4, 4), 6))

    def test_rolling_14d_window_flags_silent_nerf_degradation_and_demotes_candidate(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            # 15 historical runs (30 days ago) all succeeded -> baseline high
            for idx in range(15):
                self.write_result(
                    runs,
                    f"hist-{idx}",
                    {
                        "task_archetype": "debug-invariants",
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "requested_model": "gpt:sol",
                        "effort": "high",
                        "status": "COMPLETE",
                        "completed_at": "2026-10-01T12:00:00Z",
                    },
                )
            # 5 recent runs (within 14 days of 2026-11-04) with only 2 successes (40%)
            for idx in range(5):
                self.write_result(
                    runs,
                    f"recent-{idx}",
                    {
                        "task_archetype": "debug-invariants",
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "requested_model": "gpt:sol",
                        "effort": "high",
                        "status": "COMPLETE" if idx < 2 else "FAILED",
                        "completed_at": "2026-11-01T12:00:00Z",
                    },
                )
            summary = TELEMETRY.summarize_runs(runs, now="2026-11-04T00:00:00Z")

        group = summary["groups"][0]
        self.assertEqual(group["quality_runs"], 20)
        self.assertEqual(group["accepted_runs"], 17)
        self.assertEqual(group["accepted_rate"], 0.85)
        self.assertEqual(group["rolling_14d_runs"], 5)
        self.assertEqual(group["rolling_14d_success_rate"], 0.4)
        self.assertTrue(group["degraded"])
        self.assertEqual(group["degradation_drop"], 0.45)

        candidates = [
            {"engine": "codex", "model": "gpt:sol", "effort": "high", "quota_pace": "available"},
            {"engine": "claude", "model": "claude:frontier", "effort": "high", "quota_pace": "available"},
        ]
        ranked = TELEMETRY.rank_candidates_by_telemetry(candidates, "debug-invariants", summary=summary)
        self.assertEqual([c["model"] for c in ranked], ["claude:frontier", "gpt:sol"])
        self.assertTrue(ranked[1]["degraded"])
        self.assertEqual(ranked[1]["telemetry_status"], "degraded")

    def test_small_samples_get_a_lower_wilson_bound_than_larger_successful_samples(self) -> None:
        one_of_one = TELEMETRY.wilson_lower_bound(1, 1)
        forty_five_of_fifty = TELEMETRY.wilson_lower_bound(45, 50)

        self.assertIsNotNone(one_of_one)
        self.assertIsNotNone(forty_five_of_fifty)
        self.assertLess(one_of_one, forty_five_of_fifty)

    def test_missing_metadata_is_grouped_as_unspecified_and_bad_files_are_counted(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            self.write_result(runs, "missing", {"status": "FAILED"})
            broken = runs / "broken"
            broken.mkdir()
            (broken / "result.json").write_text("{", encoding="utf-8")

            summary = TELEMETRY.summarize_runs(runs)

        self.assertEqual(summary["runs"], 1)
        self.assertEqual(summary["skipped_results"], 1)
        self.assertEqual(
            summary["groups"][0],
            {
                "task_archetype": "unspecified",
                "task_category": None,
                "task_categories": [],
                "engine": "unspecified",
                "model": "unspecified",
                "effort": "unspecified",
                "runs": 1,
                "quality_runs": 1,
                "accepted_runs": 0,
                "first_pass_runs": 0,
                "first_pass_rate": 0.0,
                "accepted_rate": 0.0,
                "completed_runs": 0,
                "completion_rate": 0.0,
                "externally_verified_runs": 0,
                "verification_failed_runs": 0,
                "verification_unknown_runs": 1,
                "external_verification_rate": 0.0,
                "explicitly_accepted_runs": 0,
                "explicit_acceptance_rate": 0.0,
                "unknown_runs": 0,
                "wilson_lb_95": 0.0,
                "rolling_14d_runs": 1,
                "rolling_14d_success_rate": 0.0,
                "rolling_14d_wilson_lower_bound": 0.0,
                "degraded": False,
                "degradation_drop": 0.0,
                "median_duration_ms": None,
                "requested_models": [],
            },
        )

    def test_candidate_ranker_uses_requested_selector_and_preserves_unranked_slots(self) -> None:
        summary = {
            "groups": [
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt-6.1-sol",
                    "effort": "high",
                    "runs": 5,
                    "accepted_runs": 2,
                    "first_pass_runs": 1,
                    "accepted_rate": 0.4,
                    "wilson_lb_95": TELEMETRY.wilson_lower_bound(2, 5),
                    "requested_models": ["gpt:sol"],
                },
                {
                    "task_archetype": "debug-invariants",
                    "engine": "claude",
                    "model": "claude-fable-5-1",
                    "effort": "high",
                    "runs": 5,
                    "accepted_runs": 5,
                    "first_pass_runs": 5,
                    "accepted_rate": 1.0,
                    "wilson_lb_95": TELEMETRY.wilson_lower_bound(5, 5),
                    "requested_models": ["claude:frontier"],
                },
            ]
        }
        candidates = [
            {
                "engine": "codex",
                "model": "gpt:sol",
                "effort": "high",
                "quota_pace": "available",
            },
            {"engine": "agy", "model": "gemini:pro", "quota_pace": "available"},
            {"engine": "claude", "model": "claude:frontier", "effort": "high", "quota_pace": "available"},
        ]

        ranked = TELEMETRY.rank_candidates_by_telemetry(candidates, "debug-invariants", summary=summary)

        self.assertEqual([candidate["model"] for candidate in ranked], ["claude:frontier", "gemini:pro", "gpt:sol"])
        self.assertEqual([candidate["sample_count"] for candidate in ranked], [5, None, 5])
        self.assertGreater(ranked[0]["wilson_lb_95"], ranked[2]["wilson_lb_95"])
        self.assertEqual(ranked[2]["recovery_rate"], 0.25)
        self.assertEqual(ranked[1]["telemetry_status"], "no_telemetry")

    def test_candidate_ranker_does_not_mix_archetypes_or_rank_below_three_runs(self) -> None:
        summary = {
            "groups": [
                {
                    "task_archetype": "structural-refactor",
                    "engine": "codex",
                    "model": "gpt:sol",
                    "effort": "unspecified",
                    "runs": 100,
                    "accepted_runs": 100,
                    "first_pass_runs": 100,
                    "accepted_rate": 1.0,
                    "wilson_lb_95": 0.963005,
                    "requested_models": [],
                },
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt:sol",
                    "effort": "unspecified",
                    "runs": 2,
                    "accepted_runs": 2,
                    "first_pass_runs": 2,
                    "accepted_rate": 1.0,
                    "wilson_lb_95": 0.510109,
                    "requested_models": [],
                },
                {
                    "task_archetype": "debug-invariants",
                    "engine": "claude",
                    "model": "claude:frontier",
                    "effort": "unspecified",
                    "runs": 3,
                    "accepted_runs": 2,
                    "first_pass_runs": 1,
                    "accepted_rate": 2 / 3,
                    "wilson_lb_95": TELEMETRY.wilson_lower_bound(2, 3),
                    "requested_models": [],
                },
                {
                    "task_archetype": "debug-invariants",
                    "engine": "codex",
                    "model": "gpt-6.1-sol",
                    "effort": "unspecified",
                    "runs": 100,
                    "accepted_runs": 100,
                    "first_pass_runs": 100,
                    "accepted_rate": 1.0,
                    "wilson_lb_95": 0.963005,
                    "requested_models": ["gpt:terra"],
                },
            ]
        }

        ranked = TELEMETRY.rank_candidates_by_telemetry(
            [
                {"engine": "codex", "model": "gpt:sol", "quota_pace": "available"},
                {"engine": "claude", "model": "claude:frontier", "quota_pace": "available"},
            ],
            "debug-invariants",
            summary=summary,
        )

        self.assertEqual([candidate["model"] for candidate in ranked], ["gpt:sol", "claude:frontier"])
        self.assertEqual(ranked[0]["sample_count"], 2)
        self.assertEqual(ranked[0]["telemetry_status"], "insufficient_sample")

    def test_cli_emits_json_and_default_cache_location_follows_environment(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            output = io.StringIO()
            with mock.patch.dict(os.environ, {"AGENT_EXECUTOR_HOME": temporary}), contextlib.redirect_stdout(output):
                exit_code = TELEMETRY.main(["summarize", "--runs-dir", temporary, "--format", "json"])
                default_dir = TELEMETRY.default_runs_dir()

        self.assertEqual(exit_code, 0)
        self.assertEqual(default_dir, Path(temporary) / "runs-v1")
        self.assertEqual(json.loads(output.getvalue())["groups"], [])


class TaskArchetypeRouteTests(unittest.TestCase):
    def test_route_candidates_preserves_primary_first_and_alternate_order(self) -> None:
        routes = {
            "debug-invariants": {
                "engine": "codex",
                "model": "gpt:sol",
                "effort": "high",
                "alternates": [
                    {"engine": "claude", "model": "claude:frontier", "effort": "high"},
                    {"engine": "codex", "model": "gpt:luna", "effort": "max"},
                ],
            }
        }

        candidates = ROUTES.route_candidates("debug-invariants", routes)

        self.assertEqual(
            candidates,
            [
                {"engine": "codex", "model": "gpt:sol", "effort": "high"},
                {"engine": "claude", "model": "claude:frontier", "effort": "high"},
                {"engine": "codex", "model": "gpt:luna", "effort": "max"},
            ],
        )
        candidates[0]["model"] = "changed"
        self.assertEqual(routes["debug-invariants"]["model"], "gpt:sol")

    def test_default_archetype_candidates_preserve_existing_roles(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "absent-config.json"
            with mock.patch.dict(os.environ, {"AGENT_EXECUTOR_CONFIG": str(config)}):
                routes = ROUTES.load_routes()

        existing = {"implementation", "consultation", "claude", "gemini", "opencode"}
        archetypes = {
            "debug-invariants",
            "structural-refactor",
            "ui-design-system",
            "architecture-conductor",
            "mechanical-sweep",
            "independent-review",
            "web-research",
        }
        self.assertTrue(existing.issubset(routes))
        self.assertTrue(archetypes.issubset(routes))
        families = FAMILIES.load_families()
        neon_fallbacks = {
            "debug-invariants": "gemini:neon-xhigh",
            "structural-refactor": "gemini:neon-high",
            "independent-review": "gemini:neon-xhigh",
        }
        for role in archetypes:
            with self.subTest(role=role):
                candidates = ROUTES.route_candidates(role, routes)
                self.assertEqual(len(candidates), 4 if role in neon_fallbacks else 3)
                if role in neon_fallbacks:
                    self.assertEqual(candidates[-1]["model"], neon_fallbacks[role])
                for candidate in candidates:
                    self.assertTrue(candidate.get("engine") and candidate.get("model"))
                    self.assertIsNotNone(FAMILIES.parse_selector(candidate["model"], families))

    def test_tier_strengths_describe_each_family_tier_without_changing_selector_values(self) -> None:
        families = FAMILIES.load_families()

        for name, family in families.items():
            strengths = family.get("tier_strengths")
            self.assertIsInstance(strengths, dict, name)
            self.assertEqual(set(strengths), set(family["tiers"]), name)
            for tier, value in family["tiers"].items():
                with self.subTest(family=name, tier=tier):
                    self.assertIsInstance(value, str)
                    self.assertTrue(strengths[tier])
                    self.assertTrue(all(isinstance(item, str) and item for item in strengths[tier]))


POLICY = load("conductor_policy")


class AcceptedOutcomeCostTests(unittest.TestCase):
    def state(self) -> dict:
        return {
            "task_id": "task-1",
            "status": "accepted",
            "runs": [
                {"run_id": "r1", "kind": "implementation"},
                {"run_id": "r2", "kind": "correction"},
            ],
            "cost_ledger": {
                "r1": {"api_reference_estimate": 0.4, "native_estimate_usd": None, "duration_seconds": 120},
                "r2": {"api_reference_estimate": 0.1, "native_estimate_usd": None, "duration_seconds": 30},
            },
            "decisions": [{"run_id": "r2", "decision": "accept", "review_minutes": 4}],
        }

    def test_totals_include_retries_review_and_context(self) -> None:
        cost = POLICY.accepted_outcome_cost(self.state(), brief_bytes={"r1": 900, "r2": 300})
        self.assertTrue(cost["accepted"])
        self.assertEqual(cost["attempts"], {"total": 2, "retries": 1, "settled": 2})
        self.assertEqual(cost["api_reference_estimate_usd"], 0.5)
        self.assertEqual(cost["duration_seconds"], 150.0)
        self.assertEqual(cost["context_transfer_bytes"], 1200.0)
        self.assertEqual(cost["parent_review_minutes"], 4.0)

    def test_missing_telemetry_stays_missing(self) -> None:
        state = self.state()
        del state["cost_ledger"]["r2"]
        state["decisions"][0].pop("review_minutes")
        cost = POLICY.accepted_outcome_cost(state)
        self.assertIsNone(cost["api_reference_estimate_usd"])
        self.assertIsNone(cost["native_estimate_usd"])
        self.assertIsNone(cost["parent_review_minutes"])
        self.assertIsNone(cost["context_transfer_bytes"])
        self.assertIn("api_reference_estimate", cost["missing"])
        self.assertIn("parent_review_minutes", cost["missing"])
        self.assertEqual(cost["attempts"]["settled"], 1)

    def test_task_outcome_cost_reads_brief_sizes(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "task.json").write_text(json.dumps(self.state()))
            for run_id, text in (("r1", "brief one"), ("r2", "two")):
                (directory / "runs" / run_id).mkdir(parents=True)
                (directory / "runs" / run_id / "brief.md").write_text(text)
            cost = TELEMETRY.task_outcome_cost(directory)
            self.assertEqual(cost["context_transfer_bytes"], float(len("brief one") + len("two")))
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(TELEMETRY.main(["outcome-cost", "--task-dir", str(directory)]), 0)
            self.assertEqual(json.loads(output.getvalue())["task_id"], "task-1")

    def test_host_checks_reverify_runs_do_not_wipe_accepted_outcome_cost(self) -> None:
        state = {
            "task_id": "task-reverify",
            "status": "accepted",
            "runs": [
                {"run_id": "r1", "kind": "implementation", "transport": "executor"},
                {"run_id": "r2", "kind": "verification", "transport": "host_checks"},
            ],
            "cost_ledger": {
                "r1": {"api_reference_estimate": 0.42, "native_estimate_usd": 0.31, "duration_seconds": 95},
                "r2": {"api_reference_estimate": None, "native_estimate_usd": 0, "duration_seconds": 3},
            },
            "decisions": [{"run_id": "r2", "decision": "accept", "review_minutes": 2}],
        }
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "task.json").write_text(json.dumps(state))
            (directory / "runs" / "r1").mkdir(parents=True)
            (directory / "runs" / "r1" / "brief.md").write_text("brief one")
            # reverify creates runs/r2 without brief.md
            (directory / "runs" / "r2" / "artifacts").mkdir(parents=True)
            cost = TELEMETRY.task_outcome_cost(directory)
        self.assertEqual(cost["attempts"], {"total": 1, "retries": 0, "settled": 1})
        self.assertEqual(cost["api_reference_estimate_usd"], 0.42)
        self.assertEqual(cost["native_estimate_usd"], 0.31)
        self.assertEqual(cost["duration_seconds"], 95.0)
        self.assertEqual(cost["context_transfer_bytes"], float(len("brief one")))
        self.assertEqual(cost["missing"], [])

    def test_summarize_runs_excludes_host_checks_transport(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runs = Path(temporary)
            for name, payload in (
                (
                    "llm-run",
                    {
                        "task_archetype": "debug-invariants",
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "effort": "high",
                        "status": "COMPLETE",
                    },
                ),
                (
                    "reverify-run",
                    {
                        "task_archetype": "debug-invariants",
                        "engine": "codex",
                        "model": "gpt-6-sol",
                        "effort": "high",
                        "status": "FAILED",
                        "transport": "host_checks",
                    },
                ),
            ):
                (runs / name).mkdir()
                (runs / name / "result.json").write_text(json.dumps(payload), encoding="utf-8")
            summary = TELEMETRY.summarize_runs(runs)
        group = summary["groups"][0]
        self.assertEqual(group["runs"], 2)
        self.assertEqual(group["quality_runs"], 1)
        self.assertEqual(group["accepted_runs"], 1)
        self.assertEqual(group["accepted_rate"], 1.0)


if __name__ == "__main__":
    unittest.main()
