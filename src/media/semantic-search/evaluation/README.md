# 片段评测 segment-v2

[代码与研究结论 #14](comparison/README.md) · [七组逐题对照、分组命中与实测成本](comparison/METRICS.md)

真实 A–D 对照的采集、阈值锁定和候选流失复核见 [#9 本地实验说明](experiment.md)。原始素材、题库和运行报告仅限授权的隔离目录。

Qwen3-VL 2B 的视频帧序、时间信息、Windows CPU 成本和低显存 GPU 对照见 [#10 离线探测](qwen/README.md)。该实验只用合成片，不计入真实动作检索成绩。

真实样本的视频向量检索、同帧静态对照、正倒序诊断和显存保护见 [#12 视频窗口实验](temporal/README.md)。

静态检索的采样密度、固定排名下的短动作定位和合并对照见 [#16 复测](density/README.md)。

[任务 #7](https://github.com/jiahao07A/AgentEditing/issues/7) · [v2 修订决定](https://github.com/jiahao07A/AgentEditing/issues/7#issuecomment-7881368285) · [首版判线](https://github.com/jiahao07A/AgentEditing/issues/7#issuecomment-7881157514) · [报告决策 #14](https://github.com/jiahao07A/AgentEditing/issues/14)

脚本读取已经采集好的本地数据，校验后计分。它不会抽帧、调用模型、读取工程或自动测量耗时。标注来自 #8，运行观测来自 #9 及后续实验。合成样例只用于检查计分逻辑。

**本轮标注来源。** 通常要求逐段人工确认正例。[#8 经用户批准的例外](https://github.com/jiahao07A/AgentEditing/issues/8#issuecomment-7882741899)采用 AI 初标、独立 AI 盲审和用户裁决 3 项争议。完整人工复核记录为 0，未决争议为 0。该版本仅用于本轮离线比较。后续新增时间窗的[核验方式和局限](comparison/README.md#条件证据如何影响比较)另列。[#14 人工预览豁免](https://github.com/jiahao07A/AgentEditing/issues/14#issuecomment-7899169957)只适用于本轮停止决定，不能据此认定用户能直接选片或节省工时。

## 运行和复核

在已安装项目依赖的仓库根目录使用 Node 24.22.1 和 PowerShell 7。以下命令依次输出合成报告、只输出 E、复算旧数据、执行自动回归。

```powershell
rtk node src/media/semantic-search/semantic-baseline.mjs src/media/semantic-search/evaluation/example.json
rtk node src/media/semantic-search/semantic-baseline.mjs src/media/semantic-search/evaluation/example.json --groups=E
rtk node src/media/semantic-search/semantic-baseline.mjs src/media/semantic-search/evaluation/legacy.json
rtk npm run verify:semantic-sampling
```

替换为本地 JSON 路径即可评估其他运行。新格式标准输出为 JSON，失败返回非零退出码并在标准错误给出原因。保留运行命令、输入版本和报告。原始数据和详细报告存放在仓库外，公开前仅摘录脱敏统计，禁止使用文件路径或私人查询作 ID。

- 每份输入固定一台设备、一种划分、一个数据版本。使用校准集确定采样、阈值、对照组和判线，锁定后单独跑验收集。不同文件之间的素材隔离、标注质量和测量真实性由采集方核对，脚本无法推断。
- 在 `groups` 声明实际参加的组。A/B 为 Base 原始/增强抽帧，C/D 为 Large 原始/增强，E 候选重排，F 视频向量，G 描述融合。可只提供其中任意非空子集。`--groups=A,E` 从已声明组筛选输出，仍校验全文件。不同参数的同组实验分文件保存。
- [旧数组](legacy.json)和[旧四组](legacy-abcd.json)保持 A/B 或 A–D 的秒制、按输入顺序贪心匹配、区间相交及历史控制台输出，另在标准错误标注 legacy。不能按组筛选。迁移时须显式使用 `Math.round(seconds * 1000)` 转换每个源时刻，核对舍入后区间非空，另补源版本、条件、候选排序、运行状态和耗时。仅有旧报告不能推算新成绩。

### 迁移与旧版复算

- 未发布的 segment-v1 输入必须根据真实记录补上精排池成员和每次热复测状态，再升级协议与版本号。不能根据 poolSize 猜测成员，也不能假设缺失的尝试全部成功。没有原始记录时重新采集。脚本拒绝混用两版。
- 历史秒制数组保持旧算法。C、D 均缺省或为 null 时按 A/B 复算，任一有实际数据时要求 A–D 完整。单题 `warmMs` 可以为空数组，每组汇总后至少有一次有效计时。整组无计时则拒绝复算。

## 输入约定

以 [example.json](example.json) 为完整最小演示，[input.mjs](input.mjs) 为可执行约束。字段除下述条件项外均必填，未知字段、空白 ID、非有限数和不完整运行均拒绝。时间范围使用源时间轴上的非负安全整数毫秒，左闭右开。耗时允许非负小数毫秒。各数组顺序就是实际返回顺序。

| 层级 | 字段与含义 |
|---|---|
| 根对象 | `schemaVersion: 3`、`protocol: "segment-v2"`、`timeUnit: "ms"` 固定。`datasetVersion` 标识冻结数据，`split` 为 calibration 或 acceptance，`hardware` 为匿名设备配置标识。另有 `groups` 对象和非空 `queries` 数组。 |
| 每组配置 | 不重复的 `configId` 关联本地固定的量化、阈值、前处理和运行配置。`model`、`revision`、`sampling` 记录模型、修订和采样方式。`rerank` 表示是否有独立精排阶段。 |
| 每组资源 | `indexMs` 为实际建库耗时，`peakMemoryBytes` 为进程峰值字节，`diskDeltaBytes` 为独立空库建库前后的实测磁盘增量字节。统一测量范围，不能用向量理论大小代替。沿用旧索引时记录增量并在配置中说明。 |
| 每题 | 唯一匿名 `id`、`category`、布尔值 `positive`、必要条件 ID 数组 `required`、标注数组 `labels`、与声明组完全一致的 `runs` 对象。只有 noMatch 为负例且标签为空。multi 至少两项必要条件。 |
| 方向题 | `category` 为 direction 时另填 `pairId` 和 `variant`。real 为真实，reversed 为倒放诊断。相同 variant 与 pairId 应有两条相反查询，各自填正确区间，另一条提供反向区间。倒放素材用独立标识及对应时间坐标。其余类别为 multi、abstract、ordinary、noMatch。 |
| 标注 | `assetId`、`sourceRevision`、`startMs`、`endMs`。每个正例区间须按该数据版本获批的复核流程确认满足本题全部条件。允许多个相关区间。相同素材的标注不能混用版本，题内和相反动作对中均不可重复标注同一区间。 |
| 运行 | `datasetVersion`、`configId` 必须与根对象和所属组一致。`status` 的四种情况见下文。 |
| 有效响应 | `coldMs` 为冷启动至首次返回。填写 `candidates`、`poolCandidateIds`、`final` 和至少三次 `warm` 热尝试。仅 F 的全成功批次可在组配置显式指定 `coldScope: "shared-batch"`，此时首题记录整批首次返回，其余题的 `coldMs` 必须为 `null`。 |
| 候选 | 题组内唯一 `id`、与标注同结构的四个源字段、窗口内的 `sampleMs`、从 1 连续递增的 `rawRank`、有限 `rawScore`。按原始顺序保存前 50 条，并连续保留到最后一个入围或返回的候选。未满 50 时如实记录。 |
| 实际入围池 | `poolCandidateIds` 为硬筛和去重后真实入围的候选 ID，长度即池大小，可以为空。不得重复或引用不存在的候选。比如原始顺序 a、b、c 中 b 被合并，写 ["a","c"]。最终返回允许保留池外尾部。 |
| 最终片段 | `candidateId` 唯一引用候选并继承其素材和版本。另给最终 `startMs`、`endMs`、名次 `rank`、有限分数 `score`、经过核对的条件 ID 数组 `conditions`。条件指这个返回区间实际满足的事实，不能照抄查询。按最终名次输入，并列使用 1、1、3，跨模型分数不直接比较。 |

同一题中，按素材、版本、最终起止核对每项必要条件。冻结正例只对其精确区间确认全部条件，与其冲突的返回会被拒绝。起止不同的片段需另行核对。候选 ID、分组、条件顺序和无关条件不影响核对。同一返回区间有冲突时报告题号、区间和涉及的组，拒绝整份输入。每个重复片段只让首次出现的位置计分，后续仍占位，第六名不会递补。

### 运行状态和分母

每题每组在采集前指定一次主响应，`status` 表示该次结果，只有主响应决定检索质量。热复测单独记录，不能用最快或最成功的尝试替代主响应。

- 主响应 `ok` 或 `fallback` 需要完整的有效响应字段，空结果也需保留空数组。回退必须有 `reason`（error 或 timeout）并记录实际回退结果。
- 主响应 `error` 或 `timeout` 仅记录版本、配置、状态和 `elapsedMs`，若有热复测另附 `warm`。禁止伪造候选或空结果。热复测成功也不把该题计入检索质量分母。
- 主响应成功或回退时，`warm` 至少三次。主响应失败时保留实际发生的复测次数，允许不足三次或没有复测。每次都要有独立的 `status`。成功写 ok 和 `firstMs`，仅精排组成功时还要填 `completeMs`。两者均从提交起算，完成不能早于首屏。回退写 fallback、`reason` 和实际 `firstMs`。失败写 error 或 timeout 及 `elapsedMs`，不填首屏或完成时间。
- `details.warmStatuses` 按原顺序列出每次热复测的状态，回退附原因。原始耗时留在输入文件。若复测的返回内容不同，另存相应记录核对稳定性，不增加本轮质量样本数。

## 读报告

每组包含原配置 `config`、真实汇总 `all`、五类 `byCategory`、倒放汇总 `reversed`、匿名逐题记录 `details`。未选组、空类别和无分母的指标值为“未测”。比例保留分子、分母和 0–1 的值。总题数 `queries` 包括故障，`valid` 为有有效响应的题数。与旧源版本不一致的候选记为未命中。

| 指标 | 计算方式 |
|---|---|
| candidateHit5/20/50 | 有效正例中，前 K 个原始候选至少有一个同源同版本采样点落入标注的查询比例。 |
| windowHit5/20/50 | 同样以题计，改为候选窗口与标注有正时长交集，端点相接不算。 |
| hit5/20、precision5 | 最终片段同源同版本、满足全部必要条件且 tIoU（交集时长除以并集时长）≥0.5 才有资格。前 K 个位置独立做最大一对一匹配。Hit 为至少一条的查询比例。P@5 为匹配数除以有效正例题数的 5 倍，不足五条不补分。逐题 `labels` 和 `precisionCeiling` 给出正例数与上限 min(5, 正例数)/5。 |
| bestOverlap、bestTiou | 前五中同源合条件的最大 tIoU 原值及达标值，未达标时后者记 0。汇总报告后者的分布。逐题 `bestOverlapAll` 为全部最终返回中满足条件的最大 tIoU，不限名次，不设最低阈值，仅供诊断。 |
| shortCoverage | 长度 ≤2000 ms 的标注中，被前五任一同源合条件片段覆盖至少一半时长的比例。它不衡量返回过长的问题。 |
| directionRate | 按方向查询计数。正确片段须在前五且名次严格优于首个反向片段。反向仅用对侧区间的同源 tIoU ≥0.5 定位。反向未返回且正确在前五算成功，`reverseMissing` 单列反向缺失数。两者都缺失或并列不胜。 |
| pairedWinRate | 实际池中正反方向各有独立、无歧义的入围候选才计入分母。采样点同时落在两种标注内的 ID 列入 `ambiguousPoolIds` 待复核，不作为任一方向的入围证据。比较最终顺序，正确须存在且优于反向，不另限前五。 |
| falsePositiveRate | 有效负例中最终返回非空的比例。 |
| failureRate、fallbackRate | 按题计。主响应或热复测任一次出现故障（含回退）即为受影响题，回退题同理。分母为总题数。`errors`、`timeouts` 分别计受影响的题数，同题可同时出现两种原因，不能相加代替故障题数。 |
| warmFailureRate、warmFallbackRate | 按热尝试计，含失败尝试，不含主响应。回退同时计入故障和对应原因次数。`warmErrors` 与 `warmTimeouts` 分别为错误和超时次数。 |
| coldMs、firstMs、completeMs | 冷启动默认按有效题，F 共享批次仅首题有一次冷启动观测。热首屏和精排完成按各自的实际观测次数汇总。分布输出 n、最近秩 P50/P95 和 median，偶数样本的 median 取中间两数平均。建库和资源测量保留在 config。 |

### 手算示例

[固定预期报告](expected.json) 中 E 共 3 题。q1 的正确区间是 8–10 秒。0–60 秒仅有 2/60 的 tIoU，第二个候选准确命中，精排后排第一。最终只算一条，Hit@5 为 1/1，Precision@5 为 1/5，已达到本题上限。q1 热复测 3 次成功、1 次超时，q2 主响应正常空结果、热复测成功 3 次，q3 主响应超时且无热复测。误报为 0/1，受故障影响 2/3 题，热尝试故障率 1/7。六次热首屏排序为 5、10、15、20、25、30 ms，P50 为 15 ms，P95 为 30 ms，中位数为 17.5 ms。

[回归用例](../semantic-baseline.verify.mjs) 另覆盖边界名次、重复命中、相反动作、条件缺项、倒放、源替换、错误与回退。#14 的判线用于真实数据评审，脚本不会凭合成成绩或单次结果自动推荐上线。
