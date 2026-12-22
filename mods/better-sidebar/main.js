// Better Sidebar: spaces, agents, both in one block (lists), a footer and a right
// panel toggle. A layout puts one copy per block, and `view` in its props picks which part.
import { View } from "gpui-kit";
import { props } from "herdr";
import { Spaces } from "./views/spaces.js";
import { Agents } from "./views/agents.js";
import { Lists } from "./views/lists.js";
import { Footer } from "./views/footer.js";
import { PanelToggle } from "./views/panel-toggle.js";
import { Messages } from "./views/messages.js";
import { Needs } from "./views/needs.js";
import { Toast } from "./views/toast.js";
import { Pane } from "./views/pane.js";
import { Tabs } from "./views/tabs.js";
import { FilePreview } from "./views/file-preview.js";
import { Peek } from "./views/peek.js";
import { Usage } from "./views/usage.js";

const PARTS = { messages: Messages, needs: Needs, pane: Pane, peek: Peek, tabs: Tabs, usage: Usage, "file-preview": FilePreview, lists: Lists, agents: Agents, footer: Footer, "panel-toggle": PanelToggle };

export default class BetterSidebar extends View {
  init(given, cx) {
    const p = props() ?? given ?? {};
    const Part = p.overlay && !p.view ? Toast : PARTS[p.view] ?? Spaces;
    this.part = new Part();
    this.part.init(given, cx);
  }

  render(cx) {
    return this.part.render(cx);
  }
}
