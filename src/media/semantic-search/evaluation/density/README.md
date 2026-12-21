# 静态检索采样与片段定位复测

[#16 任务](https://github.com/jiahao07A/AgentEditing/issues/16) · [预登记](https://github.com/jiahao07A/AgentEditing/issues/16#issuecomment-7888959594) · [修复清单](https://github.com/jiahao07A/AgentEditing/issues/16#issuecomment-7889391577) · [纠错校准锁](https://github.com/jiahao07A/AgentEditing/issues/16#issuecomment-7889540056) · [结果及决策](RESULTS.md)

## 范围与复现条件

使用 [#9](../experiment.md) 第三轮 B、[原始评分规则](../README.md) 和 [#12](../temporal/README.md) 修正的必要条件。依赖本机已有的 #8 授权副本、#9 完整离线模型与锁定环境、Node 24.22.1、Edge、Windows DirectML 和 #10 的 Python 3.12 隔离监管环境。无模型下载、不使用日常工程。素材、查询、证据、向量、完整排名和数据库都留在仓库外。

输入环境和基线按原始字节 SHA-256 绑定，项目清单含本机副本位置。新版 #16 在签名前把源码 CRLF 统一成 LF。原始素材、模型、计时和结果仍按精确字节校验。历史 #9、#12 和首轮 #16 的原始记录须用对应代码和换行复核，本轮拆分了共用 trace.mjs 的过滤步骤，#12 锁可在原提交 `94fe387d` 复核。这里直接校验已锁定的 B 观测和协议，不重建 A–D。

复核 #16 已发布的纠错复测时，请使用提交 `ff6525cf` 的代码和[原登记摘要](RESULTS.md#实测成本)执行下方只读命令。#6 后续将收尾逻辑移至共用隔离模块，改变了源码指纹。当前版本用于保护回归，不能重新签署历史观测。跨组冻结表可在当前版本用 [#14 复算脚本](../comparison/README.md#如何复核)核对。

先把 `AE_STATIC` 指向 #9 的目录，`AE_QWEN_PROBE` 指向 #10 隔离环境，`AE_DENSITY_ROOT` 指向两者同级、仓库外的全新实验目录。所有命令在仓库根目录用 PowerShell 7 执行。监管程序创建输出目录，发生故障保留完整现场，不在原编号重跑。以下为复现流程，不要对已经完成的验收重复执行。

```powershell
$PSNativeCommandUseErrorActionPreference = $true
$ErrorActionPreference = 'Stop'
$base = $env:AE_STATIC
$runtime = $env:AE_QWEN_PROBE
$out = $env:AE_DENSITY_ROOT
$py = Join-Path $runtime 'venv/Scripts/python.exe'
$dir = 'src/media/semantic-search/evaluation/density'
rtk proxy node --import tsx "$dir/variants.verify.mjs"
rtk proxy $py -I -B "$dir/test_supervise.py"
rtk npm run verify:semantic-sampling
foreach ($phase in 'probe','index-balanced','index-fine','queries') {
  rtk proxy $py -I -B "$dir/supervise.py" $base $runtime $out calibration $phase
}
rtk proxy node --import tsx "$dir/assess.mjs" $base calibration $py
rtk proxy node --import tsx "$dir/assess.mjs" $base calibration $py --verify
```

先独立登记校准输出的 summary 和 lock 两个摘要及所选配置，将登记的锁摘要填入进程环境变量 `AE_DENSITY_LOCK`，不可从待验文件反推。此轮选择 fine。保留同一套代码、环境和模型。

```powershell
foreach ($phase in 'probe','index-fine','queries') {
  rtk proxy $py -I -B "$dir/supervise.py" $base $runtime $out acceptance $phase
}
rtk proxy node --import tsx "$dir/assess.mjs" $base acceptance $py
```

只读核对时，设置同一登记锁及 `AE_CALIBRATION_SUMMARY`、`AE_ACCEPTANCE_SUMMARY` 两份登记的 summary 摘要。以下命令不启动 GPU，不覆盖既有结果。

```powershell
foreach ($side in 'calibration','acceptance') {
  rtk proxy node --import tsx "$dir/assess.mjs" $base $side $py --verify
}
rtk proxy $py -I -B "$dir/boundaries.py" $base $out calibration $env:AE_CALIBRATION_SUMMARY
rtk proxy $py -I -B "$dir/boundaries.py" $base $out acceptance $env:AE_ACCEPTANCE_SUMMARY
```

## 观测与判分

- 建库调用原有浏览器取帧、镜头检测、近静去重和原生推理，写入实验独立 SQLite 再读回。按暂停画面的真实 PTS 匹配 #8 时钟。每题独立启动编码进程，各路径共享同一次文本编码，首响应计分，三次热查询只计性能并复查结果。每条路径计算文本编码、全库排名和该路径定位过滤时间之和，冷响应另加进程内模型加载。设备探测、其他路径、回放与落盘不计入查询耗时。各策略只执行自己的合并或抑制。历史 B 校准组计时采于绝对下限选定前，验收组使用已锁定下限。这些时间是离线测量值。
- 原始采样点指标只用保留帧的真实时刻。校准先比较 3 秒与 1 秒预设，按方向和组合中较低的点命中率 @50、两类命中总数、方向实际采到题数、少向量依次择优。不同窗长共享完整分数排序。候选未经标注筛选，全部完成检索后才读取标签，未用正例指定素材、采样点或窗口边缘。
- production 对照沿用现有四秒窗与合并。independent 保留各四秒窗。两者都限制在真实时长内。shift 和 clip 在实际展示点附近取 1、2、4、8 秒，前者遇边向内平移，后者直接截短。仅同源同镜头之间按分数降序抑制时间交并比至少 0.3 的低分窗。所有选项的实际门槛均为绝对 0.44、相对 0.85、显示 24 条。无分数下限仅做诊断。
- 选窗依次比较方向和组合中较低的可用率 @20、两类可用总数、方向可用、整体前五、少误报、少前五全同源。并列按上述方案顺序，先短后长，先平移后截短。只对入选方案做同库复测。方向与组合分别按 #9 的 90% / 95% 判线决定下一步。
- 归因新增 actual-merged 和 actual-independent 两项诊断。二者与 shift4 在同一实测点取同一四秒窗，分别做生产合并、不合并、重叠抑制。production 与 independent 仍以原定位请求为中心。前两项诊断不参与选型，也不会进入验收。
- 区间证据优先沿用 #8、#9 的精确位置，其他区间复用 #12 的完整动作、连续状态与全程排除规则。未另逐窗人工标注，证据不足不计合格。B 的几何指标用冻结的完整原始候选复原，同源占位和重叠用前五返回复原。缺少独立证据的条件归因为 null。
- 每侧先执行无素材的模型加载探测。监管器按 UUID 找到 NVIDIA 显卡，用驱动取得 Windows 会话内适配器 LUID。每个 DirectML 进程在模型加载及内置试算后、处理正式素材或题面前，核对当前 PID 对应的显存提交量与 GPU 引擎运行时间。两项计数器必须只指向监控卡，缺失、多卡、身份变化或 CPU 回退均停止。依赖 Windows GPU 性能计数器、隔离的 pywin32 和本机 NVIDIA 驱动。此证据覆盖进程的设备活动，不提供逐算子执行跟踪。锁记录本次适配器标识，重启后如 LUID 改变，不可沿用旧锁继续采集，离线核验不依赖当前显卡。
- 每次启动前检查历史身份、起始显存、退出码、释放、时限、采样、输出及其摘要。关闭阶段先终止当前受控 Windows Job 的残留成员，再等待进程树释放，随后结束采样。退出耗时包含在监控间隔和预算内。故障测试仅使用模拟传感器或独立短命测试进程。
- 监管采用 #10 的互斥、进程树与整卡传感器。DirectML 只有外部显存保护，无 PyTorch 分配器上限。启动 4 GiB，运行硬停止 2 GiB，监控间隔上限 500 ms。启动主存 12 GiB、运行保留 4 GiB、进程树上限 11 GiB，磁盘保留 20 GiB，实验目录限 4 GiB。每侧监管累计 30 分钟，单题子进程 120 秒。停机或异常保留失败现场，禁止把未完成记录计作有效成绩。
