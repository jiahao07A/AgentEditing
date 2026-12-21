"""Offline checks; all adapters, clocks, processes and artifacts are simulated."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import supervise as s
from device import validate


class Protection(unittest.TestCase):
    def setUp(self):
        self.state = dict(status="complete", exit=0, released=True, spent=3, elapsed=.6,
                          releaseSeconds=.2, initial=6*s.GIB, minHost=5*s.GIB, peak=s.GIB,
                          samples=2, maxGap=.3, minFree=3*s.GIB)
        self.samples = [[.1,4*s.GIB],[.4,3*s.GIB]]
        self.state["maxGap"] = .4-.1

    def test_history(self):
        s.check_state(self.state,self.samples,3)
        for name,value in [("elapsed",-1800),("elapsed",float('nan')),("elapsed",1798),
                           ("releaseSeconds",-.1),("exit",1),("status","error"),("minFree",1),
                           ("spent",2),("peak",16*s.GIB),("released",False),("maxGap",1),
                           ("initial",3*s.GIB), ("minHost",s.GIB),("samples",4),
                           ("initial",float("inf")), ("minHost",float("inf"))]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                s.check_state(self.state|{name:value},self.samples,3)

    def test_tail_gap_and_memory(self):
        for samples in (self.samples, self.samples+[[1.25, s.GIB]]):
            with self.assertRaises(ValueError):
                s.check_state(self.state|dict(elapsed=1.4,releaseSeconds=1.,samples=len(samples)),samples,3)

    def test_sensor_runs_until_close(self):
        calls = []
        class Job:
            def close(self):
                calls.append("close")
                return True
        class Sensor:
            def finish(self):
                calls.append("finish")
                return "vram"
        with patch("isolation.clock", side_effect=[.4,1.4,1.401]):
            released,elapsed,failure,stop = s.finish_job(Job(),Sensor())
        self.assertEqual(calls,["close","finish"])
        self.assertTrue(released)
        self.assertAlmostEqual(elapsed,1)
        self.assertEqual(stop,1.401)
        self.assertEqual(failure,"vram")

    def test_device_requires_both_counters(self):
        expected = dict(uuid="card",luid="abc")
        proof = dict(device=expected,pid=1,committed={"abc":1024},running={"abc":1})
        validate(proof,expected)
        for field in ("committed","running"):
            for invalid in ({},{"other":1},{"abc":0},{"abc":1,"other":1}):
                with self.assertRaises(ValueError):
                    validate(proof|{field:invalid},expected)
        with self.assertRaises(ValueError):
            validate(proof,expected|{"uuid":"another"})

    def test_cleanup_error_still_stops_sensor(self):
        from unittest.mock import MagicMock
        job, sensor = MagicMock(), MagicMock()
        job.close.side_effect = OSError("job query failed")
        with self.assertRaises(OSError):
            s.finish_job(job, sensor)
        sensor.finish.assert_called_once()

    def test_admission_rejects_bad_history(self):
        identity=dict(split="calibration",phase="probe",lock=None,device={"luid":"fixture"},spent=0,initial=6*s.GIB)
        root=Path("simulation")
        for change in (dict(elapsed=-1800),dict(exit=1),dict(released=False),dict(maxGap=1)):
            state=self.state|identity|change|dict(monitor="m")
            with patch("supervise.read",side_effect=[state,identity,self.samples]), self.assertRaises(ValueError):
                s.admit(root,"calibration","index-balanced",identity["device"])
        with (patch("supervise.read",side_effect=[self.state|identity,identity|{"initial":3*s.GIB}]),
              self.assertRaisesRegex(ValueError,"startup drift")):
            s.admit(root,"calibration","index-balanced",identity["device"])


if __name__ == "__main__":
    unittest.main()
