# Qwen3-VL 2B 本地视频探测

[任务 #10](https://github.com/jiahao07A/AgentEditing/issues/10) · [CPU 矩阵](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7884574680) · [低显存 GPU 与 CPU 对照](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7884880098) · [官方参考实现](https://github.com/QwenLM/Qwen3-VL-Embedding/tree/393e2978d27852b0d0230d6994f37f9c15bed73c)

F 从视频提取向量，E 给固定文本和视频的相关性打分。探测只用合成片，验证视频是否正确传入以及运行成本。它不读取用户工程、原片或真实标注，不接入编辑器。真实动作对照留给 #11 和 #12。

两条 Windows CPU 路径均仅适合小规模离线试验。文件需转换本地路径，帧列表会丢失源时间，BF16 向量做点积前需再用 FP32 归一化。15 条候选各取 16 帧时两组 CPU 均触发 120 秒上限，未执行 20 条档。

修复前的 RTX 5070 Ti Laptop 低显存对照完成了 F、E 各 12 档测量。每条 8 帧、每组 15 条时，模型已就绪的串行总耗时中位数分别为 2.533 和 2.626 秒。新进程每次启动还需要约 9 秒。整卡最低空闲 2.96 GiB。E 在 44 种共同输入上的最大分差为 0.01953125，246 对同帧数候选中有 24 对次序反转、25 对至少一端并列。做真实评测时固定计算设备和精度，避免跨设备复用得分缓存。

## 环境

使用 Windows x64、PowerShell 7、已安装的 CPython 3.12、uv、FFmpeg 和 FFprobe。FFmpeg 须带 libx264rgb。[版本清单](requirements.txt)锁定 CPU 模型环境的 32 个包，[监管依赖](supervisor.txt)另行固定 Windows 作业对象所需的 pywin32。[模型清单](sources.json)锁定官方修订、大小、校验值和参考脚本。40 位表示 Git blob 对象，64 位表示原始文件 SHA-256。F、E 的权重与所需配置合计 8,542,055,135 字节，另计依赖。两套权重的模型卡均标明 Apache-2.0。

以下命令从仓库根目录执行。将 AE_QWEN_PROBE 指向仓库外全新空目录。下载前需确认模型和依赖授权。采用已有环境复算时直接进入下方复算步骤。保留原始记录和失败尝试，避免写入日常工程库、原片或用户缓存。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$probe = 'src/media/semantic-search/evaluation/qwen'
$root = (Resolve-Path -LiteralPath $env:AE_QWEN_PROBE).Path
if (Get-ChildItem -LiteralPath $root -Force) { throw '请选择空目录' }
$env:UV_CACHE_DIR = Join-Path $root 'uv-cache'
$env:UV_PYTHON_DOWNLOADS = 'never'
$env:TEMP = (New-Item -ItemType Directory -Path (Join-Path $root 'tmp')).FullName
$env:TMP = $env:TEMP
$py = Join-Path $root 'venv/Scripts/python.exe'
rtk proxy py -3.12 -B "$probe/budget.py" $root cpu
rtk proxy uv venv --python 3.12 "$root/venv"
rtk proxy uv pip install --python $py --only-binary :all: --index-url https://pypi.org/simple -r "$probe/requirements.txt"
rtk proxy uv pip install --python $py --only-binary :all: --require-hashes --no-deps -r "$probe/supervisor.txt"
rtk proxy uv pip check --python $py
rtk proxy "$py" -B "$probe/test_report.py"
rtk proxy "$py" -B "$probe/test_protection.py"
rtk proxy "$py" -B "$probe/fixture.py" $root
```

复用相同版本时，把官方文件分别放入 F、E，官方脚本和许可放入 ref。默认只校验本地文件。批准联网后可运行下载命令，已存在且验证一致的文件不会重复下载。未完成的 .part 文件支持续传。若已有文件无法通过校验，保留现场并在新目录准备。

```powershell
# 仅在批准下载且缺文件时执行下一行
rtk proxy "$py" -B "$probe/budget.py" $root models
rtk proxy "$py" -B "$probe/acquire.py" $root --download
rtk proxy "$py" -B "$probe/acquire.py" $root
```

## CPU 测量

每次使用不同的运行编号。先用独立空目录准备，后续命令只使用同一套模型、环境和 fixture-v2。每次新观测写到 runs-v2 下的“模型-设备-运行编号”目录。不得用新编号绕过已触发的保护。启动会独占本机探测锁，同一时刻只允许运行一组。避免在真实测量期间运行争用同一把锁的互斥回归。

先在 inputs 检查文件、等间隔列表、与文件相同的采样帧、倒序、重复帧及单帧。再用 stall 模拟超时，cancel 在真实模型前向入口发出取消。scale 依次测 1、5、15、20 条不同候选，每档取 4、8、16 帧，串行 3 轮。不要并行加载两个模型。

```powershell
foreach ($group in 'F','E') {
    rtk proxy "$py" -B "$probe/run.py" $root $group inputs check
    rtk proxy "$py" -B "$probe/run.py" $root $group stall timeout
    rtk proxy "$py" -B "$probe/run.py" $root $group cancel cancel
}
# 先跑 F，读取状态并确认资源已释放后，把变量改为 E 再执行
$group = 'F'
rtk proxy "$py" -B "$probe/run.py" $root $group scale bench
```

[原 FP32 测量](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7883967322)加载时曾触发内存保护，E 未试 FP32。默认使用权重原生 BF16。监督进程约每 40 ms 采集进程树 RSS 和系统可用内存，可能漏掉短暂尖峰。启动需可用主存 12 GiB，运行时保留 4 GiB，进程树上限 11 GiB。实验目录预算 20 GiB，磁盘需另留 20 GiB。冷启动上限 120 秒、单条 15 秒、整组 120 秒。本轮每模型每设备测量累计上限 20 分钟，standard 与 low 共享时长，不计取消和模拟超时等故障注入。超限退出时返回非零，先检查 status.json 和 errors.log。按相同配置继续扩大规模会被拒绝。进程终止后核验退出与释放用时。

## 离线复算

**复核正式成绩请从这里开始。** 使用 [#10 修复后配对记录](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7887513332)和[已登记清单摘要](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7887517277)。复算只读取日志，无需下载、加载模型或启动 GPU。上文的 `bench` 与下文的 `cuda1` 是新采集示例，不能替代冻结的 `scale3`。修复前的 b2、g1 及中断批次不参与合并。

在当前 PowerShell 进程中，将 `AE_QWEN_PROBE` 指向主隔离目录 `issue-10-v1`，将 `AE_QWEN_F_CPU` 指向[另行获准的 F CPU 复测](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7887109831)目录 `issue-10-F-paired-v2`。F 的 GPU 与 E 的两端都来自主目录。保留旧 F 中断锁，不续跑或拼接旧批次。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$probe = 'src/media/semantic-search/evaluation/qwen'
$root = (Resolve-Path -LiteralPath $env:AE_QWEN_PROBE).Path
$fRoot = (Resolve-Path -LiteralPath $env:AE_QWEN_F_CPU).Path
$py = Join-Path $root 'venv/Scripts/python.exe'
$contracts = @{
    F = 'c0ef8300d7d4231bd92bddf3f60b4f8cc493f80369cedc71ae44413b024f3560'
    E = 'ebdbef91f98bea12573fe7c998585ed09b0f80c775e988be4c32975b14f902f3'
}
foreach ($group in 'F','E') {
    $cpuRoot = if ($group -eq 'F') { $fRoot } else { $root }
    $cpu = Join-Path $cpuRoot "runs-v2/$group-cpu-scale3"
    $gpu = Join-Path $root "runs-v2/$group-cuda-scale3"
    $json = rtk proxy "$py" -B "$probe/report.py" $cpu --compare $gpu
    if ($LASTEXITCODE -ne 0) { throw "复算失败 $group" }
    $report = ($json -join "`n") | ConvertFrom-Json
    if ($report.status.contract -cne $contracts[$group] -or
        $report.accelerator.status.contract -cne $contracts[$group]) {
        throw "测量清单与登记版本不一致 $group"
    }
    [ordered]@{
        group = $group
        paired = $report.paired
        cpuConfigurations = $report.cells.Count
        gpuConfigurations = $report.accelerator.cells.Count
        speedup = $report.speedup
    } | ConvertTo-Json -Depth 6
}
```

核对时，F、E 共有输入分别为 46、47 种，各自 CPU 有 8 档完整批次，GPU 有 12 档。可从 `$report.cells` 和 `$report.accelerator.cells` 查看当前组的批次耗时。冷启动另取同目录同组同设备的 `cancel3`、`inputs3`、`scale3` 三份 `status.json` 中的 `cold`，核对各自的 `contract` 和释放状态，再取最近秩 P50、P95。CPU 触及批次上限的部分结果不计速度。

- 每条合成片长 4 秒、8 fps、32 帧，分辨率 512 × 256。画面含可读帧号、五位帧码和移动目标。逐帧比对 FFmpeg 无损往返内容及 FFprobe 时间戳。没有验证变帧率素材。
- 两套官方脚本均可能在解码异常后回退为空文本。原始文件 URI 在本机返回 0 帧，探测器在模型入口拒绝缺失视频的请求。文件对照仅将已知合成片还原为原生路径，沿用官方解码、采样、提示词和推理。详情见[路径复现](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7883930159)。
- 从处理器和模型入口的时空块分别读取帧码，检查视频占位符、网格和时间提示。文件平均每秒取 1、2、4 帧，包含首尾，索引取整。列表的 2 fps 和从零开始的序号由辅助库构造。单帧会补齐为两帧。它们均不能用作原片时钟。不得从合成片的输出差异推断真实方向准确率。
- 同输入 F 向量余弦下限 0.99999，转 FP32 再归一化后范数误差上限 0.0001。E 分数绝对误差上限 0.0001。原始输出、范数和阶段计时保留在 events.jsonl，新版保留每次完整输出并按行重算稳定性。旧版完整向量仅保存首条候选的 4 帧及单帧对照。
- 冷启动从创建子进程到就绪，排除模型下载和父进程校验。解码测量 torchvision 读取，预处理包括组装与核验视频输入，推理从模型入口核验后到结果回读。批次总计另含循环和观测写出。分位数采用最近秩法，3 次的 P95 为最大值。仅统计完整批次，保留中断时完成条数。

## 可选 CUDA 对照

先完成 CPU 判定。本机[首次检查](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7884558167)未达到标准配置的启动线。经用户批准，追加[低显存对照](https://github.com/jiahao07A/AgentEditing/issues/10#issuecomment-7884692402)。两种配置共用同一组模型、帧和时钟检查。官方 CUDA 12.8 依赖额外下载约 3.47 GB，解压约 7.41 GB。安装前核实授权、磁盘和驱动。仅使用独立的 accelerator 和 monitor 目录，不在 CPU 环境中替换包，也不修改全局 PATH。

| 配置 | 启动前最少空闲 | PyTorch 分配器上限 | 运行保留 |
|---|---:|---:|---:|
| standard（默认） | 9 GiB | 8 GiB | 2 GiB |
| low（须显式指定） | 7 GiB | 5 GiB | 2 GiB |

父进程用驱动工具与 NVML 检查第 0 张 NVIDIA 显卡，通过设备标识把工作进程绑定到同一张卡。建立上下文后按 CUDA 和 NVML 空闲量的较低值减去 2 GiB 收紧上限。分配器限制不覆盖驱动或其他应用。父进程约每 40 ms 采样全卡空闲量，子进程在加载后及每个候选前后检查。监控失效、低于保留线或超时则终止该探测进程。采样可能遗漏瞬时变化，不能保证其他程序不会同时抢占显存。

```powershell
rtk proxy nvidia-smi --id=0 --query-gpu=memory.free --format=csv
# 仅在预检通过且确认依赖授权后执行
rtk proxy "$py" -B "$probe/budget.py" $root cuda
rtk proxy uv pip install --python $py --no-deps --no-cache --require-hashes --target "$root/monitor" -r "$probe/monitor.txt"
rtk proxy uv pip install --python $py --no-deps --no-cache --require-hashes --target "$root/accelerator" -r "$probe/accelerator.txt"
# 单独跑 F，核实退出后再跑 E。这里只在已获批的低显存对照中显式选择 low。
$group = 'F'
rtk proxy "$py" -B "$probe/run.py" $root $group cancel cudaCancel --device cuda --profile low
rtk proxy "$py" -B "$probe/run.py" $root $group inputs cudaCheck --device cuda --profile low
rtk proxy "$py" -B "$probe/run.py" $root $group scale cuda1 --device cuda --profile low
rtk proxy "$py" -B "$probe/report.py" "$root/runs-v2/$group-cpu-bench" --compare "$root/runs-v2/$group-cuda-cuda1"
```

跨设备同输入对照若 F 余弦低于 0.99 或 E 绝对差超过 0.02，需另行核查。E 比较所有共同输入的分数，新版 F 比较所有共同输入的完整向量，旧版只能复核 6 种对照。两端都完成 3 轮的同档耗时才计算加速比。冷启动另列。显存分别报告整卡空闲量、PyTorch 分配与保留峰值。即便跨设备一致仍需真实动作评测，不能直接接入编辑器。

## 修复后的采集和复算

新采集按作业对象的活动成员回收整个进程树，回收完成后才停止显存采样。释放耗时单列并包含在总时长内，监控失败、低于 2 GiB 或 10 秒内无法确认释放时拒绝通过。正式 `scale3` 是本次收尾修复之前的记录，原始 `elapsed` 不含之后单列的释放时间，不能用历史成绩证明新保护已实测。

- 采集前校验官方模型、脚本、依赖版本、每条合成片摘要与 PTS，并保存 binding.json。重复输入逐条核对特征块、提示词、片源摘要、时间和设备参数。相同对照必须来自一致的清单，CPU 与 CUDA 构建按预登记的差异核对。
- 父进程先将挂起的 Python 启动器绑定到 Windows 作业对象，之后才允许运行。监管进程突然退出时，系统会回收关联进程树。子进程优先上报显存、监控、OOM 或一般错误。没有完整状态、退出失败、资源触发或释放未确认时拒绝后续加载。失败记录保留原样。人工核查只适用于有唯一失败事件、已回收、模型就绪前发生 ValueError 的故障注入尝试，须另存原始状态和修复版代码的确切摘要及原因。性能失败不适用。
- 监控线程独立采集，resources.jsonl 保存每次相对时刻与整卡空闲字节数。超过 500 ms 仍没有新读数即视为监控失效。报告核对文件摘要、完整时序、双来源读数、分配器峰值及外部记录。原始日志有缺口时不允许作通过依据。仅在时限内完成的批次进入分位数。禁止用同一批次的部分输出估计速度。
- 复算原始日志只读，报告的 interrupted 记录中断位置。第二轮诊断曾发现主线程轮询存在采样空档，保留编号 2，正式结果使用另行核对过的编号。合成视频、完整模型、日志与个人机器路径不提交仓库。
