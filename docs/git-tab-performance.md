# Git 标签页刷新对照

Windows、Herdr App 0.1.21、Git for Windows 2.56.1，基线 `8a4199c`。测量使用同一项目工作树，调用两个版本的 mod 读取路径和真实 `git.exe`，用测试环境替代 UI 事件及 GitHub 请求。打开和切页交替跑五组，表中为中位数。

| 操作 | 基线耗时 | 优化后耗时 | Git 子进程 |
|---|---:|---:|---:|
| 冷打开 Config，仓库根未知 | 911.67 ms | 254.11 ms | 7 → 2 |
| 进入 Refs → Branches，仓库根已知 | 213.86 ms | 167.76 ms | 5 → 3 |
| Branches 后首次打开 Tags | 0.01 ms | 175.87 ms | 0 → 2 |
| Config 已加载，静置 60.51 秒 | — | — | 60 → 1 |

Tags 以前随 Branches 预取。按需加载减少了打开 Refs 时的工作，Tags 首次打开要等待自己的数据和操作状态检查。两版的静置测试并行等待真实的 12 次五秒轮询，进程数不含初次加载。

Config、Refs 和 Pull requests 的常规刷新跳过 Graph 读取。Config 本地 `.git/config` 和 `.git/config.worktree` 变化触发读取，其他位置的配置和远程仓库通过每分钟兜底刷新或 Reload 更新。Refs 每次只读可见子页，保留操作状态检查。切回 Graph 立即刷新，并继续复用已有历史缓存。

隔离的实际 Herdr 窗口验证了 Config 冷打开、修改临时仓库 `.git/config` 后约两秒内自动显示新值，以及 Refs 显示当前分支和第二个本地分支。基准未计入窗口绘制、SSH 或 GitHub 网络延迟。

复跑命令为 `node tests/git-tab-performance.cjs 8a4199c`。
