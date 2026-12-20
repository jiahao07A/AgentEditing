"""NVML guards for the isolated reference probe. No global driver changes."""
import sys
from contextlib import contextmanager
from threading import Event, Thread
from time import perf_counter

GIB = 1024 ** 3
RESERVE = 2 * GIB
MAX_GAP = .5


class Sampler:
    """Never block the external VRAM poll on psutil, subprocess output or disk IO."""
    def __init__(self, read_free, start):
        self.read_free = read_free
        self.start = start
        self.last = start
        self.samples = []
        self.failure = None
        self.finished = Event()
        self.thread = Thread(target=self._run, daemon=True)

    def _run(self):
        try:
            while not self.finished.is_set():
                free = self.read_free()
                now = perf_counter()
                self.samples.append((now - self.start, free))
                if free < RESERVE:
                    self.failure = "vram"
                    return
                if now - self.last > MAX_GAP:
                    self.failure = "monitor"
                    return
                self.last = now
                self.finished.wait(.04)
        except Exception:
            self.failure = "monitor"

    def check(self):
        if self.failure or perf_counter() - self.last > MAX_GAP:
            return self.failure or "monitor"
        return None

    def finish(self):
        self.finished.set()
        self.thread.join(timeout=MAX_GAP)
        if self.thread.is_alive() or not self.samples:
            return "monitor"
        return self.check()


class MonitorError(RuntimeError):
    pass


class VideoMemoryError(MemoryError):
    pass


def start_bytes(profile):
    return {"standard": 9, "low": 7}[profile] * GIB


def allocator_limit(profile, free):
    if free <= RESERVE:
        raise VideoMemoryError("No allocation headroom")
    return min({"standard": 8, "low": 5}[profile] * GIB, free - RESERVE)


def check_free(free):
    if free < RESERVE:
        raise VideoMemoryError("VRAM reserve breached")
    return free


@contextmanager
def monitoring(root, profile, *, expected_uuid=None):
    path = root / "monitor"
    if not (path / "pynvml.py").is_file() or path.resolve().parent != root:
        raise RuntimeError("Missing isolated NVML bindings")
    sys.path.insert(0, str(path))
    try:
        import pynvml
    finally:
        sys.path.pop(0)
    pynvml.nvmlInit()
    try:
        handle = pynvml.nvmlDeviceGetHandleByIndex(0)
        identifier = pynvml.nvmlDeviceGetUUID(handle)
        if expected_uuid and identifier != expected_uuid:
            raise RuntimeError("Monitored GPU changed")

        def read_free():
            try:
                return int(pynvml.nvmlDeviceGetMemoryInfo(handle).free)
            except Exception as exc:
                raise MonitorError("NVML read failed") from exc

        initial = read_free()
        if expected_uuid is None and initial < start_bytes(profile):
            raise VideoMemoryError("Insufficient VRAM at launch")
        yield read_free, initial, identifier
    finally:
        pynvml.nvmlShutdown()
