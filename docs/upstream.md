# 第一阶段上游同步

2026-12-17，Windows，Herdr App 0.1.21。以下提交是本次合并使用的仓库快照，组件目录最后一次提交可能更早。

| 组件 | 上次基准 | 本次基准 | 保留的 DIY 行为 |
|---|---|---|---|
| [Better Sidebar](https://github.com/munza/herdr-mods/tree/35425e69d48523e8d90cfb7611524b0af8827e24/better-sidebar) | 3.3.0 · 86062606 | 3.10.0 · 35425e69 | 默认优先显示终端标题，保留 Helpers 折叠例外和空间标记 |
| [Better Changes](https://github.com/munza/herdr-mods/tree/35425e69d48523e8d90cfb7611524b0af8827e24/better-changes) | 2.5.0 · 86062606 | 2.7.0 · 35425e69 | CRLF 冲突解析、共用图标和 Git 状态缓存 |
| [GitPanel](https://github.com/dhoaibao/herdr-mods/tree/45ba1e106ac043baa3268d735f66696861850441/git-panel) | 49e11826 | 45ba1e10 | 90% 窗口、中文路径、按标签刷新和缓存 |
| [Files Markdown](https://github.com/regally7011/herdr-files-markdown/tree/7633593eb4594beb8b60449a82258b77b9276264) | 2a6067ea | 7633593e | 仅合入目录上下文修复，保留虚拟列表、路径菜单和 Windows 监听 |
| [File Icons](https://github.com/cybertron288/herdr-mods/tree/34e7c3348e954fd0a1147b846898db8c3e37e526/file-icons) | 34e7c334 | 未变 | Files 和 Changes 共用资源 |

侧栏同步了空间排序、当前空间自动滚动、发送框修复和渲染快照复用。Git 元数据改用四次只读查询，分两组并行执行，避免扫描工作树。此前 DIY 使用两次查询，其中包含一次 status。Better Changes 增加监听取消及检查模式保护。GitPanel 合入配置脱敏、删除确认和 PR 写入检查，未引入主题安装器或远程分支新功能。

## 同步与验证

对已有完整 DIY 安装使用 `scripts/sync-herdr-019.ps1`。脚本先备份目标文件，合并 mod.json 中的版本、缺失的 agent_name 和命令面板入口，保留已有设置和窗口尺寸。脚本列出的运行时代码会被工作树版本替换，部署前需比较安装目录的独立补丁。此次只在临时 HERDR_APP_HOME 中执行。

- 从 0c6e32c 建立旧版副本，升级后回读 24 个运行时文件和配置，确认自定义 `agent_name: tab`、`combined: false` 及 GitPanel 尺寸保留。备份包含 26 个既有文件。
- 对照官方 main 的四项 Look 声明，映射 sheet 到 work-body 后完全一致。详见 [官方基准](herdr-021-sync.md)。
- Node.js 24.22.1 运行 `node --test tests/better-*/*.cjs tests/*.cjs`，134 项通过，包含三组性能测试。性能脚本采用各自历史基线，不能据此推断所有场景都比上次 DIY 更快。
- 独立窗口的五个 mod 均通过 herdr-app check。抓帧核对侧栏、Files 图标、Changes 手动刷新和 Git 图。通过测试副本模拟目录变化，确认新目录可显示，已恢复原始代码并关闭测试窗口。
- 独立应用目录仍可看到同一 Core 的终端。未向终端发送输入，未执行实际 PR 写入或删除用户分支。空间排序、发送框、Helpers 和目录回退由测试覆盖，未逐项用鼠标验收。未部署至日常实例。
