# 增强 Git 验收记录

日期：2026-11-14。Windows、PowerShell 7、Herdr App 0.1.15。（当时的验收版本；0.1.21 的同步与复核见 docs/herdr-021-sync.md）

工作树：`D:\code\herdr diy\.worktrees\enhanced-git`，分支 `feat/enhanced-git`。

## 真实 GitHub 链路

专用私有仓库：[herdr-diy-git-e2e-20261114-213720](https://github.com/lingszb/herdr-diy-git-e2e-20261114-213720)。仅含合成代码、中文 Markdown 和测试 workflow，未上传用户项目代码或恢复现场。

测试 [PR #1](https://github.com/lingszb/herdr-diy-git-e2e-20261114-213720/pull/1) 已合并，合并提交 `586673838b57124ede6b62b1d54818985849a260`。通过面板 Pull 后本地 main 的 HEAD 与该提交一致。

| 流程 | 验证方式与结果 |
| --- | --- |
| Changes 暂存/取消暂存、提交 | 原生 mod 实际方法运行后读取真实 Git index、log；提交 `56dc18c` |
| Push | GitPanel 两次确认，远端分支实际更新 |
| 分支 / worktree | 创建 linked worktree；GitPanel 创建 `e2e-local-branch` 并切换、切回；Sidebar 显示 worktree 层次 |
| Draft / Ready | gh 创建草稿，GitPanel 将 PR 转为 ready；远端字段核验 |
| CI 失败与合并保护 | 故意提交 `b8b8ce6` 触发失败；Sidebar 显示失败，GitPanel 拒绝合并并显示 `Checks are failing` |
| Close / Reopen | GitPanel 关闭 PR，远端确认 CLOSED；gh 重开用于继续测试 |
| CI 修复 | `6cac8fe`；[run 43602649642](https://github.com/lingszb/herdr-diy-git-e2e-20261114-213720/actions/runs/43602649642) 和 run 43602644176 均 success |
| Merge | GitPanel 两次确认，重新读取远端 head，使用 match-head-commit；远端确认 MERGED |
| Fetch / Pull | GitPanel 实际调用，main 从初始提交同步至合并提交 |
| 中文 PR diff | 原生窗口显示中文文件名及新增文本；最终实现使用标准 JavaScript 解码，规避 Herdr Buffer 差异 |
| Sidebar 合并状态 | linked worktree 行显示紫色合并图标与 #1，和 GitHub MERGED 一致 |

原生 UI 通过官方 `herdr-app` 命令及隔离 app home 中的临时驱动调用与按钮相同的方法，并以 `herdr-app shot` 检查窗口。未进行鼠标坐标自动点击。测试驱动未安装到正式 mod，也未纳入交付代码。远程机器、他人的 review 审批、评论回复、分支删除和强制推送未验收。

截图及原始结果保留于本工作树 `.tmp/verification/`：`08-git-graph-push.png`、`09-draft-pr.png`、`15-local-branch-selected.png`、`17-failed-merge-refused.png`、`18-closed-pr.png`、`25-main-pulled.png`、`28-unicode-diff-verified.png`、`29-sidebar-changes.png`、`github-final.json`。

## 自动检查

- Better Changes 30 个测试通过，含真实临时 Git 仓库、Windows CRLF conflict 回归。
- Better Sidebar 36 个测试通过，含 PR 状态、worktree 分组与本地 Git 元数据。
- GitPanel 5 个测试通过：中文 octal 路径、空格/删除 diff、CI 状态、分支图和远端 head 变化时拒绝合并。
- Files 既有测试通过：图标、Markdown/source、Unicode 路径、读取竞态、缺失及二进制文件。
- 新增模块 JavaScript 语法及 PowerShell 安装脚本语法解析通过。
- 正式安装目录的三个新 mod 均通过 `herdr-app check`，文件哈希与工作树源码一致；正式 app status 的 errors 为空。唯一自定义 layout 为 Herdr-DIY。

## 隔离启动事故与恢复

隔离启动脚本误用了 PowerShell 保留变量 `$HOME`，导致测试运行目录创建在用户目录，并覆盖用户级 `AGENTS.md`。已停止该测试进程。经用户明确授权，将本次误建的 19 项移动保留于 `.tmp/verification/recovered-misplaced/`，含清单及覆盖后的 AGENTS 副本。用户级 AGENTS 从当前 `.codex/AGENTS.md` 恢复，内容与本会话用户规则一致且哈希核验通过；这不是找回覆盖前原文件。现场副本按用户要求保留，不上传、不提交。
