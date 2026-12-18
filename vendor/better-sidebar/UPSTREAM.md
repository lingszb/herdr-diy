# 上游来源

- Repository: https://github.com/munza/herdr-mods
- Path: better-sidebar
- Commit: 35425e69d48523e8d90cfb7611524b0af8827e24
- Version: 3.10.0
- Runtime: `mods/better-sidebar/`，保留上游代码及 Apache-2.0 LICENSE / NOTICE。
- Tests: 复制到 `tests/better-sidebar/`；适配相对路径、CRLF、DIY 标题偏好和 Helpers 设置，并将临时 Git 仓库放在本项目 `.tmp/verification/`。
- 安装时 Git 查询空间所在机器，本机 gh 查询 GitHub；只读仓库元数据，不提交、checkout 或合并。
