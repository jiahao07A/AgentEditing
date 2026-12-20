"""Render the fixed result only. No access to the editor or raw media."""
from pathlib import Path
import os
from uuid import uuid4
import sys

from audit import audit_phase
from protocol import GIB, MODES, admission_lock, capture, plan, space
from directions import verify_outputs
from span_review import shared
from windows import read, require, sha

MIB = 1024**2


def ceiling(root, side, config):
    """Check localization on the selected windows, independent of rank and score."""
    name = f"{side}-{config['width']}-{config['cut']}-video-protocol.json"
    groups = {"direction":[], "multi":[], "abstract":[], "ordinary":[]}
    for q in read(root / (side+"-report") / name)["queries"]:
        if not q["positive"]:
            continue
        best = 0
        for row in q["runs"]["F"]["candidates"]:
            for label in q["labels"]:
                common = shared(row, label)
                union = row["endMs"]-row["startMs"] + label["endMs"]-label["startMs"] - common
                best = max(best, common / union)
        groups[q["category"]].append(best)
    lines = ["## 全库定位上限", "", "每题遍历全部原始候选，忽略分数和顺序。合格还需满足必要条件。", "",
             "|类别|题数|每题最佳 tIoU 范围|达到 0.5|满足条件|", "|---|---|---|---|---|"]
    for category, best in groups.items():
        usable = config["video"]["counts"][category]["anyUsable"]
        count = sum(x >= .5 for x in best)
        require(count >= usable == config["static"]["counts"][category]["anyUsable"], "Window set drift")
        lines.append(f"|{category}|{len(best)}|{min(best):.3f}–{max(best):.3f}|{count}|{usable}|")
    return lines + [""]


def tables(side, root, source, baseline):
    verified = verify_outputs(source, baseline, root, side)
    folder = root / (side+"-report")
    lock = admission_lock(root)
    expected = lock["calibration"] if side == "calibration" else os.environ["AE_TEMPORAL_RESULT"]
    result = read(folder / f"{side}-result.json", expected)
    require(all(result[k] == v for k,v in verified.items()), "Verified observation mismatch")
    require(all(result[k] == lock[k] for k in ("width","floors","cut","capture","scoring","version")),
            "Reported configuration changed")
    if side == "acceptance":
        require(result["lock"] == sha(root/"calibration-report/lock.json"), "Reported lock changed")
    for name, digest in result["protocols"].items():
        require(sha(folder/(name+".json")) == digest, "Protocol changed")
    ranks = read(root / f"{side}-ranks.json", result["ranks"])
    diag = read(root / f"{side}-directions.json", verified["directions"])
    require(diag["capture"] == result["capture"] == ranks["capture"] == capture(), "Mixed runs")
    require(diag["spans"] == sha(root / f"{side}-spans.json")
            and result["review"] == sha(root / f"{side}-review.json"), "Evidence changed")
    config = result["choices"][0]
    seconds = sum(a["durationMs"] for a in plan(root, side)["assets"]) / 1000
    lines = ["# " + ("校准" if side == "calibration" else "验收") + "结果", "",
             f"时长 {seconds:.3f} 秒。选用 {config['width']/1000:g} 秒窗，去重 tIoU ≥ {config['cut']}。"
             f"视频和静态分数下限分别为 {config['floors']['video']}、{config['floors']['static']}。", "",
             "## 前五命中和方向判定", "",
             "|组别|前五 /34|方向命中 /12|方向胜出 /12|组合 /10|抽象 /6|普通 /6|无匹配误报 /6|热 P95 毫秒|",
             "|---|---|---|---|---|---|---|---|---|"]
    names = ["A", "B", "C", "D", "F", "同帧静态"]
    groups = [result["baselines"][x] for x in names[:4]] + [config[x]["group"] for x in ("video", "static")]
    for name, g in zip(names, groups):
        a, cats = g["all"], g["byCategory"]
        fields = [a["hit5"], cats["direction"]["hit5"], a["directionRate"],
                  *[cats[k]["hit5"] for k in ("multi", "abstract", "ordinary")], a["falsePositiveRate"]]
        nums = "|".join(str(f["numerator"]) for f in fields)
        lines.append(f"|{name}|{nums}|{a['firstMs']['p95']:.2f}|")
    lines += ["", "## 正例覆盖与定位", "",
              "|组别|原始代表点前 50|原始相交前 50|合格前 20|合格方向前 20|前五最佳 tIoU 中位数|前五平均值|",
              "|---|---|---|---|---|---|---|"]
    for name, g in zip(names, groups):
        a = g["all"]
        if name in names[:4]:
            pool = [q for q in result["priorCoverage"][name] if q["poolUsable20"]]
            total, direction = len(pool), sum(q["category"] == "direction" for q in pool)
        else:
            c = config["video" if name == "F" else "static"]["counts"]
            total, direction = c["all"]["pool20"], c["direction"]["pool20"]
        avg = sum(q["bestTiou"] for q in g["details"] if q["category"] != "noMatch") / 34
        lines.append(f"|{name}|{a['candidateHit50']['numerator']}|{a['windowHit50']['numerator']}|"
                     f"{total}|{direction}|{a['bestTiou']['median']:.3f}|{avg:.3f}|")
    lines += ["", "前五最佳 tIoU 沿用 #7，未命中记零。方向胜出要求正确片段进入前五且排在相反动作之前。"
              "相反动作未返回时仍可能记胜。A–D 为 #9 已锁定结果。不同运行环境和计时范围只供参考。",
              "", "## 输入顺序诊断", "",
              "下表仅在本地给出原始题号。各列依次列出目标分、对照分、差值和胜负，绝对差不超过 0.00001 为平。"
              "单帧按处理器要求在时间轴上补成两帧。", ""]
    for kind, title in [("references", "固定真实片段，比较正确和相反的两条查询"),
                        ("comparisons", "固定查询，比较同一素材的真实正反动作")]:
        lines += ["### " + title, "", "|题号与序号|正序|同片倒序|重复首帧|单帧|", "|---|---|---|---|---|"]
        for i, item in enumerate(diag[kind], 1):
            cells = []
            for mode in MODES:
                s = item["scores"][mode]
                opposite = s["opponent" if kind == "references" else "opposite"]
                outcome = {"win":"胜", "tie":"平", "loss":"负"}[s["result"]]
                cells.append(f"{s['target']:.6f} / {opposite:.6f} / {s['delta']:+.6f} {outcome}")
            lines.append(f"|{item['query']} · {i}|" + "|".join(cells) + "|")
        lines.append("")
    lines += ceiling(root, side, config)
    lines += ["## 资源与时限", "", "|阶段|秒|启动秒|进程峰值 GiB|显存保留峰值 GiB|整卡最低空闲 GiB|最长采样间隔 ms|",
              "|---|---|---|---|---|---|---|"]
    phases = ([ranks["cancel"]] if ranks["cancel"] else []) + ranks["pauses"] + [
        ranks["index"], ranks["query"], audit_phase(root, side, "diagnostic")]
    for s in phases:
        lines.append(f"|{s['phase']}|{s['elapsed']:.2f}|{s['cold']:.2f}|{s['peak']/GIB:.3f}|"
                     f"{s['devicePeak']/GIB:.3f}|{s['minFree']/GIB:.3f}|{1000*s['maxGap']:.2f}|")
    lines += ["", f"含本轮全部尝试共用 {ranks['total']:.2f} 秒。"
              "共享索引同时保存两种表示。按窗长累计各次尝试的有效建库时间，包含取消或暂停前的工作。", "",
              f"共享进程冷启动到首题完成仅 1 次，耗时 {ranks['queries'][0]['batchWaitMs']:.2f} 毫秒。"
              f"冷批次末题累计等待 {ranks['queries'][-1]['batchWaitMs']:.2f} 毫秒，单独记录。"
              "两种表示共享每题的起止时刻和端到端延迟，分项耗时仅作参考。", "",
              "|窗长秒|窗数|解码秒|视频推理秒|静态推理秒|写入秒|建库秒|索引 MiB|",
              "|---|---|---|---|---|---|---|---|"]
    for group in ranks["widths"].values():
        m = group["meta"]
        t = m["timings"]
        lines.append(f"|{m['width']/1000:g}|{m['count']}|{t['decode']:.2f}|{t['video']:.2f}|"
                     f"{t['static']:.2f}|{t['write']:.2f}|{m['elapsed']:.2f}|{m['bytes']/MIB:.2f}|")
    if side == "acceptance" and not ranks["pauses"]:
        m = ranks["widths"][str(config["width"])]["meta"]
        factor = 3600 / seconds
        lines += ["", f"假设时长、镜头密度、解码负载及硬件不变，每小时约 {m['count']*factor:.0f} 个窗口，"
                  f"双表示建库约 {m['elapsed']*factor/60:.2f} 分钟，索引约 {m['bytes']*factor/MIB:.2f} MiB。"
                  "不含一次性启动、原片校验与镜头分析准备、查询和诊断。未扩库。"]
    return "\n".join(lines) + "\n"


def publish_markdown(target, body):
    require(not target.exists(), "Report already published")
    staged = target.with_name(target.name + "." + uuid4().hex + ".pending")
    with staged.open("x", encoding="utf8") as out:
        out.write(body)
        out.flush()
        os.fsync(out.fileno())
    require(staged.read_text(encoding="utf8") == body, "Truncated Markdown")
    staged.rename(target)


if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve()
    side = sys.argv[2]
    body = tables(side, root, Path(sys.argv[3]), Path(sys.argv[4]))
    space(root, 4)
    publish_markdown(root / f"{side}-report.md", body)
