# AgentEditing

为已剪好的中文口播配画面。复用 [OpenChatCut v0.2.17](https://github.com/0xsline/OpenChatCut/releases/tag/v0.2.17)、外部 Codex 和编辑器内置的 Remotion。未修改上游源码。

## 打开

在此目录运行 PowerShell 7。环境已安装，日常只需第一条。打开 [本机编辑器](http://127.0.0.1:5199/) 并选择工程，保持页面打开。

```powershell
rtk pwsh.exe -NoProfile -File ./Start.ps1
rtk pwsh.exe -NoProfile -File ./scripts/Check.ps1
```

需要从终端直接启动带 MCP 配置的 Codex 时，运行 `rtk pwsh.exe -NoProfile -File ./Start.ps1 -Codex`。在 Codex 桌面端使用时请完全重启以读取新用户环境变量，从项目目录打开可信工作区。若项目配置未加载，使用前述终端入口。没有改全局 Codex 配置。

可以这样提出任务：“用 voiceover-broll 检查当前工程，保留原声和时长，先给出分镜，不写时间线。”

## 本地素材过滤

安装时通过 [过滤脚本](scripts/MediaFilter.ps1) 将 [目录导入窗口](scripts/FolderImport.js) 接入本地前端发布文件。原版安装包不变。

1. 在「我的素材」点击向上箭头「导入文件或文件夹」或旁边的「导入文件夹」，两者都打开同一窗口。可混合添加文件和文件夹，也可从资源管理器一次拖入多个目录。若系统选择器一次只允许选一个目录，可重复点击「添加文件夹」。单独导入字幕或脚本时，在空列表点击「添加文件」并单选文档。
2. 展开目录勾选子目录和文件。可按名称、路径、后缀、媒体类型和单文件大小筛选。只导入当前匹配且已勾选的项。默认保留目录结构，按原文件名、大小和修改时间跳过疑似重复，可取消勾选。其余同名文件自动加序号，原片不改名。
3. 确认数量和体积后开始导入。每批 50 项，逐项等待完成，自动继续，无原版 400 项截断或 12 层限制。暂停和取消在当前文件结束后生效。取消保留已完成项，可在窗口内续导或重试失败项。关闭窗口或刷新页面后不保存队列。

目录扫描跳过空文件、XMP、JSON、XML 等不支持的附件。格式识别不保证文件内容可解码。素材库手动单选 SRT、VTT、TXT、PDF 或 DOCX 时可确认作为工程文档导入。时间线字幕入口不变。不会清理已导入的文件。

仅适配指定版本和原始 SHA-256，备份位于 `.local/Editor-BtOEBOtc.original.js`。升级后需重新核对入口。应用或恢复后保存工程并按 Ctrl+F5 刷新。

- 恢复原版用 `rtk pwsh.exe -NoProfile -File scripts/MediaFilter.ps1 -Restore`。
- 重新应用用 `rtk pwsh.exe -NoProfile -File scripts/MediaFilter.ps1`。
- 运行模拟测试用 `rtk node scripts/Test-MediaFilter.mjs`，需要 Node.js，测试不写入工程。
- 运行目录交互测试用 `rtk node scripts/Test-FolderImport.cjs`，需要 Playwright 和 Chrome。使用实际前端模块片段、安装包内 branding 目录和模拟上传回调，不连接工程数据库。

## 文件与恢复

- media 存本地原片，exports 存成片。projects 是当前编辑器数据库目录，不要在运行时直接改数据库。启动时指定 OPENCHATCUT_DATA_DIR。
- .local 存官方程序、安装缓存与独立用户资料。凭据通过用户环境变量 AGENTEDITING_OPENCHATCUT_TOKEN 传递，只向本机编辑器提供。不要分享环境变量、用户资料或项目数据库。启动前确保端口 5199 由本项目使用。
- 官方 Skill 与其许可证在 .agents/skills/openchatcut 下，由安装脚本恢复。自定义口播规则在 .agents/skills/voiceover-broll 下。
- 新机器准备 Windows x64、PowerShell 7、RTK、7-Zip、Git、curl、tar 和 Codex CLI，运行 `rtk pwsh.exe -NoProfile -File ./scripts/Setup.ps1` 后启动。安装包校验 SHA-256，缓存和媒体不进入 Git。仅在本机现有安装上复测过幂等路径。
- 编辑器作为本地后台进程运行，浏览器关闭后网络、预览和渲染类工具会下线。重新打开工程可恢复。退出服务前先保存工程、等待导出完成，再从任务管理器退出此项目的 OpenChatCut。

## 验收清单

- [x] Git main 初始化、官方安装包校验、独立数据目录、项目配置和本地 Skill
- [x] MCP 握手、列工程、新建 1920×1080 30fps 测试工程、浏览器绑定、重启后重读工程
- [x] Codex app-server 在隔离配置和显式 MCP 参数下发现图库、动效与导出工具
- [x] 动效 Skill 分页读取。整份读取曾报结果过大
- [ ] 真实口播、图库密钥与检索、非零源入点、透明层回读、原声音轨和导出验收
- [ ] 用户确认无误后进行初始化提交
