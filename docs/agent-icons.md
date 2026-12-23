# Usage 面板 Agent 图标来源与许可证

Agent 图标用于 Usage 和 Messages 的筛选器和列表，来源基准为
CC Switch **v4.0.60** 只读本地源码（`.tmp/verification/cc-4060`，仓库 `farion1231/cc-switch`）。

## 上游许可

- 上游仓库根目录 `LICENSE` 为 **MIT License，Copyright (c) 2025 Jason Young**。
- v4.0.60 没有为单个图标提供独立的许可证或 NOTICE 文件；图标矢量均由上游仓库的
  `src/icons/extracted/` 提供或内联在该目录的 `index.ts` 中。
- 品牌标识与商标归各自权利人所有，MIT 许可不构成商标授权；本项目仅按上游现有用法在
  本地面板中展示这些标识。

## 本次补齐的缺失 SVG

提取方式：直接取上游 `src/icons/extracted/index.ts` 内联模板字符串的原始 SVG 矢量内容，
仅把根节点的 `width="1em"` / `height="1em"` 改为 `24`（与目录内已有图标一致），
路径、渐变、遮罩、`viewBox`、`fill`、`style` 均保持上游原文，未重绘、未描摹、未添加图形。
上游其他许可与出处同上。

| 目标 ID / 文件 | 上游条目与位置 | 上游矢量出处 | 备注 |
| --- | --- | --- | --- |
| `grokbuild.svg` | `icons.grok`（`src/icons/extracted/index.ts:97`） | 内联 SVG，`<title>Grok</title>`，`fill="currentColor"` | `APP_META.grokbuild` 的图标在 `AppGlyph.tsx` 映射到 `grok`；上游 `metadata.ts` 中 `grok.defaultColor = "currentColor"` |
| `opencode.svg` | `icons.opencode`（`src/icons/extracted/index.ts:139`） | 同目录 `opencode-logo-light.svg` 的规范化版本（`<title>OpenCode</title>`） | 保留上游 `clip0_1401_86274` / `mask0_1401_86274` 结构 |
| `pi.svg` | `icons.pi`（`src/icons/extracted/index.ts:117`） | 内联 SVG，`<title>Pi</title>`；上游注释标明为 `https://github.com/earendil-works/pi` README 使用的官方 Pi 标识 | 三色路径 `#F09082`、`#4D9ABF`、`#F1BE58`，`viewBox="0 0 800 800"` |
| `omp.svg` | `icons.omp`（`src/icons/extracted/index.ts:109`） | 内联 SVG，`<title>Oh My Pi</title>` | 上游 `metadata.ts` 标注 `shape: "tile"`、`defaultColor = "#9b4dff"`；保留内联渐变 `omp-g` 与深色底 `#0f0a14` |
| `workbuddy.svg` | `icons.workbuddy`（`src/icons/extracted/index.ts:124`） | 内联 SVG，`<title>WorkBuddy</title>`（`lobe-icons-workbuddy-*` 结构） | 上游 `metadata.ts` 标注 `shape: "tile"`、`defaultColor = "#01C886"`；保留遮罩、滤镜和渐变定义 |
| `codebuddy.svg` | `icons.codebuddy`（`src/icons/extracted/index.ts:83`） | 内联 SVG，`<title>CodeBuddy</title>`，`fill="currentColor"` | 上游 `metadata.ts` 中 `codebuddy.defaultColor = "currentColor"` |

## 原生 PNG 与同步

Hermes 和 ZCode 分别使用上游的 `hermes.png` 和 `zcode.png`，按二进制逐字节核对。六个 SVG 也已与上游内联图形逐项比对。两个面板共用 `views/agent-icons.js`，Claude Desktop 复用 Claude 图标。所有图标由项目同步脚本安装。

## 上游许可原文

```text
MIT License

Copyright (c) 2025 Jason Young

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
