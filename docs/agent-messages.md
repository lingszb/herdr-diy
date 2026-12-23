# Agent Messages

2026-12-18，Windows，Herdr App 0.1.21，hc 0.1.23，Python 3.13。运行环境需要能从 Herdr 调用 `python` 和 `hc`，无需安装第三方 Python 包。既有完整 DIY 安装通过 `scripts/sync-herdr-019.ps1` 更新。

## 使用

1. 点击顶部 **Messages** 打开右侧面板，再次点击同一图标即可收起。
2. 顶部 Agent 图标按类型筛选双方记录，**ID** 列表按具体参与者筛选。两种筛选都作用于 Threads 和 Timeline，点击 **All** 取消。筛选不改变 **To** 收件人。来自终端程序、派发模板和文件来源的图标表示可识别的 Agent 类型，无法确定时显示通用标记。主面板 **Sources → Codex + / Claude +** 选择本机 JSONL 文件，可多选。Codex 通常在 `~/.codex/sessions`，Claude Code 通常在 `~/.claude/projects`。只选择你希望在当前窗口显示的会话。
3. 要连同子线程一起加载，先选择单个 Codex 文件，打开 **More** 点击 **Load tree**，也可直接输入根线程 UUID。读取器使用 `~/.codex/state_5.sqlite` 的父子索引，缺失索引时仍可单选会话文件。**More → Clear** 只移除当前视图的来源，不删除文件或 DIY 记录。
4. **Sources → Herdr** 手动选一个已连接的终端。读取最近 1,024 行，拼接自动折行，提取整行的 hc 消息标记，不滚动终端。没有时间戳的标记在末尾显示。再次读取同一地址会替换快照。
5. **All** 显示全部事件。**Requests** 只看分配、发送请求和追加任务，**Msgs** 查看接收事件、汇报、标记及 DIY 投递记录。可搜正文、参与者、来源、会话 ID 及记录携带的空间名称。每次显示 40 条，继续点 **Show older**。
6. **To** 单独选择活动收件人，**Pane ↗** 定位其面板。输入正文后点击 **Send**。每次提交后需重新选择目标。**Submitted** 表示 Core 接受了输入，**Unconfirmed** 需先检查目标，避免重复发送。点击历史消息不会向其发送内容。

## 让 Herdr 内的 Agent 使用 DIY 入口

仅在明确需要记录并已获允许的协作任务中使用。示例中的 t47 必须换成实际目标地址。以下命令会真实发送消息。

```powershell
$app = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
'请核对测试结果' | python -I -B "$app/mods/better-sidebar/agent_history.py" --send-to t47
```

发送端必须处于带 `HC_TERMINAL_ID` 的 Herdr 终端。脚本使用 UTF-8 标准输入，核对发送端和接收端，限制正文为 8,000 字符。只接受 idle 或 working 状态，禁止强制回答阻塞提示。结果中的 recorded 表示本地写入情况。投递成功但保存失败时也不要重新发送。

面板和命令入口各自将新消息写入当前 Herdr 应用目录的 `data/diy-msg-*.json`，含明文、双方地址或名称、时间和结果。消息正文作为 hc 的进程参数传递，请勿发送敏感信息。面板显示最近 300 条 DIY 文件记录，旧文件不会自动删除。要清除历史，先核对当前应用目录并按需备份，仅移除需清理的对应文件。不同 HERDR_APP_HOME 各自存储，多个实例仍可共享 Core。未安装全局钩子，不截取其他应用的输入。普通 hc send 和 Agent 内部通信不会自动写入 DIY 日志。

## 可用的数据

| 来源 | 可以验证 | 仍有限制 |
|---|---|---|
| Herdr Core | `hc schema` 提供终端状态、读取、发送和事件订阅。部分接收端会话会记录完整的 `<hc from="…">` 标记 | 未发现按消息查询历史的接口。标记可能缺失或由用户粘贴，只作为来源线索 |
| Codex | 用只读 SQLite 查询 `state_5.sqlite` 的 `thread_spawn_edges` 和 `threads.rollout_path`，从指定根会话递归读取子会话 | 本机内部格式可能随版本变化。接收事件与发送调用没有已验证的通用关联键 |
| Claude Code | 显式选择 JSONL 后提取 Agent、Task、SendMessage 和 teammate-message 标记 | 本机没有可验证的团队收件箱样本。只用合成记录验证，尚未覆盖真实团队的所有消息格式 |

两组本机 Codex 样本共 11 个文件。排除子线程继承的父线程记录后，得到 70 个请求、68 个带加密内容的接收事件、12 个可读的最终汇报。请求参数都是长编码串，按不可读处理。三项是不同事件计数，不能相加当作消息总数。没有解密或尝试重建隐藏正文。

## 本地复核

在仓库根目录用 Python 3.13 运行。默认只输出统计。按需添加 `--messages` 会把可读正文写到标准输出，避免重定向到项目日志。文件参数可以重复指定。

```powershell
python -B mods/better-sidebar/agent_history.py --codex-root <根线程ID>
python -B mods/better-sidebar/agent_history.py --codex <rollout文件> --claude <会话文件>
python -B tests/agent_history_test.py
node --test tests/agent-transport.mjs tests/agent-messages.mjs tests/better-sidebar/*.cjs
```

读取器逐行解析完整记录，跳过末尾未写完的行。以来源、会话和事件 ID 去重，缺少 ID 时用文件偏移。对话请求单列为 `requests`，接收记录和汇报列入 `messages`。正文不可读时返回 null。首次读取扫描所选文件。窗口活动且面板可见时约每 5 秒检查追加内容，跟踪字节偏移、文件标识和末尾校验值，发现替换或截短时重读。历史来源和偏移只保留在视图内存中。Herdr exec 单次输出有 8 MiB 限制，超大批次请减少所选文件。

## 寻址与发送

独立测试窗口只用 `hc get` 核对活动 Agent，实际 4 个地址都能匹配上报的应用。未从这些终端的标签或前台参数找到明确会话 ID。禁止用工作目录、标题、时间或最近活跃顺序推断收件人。历史线程只能用于阅读，发消息必须另选活动终端。内部子线程路径不能当成 Herdr 地址。

`mods/better-sidebar/transport.js` 通过注入的 Herdr hc 函数调用 Core。选择时保存地址、创建时间、进程、应用、状态和轮次，发送前重新核对。只允许 idle 或 working，使用 `--if` 条件和独立参数传递正文，禁止强制穿过等待授权的界面。两次调用之间仍可能发生状态变化。提交成功只表示 Core 接受了输入，不能证明目标已读。结果不明时不自动重试。

## 独立实例验收

从日常安装的只读副本同步到新建的临时目录，核对布局、四个 Look 选项及七个运行时文件。原生窗口中检查了入口、消息显示和恢复。通过临时探针预选合成 Codex 与 Claude Code 文件，模拟活动窗口轮询，追加加密事件后从四条更新到五条。恢复正式文件后回读两条 DIY 记录。

通过独立测试入口调用面板的正式发送函数，另用两个临时进程测试 Agent 入口。两次均由 hc 实际投递，专用接收进程读回中文正文。没有向现有用户终端发送输入。未实际点击系统文件选择器，未向正在运行的 Codex 或 Claude Code 发送任务，未做跨机器投递测试。94 项 JavaScript 测试、7 项 Python 测试通过。五个 mod 检查退出码均为零，Better Sidebar 和 Git Tools 仍有异步任务清理告警。
