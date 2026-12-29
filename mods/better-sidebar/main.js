// Better Sidebar: spaces, agents, both in one block (lists), a footer and a right
// panel toggle. A layout puts one copy per block, and `view` in its props picks which part.
import { View, div } from "gpui-kit";
import { props } from "herdr";
import { Spaces } from "./views/spaces.js";
import { Agents } from "./views/agents.js";
import { Lists } from "./views/lists.js";
import { Footer } from "./views/footer.js";
import { PanelToggle } from "./views/panel-toggle.js";
import { Needs } from "./views/needs.js";
import { Toast } from "./views/toast.js";
import { Pane } from "./views/pane.js";
import { Tabs } from "./views/tabs.js";
import { FilePreview } from "./views/file-preview.js";
import { Peek } from "./views/peek.js";

const PARTS = { needs: Needs, pane: Pane, peek: Peek, tabs: Tabs, "file-preview": FilePreview, lists: Lists, agents: Agents, footer: Footer, "panel-toggle": PanelToggle };

// Agents and toast depend on Needs and A2A even before a panel opens.
// Only defer independent panels. Herdr retains their instances across switches.
const PANELS = {
  messages: async () => (await import("./views/messages.js")).Messages,
  usage: async () => (await import("./views/usage.js")).Usage,
};

export default class BetterSidebar extends View {
  init(given, cx) {
    const p = props() ?? given ?? {};
    if (Object.hasOwn(PANELS, p.view)) {
      cx.spawn(async ctx => {
        try {
          const Part = await PANELS[p.view]();
          if (this.closed) return;
          const part = new Part();
          part.init(given, ctx);
          this.part = part;
        } catch (e) {
          this.error = String(e?.message ?? e);
        }
        if (!this.closed) ctx.notify();
      });
      return;
    }
    const Part = p.overlay && !p.view ? Toast : PARTS[p.view] ?? Spaces;
    this.part = new Part();
    this.part.init(given, cx);
  }

  render(cx) {
    if (!this.part) return div().p(12).child(this.error ?? "Loading…");
    return this.part.render(cx);
  }

  close(cx) {
    this.closed = true;
    return this.part?.close?.(cx);
  }
}
