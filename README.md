# Herdr DIY
当前唯一自定义布局为 **Herdr-DIY**。左侧使用 Better Sidebar 3.10.0，右侧集成彩色图标与 Markdown 预览、Better Changes 2.7.0 和 Git & PR。

- [上游版本与第一阶段验证](docs/upstream.md)
- [侧栏安装与验证](docs/sidebar-validation.md)
- [右侧 Git 增强准备](docs/right-git-plan.md)
- [Better Sidebar 上游来源](vendor/better-sidebar/UPSTREAM.md)
- [Herdr 0.1.21 同步记录](docs/herdr-021-sync.md)

## 更新已有的完整 DIY 安装

仓库中的 `layouts/` 和 `mods/` 保存布局和组件源码。已有完整安装的机器可用 PowerShell 7 运行以下命令。脚本会备份目标文件，更新布局和组件，并保留已有设置。同步前请先比对安装目录中的独立补丁。

```powershell
pwsh -NoProfile -File .\scripts\sync-herdr-019.ps1
```

下方的 Files 安装脚本只安装文件面板。侧栏和 Git 组件的首次安装分别见 [侧栏说明](docs/sidebar-validation.md) 和 [Git 说明](docs/git/VALIDATION.md)。

## 远程分支和终端编号

在 Git & PR → Refs → Branches 中切换 Local 和 Remotes，可按完整分支名搜索。Remotes 读取本地远程跟踪引用。Reload 重读本地数据，Fetch all 执行 `git fetch --all --prune`。选择远程分支可复制名称、在 Graph 查看提交、切换已有跟踪分支或创建跟踪分支。多个本地分支跟踪同一远程时请在 Local 选择。不会覆盖同名分支或删除云端分支。

终端编号只显示在 Pane 标题，Agents 列表不加编号。点击编号复制完整地址，跨机器时包含机器前缀。标题组件基于 Herdr 0.1.21 内置 sheet-pane，位于 `mods/better-sidebar/views/pane.js`。更新官方布局时需一并对照该组件。独立实例测试要求见 [AGENTS.md](AGENTS.md)。

## Agent Messages

点击左侧 **Agents → Messages**，在右侧查看通信时间线。**Sources** 可选择 Codex 和 Claude Code 的 JSONL 文件、加载 Codex 子会话或读取指定 Herdr 终端里的消息标记。**To → Send** 单独选择当前 Agent。**Back** 返回之前的面板。Agents 列表不显示编号，收件人选择器保留地址以区分同名目标。

需要 PATH 中可用的 Python 3，本机验证版本为 3.13。面板发出的消息和通过 DIY 入口发送的消息以明文保存在当前应用目录的 `data/diy-msg-*.json`，请勿发送密钥。历史导入不另存原始会话。[数据来源、Agent 接入与验证范围](docs/agent-messages.md)

## Needs you

Agent 报告 `blocked` 时，侧栏显示问题摘要。短问题可直接选择，Details 在右侧展开终端预览和已识别的选项，Back 恢复之前的面板或隐藏状态。带 ↗ 的选项只定位到原 Pane，长期授权需要在那里确认。

快捷回答适用于能从已连接的终端画面识别的 Codex、Claude Code 单选菜单。识别依赖编号、光标和英文底部提示。未识别、多选、自由输入或无法读取画面时，请使用 Open pane。每次按键前重新检查等待状态、目标、问题和光标，无法确认移动结果时停止。终端读取与按键分发是独立操作，请避免同时在原终端回答同一问题。问题正文不写入共享配置。

## Files

一个合并后的原生 Files mod，不需要另外安装两个上游 mod。

- 复用 cybertron288/herdr-mods 的 Material Icon Theme 图标及匹配规则。
- 复用 regally7011/herdr-files-markdown 的 Files 内 Markdown 预览、Source / Preview 切换和本地监听刷新。
- 支持 `.md`、`.mdx`、`.markdown`（MDX 按 Markdown 阅读，不执行组件）。预览隐藏开头的 YAML frontmatter，源码保留。
- 普通文件继续使用只读代码预览，二进制和不可读文件显示提示，文本最多预览 400,000 字符。
- 修复本地 Windows watcher 的 `\\?\` / UNC 路径比较，以及快速切换文件时旧请求覆盖新内容的问题。
- 图标资源全部位于 `mods/files-icons-markdown/`，不依赖 `mods/file-icons/` 或 `mods/files-markdown/`。不加入图片缓存和外部 Markdown Browser 菜单，不新增第三方运行依赖。

上游提交及许可证见 [NOTICE](mods/files-icons-markdown/NOTICE)。

## 单独安装 Files

需要运行中的 Herdr App；本机已按 0.1.21 同步，安装脚本使用 PowerShell 7。

```powershell
pwsh -NoProfile -File .\scripts\install.ps1
```

脚本先检查 mod，再安装为独立目录，克隆当前 layout 为 `Herdr-DIY`，仅把现有 `id: files` / `content.mod: files` 替换为合并 mod。沿用原来的 Files 按钮、panel stack 和 Changes 面板。存在目标时拒绝覆盖。自定义 layout 不会自动同步 Herdr 后续的内置布局更新。

安装位置：`~/.config/herdr-app/mods/files-icons-markdown/`；`HERDR_APP_HOME` 可指定其他 app home。

## 使用及恢复

点击顶部 **Files**，点击 Markdown 文件后直接在同一面板阅读。**Source** 切到只读源码，**Preview** 切回渲染，左上角 **←** 返回文件列表。

本次安装前的 layout 为 `main`，可以随时返回：

```powershell
herdr-app do layout.switch --name main
```

源代码在工作树中，安装目录是副本；后续修改需重新复制对应文件并检查。勿直接修改 Herdr 自带 `mods/files` 或 `layouts/main.json`。

## 验证

```powershell
node --check .\mods\files-icons-markdown\main.js
node .\tests\files.cjs
# Herdr 是 Windows GUI 程序，用管道等待检查结束并取得真实退出码。
herdr-app check .\mods\files-icons-markdown 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Mod check failed' }
```

本机结果与范围见 [VALIDATION.md](VALIDATION.md)。

## 增强 Git

唯一自定义 layout 为 `Herdr-DIY`（标题 Herdr DIY）。左侧使用 Better Sidebar，右侧 Changes 使用 Better Changes；点击右侧顶部 **Git & PR ↗** 打开宽浮层，浏览 Graph / Refs / Pull requests / Config。支持分支、标签、stash、reflog、fetch/pull/push，以及 PR 检查、文件 diff、转就绪、关闭与合并。写操作保留上游的二次确认和远端 head 校验。

已安装实例可直接使用。对已安装 Files + Better Sidebar 的原始 Changes 布局，运行 `pwsh -NoProfile -File .\scripts\install-git.ps1`；脚本备份并修改现有 layout，不创建第二个自定义 layout，存在同名 mod 或定制 Changes 时拒绝覆盖。

来源与本地补丁见 [UPSTREAM.md](docs/git/UPSTREAM.md)，真实 GitHub 测试与验证边界见 [Git 验收](docs/git/VALIDATION.md)。
