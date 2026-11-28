# Antigravity Sidebar · Context Monitor (`v1.7.0`)

实时监控 **Google Antigravity** 会话上下文窗口占用、Prompt Cache 命中率、官方 **Gemini / Claude 与 GPT / Codex 5 小时 / 周剩余额度与刷新倒计时**，支持 **监控栏模块化自由勾选与拖拽排序实时预览**、**24h / 7天 / 30天 / 全部历史用量与模型输出速度统计**、**一键防失忆新会话接力（Session Handoff）**、**Codex MCP 对话查看器**，以及 **GitHub 在线检查更新与一键升级**。

## ✨ 核心功能

- **右侧辅助栏仪表盘（Sidecar UI）**：极窄侧边栏友好（适配至 `240px`），默认单屏零滚动（`~678px`），自动跟随明暗主题与当前会话，零模型 Token 消耗。
- **Codex 栏 GPT 实时额度与无弹窗同步（v1.7.0 新增）**：
  - 在「Codex」标签页顶部新增 **GPT 实时额度细长条**（无论当前会话是否已调用 Codex 均可见），显示账号套餐（如 `PLUS`）、**5 小时 / 周剩余额度与重置倒计时** 及重置券提示；
  - 优先通过 Node.js HTTPS 直连（0 子进程、无控制台弹框，自动跟随代理）并支持原生 `codex.exe` / 本地 `sessions` 快照兜底，同时优化系统代理探测顺序消除 `powershell.exe` 弹窗。
- **官方剩余额度细长条（v1.6.0 新增）**：
  - 异步调用官方 `agy -p /usage`（0 Token 消耗），实时显示 **Gemini** 与 **Claude / GPT** 两个模型池的 **5 小时额度**、**周额度**、**周限锁定状态** 与 **刷新倒计时**；
  - 支持在监控页 / 设置页 **一键安装官方 `agy` CLI**（Windows 默认装至 `D:\agy\bin`），并 **自动跟随 Antigravity 进程 / CLI / Windows 系统代理**。
- **监控栏定制与拖拽预览（v1.6.0 新增）**：
  - 「设置」页按四大类用分割线清晰分组；
  - 可自由开关监控页 6 大模块与 4 个指标细项，自带 **实时缩略预览（支持鼠标上下拖拽或 ↑↓ 调整组件顺序）** 与单屏高度预估。
- **对话框内常驻状态条（Hook `user_markdown`）**：新会话自动放快捷入口，每轮结束自动显示上下文占比、Cache 命中与等效费用，不发给模型、不占上下文。
- **历史统计与输出速度（v1.5）**：
  - 支持 `24h` / `7天` / `30天` / `全部` 汇总本机所有历史会话的 Token 消耗、等效 API 费用与 Cache 省钱额；
  - 通过 `PreInvocation` + `PostInvocation` Hook 毫秒级测算模型输出速度（`tokens/s`），并区分综合吞吐与长输出稳态速度（`≥800 tok`）。
- **一键新会话接力（防失忆三层架构）**：
  1. 自动解包多代连续接力并原样保留用户 `<USER_REQUEST>` 约束；
  2. 提取改动文件、终端命令（含成败状态）、关联 Codex MCP 会话与有效助手回复，按优先级配额裁剪；
  3. 完整未裁剪存档落盘至 `scratch/handoff-archive-*.md`，文末永久保留 `transcript.jsonl` 行号回溯索引。
- **Codex MCP 对话查看器**：自动关联本会话调用的 `codex-bridge` 会话，支持 Markdown/表格渲染、工具调用折叠与一键导出。
- **GitHub 在线更新（v1.5.1 新增）**：在「设置」页一键检查 `eeGinSmoke/antigravity-sidebar` 最新 Release 并自动升级（自动保留个人 `data/` 配置与本机 Node 路径，支持自定义加速镜像）。

## 📦 安装与升级

### 方式一：通过 Release 压缩包安装 / 升级
1. 下载最新 Release 中的 `context-monitor-v*.zip`（或含 `codex-bridge` 的完整包）。
2. 解压覆盖到 `~/.gemini/config/plugins/context-monitor/`（**升级时请保留原有 `data/` 目录**）。
3. 确保 `hooks.json` 中的 `node` 命令在本机可执行（Windows 若未全局配置 `PATH`，可写为你的 `node.exe` 绝对路径）。

### 方式二：Git 克隆安装
```bash
git clone https://github.com/eeGinSmoke/antigravity-sidebar ~/.gemini/config/plugins/context-monitor
```

安装完成后重启或关闭重开右侧 **Context Monitor** 面板即可使用；之后可在「设置」→「版本与 GitHub 更新」里随时一键检查并升级。
