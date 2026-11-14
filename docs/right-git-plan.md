# 右侧 Git 增强已接入

唯一自定义 layout 仍为 Herdr-DIY（标题 Herdr DIY）。右侧 Changes 使用 munza Better Changes，顶部 Git & PR 入口打开 dhoaibao GitPanel 原生宽浮层；左侧继续使用 Better Sidebar，Files 保留图标及内嵌 Markdown。

分支和 worktree 层次沿用 Better Sidebar，Graph / Refs 提供分支、标签、stash、reflog、fetch/pull/push。PR 详情提供检查、文件 diff、转就绪、关闭及受保护的合并。讨论评论和 review 提交不在此次接入范围。未引入 Branch PR 的 Go helper 或额外图标包。

来源与接入细节见 [UPSTREAM.md](git/UPSTREAM.md)，真实 GitHub 验收见 [VALIDATION.md](git/VALIDATION.md)。用户随后明确授权创建专用测试 GitHub 仓库并执行全链路写操作；所有测试写入均限于合成数据仓库。
