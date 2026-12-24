# 更新记录 / Changelog

## [v1.0.0] - 2026-12-24

### ✨ 新增 / Added
- **首次发布 `st-continuity-guard`（剧情连续性与防幻觉守护）独立酒馆扩展插件**，纯 ES Module 零外部依赖，同时兼容 **Rust-SillyTavern**（Windows `.exe` / Android `.apk`）与 **原版 SillyTavern**。
- **多 Swipe 严格分支锁定引擎（`src/activeBranch.js`）**：
  - 仅提取、缓存并注入每楼当前停留在页面上的选中 Swipe（`swipes[swipe_id]`），无论重生成多少次均彻底杜绝废弃版本串戏。
  - 每条 AI 提炼事实严格绑定 `(sourceFloor, sourceSwipeId, sourceHash)` 来源指纹；切换 Swipe 或编辑/删除楼层时自动隔离过期事实至分支缓存，切回原页时自动恢复。
  - 重新生成尾楼期间（`GENERATION_STARTED` mode=`regenerate`）自动将待替换尾楼排除出本轮注入账本。
- **三层前文事实账本（`src/localExtractor.js`, `src/injector.js`）**：
  - 手动锁定事实（支持绑定特定楼层/Swipe）、本地零费用实时抽取（时空/状态追踪/`<summary>`/近期玩家关键指令保护）与可选 AI 深度提炼账本。
- **强约束防幻觉核心协议与透明注入检查器（`src/defaults.js`, `src/inspector.js`）**：
  - 支持自定义注入位置、深度（默认 `IN_CHAT @D1`）、Token 预算上限与一键查看/复制实际注入内容。
- **一键反幻觉复检与失忆陷阱体检（`src/auditor.js`, `src/diagnostics.js`）**：
  - 支持调用宿主 `generateRaw` 一键审查最新 AI 回复中的无中生有与前后矛盾，并支持一键填入纠偏指令；内置检测预设/全局正则中的删文陷阱（如 `隐藏用户发言`、`10楼外只发送摘要`）。
- **快捷入口**：新增底部扩展快捷菜单按钮与 `/cg-inspect`、`/cg-distill`、`/cg-audit`、`/cg-pin` 斜杠命令，以及配置/账本 JSON 导入导出备份。
