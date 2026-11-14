// Changes stays compact; the upstream Git/PR browser gets room for graph and diff columns.
import { View, div } from "gpui-kit";
import { h_flex, Button } from "gpui-base";
import { theme, run, nextCommand } from "herdr";

export default class GitTools extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) if ((await nextCommand()) === "open") this.open();
    });
  }

  open() {
    run("mod.open", { name: "git-panel" });
  }

  render() {
    const t = theme();
    return h_flex().size_full().px(12).gap(8).items_center().justify_between()
      .bg(t.background).border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
      .child(div().child("Source control"))
      .child(Button.new("git-tools-open").px(8).py(4).rounded(6).cursor_pointer()
        .accessibility_label("Open Git graph, branches and pull requests")
        .tooltip("Graph, branches, stashes and GitHub pull requests")
        .text_color(t.accent).hover(s => s.bg(t.hover))
        .on_click(() => this.open()).child("Git & PR ↗"));
  }
}
