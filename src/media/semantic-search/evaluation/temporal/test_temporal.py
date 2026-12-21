"""Offline checks. No media, GPU, network or project database is required."""
import unittest
import os
from pathlib import Path
from unittest.mock import MagicMock, patch

import protocol
from directions import verdict, verify_outputs
from audit import checked_response, costs, verify_history, wire
from span_review import adjudicate, shared
from gpu_budget import RESERVE, VideoMemoryError, check_free
from protocol import Cache, GIB, MODES, STATIC, VIDEO, budget, cache_key, capture, order, rank
from windows import ranges, sample, windows


def segment(start=0, end=2000, **extra):
    return dict(assetId="a", sourceRevision="v1", scene=0, startMs=start, endMs=end,
                frames=[1, 2, 3, 4], pts=[250, 750, 1250, 1750]) | extra


class Windows(unittest.TestCase):
    def test_half_stride_tail_and_cuts(self):
        self.assertEqual(list(ranges([3300], 3500, 2000)), [
            (0, 0, 2000), (0, 1000, 3000), (0, 2000, 3300), (1, 3300, 3500)])
        for width in protocol.WIDTHS:
            result = list(ranges([], width * 2, width))
            self.assertEqual([x[1] for x in result], [0, width // 2, width])
            self.assertEqual(result[-1][2], 2 * width)
        for cuts in ([0], [10], [5, 2], [3, 3]):
            with self.assertRaises(ValueError):
                list(ranges(cuts, 10, 2000))

    def test_irregular_display_clock(self):
        asset = dict(id="a", sourceRevision="v1", pts=[0, 7, 210, 640, 1100, 1900, 2000],
                     cuts=[2000], durationMs=2001)
        first, tail = windows(asset, 2000)
        self.assertEqual(first["pts"], [210, 640, 1100, 1900])
        self.assertEqual(tail["frames"], [6] * 4)
        self.assertEqual(tail["pts"], [2000] * 4)
        with self.assertRaises(ValueError):
            sample([0, 10], 1, 10)

    def test_suppression_preserves_best_and_full_order(self):
        rows = [segment(), segment(1000, 3000), segment(scene=1), segment(assetId="b"),
                segment(sourceRevision="v2")]
        scores = [.3, .8, .8, .7, .6]
        low = rank(rows, scores, .3)
        self.assertEqual(low, dict(raw=[1, 2, 3, 4, 0], kept=[1, 2, 3, 4], parents={0:1}))
        self.assertEqual(rank(rows, scores, .5)["kept"], low["raw"])


class Storage(unittest.TestCase):
    def test_identity(self):
        sig = capture()
        row = segment()
        keys = {cache_key(row, m, sig) for m in (*MODES, STATIC)}
        self.assertEqual(len(keys), 5)
        self.assertEqual(order(row, "reverse"), [4, 3, 2, 1])
        self.assertEqual(order(row, "single"), [1])
        self.assertEqual(order(row, "repeat"), [1] * 4)
        for change in [dict(sourceRevision="v2"), dict(assetId="b"), dict(startMs=2),
                       dict(endMs=2001), dict(frames=[0, 2, 3, 4]), dict(pts=[251, 750, 1250, 1750])]:
            self.assertNotIn(cache_key(row | change, VIDEO, sig), keys)
        for key in ("model", "sampling", "dtype", "pixels", "tokenTable"):
            with patch.dict(protocol.POLICY, {key:"changed"}):
                self.assertNotIn(cache_key(row, VIDEO, capture()), keys)

    def test_atomic_pair_and_isolation(self):
        row = segment()
        cache, other = Cache(":memory:", "sig"), Cache(":memory:", "sig")
        self.addCleanup(cache.close)
        self.addCleanup(other.close)
        value = bytes(8192)
        with self.assertRaises(ValueError):
            cache.commit([(row, VIDEO, value), (row, STATIC, b"bad")])
        self.assertIsNone(cache.load(row, VIDEO))
        cache.commit([(row, VIDEO, value), (row, STATIC, value)])
        self.assertEqual(cache.load(row, STATIC), value)
        self.assertIsNone(other.load(row, STATIC))
        self.assertIsNone(cache.load(row, "reverse"))
        self.assertIsNone(cache.load(segment(sourceRevision="new"), VIDEO))
        cache.db.execute("UPDATE vectors SET digest='changed'")
        with self.assertRaises(ValueError):
            cache.load(row, STATIC)


class LimitsAndLabels(unittest.TestCase):
    def test_query_rejects_lost_monitor_during_release(self):
        import runner
        root = MagicMock()
        out = root.__truediv__.return_value
        out.name = "calibration-run-query"
        log = (out / "events.jsonl").open.return_value.__enter__.return_value
        log.read.return_value = b'{"event":"ready","time":1}\n{"event":"done"}\n'
        with (patch("runner.admit", return_value=("test", 0, 0)),
              patch("runner.subprocess.check_output", return_value="GPU-test"),
              patch("runner.monitoring") as guard, patch("runner.space"), patch("runner.sha", return_value="digest"),
              patch("runner.save") as save, patch("runner.Sampler") as monitor,
              patch("runner.psutil.virtual_memory", return_value=MagicMock(available=16*GIB)),
              patch("runner.ProbeJob") as probe, patch("runner.clock", return_value=1),
              patch("isolation.clock", return_value=1.1),
              patch("builtins.print")):
            guard.return_value.__enter__.return_value = (lambda: 6*GIB, 6*GIB, "GPU-test")
            job, sensor = probe.return_value, monitor.return_value
            job.child.poll.return_value = job.child.returncode = 0
            sensor.check.return_value = sensor.finish.return_value = None
            sensor.thread.is_alive.return_value = False
            sensor.samples = [(0, 6*GIB)]

            def release():
                if not sensor.finish.called:
                    sensor.finish.return_value = "monitor"
                return True

            job.close.side_effect = release
            with self.assertRaisesRegex(ValueError, "Stopped"):
                runner.supervise(root, root, root, "calibration", "query")
        state = save.call_args.args[1]
        self.assertEqual(state["status"], "monitor")
        self.assertTrue(state["released"])

    def test_combined_event_and_exclusion(self):
        q = dict(id="M20", category="multi")
        hit = segment(1000, 5200, role="hit", queryId="M20")
        self.assertFalse(adjudicate(q, segment(0, 8000), [hit], None)[0])
        self.assertFalse(adjudicate(q, segment(1000, 4000), [hit], None)[0])
        self.assertTrue(adjudicate(q, hit, [hit], None)[0])

    def test_frozen_parameters(self):
        expected = dict(width=8000, cut=.5, floors={"video":.51, "static":.4})
        for field, bad in (("width",2000), ("cut",.3), ("floors",{})):
            with self.assertRaises(ValueError):
                protocol.validate_choice(expected | {field:bad}, expected)

    def test_budget_and_stage_order(self):
        with self.assertRaises(OSError):
            protocol.check_disk(20*GIB, 0, 1)
        with self.assertRaises(OSError):
            protocol.check_disk(40*GIB, 4*GIB-1, 2)
        with self.assertRaises(ValueError):
            protocol.check_order("acceptance", [], "diagnostic")
        protocol.check_order("acceptance", ["index", "query"], "diagnostic")

    def test_source_signature(self):
        self.assertEqual(protocol.code_hash(b"a\r\nb\r\n"), protocol.code_hash(b"a\nb\n"))
        self.assertNotEqual(protocol.code_hash(b"a"), protocol.code_hash(b"b"))

    def test_real_environment_drift(self):
        with patch.object(protocol, "distributions", return_value=[]):
            with self.assertRaises(ValueError):
                protocol.runtime_binding()

    def test_admission_checks_registered_lock_and_score(self):
        selected = dict(width=8000, cut=.5, floors={"video":.51, "static":.4})
        common = dict(**selected, version=protocol.VERSION, capture="c", scoring="s")
        result = dict(**common, choices=[selected])
        lock = dict(**common, plan="p", calibration="r")
        def read(path, expected=None):
            if path.name == "lock.json":
                self.assertEqual(expected, "a"*64)
                return lock
            if path.name == "calibration-result.json":
                self.assertEqual(expected, "r")
                return result
            return protocol.PLANS
        with (patch.object(protocol, "read", read), patch.object(protocol, "sha", return_value="p"),
              patch.object(protocol, "capture", return_value="c"),
              patch.object(protocol, "scoring", return_value="s"),
              patch.dict(os.environ, {"AE_TEMPORAL_LOCK":"a"*64})):
            self.assertEqual(protocol.admission_lock(Path(".")), lock)
            for key, value in (("width",2000), ("cut",.3), ("floors",{}), ("scoring","outdated")):
                with patch.dict(lock, {key:value}), self.assertRaises(ValueError):
                    protocol.admission_lock(Path("."))
            with patch.dict(os.environ, {"AE_TEMPORAL_LOCK":""}), self.assertRaises(ValueError):
                protocol.admission_lock(Path("."))

    def test_elapsed_and_ledger(self):
        history = [dict(phase=p, status="complete", elapsed=1, spent=i)
                   for i,p in enumerate(("index","query","diagnostic"))]
        self.assertEqual(verify_history("acceptance", history), 3)
        history[-1]["spent"] = 1
        with self.assertRaises(ValueError):
            verify_history("acceptance", history)
        record = dict(start=1, time=2, responses={"video":dict(elapsed=.85)})
        checked_response(record,[1.1,1.9,"text"],2.1)
        for invalid in (0, .2, 1.1, float("nan")):
            record["responses"]["video"]["elapsed"] = invalid
            with self.assertRaises(ValueError):
                checked_response(record,[1.1,1.9,"text"],2.1)

    def test_resumed_costs(self):
        records = [dict(start=0, cold=1, elapsed=n+3,
                   intervals=[[2+i,2.1+i,m] for i in range(n) for m in (VIDEO,STATIC)],
                   observations=[dict(event="cost",width=2000,commits=n,elapsed=n+1,time=n+2,
                   timings=dict(decode=.2,video=.3*n,static=.4*n,write=.1))]) for n in [1,90,9]]
        total = costs(records,2000,100)
        self.assertEqual(total["elapsed"],103)
        self.assertAlmostEqual(total["timings"]["video"],30)
        with self.assertRaises(ValueError):
            costs(records[1:],2000,100)
        records[0]["observations"][0]["elapsed"] = 200
        with self.assertRaises(ValueError):
            costs(records,2000,100)

    def test_runtime_vram_protection(self):
        from gpu_budget import Sampler, MAX_GAP
        from time import perf_counter
        from unittest.mock import MagicMock
        for sensor, expected in [(lambda:RESERVE-1, "vram"),
                                 (MagicMock(side_effect=OSError("disconnected")), "monitor")]:
            sampler = Sampler(sensor, perf_counter())
            sampler.thread.start()
            sampler.thread.join(timeout=2)
            self.assertEqual(sampler.finish(), expected)
        stale = Sampler(lambda:4*GIB, perf_counter()-MAX_GAP-1)
        self.assertEqual(stale.check(), "monitor")

    def test_reject_edited_observations(self):
        # Only the read-back files are altered. The independently replayed data remains unchanged.
        root = Path("synthetic")
        original = dict(scores=[.3], warm=[1.2, 1.1, 1.2])
        direction = dict(delta=.125, result="win")
        for ranks, diag, message in (
            (dict(original, warm=[0,0,0]), direction, "Ranking or timing"),
            (original, dict(direction, delta=42), "Direction score"),
            (original, dict(direction, result="tie"), "Direction score"),
        ):
            files = {"calibration-ranks.json":wire(ranks), "calibration-directions.json":wire(diag)}
            with (patch("directions.prepare"), patch("directions.replay", return_value=original),
                  patch("directions.calculate", return_value=direction),
                  patch.object(Path, "read_bytes", lambda path:files[path.name]),
                  self.assertRaisesRegex(ValueError, message)):
                verify_outputs(None, None, root, "calibration")

    def test_vram(self):
        with self.assertRaises(ValueError):
            budget(4 * GIB - 1)
        self.assertEqual(budget(4 * GIB), 2 * GIB)
        self.assertEqual(budget(6 * GIB), 4 * GIB)
        self.assertEqual(budget(12 * GIB), 5 * GIB)
        self.assertEqual(check_free(RESERVE), 2 * GIB)
        with self.assertRaises(VideoMemoryError):
            check_free(RESERVE - 1)

    def test_roles(self):
        q = dict(id="D", category="direction")
        hit = segment(300, 1200, role="hit", queryId="D")
        wrong = segment(1350, 2200, role="reverse", queryId="D")
        self.assertTrue(adjudicate(q, segment(), [hit], None)[0])
        self.assertFalse(adjudicate(q, segment(400), [hit], None)[0])
        self.assertFalse(adjudicate(q, segment(), [hit, wrong], None)[0])
        self.assertTrue(adjudicate(q, hit, [hit], None)[0])
        self.assertFalse(adjudicate(q, wrong, [wrong], None)[0])
        self.assertEqual(shared(hit, segment(1200)), 0)
        self.assertEqual(shared(hit, segment(sourceRevision="v2")), 0)
        state = dict(id="S", category="multi")
        self.assertFalse(adjudicate(state, segment(), [hit], None)[0])
        self.assertTrue(adjudicate(state, segment(0, 1800), [hit], None)[0])
        self.assertFalse(adjudicate(dict(id="M07", category="multi"), segment(0, 1800), [hit], None)[0])
        self.assertTrue(adjudicate(dict(id="M07", category="multi"), segment(310, 900), [hit], None)[0])

    def test_tie(self):
        self.assertEqual([verdict(x) for x in (-.1, -1e-5, 0, 1e-5, .1)],
                         ["loss", "tie", "tie", "tie", "win"])


if __name__ == "__main__":
    unittest.main()
