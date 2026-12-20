# 视频窗口检索和动作方向对照

[实测结果与失败案例](RESULTS.md)。本轮保留 B，优先继续 #16 的短动作定位和重复窗口验证。

[任务 #12](https://github.com/jiahao07A/AgentEditing/issues/12) · [运行前登记](https://github.com/jiahao07A/AgentEditing/issues/12#issuecomment-7887614042) · [低显存变更](https://github.com/jiahao07A/AgentEditing/issues/12#issuecomment-7887906054) · [原始计分规则](../README.md)

本目录只做离线实验。需要本机授权的 #8 冻结副本、#9 第三轮记录和 #10 隔离环境。既有生产检索、用户工程和 Base/Large 索引保持原样。所有输入、输出和日志放在仓库外。公开记录只给汇总数据和匿名案例。

## 方法和局限

- 两侧各 60 条素材、40 题，其中 34 题有合格片段，6 题应为空。沿用 #8 双 AI 标注及用户裁决。#9 已用过这批验收素材，结论只适用于本库。沿用 #9 的 A–D 锁定输出，E 尚未实施。F 对每侧完整素材池逐窗检索。
- 核对源版本、解码展示时刻和 B/D 切点。每个镜头独立按半窗步长滑动，到达镜头末端即停。对半开区间四等分，各取区间内最接近分格中心的真实展示帧，等距取早，极短区间允许重复。第 2 个样本为 #7 代表点。另存全部帧号、展示时刻、原始排序和被合并成员。时间交并比（tIoU）达到阈值的同镜头重叠窗保留最高分原窗，分数并列按计划顺序。
- 使用 #10 的 F 模型与 BF16，查表权重放在主存，其余权重放在 GPU。统一使用 512×256 等比补边，同一文本向量对比四帧视频和四张独立图像。静态分是四个归一化图像向量与文本的余弦分平均值。视频使用固定的相对时间提示，不包含源时长、文件名、字幕轨或音轨。逐次反解视觉输入检查像素、帧序和相对时钟。画面中原有的可见文字没有抹除。视频与图像的编码格式也不同，单看胜负无法把差异归因于时序。
- 在接触排名之前按冻结区间生成条件表。精确匹配优先使用 #8 和 #9 判定。其他窗口按与该题相交的全部证据自动核对，有冲突就排除。方向及转换动作要求包含完整动作，持续状态要求同一条证据覆盖至少半窗，指定排除项要求全窗都有证据。此策略可能低估边界片段，不等同于新增人工逐窗复看。最终仍要求 tIoU ≥ 0.5 且满足全部条件。与 A–D 相同的返回区间交给 #7 联合核验。
- 校准比较 2/4/8 秒与去重 tIoU 0.3/0.5。分数下限从 0 到 1 每次增加 0.01，前五命中最多比零下限少 1 题时，优先误报最少，再取最低门槛。主选择按视频的方向和组合命中之和、方向胜出、总命中、低误报、少窗口和较低去重阈值排序。静态沿用入选参数，单独选分数下限。锁定后验收只测一个配置，热复测不参与计分。
- 诊断只使用独立裁切的真实动作，完成检索后再读出其标注对应关系。固定真实片段比较两条相反查询，再固定查询比较同源真实正反动作，逐项给出正序、倒序、首帧重复四遍和单帧输入的差值。单帧在模型内部补成两帧。绝对分差 ≤ 0.00001 记平，组合数受同源重复动作影响。严格动作对要求该对两个方向的所有真实比较均胜出。

## 复现和保护

沿用 [#10 环境](../qwen/README.md) 和项目 Node 版本。下例在仓库根目录的 PowerShell 7 执行。四个环境变量分别指向 #8 的正式集目录、#9 含 run3 的目录、#10 隔离目录和同级的全新输出目录。每个命令必须成功后再进入下一步。保护触发应保留日志及故障目录。禁止在同一轮重复采集已完成阶段、复算验收成绩或绕过预算。

```powershell
$z = 'src/media/semantic-search/evaluation/temporal'
$a = $env:AE_FORMAL
$v = $env:AE_STATIC
$u = $env:AE_QWEN_PROBE
$w = $env:AE_TEMPORAL
$py = Join-Path $u 'venv/Scripts/python.exe'
$env:TEMP = $env:TMP = Join-Path $u 'tmp'
$env:PYTHONUTF8 = '1'
$PSNativeCommandUseErrorActionPreference = $true
$ErrorActionPreference = 'Stop'
rtk proxy $py -B "$z/test_temporal.py"
rtk proxy node "$z/timing.verify.mjs"
rtk npm run verify:semantic-sampling
rtk proxy $py -B "$z/windows.py" $a $v $w
```

先设置 `$side = 'calibration'` 执行下列流程。模型离线运行。主动取消阶段提交一对完整向量，后续建库从经校验的完整前缀恢复。校准和验收各自只发布一次。发布目录为 `calibration-report` 和 `acceptance-report`。

```powershell
rtk proxy $py -B "$z/span_review.py" $a $v $w $side
if ($side -eq 'calibration') {
  rtk proxy $py -B "$z/runner.py" $u $a $w $side cancel
}
foreach ($phase in 'index','query','diagnostic') {
  rtk proxy $py -B "$z/runner.py" $u $a $w $side $phase
}
rtk proxy $py -B "$z/span_review.py" $a $v $w $side --verify
rtk proxy $py -B "$z/audit.py" $w $side
rtk proxy $py -B "$z/directions.py" $a $w $side
rtk proxy node --import tsx "$z/grade.mjs" $a $v $w $side $py
```

1. 校准计分完成后，把输出的配置、结果和 `calibration-report/lock.json` 的 SHA-256 单独登记到 Issue。将已登记的小写摘要填入进程环境变量 `$env:AE_TEMPORAL_LOCK`。从独立登记记录取值，禁止从待核验文件自取摘要。执行下方报告命令。
2. 保留该环境变量，将 `$side` 改为 `acceptance`，从 `span_review.py` 开始执行一次上述流程。每阶段复核原锁、校准选择、代码和环境，任一项漂移即停止。将本轮输出的验收结果 SHA-256 登记并填入 `$env:AE_TEMPORAL_RESULT`，执行下方报告命令。
3. 仅复核时使用最后一条命令，重新计算事件、排名、方向分差和胜负，不调用模型、不写成绩。若只需查看报告，直接打开已生成的 Markdown。不要重复运行创建报告或模型采集的命令。

```powershell
rtk proxy $py -B "$z/temporal_report.py" $w $side $a $v
rtk proxy $py -I -B "$z/directions.py" $a $w $side $v
```

- #12 预检空闲 4 GiB，建上下文后取 CUDA 和 NVML 较小值，分配器上限为该值减 2 GiB 且最多 5 GiB。模型载入仍需约 3.96 GiB 权重容量，4 GiB 空闲无法承诺启动成功。整卡外部监控与每次调用前后检查并行，采样间隔不得超过 500 ms。2 GiB 为硬停止阈值，无法保证外部进程突然占用时始终不越线。窗口间低于 2.25 GiB 时尝试释放闲置缓存，仍低则暂停。仅确认状态为 pause、进程已释放、签名和缓存完整时，允许重新执行未完成的 index，最多恢复三次。
- 进程树上限 11 GiB，主存启动需 12 GiB、运行保留 4 GiB，磁盘预留 20 GiB，实验目录预算 4 GiB。写入前检查预计空间，监管期间每半秒复查，另留故障记录空间。外部进程突然写盘可能瞬时越线。每侧受监管阶段累计 1,800 秒，启动 120 秒，单次模型调用 15 秒。取消、暂停和恢复均计时，分窗成本包含前次已完成工作。预算或监控故障会封停该轮，须保留记录。
- 判定复合条件时，完整动作和全程排除项都需各自成立。已有精确区间直接复用原核验，只有部分时段有证据的窗口不满足全程排除。来源证据和完整评分协议均留在本机。
- 采集和评分源码的 CRLF 统一为 LF 后签名，原片、向量、观测和锁始终校验原始字节。依赖核验覆盖隔离 Python、基础环境、监督、CUDA 和 NVML 版本。旧实验保留各自原始签名，不能用于本轮续跑。
- 原始响应摘要随模型事件写入。计分前后均校验响应、模型起止时刻、排名、区间依据、方向向量及诊断明细。沿用 #9 的同盘临时目录发布方式，协议和结果全部验证后才改名发布。若离线发布中断，保留 pending 目录，确认尚未发布时只从同一份不可变观测重新执行计分命令。
- 缓存按实验目录、分组和窗长隔离。键绑定模型修订、处理器、代码、精度、采样、源版本、镜头、区间、帧号、展示时间及顺序。正倒序、重复和单帧具有独立键。单窗的两类向量原子写入。完整查询及去重关系存入 ranks，原始题目和诊断明细仅在本地报告查看。
- 热 P95 使用 40 题各 3 次请求的实测起止时刻。每题包含文本编码、该批全部矩阵打分、排序、去重和过滤，不含界面、网络与结果文件落盘。校准每批 12 种组合，验收每批 2 种。两种表示共享同一端到端观测，分项时间仅供诊断。F 标明 `shared-batch`，仅首题计一次共享冷响应，其余题填 null，累计等待另存为 batchWaitMs。不能同 #9 每题重启的分布直接比较。索引大小为同帧静态和视频共享的 SQLite，峰值分开报告进程树工作集、分配器保留量及整卡空闲。
