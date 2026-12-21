---
name: voiceover-broll
description: 在 AgentEditing 中为已经剪好的口播匹配免费或本地素材、调整补画面时间线和添加 React 动效。用于口播配片、B-roll、只换指定镜头及透明动效任务。
---

# 口播配片

## 共享素材与自动配片

直接从用户的剪辑要求开始。先按 openchatcut 流程确认目标工程已连接浏览器，加载 voiceover-broll，按用户意图创建编辑会话。要求自动修改时使用 auto，先看草案时使用 manual。沿用已有 editSessionId，勿在素材面板创建任务。

- 外部客户端可在 begin_edit_session 的请求元数据 _meta["agentediting/userRequest"] 中传入原始指令。由客户端独立提供，工具参数不能替代。未绑定原文时首次 search_media 需在 broll.request 中附上用户本轮原话。遇到 needs_confirmation 时等待用户核对本轮范围，再原样重试。不要要求用户复制任务编号，也不要重新申请更大的范围。
- 纯检索可用 `search_media` 的 sharedFolder 指定共享夹。配片时首先传 `search_media({query:"口播",broll:{folder:"城市/雨夜",use:"only"}})`，将示例路径换成用户指定路径。prefer 表示优先该夹。默认 `broll:{}` 只查本工程。禁止自行扩大素材范围或绕过编辑器的共享权限。
- 初次调用可传 replace 指定镜头，onlyGaps 仅补空缺，timedByUser 仅用于用户已给定时码。按工具 next 执行。编辑阶段仅使用 `search_media`、`view_asset_frames`、`edit_item` 和 `view_timeline_frames`。核实源帧动作、基线和合成后才提交；无法看图时只列候选。
- 每次改变 sourceIn 都要按该源入点重新取样。合成检查包含只批准当前镜头时的切点。调用 `edit_item({broll:{finish:true}})`，若收到 needsReview，复核指定镜头并重新收尾。成功提交后禁止重复执行。根据提交数量结束空草案或走 review_edit_session 和 get_edit_session，确认实际应用状态。使用现有工程历史撤回。共享自动配片不执行外搜、生成或导出。

## 常规剪辑

配合项目内 openchatcut 官方 Skill 使用。默认先做可审核的草案，不修改原声、原片顺序、速度或总长。

离线时只读。写入前复核绑定、时间线、轨道、片段编号及锁定状态。出现多处匹配、异步结果未确认或工程改变时，先复读工程，禁止自动重试。仅在明确授权时剪辑口播，重新转写不能保留播放窗口时保留原有剪辑。

1. 调用 openchatcut_status、list_projects。仅打开用户指定工程的 editorUrl，确认编辑器已连接后调用 target_project。人工审批需要 bindingMode 为 browser，离线时先重新连接，禁止自动改用免审批模式。刷新工具列表，使用 load_skill 读取 voiceover-broll。需要动效时读取 create-motion-graphics。若一次返回过大，指定 file 为 SKILL.md、limit 为 1800，按 nextOffset 继续取页。
2. 按官方流程创建或复用人工审批会话。先读工程、时间线、字幕和锁定状态。主轨锁定，新增补画面和动效轨。无字幕时先确认本地转写能力及外部费用，禁止自动删停顿或清理台词。
3. 分镜给出原句、口播起止、视觉意图和理由。优先已有素材，再按许可从 Pexels 或 Pixabay 检索。记录作者、原页、许可和片段。无密钥时给本地候选或检索词，不伪造已检索结果。只将必要的脱敏关键词用于检索。
4. 检查首、中、尾帧。分别确定素材 ID、素材源入点、时间线落点及持续时间。按工程帧率换算，素材默认静音。事实画面不能拿无关人物或地点冒充。找不到时保留本人，纯音频可用图解。
5. 先用内置模板，必要时用 create_motion_graphic_from_code。透明母版用 export_motion_graphic_prores，分别核对透明背景、文字和边缘。对话局部修改不得移动其他人工片段。
6. 检查切点、原声、时长和素材来源，汇报待确认项。使用 review_edit_session 并等待人工审批，只有 get_edit_session 返回 applied 才报告应用成功。未经要求不发布或上传素材。
