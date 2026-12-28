// Standalone Mermaid diagram viewer (.mmd / .mermaid) with Diagram | Raw toggle.
import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme } from "herdr";
import { MermaidDiagrams } from "../mermaid.js";
import { mermaidColors, mermaidDisplaySize, mermaidSourcePreview } from "../mermaid-svg.js";
import { readText, codeState, codeView } from "./text.js";
import { rawToggle, wrapButton } from "./controls.js";

let views = 0;

export default {
  id: "mermaid",
  async load(file, env, previous) {
    const text = await readText(file, env.on);
    const raw = previous?.raw ?? false;
    return {
      text,
      raw,
      editor: raw ? codeState(text, "text") : null,
      diagrams: new MermaidDiagrams(),
      id: `cria-file-preview-mmd-${++views}`,
    };
  },

  toolbar: (state) => h_flex().gap(6).items_center()
    .when(state.raw, (el) => el.child(wrapButton(state)))
    .child(rawToggle(state, "Diagram", "text")),

  render(state, env, cx) {
    if (state.raw) return codeView(state.editor);
    const t = theme();
    const maxWidth = Math.max(240, env.size.width - 64);
    state.diagrams.beginFrame();
    const drawing = state.diagrams.get(state.text, mermaidColors(t));
    if (cx) state.diagrams.pump(cx);
    return v_flex().id(`${state.id}-scroll`).flex_1().min_h(0).overflow_y_scrollbar()
      .child(v_flex().w_full().p(24).items_center().justify_center().gap(12)
        .when(drawing.status === "ready", (el) => {
          const size = mermaidDisplaySize(drawing, maxWidth);
          return el.child(image(drawing.src).w(size.width).h(size.height));
        })
        .when(drawing.status === "pending", (el) =>
          el.child(div().p(14).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(12.5).text_color(t.dim).child("Rendering Mermaid diagram…")))
        .when(drawing.status === "error", (el) =>
          el.child(v_flex().w_full().max_w(820).p(12).gap(8).rounded(8).bg(t.surface).border_1().border_color(t.border)
            .child(div().text_size(12).text_color(t.ansi1).child(`Mermaid: ${drawing.message}`))
            .child(div().text_size(12).text_color(t.muted).child(mermaidSourcePreview(state.text))))));
  },

  start(state, _env, cx) {
    state.diagrams.get(state.text, mermaidColors(theme()));
    state.diagrams.pump(cx);
  },

  release: (state) => {
    state.diagrams?.close();
    state.editor?.release();
  },
};
