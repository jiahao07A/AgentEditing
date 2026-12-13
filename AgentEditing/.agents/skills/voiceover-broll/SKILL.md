---
name: voiceover-broll
description: 在 OpenChatCut 中为已经剪好的口播匹配免费或本地素材、调整补画面时间线和添加 React 动效。用于口播配片、B-roll、只换指定镜头及透明动效任务。
---

# 口播配片

配合项目内 openchatcut 官方 Skill 使用。默认先做可审核的草案，不修改原声、原片顺序、速度或总长。

1. 调用 openchatcut_status、list_projects。只绑定用户指定的工程。没有在线编辑器时打开对应 editorUrl，刷新工具列表。需要动效时通过 load_skill 读取 create-motion-graphics。若一次返回过大，指定 file 为 SKILL.md、limit 为 1800，按 nextOffset 继续取页。
2. 按官方流程创建或复用人工审批会话。先读工程、时间线、字幕和锁定状态。主轨锁定，新增补画面和动效轨。无字幕时先确认本地转写能力及外部费用，禁止自动删停顿或清理台词。
3. 分镜给出原句、口播起止、视觉意图和理由。优先已有素材，再按许可从 Pexels 或 Pixabay 检索。记录作者、原页、许可和片段。无密钥时给本地候选或检索词，不伪造已检索结果。只将必要的脱敏关键词用于检索。
4. 检查首、中、尾帧。分别确定素材 ID、素材源入点、时间线落点及持续时间。按工程帧率换算，素材默认静音。事实画面不能拿无关人物或地点冒充。找不到时保留本人，纯音频可用图解。
5. 先用内置模板，必要时用 create_motion_graphic_from_code。透明母版用 export_motion_graphic_prores，分别核对透明背景、文字和边缘。对话局部修改不得移动其他人工片段。
6. 检查切点、原声、时长和素材来源，汇报待确认项。使用 review_edit_session 并等待人工审批，只有 get_edit_session 返回 applied 才报告应用成功。未经要求不发布或上传素材。
