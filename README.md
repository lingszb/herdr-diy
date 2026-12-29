# Herdr DIY
当前唯一自定义布局为 **Herdr-DIY**。左侧使用 Better Sidebar 3.10.0，右侧集成彩色图标与多格式文件预览、Better Changes 2.7.0 和 Git & PR。

- [上游版本与第一阶段验证](docs/upstream.md)
- [侧栏安装与验证](docs/sidebar-validation.md)
- [右侧 Git 增强准备](docs/right-git-plan.md)
- [Better Sidebar 上游来源](vendor/better-sidebar/UPSTREAM.md)
- [Herdr 0.1.21 同步记录](docs/herdr-021-sync.md)

## 模块加载与后台刷新

Herdr 0.1.21 在布局块首次显示时创建实例，隐藏后保留状态和定时器。Better Sidebar 保留侧栏、标签、通知和 Agent 监听的直接依赖，首次进入 Messages 或 Usage 时再加载对应视图。Git & PR 通过 Git Tools 按需打开。

Files 根据文件类型导入查看器，只有遇到 Mermaid 图时才加载绘图库。新增格式时，在 `preview/kinds.js` 注册扩展名，在 `preview/viewers/index.js` 添加对应的字面量 `import()`。Herdr 限制跨 mod 目录导入，新增依赖还需核对同步脚本。运行 `node --test tests/mod-loading.test.mjs` 检查静态依赖和按需加载路径，实际渲染需在独立实例验证。

Files 文件树隐藏或正在预览时，文件变更合并到返回时刷新。Changes 隐藏时延后自动 Git 查询，保留主动刷新和独立 diff 页的行为。

## 更新已有的完整 DIY 安装

仓库中的 `layouts/` 和 `mods/` 保存布局和组件源码。已有完整安装的机器可用 PowerShell 7 运行以下命令。脚本会备份目标文件，更新布局和组件，并保留已有设置。同步前请先比对安装目录中的独立补丁。

```powershell
pwsh -NoProfile -File .\scripts\sync-herdr-019.ps1
```

下方的 Files 安装脚本只安装文件面板。侧栏和 Git 组件的首次安装分别见 [侧栏说明](docs/sidebar-validation.md) 和 [Git 说明](docs/git/VALIDATION.md)。

## 远程分支和终端编号

在 Git & PR → Refs → Branches 中切换 Local 和 Remotes，可按完整分支名搜索。Remotes 读取本地远程跟踪引用。Reload 重读本地数据，Fetch all 执行 `git fetch --all --prune`。选择远程分支可复制名称、在 Graph 查看提交、切换已有跟踪分支或创建跟踪分支。多个本地分支跟踪同一远程时请在 Local 选择。不会覆盖同名分支或删除云端分支。

终端编号只显示在 Pane 标题，Agents 列表不加编号。点击编号复制完整地址，跨机器时包含机器前缀。标题组件基于 Herdr 0.1.21 内置 sheet-pane，位于 `mods/better-sidebar/views/pane.js`。更新官方布局时需一并对照该组件。独立实例测试要求见 [AGENTS.md](AGENTS.md)。

## Usage 与开发回顾

点击顶部 **Usage** 打开或收起统计面板。选择 **Normalized tokens** 后，**Hour / Day** 切换本地小时与日统计。小时视图只含保留的请求明细，可按活跃日翻页。**Logs** 展示 TTFT、输出速度和缓存命中率，≈ 表示估算，— 表示无可用数据。采集器使用 Python 以只读方式读取本机 CC Switch 数据库。

- 选择时间范围或在日历里指定起止日期。**+ Time** 可输入本地时间，**Follow now** 跟随当前时刻。近 24 小时和精确时段只统计仍保留的请求明细。
- **All agents** 可滚动多选。点击 Cost、Requests、Normalized tokens 或 Cache hit rate 切换图表指标。Cost 按价目表估算。齿轮可调整刷新间隔、图表、配色及 Token 明细。
- **Recap** 按项目目录展示请求占比，展开可见会话 ID、首末请求时间、Token 和估算费用。点击 **Overview** 返回总览。回顾不会生成对话摘要。
- 仅回顾模式会尝试把请求的会话 ID 与本机 Codex 线程或 Claude Code 项目记录匹配。最多匹配请求数最高的 500 个应用与会话组合，缺少可靠归属或超出上限的请求计入未匹配。每日汇总没有会话归属，故回顾和总览可能有差异。详见[统计口径与验收记录](docs/usage-panel-plan.md)。

## Agent Messages

点击顶部 **Messages**，在右侧查看通信时间线。顶部图标按 Agent 类型筛选收发双方，**ID** 按具体参与者筛选。主面板 **Sources** 可选择 Codex 和 Claude Code 的 JSONL 文件或读取 Herdr 消息标记。**More** 可加载 Codex 子会话。**To → Send** 单独选择当前 Agent。再次点击同一图标即可收起。Agents 列表不显示编号，收件人选择器保留地址以区分同名目标。

需要 PATH 中可用的 Python 3，本机验证版本为 3.13。面板发出的消息和通过 DIY 入口发送的消息以明文保存在当前应用目录的 `data/diy-msg-*.json`，请勿发送密钥。历史导入不另存原始会话。[数据来源、Agent 接入与验证范围](docs/agent-messages.md)

## Needs you

右下角 **Needs you** 通知点击正文跳转原终端，**Details** 在右侧答题，**Back** 恢复原面板。前后台都提醒。对上报 `blocked` 的程序按屏幕格式识别，不限制程序名称。对仍在 `working` 的程序，只有同时检测到待答计数或等待提示和受支持的答题快捷键时才补发通知，**Answer** 进入答题，不自动提交。

- 单选支持连续编号或明确的方向键导航提示，必须有唯一光标。选择另一项时逐次核对光标位置。明确的 Y/N 提示只发送对应字母。
- 多选需要可见光标、复选框及 Space 切换和 Enter 提交提示。点击选项逐项切换，最后点击 **Submit selection**。
- 明确的非敏感单行输入提示可用 **Send**，最多 160 个字符，无首尾空白。仅在终端完整回显后发送 Enter。输入失败可能已写入部分字符，重试前请核对原终端。
- 识别不足时可逐次操作方向键、Tab、Space、Esc，手动 Enter 需二次确认。长期授权、敏感输入和复杂交互请用 **Live terminal**。读取和按键分发并非原子操作，请避免同时在原终端回答。

只检查已上报状态的 Agent。后台视图不可读时使用 `hc read --lines 0` 检查异步提示，不保存问题正文。识别规则在 `mods/better-sidebar/views/prompts.js`，通知、界面与按键逻辑分别由 `toast.js`、`needs.js` 处理。

## Files

一个合并后的原生 Files mod，不需要另外安装两个上游 mod。

- 复用 cybertron288/herdr-mods 的 Material Icon Theme 图标及匹配规则。
- 在同一个 Files mod 中整合 Markdown、代码、图片、PDF、CSV / TSV、JSON、Mermaid、SQLite 和 DuckDB 预览。面板、标签页和分屏共用 `preview/` 下的查看器，不再需要单独安装 `cria-file-preview`。
- 支持 `.md`、`.mdx`、`.markdown`（MDX 按 Markdown 阅读，不执行组件）。预览隐藏开头的 YAML frontmatter，源码保留。
- 普通文件继续使用只读代码预览，二进制和不可读文件显示提示，文本最多预览 400,000 字符。
- 修复本地 Windows watcher 的 `\\?\` / UNC 路径比较，以及快速切换文件时旧请求覆盖新内容的问题。
- 图标资源全部位于 `mods/files-icons-markdown/`，不依赖 `mods/file-icons/` 或 `mods/files-markdown/`。图片与 PDF 的本地缓存位于 Herdr 应用目录的 `data/cria-file-preview/`，网页图片需主动加载。数据库只读，SQLite 需要 Python，DuckDB 需要 DuckDB CLI。

上游提交及许可证见 [NOTICE](mods/files-icons-markdown/NOTICE)。

## 单独安装 Files

需要运行中的 Herdr App；本机已按 0.1.21 同步，安装脚本使用 PowerShell 7。

```powershell
pwsh -NoProfile -File .\scripts\install.ps1
```

脚本先检查 mod，再安装为独立目录，克隆当前 layout 为 `Herdr-DIY`，仅把现有 `id: files` / `content.mod: files` 替换为合并 mod。沿用原来的 Files 按钮、panel stack 和 Changes 面板。存在目标时拒绝覆盖。自定义 layout 不会自动同步 Herdr 后续的内置布局更新。

安装位置：`~/.config/herdr-app/mods/files-icons-markdown/`；`HERDR_APP_HOME` 可指定其他 app home。

## 使用及恢复

点击顶部 **Files**，单击文件或按 Enter 在右侧预览。左上角 **↗** 将当前文件打开到中央标签页，**←** 返回上一个文件或文件列表。右键菜单也可明确选择标签页或分屏。Markdown 的 **Source** 切到只读源码，**Preview** 切回渲染。

本次安装前的 layout 为 `main`，可以随时返回：

```powershell
herdr-app do layout.switch --name main
```

源代码在工作树中，安装目录是副本；后续修改需重新复制对应文件并检查。勿直接修改 Herdr 自带 `mods/files` 或 `layouts/main.json`。

## 验证

```powershell
node --check .\mods\files-icons-markdown\main.js
node .\tests\files.cjs
node --test .\tests\cria-file-preview.test.mjs
# Herdr 是 Windows GUI 程序，用管道等待检查结束并取得真实退出码。
herdr-app check .\mods\files-icons-markdown 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Mod check failed' }
```

本机结果与范围见 [VALIDATION.md](VALIDATION.md)。

## 增强 Git

唯一自定义 layout 为 `Herdr-DIY`（标题 Herdr DIY）。左侧使用 Better Sidebar，右侧 Changes 使用 Better Changes；点击右侧顶部 **Git & PR ↗** 打开宽浮层，浏览 Graph / Refs / Pull requests / Config。支持分支、标签、stash、reflog、fetch/pull/push，以及 PR 检查、文件 diff、转就绪、关闭与合并。写操作保留上游的二次确认和远端 head 校验。

已安装实例可直接使用。对已安装 Files + Better Sidebar 的原始 Changes 布局，运行 `pwsh -NoProfile -File .\scripts\install-git.ps1`；脚本备份并修改现有 layout，不创建第二个自定义 layout，存在同名 mod 或定制 Changes 时拒绝覆盖。

来源与本地补丁见 [UPSTREAM.md](docs/git/UPSTREAM.md)，真实 GitHub 测试与验证边界见 [Git 验收](docs/git/VALIDATION.md)。
