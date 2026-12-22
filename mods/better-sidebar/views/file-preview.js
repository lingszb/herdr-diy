// Lightweight read-only file preview overlay for clickable A2A file references.
import { div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { closeOverlay, notify, props, readTextFile, theme } from "herdr";

const MARKDOWN_RE = /\.(md|mdx|markdown)$/i;
const MAX_LINES = 600;
const MAX_BYTES = 256 * 1024;

export class FilePreview {
  init(_props, cx) {
    const p = props() ?? {};
    this.path = p.path || "";
    this.line = Number.isFinite(p.line) && p.line > 0 ? p.line : null;
    this.endLine = Number.isFinite(p.endLine) && p.endLine >= (this.line || 0) ? p.endLine : this.line;
    this.text = null;
    this.error = "";
    this.rawMode = false;
    this.loading = true;
    this.focus = cx.focus_handle();
    this.focus.focus();
    cx.spawn(async (ctx) => {
      try {
        if (!this.path) throw Error("Missing file path");
        const content = await readTextFile(this.path);
        if (content === null) this.error = "File not found: " + this.path;
        else if (content.includes("\0")) this.error = "Binary file preview is not supported.";
        else {
          this.truncated = content.length > MAX_BYTES;
          this.text = this.truncated ? content.slice(0, MAX_BYTES) : content;
        }
      } catch (e) {
        this.error = "Cannot read file: " + String(e?.message ?? e);
      } finally {
        this.loading = false;
        ctx.notify();
      }
    });
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const close = () => closeOverlay(p.overlay);
    const isMd = MARKDOWN_RE.test(this.path);
    const base = this.path.split(/[\\/]/).pop() || this.path;
    const title = this.line ? `${base}:${this.line}` : base;

    const btn = (id, label, onClick, tone = t.muted) =>
      div()
        .id(id)
        .flex_none()
        .px(8)
        .py(4)
        .rounded(6)
        .text_size(12)
        .text_color(tone)
        .bg(t.chrome)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .cursor_pointer()
        .on_click(onClick)
        .child(label);

    const header = h_flex()
      .h(40)
      .px(12)
      .gap(8)
      .flex_none()
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(div().flex_none().font_semibold().text_color(t.foreground).child(title))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).tooltip(this.path).child(this.path))
      .when(isMd && this.text !== null, (el) =>
        el.child(btn("fp-mode", this.rawMode ? "Preview" : "Source", (_e, cx) => {
          this.rawMode = !this.rawMode;
          cx.notify();
        })),
      )
      .child(
        btn("fp-copy", "Copy path", (_e, cx) => {
          cx.write_to_clipboard(this.path);
          notify({ title: "Path copied", level: "success" });
        }),
      )
      .child(btn("fp-close", "Close", close, t.foreground));

    const body = v_flex()
      .id("fp-body")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(12);

    if (this.loading) {
      body.child(div().text_color(t.dim).child("Loading file…"));
    } else if (this.error) {
      body.child(div().text_color(t.blocked).child(this.error));
    } else if (isMd && !this.rawMode) {
      if (this.truncated) {
        body.child(div().pb(6).text_size(11).text_color(t.dim).child("Preview truncated to first 256 KB."));
      }
      body.child(TextView.markdown("fp-md", this.text).scrollable(true).selectable(true).size_full());
    } else {
      const allLines = this.text.split(/\r?\n/);
      const start = this.line ? Math.max(1, this.line - 20) : 1;
      const end = Math.min(allLines.length, start + MAX_LINES - 1);
      if (start > 1) {
        body.child(div().pb(6).text_size(11).text_color(t.dim).child(`… showing lines ${start}–${end} of ${allLines.length}`));
      }
      for (let num = start; num <= end; num++) {
        const hit = this.line && num >= this.line && num <= this.endLine;
        body.child(
          h_flex()
            .id(`fp-ln-${num}`)
            .flex_none()
            .gap(10)
            .px(6)
            .rounded(4)
            .when(hit, (el) => el.bg(t.accent + "22"))
            .child(
              div()
                .w(42)
                .flex_none()
                .text_size(11.5)
                .text_color(hit ? t.accent : t.dim)
                .child(String(num)),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(12)
                .text_color(t.foreground)
                .child(allLines[num - 1] || " "),
            ),
        );
      }
      if (end < allLines.length) {
        body.child(div().pt(6).text_size(11).text_color(t.dim).child(`… ${allLines.length - end} more lines truncated`));
      }
    }

    return v_flex()
      .id("file-preview")
      .track_focus(this.focus)
      .size_full()
      .min_h(0)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .rounded(8)
      .overflow_hidden()
      .text_size(12.5)
      .text_color(t.foreground)
      .on_key_down((e) => {
        if (e.key === "escape") close();
      })
      .child(header)
      .child(body);
  }
}
