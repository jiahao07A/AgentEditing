"""GPU-only offline worker. Only the evaluation process can read reference labels."""
import json
import os
import re
import sys
from pathlib import Path
from time import perf_counter as clock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from protocol import (Cache, MODES, QUERY, STATIC, VIDEO, WIDTHS, admission_lock, budget, cache_key,
                      capture, order, plan, rank, space, window_set)
from windows import decode, read, require, save, sha, windows
from gpu_budget import MonitorError, RESERVE, VideoMemoryError, check_free, monitoring

RUNTIME, SOURCE, ROOT = (Path(p) for p in sys.argv[1:4])
SIDE, PHASE, UUID, SIGNATURE = sys.argv[4:8]
OUT = ROOT / sys.argv[8]
os.environ.update(HF_HOME=str(ROOT / "hf"), HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  CUDA_VISIBLE_DEVICES=UUID, FORCE_QWENVL_VIDEO_READER="torchvision",
                  TOKENIZERS_PARALLELISM="false", TORCH_HOME=str(ROOT / "torch"),
                  CUDA_CACHE_PATH=str(ROOT / "cuda-cache"), OPENBLAS_NUM_THREADS="1")
sys.path[:0] = [str(RUNTIME / "accelerator"), str(RUNTIME / "ref")]


def emit(event, **info):
    print(json.dumps(dict(event=event, time=clock(), **info), allow_nan=False), flush=True)


def failed(kind, error, traceback):
    reason = "error"
    if isinstance(error, VideoMemoryError):
        reason = "vram"
    elif isinstance(error, MonitorError) or kind.__module__ == "pynvml":
        reason = "monitor"
    elif "out of memory" in str(error).lower():
        reason = "oom"
    emit("failure", reason=reason)
    sys.__excepthook__(kind, error, traceback)


sys.excepthook = failed
import numpy as np
import torch
import torchvision
from PIL import Image
from qwen3_vl_embedding import Qwen3VLEmbedder

torch.set_num_threads(8)


def normalize(vector):
    norm = np.linalg.norm(vector, axis=-1, keepdims=True)
    require(np.isfinite(norm).all() and (norm > 0).all(), "Invalid embedding")
    return vector / norm


class SoftPause(Exception):
    pass


class Model:
    def __init__(self, reader):
        self.reader = reader
        require(torch.__version__ == "2.8.0+cu128" and torchvision.__version__ == "0.23.0+cu128"
                and torch.cuda.is_bf16_supported(), "Unexpected CUDA build")
        cuda, total = torch.cuda.mem_get_info()
        nvml = reader()
        self.limit = budget(min(cuda, nvml))
        require(self.limit >= (RUNTIME / "F/model.safetensors").stat().st_size, "Insufficient weight capacity")
        torch.cuda.set_per_process_memory_fraction(self.limit / total)
        torch.cuda.reset_peak_memory_stats()
        self.engine = Qwen3VLEmbedder(str(RUNTIME / "F"), dtype=torch.bfloat16, local_files_only=True)
        require(self.engine.model.device.type == "cuda" and self.engine.model.dtype == torch.bfloat16,
                "Device or precision mismatch")
        # Keep the unchanged BF16 lookup table on the host. All learned transforms run on CUDA.
        table = self.engine.model.get_input_embeddings()
        require(isinstance(table, torch.nn.Embedding) and table.weight.shape == (151936, 2048)
                and table.weight.dtype == torch.bfloat16, "Unexpected lookup table")
        device = table.weight.device
        table.cpu()
        table.register_forward_pre_hook(lambda _, args: (args[0].cpu(),))
        table.register_forward_hook(lambda _, args, output: output.to(device))
        require(self.engine.model.device == device and all(p.device == device
                for p in self.engine.model.parameters() if p is not table.weight), "Unexpected CPU placement")
        torch.cuda.empty_cache()
        self.engine.model.register_forward_pre_hook(self.inspect, with_kwargs=True)
        torch.cuda.synchronize()
        emit("ready", signature=SIGNATURE, cuda=cuda, nvml=nvml, limit=self.limit, free=self.check(),
             tableBytes=table.weight.nbytes, resident=torch.cuda.memory_reserved())

    def check(self):
        require(torch.cuda.max_memory_reserved() <= self.limit, "Allocation cap")
        free = min(self.reader(), torch.cuda.mem_get_info()[0])
        if free < RESERVE:
            emit("low", free=free)
        return check_free(free)

    def checkpoint(self):
        # Keep both encodings in one transaction. Yield between windows before hard reserve.
        if PHASE == "index" and self.check() < RESERVE + 256 * 1024**2:
            torch.cuda.empty_cache()
            if self.check() < RESERVE + 256 * 1024**2:
                raise SoftPause

    def inspect(self, model, args, kw):
        video, image = kw.get("video_grid_thw"), kw.get("image_grid_thw")
        if self.mode == "text":
            require(video is None and image is None, "Text prompt mixed with pixels")
            return
        if self.mode == STATIC:
            require(video is None and image is not None and image.tolist() == [[1, 16, 32]] * 4,
                    "Expected four independent images")
            flat = kw["pixel_values"].float().cpu()
        else:
            require(image is None and video is not None and video.tolist() == [[len(self.frames)//2, 16, 32]],
                    "Missing video or text fallback")
            flat = kw["pixel_values_videos"].float().cpu()
            tokens = kw["input_ids"][0].tolist()
            require(tokens.count(151656) == len(self.frames) * 64, "Video truncation")
            prompt = self.engine.processor.tokenizer.decode(tokens, skip_special_tokens=False)
            stamps = re.findall(r"<([0-9.]+) seconds>", prompt)
            require(stamps == ["0.2", "1.2"][:len(self.frames)//2], "Changed relative clock")
        # Invert the reference processor's temporal patches to verify each actual frame, not just its count.
        pixels = flat.view(-1, 8, 16, 2, 2, 3, 2, 16, 16).permute(0, 6, 5, 1, 3, 7, 2, 4, 8)
        restored = pixels.reshape(-1, 3, 256, 512).permute(0, 2, 3, 1).numpy()
        if self.mode == STATIC:
            restored = restored[::2]
        require(np.array_equal(np.rint((restored + 1) * 127.5).astype("uint8"), self.frames),
                "Visual content or order changed")

    @torch.inference_mode()
    def embed(self, mode, value):
        self.check()
        emit("call", mode=mode)
        self.mode = mode
        if mode == "text":
            inputs = [{"text": value, "instruction": QUERY}]
        else:
            self.frames = np.stack([np.asarray(img) for img in (value if len(value) > 1 else value * 2)])
            inputs = [{"image": img} for img in value] if mode == STATIC else [{"video": value}]
        vectors = self.engine.process(inputs).float().cpu().numpy()
        torch.cuda.synchronize()
        require(vectors.shape == (len(inputs), 2048), "Wrong embedding dimension")
        result = normalize(vectors)
        # Dot product with this average equals the mean of the four independent frame scores.
        emit("return", free=self.check(), peak=torch.cuda.max_memory_reserved(),
             allocated=torch.cuda.max_memory_allocated())
        return result.mean(axis=0)


def images(asset, needed):
    file = SOURCE.parent / "media" / (asset["id"] + ".mp4")
    require(sha(file) == asset["sourceRevision"], "Source changed")
    selected = {}
    for index, (frame, pts) in enumerate(decode(file)):
        require(pts == asset["pts"][index], "Decoded source clock changed")
        if index in needed:
            ratio = min(512 / frame.width, 256 / frame.height)
            w, h = max(1, round(frame.width * ratio)), max(1, round(frame.height * ratio))
            image = frame.reformat(width=w, height=h, format="rgb24").to_image()
            canvas = Image.new("RGB", (512, 256))
            canvas.paste(image, ((512 - w)//2, (256 - h)//2))
            selected[index] = canvas
    require(len(selected) == len(needed) and index + 1 == len(asset["pts"]), "Incomplete decode")
    return selected


def build(model, data, width):
    start = clock()
    file = ROOT / f"{SIDE}-{width}.sqlite"
    cache = Cache(file, SIGNATURE)
    count = hits = 0
    timings = dict(decode=0, video=0, static=0, write=0)

    def record_cost():
        emit("cost", width=width, commits=count-hits//2, timings=timings, elapsed=clock()-start)

    try:
        for asset in data["assets"]:
            space(ROOT, 8)
            rows = list(windows(asset, width))
            cached = [[cache.load(row, m) is not None for m in (VIDEO, STATIC)] for row in rows]
            require(all(a == b for a, b in cached), "Partial window transaction")
            if all(a for a, _ in cached):
                require(sha(SOURCE.parent/"media"/(asset["id"]+".mp4")) == asset["sourceRevision"],
                        "Cached source changed")
                hits += 2 * len(rows)
                count += len(rows)
                continue
            model.checkpoint()
            t = clock()
            frames = images(asset, {i for row in rows for i in row["frames"]})
            timings["decode"] += clock()-t
            for row, (stored, _) in zip(rows, cached, strict=True):
                if stored:
                    hits += 2
                    count += 1
                    continue
                model.checkpoint()
                pending = []
                for mode in (VIDEO, STATIC):
                    t = clock()
                    value = model.embed(mode, [frames[i] for i in order(row, mode)])
                    timings[mode] += clock()-t
                    pending.append((row, mode, value.tobytes()))
                t = clock()
                cache.commit(pending)
                timings["write"] += clock()-t
                count += 1
                if PHASE == "cancel":
                    record_cost()
                    emit("checkpoint", progress=count)
                    # Give the supervisor a reproducible cancellation point after an atomic commit.
                    from time import sleep
                    sleep(5)
                    raise RuntimeError("Cancellation not observed")
                if count % 100 == 0:
                    emit("checkpoint", progress=[width, count])
        require(count == data["counts"][str(width)], "Incomplete window set")
        require(cache.db.execute("select count(*) from vectors").fetchone()[0] == 2*count, "Unexpected rows")
    finally:
        cache.close()
        if PHASE != "cancel":
            record_cost()
    expected = read(OUT / "start.json")["prefix"].get(str(width), 0)
    require(hits == 2*expected, "Unexpected cache reuse")
    save(OUT / f"{width}.json", dict(width=width, count=count, hits=hits,
                                    bytes=file.stat().st_size, sha=sha(file), signature=SIGNATURE))
    emit("index", width=width, sha=sha(OUT / f"{width}.json"))


def load_index(data, width):
    file = ROOT / f"{SIDE}-{width}.sqlite"
    saved = read(ROOT / (SIDE + "-run-index") / f"{width}.json")
    require(saved["sha"] == sha(file) and saved["signature"] == SIGNATURE, "Index drift")
    rows = window_set(data, width)
    cache = Cache(file, SIGNATURE)
    try:
        vectors = {mode: np.stack([np.frombuffer(cache.load(row, mode), dtype="<f4") for row in rows])
                   for mode in (VIDEO, STATIC)}
    finally:
        cache.close()
    return rows, vectors

def query(model, data, widths, lock):
    matrices = {width: load_index(data, width) for width in widths}
    # One cold batch. Preserve the actual time to each first result within that batch.
    for trial in range(4):
        for j, query in enumerate(data["queries"]):
            if j % 10 == 0:
                space(ROOT, 16)
            start = clock()
            vector = model.embed("text", query["text"])
            text_time = clock()-start
            responses = {}
            for width, (rows, groups) in matrices.items():
                for mode, matrix in groups.items():
                    for cut in ([lock["cut"]] if lock else [0.3, 0.5]):
                        t = clock()
                        scores = (matrix @ vector).tolist()
                        order_info = rank(rows, scores, cut)
                        key = f"{width}-{mode}-{cut}"
                        floor = lock["floors"][mode] if lock else 0
                        display = [i for i in order_info["kept"] if scores[i] >= floor][:24]
                        responses[key] = dict(**order_info, scores=scores, display=display,
                                              elapsed=text_time + clock()-t)
            path = OUT / f"q{j}-{trial}.json"
            save(path, dict(id=query["id"], start=start, time=clock(),
                            vector=vector.tolist(), responses=responses))
            emit("response", trial=trial, index=j, sha=sha(path))
        emit("checkpoint", progress=trial+1)


def diagnostic(model, data):
    # A separate diagnostic-only list of true spans. No labels, questions or directions in this list.
    spans = read(ROOT / (SIDE + "-spans.json"))
    values = []
    cache = Cache(ROOT / (SIDE + "-diagnostic.sqlite"), SIGNATURE)
    try:
        for asset in data["assets"]:
            subset = [row for row in spans if row["assetId"] == asset["id"]]
            if not subset:
                continue
            frames = images(asset, {i for row in subset for i in row["frames"]})
            for row in subset:
                pending = []
                for mode in MODES:
                    vector = model.embed(mode, [frames[i] for i in order(row, mode)])
                    pending.append((row, mode, vector.tobytes()))
                    values.append(dict(key=cache_key(row, mode, SIGNATURE), mode=mode, row=row,
                                       frameOrder=order(row, mode), vector=vector.tolist()))
                cache.commit(pending)
        require(len(values) == 4*len(spans), "Missing diagnostic")
    finally:
        cache.close()
    space(ROOT, 8)
    save(OUT / "diagnostic.json", values)
    emit("diagnostic", sha=sha(OUT / "diagnostic.json"), spans=sha(ROOT / (SIDE + "-spans.json")))


def main():
    require(SIGNATURE == capture(), "Changed computation")
    data = plan(ROOT, SIDE)
    lock = admission_lock(ROOT) if SIDE == "acceptance" else None
    require(read(OUT / "start.json")["lock"] == (os.environ["AE_TEMPORAL_LOCK"] if lock else None),
            "Worker lock drift")
    widths = [lock["width"]] if lock else WIDTHS
    with monitoring(RUNTIME, "low", expected_uuid=UUID) as (reader, _, _):
        model = Model(reader)
        if PHASE in ("cancel", "index"):
            try:
                for width in widths:
                    build(model, data, width)
            except SoftPause:
                emit("pause")
                return
        elif PHASE == "query":
            query(model, data, widths, lock)
        else:
            diagnostic(model, data)
        emit("done", free=model.check())


if __name__ == "__main__":
    main()
