# Usage 面板分阶段实施计划（Issue #1）

依据：GitHub Issue [#1](https://github.com/lingszb/herdr-diy/issues/1) 及本机 `CC Switch v4.0.60`（`C:\Users\ling\.cc-switch\cc-switch.db`，WAL 模式，`user_version = 31`）只读调研结论。

## 安全与边界红线

- 严格只读 SQLite URI `file:...?mode=ro`（`timeout=3.0`），**严禁使用 `?immutable=1`**（否则漏读 `.db-wal` 中未 checkpoint 的最新数据）。
- 仅允许查询白名单表和列：
  - `proxy_request_logs`：`request_id`, `created_at`, `status_code`, `data_source`, `app_type`, `provider_id`, `provider_type`, `model`, `request_model`, `pricing_model`, `pricing_tier`, `reasoning_effort`, `session_id`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `input_token_semantics`, `input_cost_usd`, `output_cost_usd`, `cache_read_cost_usd`, `cache_creation_cost_usd`, `total_cost_usd`, `cost_multiplier`, `latency_ms`, `first_token_ms`, `duration_ms`, `is_streaming`
  - `usage_daily_rollups`：`date`, `app_type`, `provider_id`, `model`, `request_model`, `pricing_model`, `request_count`, `success_count`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `total_cost_usd`, `avg_latency_ms`, `input_token_semantics`
  - `provider_health`：`provider_id`, `is_healthy`, `consecutive_failures`, `last_success_at`, `last_failure_at`, `updated_at`（跳过 `last_error`）
  - `providers`（最小非敏感列）：`id`, `app_type`, `name`, `is_current`, `limit_daily_usd`, `limit_monthly_usd`（对 `name` 中邮箱做脱敏）
- **严禁读取**：`settings_config`、`meta`、`error_message`、`last_error`、`settings.json` 及任何 `*_auth.json`、`*_accounts.json`、`codex-login-stash.json`。
- 不联网、不写库、不依赖 `sqlite3.exe` CLI。

## 口径归一化（必须遵守）

- `input_token_semantics == 1`（如 `codex_session`、`agy/proxy`）：`input_tokens` **已包含** `cache_read_tokens`。归一化后：
  - `uncached_input = max(0, input_tokens - cache_read_tokens)`
  - `total_input = max(input_tokens, cache_read_tokens)`
- `input_token_semantics == 2`（如 `claude/proxy`、`agy_session`、`workbuddy_session`）：`input_tokens` **不包含** `cache_read_tokens`。归一化后：
  - `uncached_input = input_tokens`
  - `total_input = input_tokens + cache_read_tokens`
- `input_token_semantics == 0`（旧 rollup 记录）：按不含 `cache_read_tokens` 处理并在输出中标注 `mixed_semantics` / `unknown_semantics_rows` 提示。
- 成本为价目表折算值（`total_cost_usd` 为 TEXT，按 float 累加），同步统计 `zero_cost_requests`（如 `codex-auto-review`）。

## 阶段划分

### Phase 1 — 只读数据采集器与测试（已实现）
- 交付：`mods/better-sidebar/usage_stats.py` + `tests/usage_stats_test.py`
- 要点：
  - CLI：`python -I -B -X utf8 mods/better-sidebar/usage_stats.py --window today|24h|7d|14d|30d|all|custom [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--app <type>]... [--recap] [--db <path>] [--fingerprint <prev>]`
  - 缓存指纹包含 `.db` 与 `.db-wal` 的 `(size, mtime_ns)`；匹配时返回 `{ "unchanged": true, "fingerprint": "..." }` 跳过 SQL 聚合。
  - `PRAGMA table_info(...)` 校验必要列与 `user_version`；库缺失、锁超时、损坏或 schema 变更时返回结构化降级 JSON（`status: "unavailable" | "degraded"`），绝不抛出未捕获异常或泄露原始路径以外的敏感信息。
  - 自动拼接 `usage_daily_rollups` 与 `proxy_request_logs`（按日期、应用、供应商、模型及两表共有的 request_model、pricing_model 去重。同日混合来源标为 mixed）。
  - 合成 SQLite 测试覆盖：WAL 未 checkpoint 读取、语义 0/1/2 归一化、无重叠窗口拼接、指纹命中、缺失库/坏库/缺列降级、邮箱脱敏。

### Phase 2 — Herdr-DIY `Usage` 右侧面板视图（已实现）
- 交付：`mods/better-sidebar/views/usage.js`、注册 `main.js`、布局 `layouts/Herdr-DIY.json`、`scripts/sync-herdr-019.ps1`、入口按钮与单测。
- 要点：
  - 时间窗切换（Today / 24h / 7d / 14d / 30d / All / Custom），顶部 KPI（归一化 Token、缓存命中率、折算成本 + 口径标注、请求数/非 200 占比）。
  - 按 `app_type` / Top `model` 分布、按日趋势条、可选 `provider_health`（仅在限额非空时显示预算条）。
  - 仅在 `window()?.active && !panel?.hidden && panel-body.active === "usage"` 时轮询，默认 30 秒，可选 5、10、30、60 秒或手动刷新。

### Phase 3 — 独立测试实例验收与二期规划
- 独立 `HERDR_APP_HOME` 验证交互、切换、降级态、无报错（不碰日常窗口）。
- 已实现按 `session_id` 反查项目路径。尚未实现 pane 关联；实时额度/余额（需外部官方接口，不属 `cc-switch.db` 范围）。

## 2026-12-22 首轮验收记录（历史版本）

- 基准为 Herdr App 0.1.21。独立 Windows 桌面与全新 HERDR_APP_HOME 内使用同步脚本，采集器测试副本指向合成 SQLite。实际窗口验证 Claude Code 和 Codex 连续多选、空供应商渲染、Back 恢复 Files、Changes 和隐藏状态。Messages 交叉切换和数据库异常恢复仅用自动化测试覆盖。
- 连续勾选等待 180 ms 后读取。已有查询时只补读最终选择，忽略旧结果及同条件的重复轮询。无有效统计时重试不复用指纹。供应商和预算按应用与供应商 ID 联合匹配。
- 单个只读事务内流式读取汇总行和 SQL 分组结果，按汇总键匹配。最近日志最多显示 40 条。内存仍会随汇总键数增长。筛选时保留全应用候选，仍会聚合时间窗内其他应用的数据。
- 运行 `python -B tests/usage_read_benchmark.py [旧版脚本路径]`。基准为 100 天、10 万条明细、created_at 索引，无历史汇总，计入 Python 启动，每项取三次中位数。同次对照的旧版 / 新版耗时分别为 Today 101.7 / 94.5 ms，7d 单应用 110.6 / 113.1 ms，All 267.0 / 292.8 ms，指纹命中 82.7 / 83.2 ms。单次查询没有稳定加速。未测真实用户库或峰值内存。
- 143 项 JS、25 项采集器、7 项历史读取测试通过。herdr-app check 通过，仍有 QuickJS reload stranded script tasks 警告。未部署日常实例。

## 2026-12-23 筛选、图表和开发回顾

以下截图来自 Herdr App 0.1.21 独立测试实例。使用合成数据，仅展示右侧面板。

| [统计总览](usage-preview/overview.png) | [日期与时间](usage-preview/date.png) | [项目与会话](usage-preview/recap.png) |
| --- | --- | --- |
| ![总览](usage-preview/overview.png) | ![日期](usage-preview/date.png) | ![回顾](usage-preview/recap.png) |

- Messages 和 Usage 均通过顶部同一图标打开或收起。此前的 Back 交互已移除。
- 日期与 Agent 选择器在内容上层展开。自定义日期按本地自然日统计。分钟范围使用 `YYYY-MM-DDTHH:mm`，固定结束时间包含该分钟，`--end now` 随当前时间更新。24h 和分钟范围只读明细，界面会显示提示。
- 图表支持自动、日历、圆点和柱形，三种配色。日历在短时段显示星期和日期，长时段最多 18 周。圆点与柱状图最多显示最近 30 天。卡片按完整所选范围统计。图表、颜色和 Token 明细的设置仅改变显示。
- Recap 按项目目录汇总会话请求、Token、估算费用和首末请求时间。项目占比的分母为所选范围内全部保留的请求明细。项目匹配率也按请求数计算。未匹配项不强制分配，日汇总不反推会话。活跃天数和峰值使用总览的日期统计。
- 仅在开启 Recap 时按请求数选取最多 500 个应用和会话组合。读取本机 Codex 的 `state_5.sqlite` 中 `threads.id` 和 `cwd`。Claude Code 只检查匹配 UUID 的 JSONL 文件开头最多 64 KiB，从顶层元数据提取目录和会话 ID，不返回对话内容。其他应用和缺失记录会计入未匹配。指纹跟踪 CC Switch 数据库及 WAL，单独变动的项目元数据可能要重新进入回顾才能显示。
- 在 10 万条合成明细、200 个会话标识的基准下，计入 Python 启动时间，三次中位数为普通全量 528.1 ms、回顾全量 666.1 ms、回顾指纹命中 141.2 ms。使用临时 Codex 索引，未测试真实用户数据或大量 Claude 文件。
- 157 项 JS、31 项统计、7 项回顾、7 项历史测试通过。独立实例实测面板收起、日期选择、跟随当前时间、Agent 滚动多选、图表设置和项目会话展开。检查通过，仍有 QuickJS 重载警告。没有同步日常实例。
