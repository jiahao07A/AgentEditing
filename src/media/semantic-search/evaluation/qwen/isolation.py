"""Windows process ownership and admission for the offline probe."""
from contextlib import contextmanager
import subprocess
from uuid import uuid4
from time import perf_counter as clock, sleep

import psutil
import win32api
import win32con
import win32event
import win32job


@contextmanager
def exclusive():
    # Probes always use card 0. Serialize even across separate workspaces and profiles.
    mutex = win32event.CreateMutex(None, False, r"Global\AgentEditing.QwenProbe.v2")
    try:
        rc = win32event.WaitForSingleObject(mutex, 0)
        if rc not in (win32event.WAIT_OBJECT_0, win32event.WAIT_ABANDONED):
            raise RuntimeError("Another Qwen probe is active")
        try:
            yield
        finally:
            win32event.ReleaseMutex(mutex)
    finally:
        mutex.Close()


class ProbeJob:
    """Put the suspended venv launcher in a non-inheritable job before it can load a model."""
    def __init__(self, args, stdout, stderr):
        job = self.handle = win32job.CreateJobObject(None, "QwenProbe-" + uuid4().hex)
        self.child = None
        try:
            kind = win32job.JobObjectExtendedLimitInformation
            info = win32job.QueryInformationJobObject(job, kind)
            info["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            win32job.SetInformationJobObject(job, kind, info)
            self.child = subprocess.Popen(args, stdout=stdout, stderr=stderr,
                                          creationflags=win32con.CREATE_SUSPENDED)
            process = win32api.OpenProcess(win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE,
                                           False, self.child.pid)
            try:
                win32job.AssignProcessToJobObject(job, process)
            finally:
                process.Close()
            self.process = psutil.Process(self.child.pid)
            self.process.resume()
        except BaseException:
            try:
                if self.child is not None:
                    self.child.kill()
                    self.child.wait(timeout=10)
            finally:
                job.Close()
            raise

    def close(self):
        deadline = clock() + 10
        try:
            # The launcher may have exited while a worker still owns GPU memory.
            kind = win32job.JobObjectBasicAccountingInformation
            if win32job.QueryInformationJobObject(self.handle, kind)["ActiveProcesses"]:
                win32job.TerminateJobObject(self.handle, 1)
            self.child.wait(timeout=max(0, deadline - clock()))
            while True:
                info = win32job.QueryInformationJobObject(self.handle, kind)
                if info["ActiveProcesses"] == 0:
                    return True
                if clock() >= deadline:
                    return False
                sleep(.01)
        except subprocess.TimeoutExpired:
            return False
        finally:
            self.handle.Close()


def finish_job(job, sampler):
    """Keep sampling during job teardown. Release time is part of total elapsed time."""
    begin = clock()
    try:
        released = job.close()
    finally:
        release_seconds = clock() - begin
        failure = sampler.finish() if sampler is not None else None
    return released, release_seconds, failure, clock()
