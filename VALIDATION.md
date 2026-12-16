# 本机验证记录

日期：2026-11-14。Windows，Herdr App 0.1.15，PowerShell 7.6.10。（当时的验证版本；0.1.21 的同步与复核见 docs/herdr-021-sync.md）

## 静态与逻辑检查

- `node --check` 通过。
- 工作树及安装目录的 `herdr-app check` 均显示 `check passed`，真实退出码为 0。
- `node tests/files.cjs` 通过：深浅色常见图标资源、Windows 中文/空格/弯引号目录枚举、frontmatter、预览/源码切换、A → B → A 异步读竞态、返回列表与跨空间的旧请求隔离、删除/二进制文件提示、普通代码预览、Windows 扩展盘符/UNC 路径归一化及远程路径大小写保留。

## 实际 Herdr 窗口

通过 Herdr 的 `shot` 捕获真实 GPUI 窗口并查看：

- 原有 Files 按钮和侧栏显示合并 mod；文件和文件夹图标为彩色 Material 图标。
- Markdown 显示中文、不同级别标题、粗斜体、行内代码、嵌套列表、任务列表、引用、表格、代码块和链接，frontmatter 在预览中隐藏。
- Source / Preview 调用对应交互方法切换成功，普通 JavaScript 仍显示只读语法高亮源码。
- 修改打开的本地 Markdown 文件后，无需重开文件便出现新内容；实际发现 watcher 的 `\\?\` 前缀问题并修复后复验。
- `herdr-app status` 的 `errors` 为 `[]`。

验收期间临时加入命令入口，调用与点击相同的 `show`、`toggleSource` 方法驱动真实窗口；完成后移除，安装源码与工作树一致。未使用鼠标点击自动化，不将方法调用验收表述为完整鼠标端到端测试。

截图保留于工作树 `.tmp/verification/`：`installed-files-ready.png`、`markdown-preview.png`、`markdown-source.png`、`code-preview.png`、`markdown-live-refresh-fixed.png`。

## 未验证范围

- 远程机器实际连接、UNC 共享实际读写、浅色主题实际窗口与重启后的恢复；相关路径逻辑和图标样本有静态/逻辑检查。
- Mermaid、数学公式、MDX 组件执行不属于此次范围。
- 未加入独立图片预览；Markdown 内图片和链接沿用 Herdr 原生渲染器行为，未扩展或验证所有资源解析情况。
- 本次没有安装 GitHub PR mod。
