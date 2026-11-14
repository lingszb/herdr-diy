# 右侧 Changes 增强准备

本次只安装 Better Sidebar；右侧仍为 `changes`。唯一自定义 layout 是 `Herdr-DIY`，Files 指向 `files-icons-markdown`。

## 已核对的候选

| 上游 | 能力 | 接入判断 |
| --- | --- | --- |
| [munza/better-changes](https://github.com/munza/herdr-mods/tree/main/better-changes) | Conflicts / Staged / Unstaged / Committed 分组、stage / unstage、commit / amend、历史、树状列表、中心复用 diff tab、inline / split diff | 最直接替换现有 Changes 的候选，与 Better Sidebar 使用同一套原生 UI。它不 push，也没有完整 PR 操作和分支图。 |
| [LaiqianDS/git-panel](https://github.com/LaiqianDS/herdr-mods/tree/main/git-panel) | 暂存、提交、分支创建/切换、提交图和文件 diff | 本地 Git 的替代候选；依赖独立 file-icons，需核对与现有合并 mod 的资源路径。 |
| [dhoaibao/git-panel](https://github.com/dhoaibao/herdr-mods/tree/main/git-panel) | Graph / Refs / Pull requests / Config，分支、标签、stash、reflog、fetch/pull/push、PR 详情和部分写操作 | 功能最广的综合候选；manifest 默认 1200×900 overlay，不能把宽窗口直接缩进目前 368px 的 Changes 栏就当作完成。源码提供 folder / tab 等 props，适合复用为宽 pane 或 tab。 |
| [munza/branch-pr](https://github.com/munza/herdr-mods/tree/main/branch-pr) | PR 检查、讨论、评论/回复/resolve、合并/auto-merge、worktree 和 agent 联动 | 若需要完整 PR review 操作，用它补齐；依赖 Go helper 和已登录 gh。 |

Better Changes 核对自 munza/herdr-mods `860626068cb7e32a1db96b2f66baadc271d5667a`；其他候选当前只做上游文档/入口核对，实施前应固定提交并读取全部运行文件。

## 建议下一步

1. 保留唯一 `Herdr-DIY`，保留 `files`、`changes`、`panel`、`panel-body` 的节点 ID，使原按钮继续选中正确面板。
2. 先确认 Changes 的主流程：文件分组、stage/unstage、commit/amend、diff。默认优先评估 Better Changes；保留原 Changes 的功能，不用历史图窗口替代全部日常操作。
3. 对 Graph / Refs / PR 的宽内容优先复用现成 GitPanel，在 pane/tab 中显示，核对窄栏入口与宽视图之间的选中仓库、分支和机器身份。是否与日常 Changes 合为一组标签，由实际窗口验收决定，不提前新增空壳 UI。
4. 只有综合 GitPanel 的 PR 功能不够时才引入 Branch PR，避免重复轮询及重复操作入口。
5. 共享现有 Material 图标时核对 lookup API、资源路径和许可证，不再复制第二套相同图标资源。

## 实施验收

- 在本项目 `.tmp/verification/` 内创建一次性真实 Git 仓库和本地 bare remote，验证 stage、unstage、commit、分支及 worktree 操作；不使用用户工作仓库测试写操作。
- 验证 Windows 空格、中文、大小写和 `\\?\` watcher 路径，明确 cwd/on 与当前 checkout 的关系。
- 在当前缩放下实际检查 368px 侧栏，以及足够宽的图形/PR/diff 视图；打开 Files 后原 Markdown 功能仍可使用。
- 读取真实 GitHub PR 可只读验证；不能为了验收而合并、关闭 PR 或发送评论。
- 目前未安装上述右侧候选，未把静态核对当作本机通过。
