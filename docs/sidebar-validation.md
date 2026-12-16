# Better Sidebar 安装与验证

2026-11-14，Windows，Herdr App 0.1.15，Better Sidebar 3.3.0。（当时的验证版本；0.1.21 的同步与复核见 docs/herdr-021-sync.md）

## 安装结果

- 上游来源及固定提交见 `vendor/better-sidebar/UPSTREAM.md`。
- 安装到 `~/.config/herdr-app/mods/better-sidebar/`，运行文件逐一 SHA-256 对比与本工作树一致。
- 唯一自定义 layout：`Herdr-DIY`，根节点 title 为 `Herdr DIY`。Herdr 的 clone 名称校验只允许字母、数字、`-`、`_`；空格名称文件也未被当前运行版本加载，因此设置页使用 `Herdr-DIY`。
- 左侧原 spaces 改为 better-sidebar；agents 使用 `props.view: agents`；footer 使用 `props.view: footer`，按上游设为 37px。保留原上下分区、侧栏宽度和节点 ID。
- 右侧 `files-icons-markdown`、`changes`、tab bar、快捷键、终端结构保持原配置。
- `main-files-icons-markdown.json` 和 `main-better-sidebar.json` 已从 layouts 目录移除，备份保留在 app home 的 `backups/layouts-before-herdr-diy-*`。Herdr 自带 main、terminals、win98 保留。

## 检查结果

- 36 项上游测试通过。首次测试暴露的是 VM import 去除正则不接受 Windows CRLF；只修正本地测试 harness，不修改运行代码。真实 Git worktree 测试也通过。
- 工作树和安装目录 `herdr-app check` 均返回 `check passed`。
- 实际窗口截图确认 Spaces、Agents 列表、新分组菜单图标和紧凑 footer 正常渲染，Files 的 Material 图标仍显示。
- 临时将本工作树打开为 shell space，真实分支显示在主仓库下；`better-sidebar.space-parents` 也确认共用 Git common-dir。验证后关闭的只有本任务创建的验收 space。
- `herdr-app status`：layout 为 `Herdr-DIY`，errors 为 `[]`。

截图保留在 `.tmp/verification/` 的 `better-sidebar-installed.png`、`better-sidebar-worktree.png`、`herdr-diy-final.png`。工作树截图采集时设置窗口曾打开，未为截图修改用户设置。

## 未验证

本地项目没有 GitHub remote，因此未在这个项目上验证真实 PR badge；PR 状态、fork 匹配、失败/缓存/切换逻辑覆盖于上游模拟测试。未进行完整鼠标点击、拖动、Ctrl-click 外部浏览器端到端测试；远程机器、浅色主题和应用重启未实测。
