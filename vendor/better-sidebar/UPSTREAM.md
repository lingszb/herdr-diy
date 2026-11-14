# 上游来源

- Repository: https://github.com/munza/herdr-mods
- Path: better-sidebar
- Commit: 860626068cb7e32a1db96b2f66baadc271d5667a
- Version: 3.3.0
- Runtime: `mods/better-sidebar/`，保留上游代码及 Apache-2.0 LICENSE / NOTICE。
- Tests: 复制到 `tests/better-sidebar/`；只调整相对路径、VM import 去除规则支持 CRLF，并将临时 Git 仓库放在本项目 `.tmp/verification/`。
- 安装时 Git 查询空间所在机器，本机 gh 查询 GitHub；只读仓库元数据，不提交、checkout 或合并。
