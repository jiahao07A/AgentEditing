"""Small model-free tests of scorekeeping, frame checks and interrupted attempts."""
import unittest
from unittest.mock import patch

from report import compare, compare_cost, compare_inputs, quantiles, summarize, validate
from gpu_budget import GIB, allocator_limit, check_free
from run import gpu_preflight


def sample():
    return dict(event="result", mode="file", frames=4, variant=0, supplied=[0, 10, 21, 31],
                pts=[0, 1.25, 2.625, 3.875], processorIds=[0, 10, 21, 31], modelIds=[0, 10, 21, 31],
                grid=[[2, 16, 32]], metadata=dict(fps=8, total_num_frames=32,
                                               frames_indices=[0, 10, 21, 31]),
                timeTokens=["0.6", "3.2"], decode=.1, preprocess=.2, inference=.7, total=1.,
                score=.625, repeatDiff=0)


class Tests(unittest.TestCase):
    def test_nearest_rank(self):
        self.assertEqual(quantiles([3, 2, 1]), [2, 3])
        self.assertEqual(quantiles(range(1, 21)), [10, 19])
        with self.assertRaises(ValueError):
            quantiles([.1, float("nan")])

    def test_no_fallback_or_reorder(self):
        validate(sample(), "E")
        for key, bad in (("modelIds", [0] * 4), ("processorIds", [31, 21, 10, 0]),
                         ("timeTokens", ["0.2", "1.2"]), ("pts", []), ("grid", []),
                         ("score", float("nan")), ("repeatDiff", .01), ("total", 2)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate({**sample(), key: bad}, "E")

    def test_vector_contract(self):
        info = dict(sample(), norm=.999, dims=2048, repeatCos=1., fp32Norm=1.)
        validate(info, "F")
        for key, bad in (("fp32Norm", .998), ("repeatCos", .99), ("dims", 1024)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate({**info, key: bad}, "F")

    def test_partial_batch_is_not_a_trial(self):
        status = dict(status="batch", group="E", task="scale")
        events = [dict(event="batch", time=0, count=5, n=4, trial=0), sample()]
        with patch("report.read_attempt", return_value=(status, events)):
            report = summarize(None)
            self.assertEqual(report["cells"], [])
            self.assertEqual(report["interrupted"]["completed"], 1)
            events.append(dict(event="end_batch", time=120))
            with self.assertRaises(ValueError):
                summarize(None)

    def test_complete_requires_all_cells(self):
        status = dict(status="complete", group="E", task="scale")
        with patch("report.read_attempt", return_value=(status, [dict(event="done")])):
            with self.assertRaises(ValueError):
                summarize(None)

    def test_uri_keeps_source_clock(self):
        validate(dict(sample(), mode="uri"), "E")

    def test_overrun_never_counts_as_completed(self):
        for duration, stop in [(16, "single"), (121, "batch")]:
            status = dict(status=stop, group="E", task="scale")
            row = sample()
            if stop == "single":
                row.update(total=16., inference=15.7)
            events = [dict(event="blocked_video", mode=m) for m in ("uri", "bad")] + [
                dict(event="batch", time=0, count=1, n=4, trial=0), row,
                dict(event="end_batch", time=duration + .1)]
            with patch("report.read_attempt", return_value=(status, events)):
                self.assertEqual(summarize(None)["cells"], [])

    def test_repeated_input_and_score_drift(self):
        for fields in ({"tokens": 11}, {"score": .01}):
            row = dict(sample(), tokens=10)
            with patch("report.read_attempt", return_value=({}, [row, dict(row, **fields)])):
                with self.assertRaises(ValueError):
                    compare_inputs(None, None)

    def test_cumulative_deadline_excludes_only_late_trial(self):
        from evidence import eligible_events
        status = dict(schema=2, task="scale", group="E", start=100, previousSeconds=1196,
                      status="elapsed")
        events = [dict(event="blocked_video", time=100, mode=m) for m in ("uri", "bad")]
        for trial in range(3):
            events.extend([dict(event="batch", count=1, n=4, trial=trial, time=100 + trial),
                           dict(sample(), time=101 + trial),
                           dict(event="end_batch", time=101 + trial)])
        events[-1]["time"] = 104
        self.assertEqual(len(eligible_events(events, status)), len(events))
        events[-1]["time"] = 104.01
        with patch("report.read_attempt", return_value=(status, events)):
            stats = summarize(None)
        self.assertEqual(stats["cells"][0]["trials"], 2)
        self.assertEqual(stats["interrupted"]["trial"], 3)
        self.assertEqual(stats["interrupted"]["completed"], 1)
        self.assertEqual(compare_cost(stats, stats), [])
        with self.assertRaises(ValueError):
            eligible_events(events, dict(status, status="complete"))

    def test_gpu_limit(self):
        with patch("run.subprocess.check_output", return_value="9215\n"), self.assertRaises(MemoryError):
            gpu_preflight()
        with patch("run.subprocess.check_output", return_value="9216\n"):
            gpu_preflight()

    def test_low_budget_is_opt_in(self):
        with patch("run.subprocess.check_output", return_value="7168\n"):
            gpu_preflight("low")
            with self.assertRaises(MemoryError):
                gpu_preflight()
        with patch("run.subprocess.check_output", return_value="7167\n"), self.assertRaises(MemoryError):
            gpu_preflight("low")

    def test_post_context_cap(self):
        self.assertEqual(allocator_limit("low", 9 * GIB), 5 * GIB)
        self.assertEqual(allocator_limit("low", 7 * GIB - 1), 5 * GIB - 1)
        self.assertEqual(allocator_limit("standard", 11 * GIB), 8 * GIB)
        with self.assertRaises(MemoryError):
            allocator_limit("low", 2 * GIB)
        self.assertEqual(check_free(2 * GIB), 2 * GIB)
        with self.assertRaises(MemoryError):
            check_free(2 * GIB - 1)

    def test_comparison_rejects_same_device(self):
        status = dict(group="F", device="cpu", precision="bfloat16")
        with patch("report.read_attempt", return_value=(status, [])), self.assertRaisesRegex(
            ValueError, "CPU and CUDA"
        ):
            compare(None, None)

    def test_speedup_excludes_missing_and_partial_trials(self):
        cell = dict(count=5, frames=4, total=[12, 18], trials=3)
        partial = dict(cell, count=15, trials=2)
        cpu = dict(cells=[cell, partial])
        gpu = dict(cells=[dict(cell, total=[2, 2]), dict(cell, count=15), dict(cell, count=20)])
        self.assertEqual(compare_cost(cpu, gpu), [dict(count=5, frames=4, p50=6, p95=9)])

    def test_compare_inputs_checks_identity_and_deduplicates(self):
        left = dict(sample(), tokens=100)
        right = dict(left, score=.65)
        with patch("report.read_attempt", side_effect=[({}, [left]), ({}, [right, right])]):
            paired = compare_inputs(None, None)
            self.assertEqual((paired["sharedInputs"], paired["aboveThreshold"]), (1, 1))
        with patch("report.read_attempt", side_effect=[({}, [left]), ({}, [dict(right, tokens=99)])]):
            with self.assertRaisesRegex(ValueError, "input differs"):
                compare_inputs(None, None)

    def test_reversal_is_distinct_from_tie(self):
        def log(scores):
            return {}, [dict(sample(), variant=i, tokens=100, score=s) for i, s in enumerate(scores)]
        with patch("report.read_attempt", side_effect=[log([.4, .5, .6]), log([.5, .4, .5])]):
            stats = compare_inputs(None, None)["ordering"][0]
        self.assertEqual((stats["pairs"], stats["reversed"], stats["tiedEither"]), (3, 1, 1))


if __name__ == "__main__":
    unittest.main()
