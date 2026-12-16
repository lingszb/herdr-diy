# Herdr DIY
当前唯一自定义 layout 为 **Herdr-DIY**（标题 Herdr DIY）：左侧为 Better Sidebar 3.3.0，右侧 Files 为彩色图标 + Markdown，Changes 保持原版，等待下一步增强。

- [侧栏安装与验证](docs/sidebar-validation.md)
- [右侧 Git 增强准备](docs/right-git-plan.md)
- [Better Sidebar 上游来源](vendor/better-sidebar/UPSTREAM.md)
- [Herdr 0.1.21 同步记录](docs/herdr-021-sync.md)

首次部署 Files 后，安装左侧：`pwsh -NoProfile -File .\scripts\install-sidebar.ps1`。脚本会在当前 Herdr-DIY 上更新对应侧栏引用并备份旧布局，不再额外创建另一个自定义布局；同名 mod 存在时拒绝覆盖。

以下为 Files mod 的说明。

一个合并后的原生 Files mod，不需要另外安装两个上游 mod。

- 复用 cybertron288/herdr-mods 的 Material Icon Theme 图标及匹配规则。
- 复用 regally7011/herdr-files-markdown 的 Files 内 Markdown 预览、Source / Preview 切换和本地监听刷新。
- 支持 `.md`、`.mdx`、`.markdown`（MDX 按 Markdown 阅读，不执行组件）。预览隐藏开头的 YAML frontmatter，源码保留。
- 普通文件继续使用只读代码预览，二进制和不可读文件显示提示，文本最多预览 400,000 字符。
- 修复本地 Windows watcher 的 `\\?\` / UNC 路径比较，以及快速切换文件时旧请求覆盖新内容的问题。
- 图标资源全部位于 `mods/files-icons-markdown/`，不依赖 `mods/file-icons/` 或 `mods/files-markdown/`。不加入图片缓存和外部 Markdown Browser 菜单，不新增第三方运行依赖。

上游提交及许可证见 [NOTICE](mods/files-icons-markdown/NOTICE)。

## 安装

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
