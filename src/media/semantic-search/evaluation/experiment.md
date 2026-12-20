# A–D 片段检索实验

[工作单 #9](https://github.com/jiahao07A/AgentEditing/issues/9)　·　[输入协议 #7](README.md)　·　[数据选择 #8](https://github.com/jiahao07A/AgentEditing/issues/8#issuecomment-7882741899)　·　[预先登记的判线](https://github.com/jiahao07A/AgentEditing/issues/9#issuecomment-7882793255)

所有素材、题目、实际候选、阈值曲线、数据库和结果只保存在授权的仓库外实验目录。锁定版本为 `8016a0dd9afd61022df61a65d88ccd686dfbd8590f8fefa514339a25f6674cd7`。这套标签来自 AI 初标、独立 AI 盲审和用户裁决。用于比较固定素材范围内的相对表现，不能代表逐条人工真值或产品上线效果。

## 复现

从仓库根目录使用 PowerShell 7、项目依赖和 Node 24.22.1。需要已安装的本地 Edge、DirectML 和两个已授权模型包。无远程模型加载。先把 AE_EVAL_INPUT 指向第 8 号任务含 rc01 的目录，AE_EVAL_OUTPUT 指向仓库外一个新建的空目录，AE_WINDOW_REVIEW 指向本次独立保存的 window-review.json。复核表只在评测机器上分发，摘要为 `36f9499e22c6019871be8caf71815b1af434537f9921e972ecf66125f23db75e`。不要选择项目库或模型目录。每组使用不同的独立主目录，SQLite 路径另有断言。运行前检查可用空间及其他高负载任务。

```powershell
$work = 'src/media/semantic-search/evaluation'
$inputDir = $env:AE_EVAL_INPUT
$out = $env:AE_EVAL_OUTPUT
$run = 'run1'
rtk npm run verify:semantic-sampling
if ($LASTEXITCODE) { throw '回归失败' }
rtk node --import tsx "$work/prepare.mjs" $inputDir $out $env:AE_WINDOW_REVIEW
if ($LASTEXITCODE) { throw '输入或模型校验失败' }
foreach ($split in 'calibration','acceptance') {
  foreach ($group in 'A','B','C','D') {
    rtk node --import tsx "$work/build-index.mjs" $out $split $group $run
    if ($LASTEXITCODE) { throw '建库失败' }
  }
  rtk node --import tsx "$work/measure.mjs" $out $split $run
  if ($LASTEXITCODE) { throw '查询采集失败' }
  rtk node --import tsx "$work/analyze.mjs" $inputDir $out $split $run
  if ($LASTEXITCODE) { throw '回放与判分失败' }
}
rtk node --import tsx "$work/summarize.mjs" $out $run
```

新目录完成模型和清单准备后无需再次执行 prepare。每个运行编号有独立目录，组内索引、查询记录、分析结果、校准锁与报告归属同一编号。若建库、模型或任一次查询失败，保留该次记录，换新编号从校准阶段重新开始，不把失败算作成功。在两个题目之间中断可以继续同编号。已经预登记但没有完成的题禁止原编号重采。分析在临时目录构造全部文件后一次发布，中断可在相同编号重新分析，已发布的报告只能核对。已有结果也可按 [#7 的复算命令](README.md) 单独读取各组 calibrated-payload.json 和 default-payload.json。

只复核已有报告时可使用以下命令。它们从已保存的查询观测重新计算，不重新推理或覆盖文件。

```powershell
foreach ($split in 'calibration','acceptance') {
  rtk node --import tsx "$work/analyze.mjs" $inputDir $out $split $run --verify
  if ($LASTEXITCODE) { throw '结果与原始观测不一致' }
}
rtk node --import tsx "$work/summarize.mjs" $out $run --verify
```

## 数据与时间口径

发布前需检查以下三项。

1. 启动及判分前重新核对窗口复核表登记摘要。采集锁同时包含 FFmpeg、FFprobe 实际二进制指纹及已校验的逐模型文件清单。任一项变化均需新编号重新校准。
2. 在编码前及分析时复核实际帧是否落在生产窗口内。第 7 号协议不能表达越界帧，因此拒绝该轮并在未发布目录保留 invalid-frames.json，包含请求位置、实际帧、源版本、窗口边界与原因。禁止把实际时间改成请求时间。
3. 有效片段归因优先看合并后名次，再看合并损失、筛分前是否有可用窗口及去门槛后能否恢复。若所有策略均无有效窗，记为窗口或条件不合。另列采样点漏采及排名，不能仅凭点被过滤就断定失去了可用窗口。

- prepare 按固定清单核对源内容摘要、题组与模型文件。检索输入只含项目清单及题面。每组实际使用同侧 60 条源版本和相同 40 题，纯画面、整组范围、无额外时长筛选，工程时基 30 fps。每份源片保留帧率和总帧数。画布取帧时同步从暂停的视频元素读取 VideoFrame.timestamp，记录原请求秒、实际微秒、保留标志和帧号。实际帧必须匹配 #8 展示时间表，容差仅允许取整。生产窗口仍按原定位请求计算。采样点指标和流失归因使用对应真实帧的毫秒值。拿不到可靠帧时间则本轮无效。
- A/C 选择原始采样，B/D 启用增强，其他参数沿用 DEFAULT_SAMPLING_CONFIG。快速预设也会启用增强，不能代替原始组。通过本地文件选择器和临时 Blob URL 调用 sampleAssetFrames，以 detectScenesInFile 的结果提供镜头边界。四套索引逐组独立生成，回读对比 A/C 和 B/D 的逐文件计划数、切镜、实际时刻。向量以原生 SQLite 表读回的 float32 精度为准。
- 使用应用的本地原生推理工作模块和串行消息处理，在专用 Node 进程中适配消息端口。建库从发起模型加载至发布，含场景扫描、采样、测试数据传送、推理和写表，不含依赖加载、模型校验、空库初始化及发布后的复核。磁盘为 SQLite 页数乘页大小的增量，未含 WAL、临时输出或备用槽。内存为 Node 进程峰值 RSS，不包含子进程或独显显存。
- 每模型每题启一个新进程。在导入运行时和读回索引后，从冷模型加载测到文本编码及 visualSegments 返回。相同模型的两个索引共享一次冷文本编码，各自加上范围过滤和排名时间。轮换查询顺序，热查询各独立编码三次。未测 UI 绘制、IPC 和完整应用启动。每题在子进程启动前预登记，首次响应单独写入，每次热测保留完整内容及差异，不把热测替换为首次结果。父进程保留超时和异常退出状态。回放其他阈值复用同次计时，不伪装成额外的独立运行。
- 仅校准集按每组 0.01 步长扫描 0 到 1。Hit@5 最多降 5 个百分点，取误报最低的最小阈值。固定 B 为优先对照，只有 D 在方向和多条件的有效前 20 均不退步且至少一类多命中 1 题，建库和热 P95 均不超过 B 的 2 倍时才替代。在 calibration-report 中随报告发布 lock.json 后才能进入验收。锁定模型、运行和评分代码、采样设置、画面时基、后端、浏览器、解码及复核表摘要。不能用验收结果调整入围方案。
- 每条候选保留源修订、采样点、场景、估计窗口、原分、排名和流失原因。生产顺序为范围与源版本、同时间去重与点积排名、时间和绝对分、镜头和时长、相对下限、同镜头合并、排序及显示上限。取消分数下限的诊断仍执行结构约束。仅在所有候选处理完后保存阶段前 50，逐项去向见 lineage，合并代表保留源排名。生产显示默认最多 24。默认与校准的阶段文件均有实测条数。诊断保存在默认报告的 noScoreFloors。
- 判分按题、源版本和半开区间匹配实际证据。只有原始精确区间或有单独窗口复核记录的返回可以取得条件。所有与正例相交的候选时段须逐项登记，证据冲突需检查整个窗口，未复核的相交片段将阻止发布。与正例无交集的窗口不推定满足条件。校准扫描、池内可用、流失和诊断共用条件核对。另需满足 tIoU ≥ 0.5 方能计分。原始采样点落入、窗口相交、入池代表点和有效时段分别报告。入围为合并后真实前 15/20，不足不补。流失主因与可能重叠的故障标志分别保留。即使代表点不在标注段内，窗口仍可能有用。
- 本轮在已有样本上纠错。复核表以此前两套采样计划生成同镜头连续合并可产生的窗口，按题、源版本与起止去重，剔除模型与排序信息。复核了与正例有交集的校准 221 段、验收 298 段。每条保留全部相交证据的引用、采纳或排除决定及理由。排除条件按整个区间核对，方向要看到明确变化，普通状态要有同一时段的画面支持。AI 依据已有双轮标注和重点画面复核，未逐帧人工签认。上轮验收结果已曝光，不宣称新盲测。新增窗口需另审并产生新复核版本。
- summarize 重算两个模式的 #7 结果，核对阶段轨迹与首个响应、候选 ID、来源、分数、实际池和最终结果，输出 report.md。追查时先看各分组的 summary.json，再用同侧 calibrated-coverage 和 calibrated-traces 核对窗口。所有公开记录只用脱敏汇总。
