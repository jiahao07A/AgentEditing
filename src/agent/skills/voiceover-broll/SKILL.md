---
name: voiceover-broll
description: 为已经剪好节奏的口播视频或纯旁白匹配补充画面、静音 B-roll、局部替换镜头及叠加简单动效。适合要求保护原声和剪辑节奏的工程。
user-invocable: true
---

# 口播配片

## 使用当前会话自动配片

用户指定共享夹、要求自动配片或只换某个补画面时，优先走本节。内置 Agent 使用当前轮次。外部 MCP 绑定浏览器并创建一次编辑会话，所有调用沿用 editSessionId。审批沿用会话的手动或自动模式。只问建议时保持只读。

1. 仅使用 `search_media`、`view_asset_frames`、`edit_item` 和 `view_timeline_frames`。先执行 `search_media({query:"口播", broll:{folder:"城市/雨夜",use:"only"}})` 获取工程时码、画幅和可用权限。只用指定夹传 only，优先指定夹传 prefer。没有共享要求用 `broll:{}`。只有用户明确允许整库时才传路径 `/`。不得扩大范围、猜测同名夹、外搜或修改共享目录。
2. 首次请求可按范围传 from、to，使用绝对帧和不含结束点的区间。只在用户给出具体剪辑时间时传 timedByUser。将 replace 设为镜头编号、selected 或 last，保持替换镜头的原落点。只补缺口传 onlyGaps。按精选名称设置 required、exclude 或 excludeSources。只提建议时传 readOnly，先看草案时传 manual。没有可靠时码时仅返回候选。
3. 再调用 `search_media`，传入 query 和 `broll:{shots:[{id,line,from,to,query,anchor?,keep?,group?}]}`。按原句计划区间，主动留白标 keep，同时通过的镜头共用 group。候选少的镜头优先。只用工具返回的临时候选，不传路径或原片编号。
4. 用 `view_asset_frames` 传 `broll:{shot,candidate}` 检查首中尾。源入点变化时传入新的 sourceIn 重新取样。动作点需再传 around 取前后帧。确认主体、方向和画质后，`edit_item` 传 `broll:{shot,candidate,observed,sourceIn?,actionFrame?}` 试放。不能看图时不得填入观察结论。
5. `view_timeline_frames` 传 `broll:{shot}`，对比原画和试放。检查字幕、裁切和切点。用 `edit_item` 传 `broll:{shot,review,passed,reason}`。失败换备选或微调源窗，最多修正两次。用 skip 说明缺口，主动保留不算漏配。
6. 核对所有切点变体后执行 `edit_item({broll:{finish:true}})`。若返回 needsReview，回到第 5 步复查指定镜头后重新收尾。成功后禁止重复提交。外部有合格项时再 review_edit_session 和 get_edit_session。没有合格项时结束空草案。只有回读已应用后才报告成功。不得自行导出。

仅查询素材时可独立调用 `search_media({query:"雨夜",sharedFolder:"城市"})`，支持视频、图片和音频，不会发图、导入或启动试剪。权限不足时说明 Agent 设置中当前可用的访问级别。

## 常规配片

普通时间线模式新增补画面后，按返回的片段 ID 用 `edit_item` 的 `updates` 设置 `volume: 0`。用 `read_timeline` 复核静音、落点、源入点和原声。只换一个镜头时，直接用 `updates: [{type: "video", itemId, assetId, sourceStartFrame}]` 原位替换，避免先添加再删除造成同轨冲突。自动配片会话仍按上方镜头流程执行。

保留已经剪好的口播主轨、原声、节奏和总长。使用当前编辑器提供的工具创建可审核、可撤销的时间线修改。仅要求建议或分镜时保持只读。

离线时只读。写入前复核当前工程、时间线、轨道、片段编号及锁定状态。出现多处匹配、异步结果未确认或工程改变时先复读，禁止自动重试。不得通过关联片段绕开口播保护。

1. 读取当前工程、时间线、帧率、画幅、锁定状态、口播和字幕。若主轨或目标片段不明确，先让用户指定。不要重排台词、删词、压缩停顿、变速或覆盖原文件。
2. 优先按校对过的字幕定位原句，只有脚本时先验证时间对齐。缺少时间信息时优先使用本地转写，上传音频或使用付费服务前征得同意。
3. 逐段确定要表达的具体动作或关系。先查已有授权素材，再根据用户许可用简短脱敏词检索免费图库。检查候选的首、中、尾帧和关键动作，记录来源、作者、许可和所选区间。缺少依据时明确标出待补位置。
4. 分开记录素材源入点、时间线落点和持续帧数。在独立视频轨放置补充画面，默认静音，保护字幕、人脸和既有动效。实拍不合适时可保留出镜画面，纯音频须有连续的背景。需要图解时先选内置模板，定制动画时加载 create-motion-graphics。
5. 局部返工前重新读取工程，只改指定对象。检查切点两侧、画幅裁切、黑帧、音轨、总时长和锁定对象。说明哪些片段已经检查、哪些需要人工确认。没有实际执行工具时不得声称已完成剪辑。未经用户要求不发布或导出覆盖旧文件。
