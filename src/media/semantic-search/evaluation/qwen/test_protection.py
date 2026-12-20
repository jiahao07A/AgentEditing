"""Model-free regression cases, including live Windows supervision of dummy processes."""
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, patch

import psutil

import budget
from isolation import exclusive
from run import previous_time

HERE = Path(__file__).resolve().parent


def command(code):
    return [sys.executable, "-I", "-B", "-c", f"import sys;sys.path.insert(0,{str(HERE)!r});" + code]


class Protection(unittest.TestCase):
    def test_exclusion(self):
        script = "from isolation import exclusive\nwith exclusive(): print('ok')"
        with exclusive():
            proc = subprocess.run(command(script), capture_output=True, timeout=10)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(b"Another Qwen probe", proc.stderr)
        self.assertEqual(subprocess.check_output(command(script), timeout=10).strip(), b"ok")

    def test_parent_loss(self):
        # Only the dedicated synthetic supervisor is ended, never a user process.
        script = """import subprocess, time
from isolation import ProbeJob
args=[sys.executable,'-I','-B','-c','import time;time.sleep(20)']
job=ProbeJob(args,subprocess.DEVNULL,subprocess.DEVNULL)
time.sleep(.3)
print(job.child.pid,flush=True)
time.sleep(20)
"""
        with subprocess.Popen(command(script), stdout=subprocess.PIPE) as dummy:
            try:
                proc = psutil.Process(int(dummy.stdout.readline()))
                children = [proc, *proc.children(recursive=True)]
                self.assertTrue(proc.is_running())
            finally:
                dummy.kill()
                dummy.wait(timeout=5)
            self.assertFalse(psutil.wait_procs(children, timeout=5)[1])

    def test_sampler_aborts_on_low_memory_and_lost_sensor(self):
        from gpu_budget import Sampler, RESERVE
        from time import perf_counter
        for read, expected in ((lambda: RESERVE - 1, "vram"),
                               (MagicMock(side_effect=OSError("offline")), "monitor")):
            sampler = Sampler(read, perf_counter())
            sampler.thread.start()
            sampler.thread.join(timeout=2)
            self.assertEqual(sampler.finish(), expected)

    def test_resource_replay(self):
        from evidence import verify_resource_log
        info = dict(samples=2, elapsed=.1, profile="low", status="complete",
                    minVram=3*budget.GIB, initialVram=8*budget.GIB)
        ready = dict(nvmlFree=7*budget.GIB, cudaFree=10*budget.GIB, contextFree=7*budget.GIB,
                     allocatorLimit=5*budget.GIB)
        samples = b"[0.01, 3221225472]\n[0.06, 4294967296]\n"
        verify_resource_log(info, ready, samples)
        for status, record in ((dict(info, samples=1), ready),
                               (dict(info, elapsed=1), ready),
                               (info, dict(ready, nvmlFree=3*budget.GIB))):
            with self.assertRaises(ValueError):
                verify_resource_log(status, record, samples)

    def test_history(self):
        directory = MagicMock()
        entry = MagicMock()
        directory.glob.return_value = [entry]
        status = entry.__truediv__.return_value
        status.is_file.return_value = False
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            previous_time(directory, "F", "cuda", "scale")
        status.is_file.return_value = True
        for reason in ("vram", "oom", "error", "monitor", "memory", "single", "batch", "complete"):
            record = dict(group="F", device="cuda", task="scale", profile="standard", status=reason,
                          elapsed=1201, released=True, exit=0, release=.01)
            status.read_text.return_value = json.dumps(record)
            with self.subTest(reason=reason), self.assertRaisesRegex(
                RuntimeError, "exhausted" if reason == "complete" else "stopped"
            ):
                previous_time(directory, "F", "cuda", "scale")

    def test_disk_precheck(self):
        root = MagicMock()
        root.rglob.return_value = []
        with patch("budget.shutil.disk_usage") as usage:
            usage.return_value.free = 21 * budget.GIB
            with self.assertRaises(OSError):
                budget.space(root, 2 * budget.GIB)
            usage.return_value.free = 50 * budget.GIB
            with self.assertRaises(OSError):
                budget.space(root, 21 * budget.GIB)
        self.assertEqual(budget.missing_bytes(root, [(HERE / "sources.json", 1000)]), 0)


if __name__ == "__main__":
    unittest.main()
