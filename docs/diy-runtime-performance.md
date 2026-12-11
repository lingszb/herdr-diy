# DIY 运行时优化对照

测试环境为 Windows、Herdr App 0.1.21、Python 3.13.13、PowerShell 7.6.11、Node.js 24.22.1 和 Git for Windows 2.56.1。基线为 `4584e98`，即本机 Files 已优先使用 `pwsh` 的版本。每项交替跑五组，表中是中位数。

| 操作 | 基线 | 优化后 | 耗时降幅 | Git 进程数 |
|---|---:|---:|---:|---:|
| Files 根目录数据就绪 | 713.35 ms | 108.74 ms | 84.8% | — |
| Files 全部展开目录刷新完成 | 4,112.84 ms | 750.44 ms | 81.8% | — |
| Better Sidebar 单个 checkout 元数据 | 417.84 ms | 304.42 ms | 27.1% | 3 → 2 |
| Better Changes 工作区及提交摘要 | 1,423.22 ms | 774.11 ms | 45.6% | 12 → 12 |
| Git & PR Graph 初次读取历史，仓库根已知 | 355.99 ms | 293.92 ms | 17.4% | 7 → 4 |

Files 测试使用实际的 4,939 个文件和 10 个已展开的目录。计时终点分别为根目录首次通知界面和整轮刷新完成。目录枚举通过实际子进程执行，渲染使用模拟视口。Git 测试调用实际 mod 的读取函数和本机 Git，可重复使用的测试仓库有 1,201 个已跟踪文件、200 个未跟踪文件和分支上游。Graph 测试包含首次读取提交历史。界面绘制、鼠标交互、SSH 和 GitHub 请求不在表内。

Files 仅对 Windows 本机优先使用 Python 标准库 `os.scandir`，缺少解释器时依次回退到 `pwsh` 和 Windows PowerShell。远程继续沿用原有分支。Better Sidebar 跳过未跟踪文件扫描，并合并 checkout 根与工作树目录查询。Better Changes 并行读取互不依赖的 Git 数据。Graph 从已有的 status 输出读出分支、HEAD 和上下游计数，对缺失或模糊的信息保留独立查询。各 mod 的界面仍使用 Herdr JavaScript，Git 和 GitHub CLI 继续直接运行。

在分支工作树复跑：

```powershell
node tests/files-performance.cjs 4584e98
node tests/diy-git-performance.cjs 4584e98
```
