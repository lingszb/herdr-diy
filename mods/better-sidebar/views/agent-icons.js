import { div, svg, image } from "gpui-kit";

// App types as CC Switch names them, with the icons copied from CC Switch v4.0.60
// (src/icons/extracted).
const AGENT_ICON = "mods/better-sidebar/icons/agents/";
export const APP_META = {
  claude: { name: "Claude Code", icon: AGENT_ICON + "claude.svg" },
  "claude-desktop": { name: "Claude Desktop", icon: AGENT_ICON + "claude.svg" },
  codex: { name: "Codex", icon: AGENT_ICON + "codex.svg" },
  gemini: { name: "Gemini CLI", icon: AGENT_ICON + "gemini.svg" },
  grokbuild: { name: "Grok Build", icon: AGENT_ICON + "grokbuild.svg" },
  opencode: { name: "OpenCode", icon: AGENT_ICON + "opencode.svg" },
  openclaw: { name: "OpenClaw", icon: AGENT_ICON + "openclaw.svg" },
  hermes: { name: "Hermes", icon: AGENT_ICON + "hermes.png" },
  pi: { name: "Pi", icon: AGENT_ICON + "pi.svg" },
  mcode: { name: "MiniMax Code", icon: AGENT_ICON + "mcode.svg" },
  kimi: { name: "Kimi Code", icon: AGENT_ICON + "kimi.svg" },
  dsh: { name: "DeepSeek Harness", icon: AGENT_ICON + "dsh.svg" },
  qoder: { name: "Qoder CLI", icon: AGENT_ICON + "qoder.svg" },
  agy: { name: "Antigravity", icon: AGENT_ICON + "agy.svg" },
  omp: { name: "Oh My Pi", icon: AGENT_ICON + "omp.svg" },
  copilot: { name: "GitHub Copilot CLI", icon: AGENT_ICON + "copilot.svg" },
  workbuddy: { name: "WorkBuddy", icon: AGENT_ICON + "workbuddy.svg" },
  codebuddy: { name: "CodeBuddy CLI", icon: AGENT_ICON + "codebuddy.svg" },
  zcode: { name: "ZCode", icon: AGENT_ICON + "zcode.png" },
};

export function appName(app) {
  return APP_META[app]?.name ?? (app || "Unknown");
}

// GPUI svg() uses the alpha channel as a mask. Tiles with a solid
// background (WorkBuddy, Oh My Pi) must use the full-color image renderer.
const masks = new Set(["codex", "codebuddy", "grokbuild", "copilot", "kimi", "qoder"]);
const aliases = { "claude-code": "claude", "codex-cli": "codex", antigravity: "agy", "gemini-cli": "gemini", "github-copilot": "copilot", "grok-build": "grokbuild" };

export function agentGlyph(app, size, t) {
  const key = String(app || "").toLowerCase().replace(/\.exe$/, "");
  const id = aliases[key] || key;
  const meta = APP_META[id];
  if (meta?.icon && !masks.has(id)) return image(meta.icon).w(size).h(size).flex_none();
  if (meta?.icon) return svg(meta.icon).size(size).flex_none().text_color(t.muted);
  return div().size(size).flex_none().flex().items_center().justify_center().rounded(4)
    .bg(t.raised).text_size(Math.max(8, Math.round(size * 0.68))).font_semibold().text_color(t.muted)
    .child(key ? key.slice(0, 1).toUpperCase() : "?");
}
