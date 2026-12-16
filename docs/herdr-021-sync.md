# Herdr 0.1.21 同步记录

日期：2026-12-16。Windows，Herdr App 0.1.21（内置 changelog 覆盖 0.1.4 至 0.1.21）。

上次以官方 `main` 为基准同步时，本机为 0.1.15；此后官方发布了 0.1.16 至 0.1.21。本文件记录这次的基准核对结果。

## 官方 `main` 的 Look 设置

逐项对照内置 `~/.config/herdr-app/layouts/main.json` 的 `options`：

| 键名 | 显示名称 | 可选值 | 默认值 |
| --- | --- | --- | --- |
| `pane_gaps` | Pane gaps | `off` / `4` / `8` / `12` | `off` |
| `sidebar_button` | Sidebar button | `rail` / `hide` | `rail` |
| `space_marks` | Space marks | `color` / `letter` | `color` |
| `helpers` | Helpers | `show` / `folded` | `show` |

结论：0.1.16 至 0.1.21 没有在官方 `main` 上新增、修改或移除 Look 选项。`Herdr-DIY` 的四个选项与官方逐字段一致，仅 `pane_gaps.set` 中把官方的 `sheet` 容器改名为本布局对应的 `work-body`。脚本 `scripts/sync-herdr-019.ps1` 每次运行都会重新从官方 `main.json` 读取并覆盖，因此不需要手改这些值。

`Herdr-DIY` 未声明 `cloned_from.version`（仍为 `0.1.15`），只是克隆来源记录，不影响设置同步。

## 需要留意的界面对齐项

- 0.1.19 起状态行取消，agent 数量移入 Agents 标题。`Herdr-DIY` 已由 `scripts/sync-herdr-019.ps1` 移除 `status` / `workspace-status` 节点。
- 0.1.19 起布局可声明 pane 圆角、边框与内嵌裸 Files / Changes。`Herdr-DIY` 已使用 `pane.radius`、`pane.gap`、`pane.veil` 及内置 `sheet-pane`、`sheet-side`、`sheet-tabs`。
- 0.1.16 起终端排版成为设置项（`font_weight`、`terminal_line_height`、`terminal_cell_width`、`terminal_scroll_speed`），属应用级设置，沿用 Herdr 原生入口。
- 0.1.18 起 Files 与 Changes 共享一次 git scan 并按开销降速，大仓库 CPU 占用下降。属应用级优化，对 `files-icons-markdown` 与 `better-changes` 为正向影响，尚未单独实测。

## 布局文件

`layouts/Herdr-DIY.json` 此前停留在 0.1.15 的原版节点结构，缺少安装版已有的 `options` 与 0.1.19 的节点改动。现按本机 `~/.config/herdr-app/layouts/Herdr-DIY.json` 逐字节补回，两份文件内容一致。

同步后的节点结构：`root` → `sidebar`（`brand` = `sheet-side`，`sidebar-lists`，`sidebar-footer`）与 `work`（`tabs` = `sheet-tabs`，`work-body`：`sheet-left-margin` / `main` / `panel`）。

注：`scripts/install.ps1` 会在目标布局已存在时拒绝运行，因此它不用于更新已安装实例；增量同步走 `scripts/sync-herdr-019.ps1`。后者只改本机安装目录，不写回工作树，所以本次补回需要手工完成。

## 未验证范围

- 未在实际窗口逐项切换四个 Look 选项复核显示与恢复路径；设置值本身在此前已保留。
- 未实测 0.1.18 的 git scan 共享对 `files-icons-markdown` 与 `better-changes` 的 CPU 影响。
- 未核对 0.1.16 至 0.1.21 中与本项目 mod 无关的其他官方行为。
