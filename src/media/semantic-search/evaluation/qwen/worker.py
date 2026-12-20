"""Single offline Qwen worker. Invoked only by run.py under its watchdog."""
import atexit
import json
import os
import re
import sys
from pathlib import Path
from time import perf_counter as clock

ROOT = Path(sys.argv[1])
GROUP, TASK, PRECISION, DEVICE, PROFILE, GPU_ID, CONTRACT = sys.argv[2:9]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from gpu_budget import MonitorError, VideoMemoryError, allocator_limit, check_free, monitoring
from contract import QUERY, binding, digest, identity

os.environ.update(HF_HOME=str(ROOT / "hf"), HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  CUDA_VISIBLE_DEVICES=GPU_ID if DEVICE == "cuda" else "",
                  FORCE_QWENVL_VIDEO_READER="torchvision",
                  TOKENIZERS_PARALLELISM="false", TORCH_HOME=str(ROOT / "torch"))
if DEVICE == "cuda":
    os.environ["CUDA_CACHE_PATH"] = str(ROOT / "cuda-cache")


def emit(event, **data):
    print(json.dumps(dict(event=event, time=clock(), **data), allow_nan=False), flush=True)


def failed(kind, error, traceback):
    reason = "error"
    if isinstance(error, VideoMemoryError):
        reason = "vram"
    elif isinstance(error, MonitorError) or kind.__module__ == "pynvml":
        reason = "monitor"
    elif kind.__name__ == "OutOfMemoryError" or "out of memory" in str(error).lower():
        reason = "oom"
    elif isinstance(error, MemoryError):
        reason = "memory"
    emit("failure", reason=reason, exception=kind.__name__)
    sys.__excepthook__(kind, error, traceback)


sys.excepthook = failed
if TASK == "stall":
    import time
    time.sleep(30)
    sys.exit(1)

manifest = binding(ROOT, GROUP, PRECISION)
if identity(manifest) != CONTRACT:
    raise ValueError("Inputs changed before execution")

if DEVICE == "cuda":
    # Validate the shared venv first. Only the inference process loads the CUDA overlay.
    sys.path.insert(0, str(ROOT / "accelerator"))

import torch
import torchvision
from PIL import Image

torch.set_num_threads(8)
resources = {}
if DEVICE == "cuda":
    if (not torch.cuda.is_available() or not torch.cuda.is_bf16_supported()
            or torch.__version__ != "2.8.0+cu128" or torchvision.__version__ != "0.23.0+cu128"):
        raise RuntimeError("Required CUDA runtime unavailable")
    cuda_free, total = torch.cuda.mem_get_info()
    # CUDA can report more available memory than physical free VRAM on Windows.
    guard = monitoring(ROOT, PROFILE, expected_uuid=GPU_ID)
    read_free, nvml_free, _ = guard.__enter__()
    atexit.register(guard.__exit__, None, None, None)
    free = min(cuda_free, nvml_free)
    limit = allocator_limit(PROFILE, free)
    torch.cuda.set_per_process_memory_fraction(limit / total)
    torch.cuda.reset_peak_memory_stats()
    resources = dict(contextFree=free, nvmlFree=nvml_free, cudaFree=cuda_free, allocatorLimit=limit)


def available_vram():
    try:
        cuda_free = torch.cuda.mem_get_info()[0]
    except Exception as exc:
        raise MonitorError("CUDA memory read failed") from exc
    return check_free(min(cuda_free, read_free()))


sys.path.insert(0, str(ROOT / "ref"))
if GROUP == "F":
    import qwen3_vl_embedding as ref
    Factory = ref.Qwen3VLEmbedder
else:
    import qwen3_vl_reranker as ref
    Factory = ref.Qwen3VLReranker

FIXTURE = ROOT / "fixture-v2"
CLIPS = manifest["clips"]


class MissingVideo(ValueError):
    pass


def require(value, message):
    if not value:
        raise ValueError(message)


def frame_ids(rgb):
    # RGB in the center of the five 32x32 code squares. Works on normalized input too.
    threshold = 0 if rgb.min().item() < 0 else 127
    bits = rgb[:, 0, 16, 16:160:32] > threshold
    return (bits.long() @ torch.tensor([1, 2, 4, 8, 16])).tolist()


def check_model_input(batch, record, tokenizer):
    if batch.get("pixel_values_videos") is None or batch.get("video_grid_thw") is None:
        raise MissingVideo("no video at model entry")
    require(batch.get("pixel_values") is None and batch.get("image_grid_thw") is None,
            "independent images")
    grid = batch["video_grid_thw"].tolist()
    ids = record["processorIds"]
    require(grid == [[len(ids) // 2, 16, 32]], f"unexpected grid {grid}")
    # Invert the official 2-frame, 16-pixel patches and 2x2 merge permutation.
    flat = batch["pixel_values_videos"].float().cpu()
    pixels = flat.view(-1, 8, 16, 2, 2, 3, 2, 16, 16).permute(0, 6, 5, 1, 3, 7, 2, 4, 8)
    real = frame_ids(pixels.reshape(-1, 3, 256, 512))
    require(real == ids, "video patches out of order")
    tokens = batch["input_ids"][0].tolist()
    require(tokens.count(151656) == len(ids) * 64 and 151655 not in tokens, "wrong video tokens")
    prompt = tokenizer.decode(tokens, skip_special_tokens=False)
    stamps = re.findall(r"<([0-9.]+) seconds>", prompt)
    meta = record["metadata"]
    indices = meta["frames_indices"]
    expected = [f"{(a + b) / (2 * meta['fps']):.1f}" for a, b in zip(indices[::2], indices[1::2])]
    require(stamps == expected, "time tokens differ from metadata")
    record.update(modelIds=real, grid=grid, timeTokens=stamps, tokens=len(tokens),
                  tensorHash=digest(flat.numpy().tobytes()), tokenHash=identity(tokens))


def observed_processor(original, record):
    class Observer:
        def __getattr__(self, key):
            return getattr(original, key)

        def __call__(self, **kw):
            if kw.get("videos") is not None:
                require(len(kw["videos"]) == 1 and kw.get("do_sample_frames") is False,
                        "not a single pre-sampled video")
                ids = frame_ids(kw["videos"][0])
                require(ids == record["expected"], f"frames changed: {ids}")
                meta = kw["video_metadata"][0]
                indices = [int(i) for i in meta["frames_indices"]]
                record.update(processorIds=ids, metadata=dict(
                    fps=float(meta["fps"]), total_num_frames=int(meta["total_num_frames"]),
                    frames_indices=indices, backend=meta.get("video_backend")))
                if record["mode"] in ("file", "uri"):
                    require(indices == ids and meta["fps"] == 8 and meta["total_num_frames"] == 32,
                            "file timestamps lost")
            return original(**kw)
    return Observer()


class Probe:
    def __init__(self):
        start = clock()
        dtype = getattr(torch, PRECISION)
        self.engine = Factory(str(ROOT / GROUP), dtype=dtype, local_files_only=True)
        require(self.engine.model.device.type == DEVICE and self.engine.model.dtype == dtype,
                "wrong device or precision")
        if DEVICE == "cuda":
            torch.cuda.synchronize()
            available_vram()
        self.processor = self.engine.processor
        self.decode = torchvision.io.read_video
        self.original_vision = ref.process_vision_info
        self.engine.model.register_forward_pre_hook(self.before_forward, with_kwargs=True)
        self.previous = {}
        emit("ready", load=clock() - start, torch=torch.__version__, torchvision=torchvision.__version__,
             contract=CONTRACT, threads=torch.get_num_threads(),
             dtype=PRECISION, device=DEVICE, profile=PROFILE, **resources)

    def before_forward(self, model, args, kwargs):
        check_model_input(kwargs, self.row, self.processor.tokenizer)
        self.infer_start = clock()
        if TASK == "cancel":
            emit("inference")

    def decode_video(self, *args, **kwargs):
        t = clock()
        try:
            return self.decode(*args, **kwargs)
        finally:
            self.decode_sec += clock() - t

    def native_vision(self, conversations, **kwargs):
        # Only undo the reference helper's URI prefix on this exact local fixture.
        for conversation in conversations:
            for turn in conversation:
                for item in turn["content"]:
                    if item.get("type") == "video" and item["video"] == "file://" + self.path:
                        item["video"] = self.path
        return self.original_vision(conversations, **kwargs)

    @torch.inference_mode()
    def one(self, mode, n, variant):
        if DEVICE == "cuda":
            available_vram()
        clip = CLIPS[variant]
        self.path = str(FIXTURE / ("undecodable.mp4" if mode == "bad" else f"take{variant:02d}.mp4"))
        ids = [round(i * 31 / (n - 1)) for i in range(n)] if n > 1 else [0]
        if mode == "uniform":
            ids = list(range(0, 32, 32 // n))
        if mode == "reverse":
            ids.reverse()
        if mode == "repeat":
            ids = [ids[0]] * n
        self.row = dict(mode=mode, frames=n, variant=variant, supplied=ids,
                        clipHash=clip["sha256"], contract=CONTRACT,
                        pts=[clip["pts"][i] for i in ids] if mode != "bad" else [],
                        expected=ids if n > 1 else ids * 2)
        self.engine.processor = observed_processor(self.processor, self.row)
        torchvision.io.read_video = self.decode_video
        ref.process_vision_info = self.native_vision if mode in ("file", "bad") else self.original_vision
        self.decode_sec = 0
        self.infer_start = None
        start = clock()
        video = self.path
        if mode in ("ordered", "uniform", "reverse", "repeat", "single"):
            frames, _, _ = self.decode_video(self.path, pts_unit="sec")
            video = [Image.fromarray(frames[i].numpy()) for i in ids]
        try:
            if GROUP == "F":
                result = self.engine.process([dict(video=video, fps=n/4, max_frames=n)])
                output = result[0].float().cpu()
            else:
                scores = self.engine.process(dict(query={"text": QUERY}, documents=[{"video": video}],
                                                  fps=n/4, max_frames=n))
                output = torch.tensor(scores)
        except MissingVideo:
            if mode not in ("uri", "bad"):
                raise
            emit("blocked_video", mode=mode, reason="no_video_at_model_entry")
            return
        if DEVICE == "cuda":
            torch.cuda.synchronize()
        end = clock()
        require(mode != "bad" and self.infer_start is not None, "invalid inference")
        require(bool(torch.isfinite(output).all()), "nonfinite output")
        key = (mode, n, variant)
        prev = self.previous.setdefault(key, output.clone())
        if GROUP == "F":
            norm = output.norm().item()
            repeat = torch.cosine_similarity(output, prev, dim=0).item()
            require(output.shape == (2048,) and norm > 0 and repeat >= .99999, "invalid embedding")
            normalized = torch.nn.functional.normalize(output, dim=0).norm().item()
            self.row.update(norm=norm, dims=len(output), repeatCos=repeat, fp32Norm=normalized)
            require(abs(normalized - 1) <= 1e-4, "invalid FP32 normalization")
            if PRECISION == "float32":
                require(abs(norm - 1) <= 1e-4, "invalid FP32 output")
        else:
            diff = abs((output - prev).item())
            require(len(output) == 1 and 0 <= output.item() <= 1 and diff <= .0001, "invalid score")
            self.row.update(score=output.item(), repeatDiff=diff)
        self.row.update(total=end-start, decode=self.decode_sec,
                        preprocess=self.infer_start-start-self.decode_sec, inference=end-self.infer_start)
        self.row["output"] = output.tolist()
        if DEVICE == "cuda":
            self.row["devicePeak"] = torch.cuda.max_memory_reserved()
            self.row["allocatedPeak"] = torch.cuda.max_memory_allocated()
            self.row["deviceFree"] = available_vram()
            require(self.row["devicePeak"] <= limit, "VRAM budget")
        emit("result", **self.row)


def run():
    probe = Probe()
    for mode in ("uri", "bad"):
        emit("start", mode=mode)
        probe.one(mode, 4, 0)
    for n in (4, 8, 16):
        for trial in range(3):
            emit("batch", n=n, count=1, trial=trial)
            emit("start", mode="file")
            probe.one("file", n, 0)
            emit("end_batch")
        if n == 4:
            for mode in ("ordered", "reverse", "repeat", "single", "uniform"):
                for _ in range(3):
                    emit("start", mode=mode)
                    probe.one(mode, 1 if mode == "single" else n, 0)
            if TASK == "inputs":
                return
    if TASK == "single":
        return
    for count in (5, 15, 20):
        for n in (4, 8, 16):
            for trial in range(3):
                emit("batch", n=n, count=count, trial=trial)
                for variant in range(count):
                    emit("start", mode="file")
                    probe.one("file", n, variant)
                emit("end_batch")


if __name__ == "__main__":
    run()
    emit("done")
