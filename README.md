# AgentEditing

AgentEditing 是一款本地视频编辑器，基于 [OpenChatCut v0.2.18](https://github.com/0xsline/OpenChatCut/tree/v0.2.18) 开发。这个分支主要用于给已经剪好的中文口播和旁白配画面。你可以让 Agent 选取素材、安排镜头，再亲自调整时间线和导出成片。

[下载安装包](https://github.com/jiahao07A/AgentEditing/releases) · [中文使用指南](README_ZH.md) · [口播配片工作流](src/agent/skills/voiceover-broll/SKILL.md) · [上游项目](https://github.com/0xsline/OpenChatCut)

## 在 Windows 上使用

1. 在 [AgentEditing 发布页](https://github.com/jiahao07A/AgentEditing/releases) 选择 Windows x64 的 `AgentEditing-版本号-x64.exe`。如果还没有发布记录，请使用维护者提供的同名安装包。
2. 双击安装包，按提示安装。以后从桌面或开始菜单打开 **AgentEditing**。日常剪片无需安装 Node.js、Git 或运行脚本。
3. 打开或创建工程，导入口播和素材。需要 AI 剪辑时，先在设置中连接可用的模型，再在聊天区选择 **口播配片**。

> 帮我给前 30 秒配画面。保留已有口播、字幕和总时长，只从已导入的素材里挑选，补画面单独放一条轨道并静音。让我先看草案。

导入本机文件时，桌面版默认优先引用原片。**不要移动或删除被引用的文件。** 如果要把工程交给另一台电脑，请一并交付需要的素材。安装包不包含你的工程、素材或模型密钥。

外部 Codex 用户可以在工程顶部点击插头，按[接入说明](skills/openchatcut/references/getting-started.md)验证连接，再选择「在 Codex 中继续」或复制指令。请核对工程和任务后自行发送，默认先审草案。

## 这个分支改了什么

| 工作环节 | 使用方式 |
| --- | --- |
| 素材导入 | 选择文件或多个文件夹，按类型、名称和大小筛选，分批导入。可暂停、继续和重试失败项。 |
| 存储与速度 | 在「设置 → 素材 · 转写 → 素材导入」设置并发和存储方式。默认总并发 4、视频 2，上限分别为 512 和 256。导入时可临时调整。目录读取并发独立设置，默认 32，上限 128。目录中的视频默认按需抽帧。 |
| 口播编辑 | 转写用于定位。主动删词、变速、拆分或恢复时，保留对应的原片区间，并对齐预览、字幕和导出。 |
| 流畅预览 | 限制预览副本并发，副本播放失败时回到原片。符合条件的本地 WAV 会临时缓冲一条。 |
| 转写与转码 | Groq 连接测试和转写共用应用代理。兼容性转码使用 CPU 解码，优先硬件编码，失败时可回退软件编码。 |

## 更新与工程数据

本仓库使用独立版本号，从 `1.0.0` 开始。安装版的更新、网页检查和手动下载均指向 [jiahao07A/AgentEditing](https://github.com/jiahao07A/AgentEditing/releases)。上游发布新版后，由维护者合并代码、回归验证并另行发布。安装版不会自动切换到 OpenChatCut 的发行包。

程序、配置与工程库分开存放。更换电脑或升级前，先退出应用并备份工程库和外部引用素材。安装版、开发版和原版的路径区别见[工程与备份](README_ZH.md#工程与备份)。

## 从源码开发

使用 [.nvmrc](.nvmrc) 指定的 Node.js 24.22.1，在仓库根目录安装依赖并启动桌面开发版。

```powershell
npm ci
npm run desktop:dev
```

`desktop:dev` 会构建当前前端和 Electron 主进程，按 Git 检出目录隔离数据。只开发网页界面时使用 `npm run dev`，支持热更新。开发版首选 5200，安装版首选 5199。同一份检出目录的网页开发版和桌面开发版共享开发资料，切换前请先退出前一个。旧的 `dev:shared` 和 `desktop:dev:shared` 命令也使用该检出的开发资料。

| 命令 | 用途 |
| --- | --- |
| `npm test` | 仓库回归检查，包含本分支的口播、离线素材、预览队列、代理和转码用例 |
| `npm run test:browser` | 使用本机 Google Chrome 检查目录导入、暂停续导、播放回退和音画 |
| `npm run lint` | 静态检查 |
| `npm run desktop:smoke` | 构建源码并在隔离开发资料中检查桌面启动 |
| `npm run desktop:dist:win` | 构建 Windows x64 安装包，输出到 `release/`，不会发布到 GitHub |

导入、预览、口播和转码直接在 [src](src/)、[server](server/) 与 [desktop](desktop/) 中维护。发行版使用同一份源码构建。开发中的变更需要重新构建和安装才能进入已安装的程序。

## 跟进上游版本

保留 `origin` 指向 [AgentEditing](https://github.com/jiahao07A/AgentEditing)，`upstream` 指向 [OpenChatCut](https://github.com/0xsline/OpenChatCut)。先查看上游正式版本的发布说明，再从本分支创建升级分支，合并指定标签。冲突时逐项检查工程格式、口播边界、导入、渲染和更新配置。详细步骤见[维护与验收](README_ZH.md#维护与验收)。

## 许可与致谢

感谢 [OpenChatCut 贡献者](https://github.com/0xsline/OpenChatCut/graphs/contributors)。本分支沿用 [GNU AGPL v3.0 或更高版本](LICENSE)。[上游历史变更](CHANGELOG.md)与本分支发行记录分开维护。第三方依赖、字体、二进制和素材分别遵循各自的许可。
