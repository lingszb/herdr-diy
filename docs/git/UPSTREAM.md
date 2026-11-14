# 增强 Git 的来源与本地改动

## Better Changes 2.5.0

- Source: https://github.com/munza/herdr-mods/tree/main/better-changes
- Commit: `860626068cb7e32a1db96b2f66baadc271d5667a`
- Apache-2.0 LICENSE / NOTICE 保留在 `mods/better-changes/`。
- 本地改动：`mod.json` 使用 `place: none`，避免替换 Changes 时又自动停靠一份；`git/model.js` 在解析冲突块前将 CRLF 归一化；`file-icons.js` 复用现有 `files-icons-markdown` 的图标与生成索引，不复制另一套图标。

## GitPanel

- Source: https://github.com/dhoaibao/herdr-mods/tree/main/git-panel
- Commit: `49e118260878c69c9e768c9bb64bde551e3e079f`
- 本次取用的上游根目录中未找到独立 LICENSE / NOTICE；保留原文件头与来源，不声明其许可证。
- 本地改动：`prs.js` 通过 ---/+++ 文件头定位 diff，并用标准 JavaScript 解析 Git 的 quoted UTF-8 octal 路径，支持中文和空格文件名。原生验收发现 Herdr Buffer 的 UTF-8 行为与 Node 不同，最终实现不依赖 Buffer；无新增 npm 运行依赖。

## 本地入口与布局

- `git-tools` 仅提供右侧 **Git & PR** 原生按钮及 `git-tools.open` 命令，打开 GitPanel 已有的宽窗口。
- 唯一自定义布局保持 `Herdr-DIY`；原 `changes` ID 保留，内部是入口条 + Better Changes。Files 和 Better Sidebar 的引用不变。
- `mods/files-icons-markdown/icons.json` 由已经选定的 Material 图标规则导出，`open` 表指向现有的展开文件夹 SVG；未复制图标目录。
- 两个上游 runtime 与本地入口均为原生 GPUI；没有网页嵌入或新的第三方运行依赖。
