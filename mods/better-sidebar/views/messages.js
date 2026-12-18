import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { agents, appHome, checking, exec, hc, layout, pickFiles, run, shared, terminalRows, theme, window, writeTextFile } from "herdr";
import { inspectAgent, sendToAgent } from "../transport.js";
import { findNode } from "./find-node.js";

const kinds = {
  submitted: "Submitted", unconfirmed: "Unconfirmed", received: "Received", final: "Final report",
  send_message: "Send request", followup_task: "Follow-up", spawn_agent: "Assignment",
  hc_marker: "Herdr marker", teammate_marker: "Team marker",
};
const requests = new Set(["send_message", "followup_task", "spawn_agent"]);
const key = m => JSON.stringify([m.source, m.session, m.id]);

// Read the attached view without scrolling it. A marker is a hint, never a trusted address.
export function terminalMarkers(address, read) {
  const total = read(address, 0, 1)?.total;
  if (!total) return [];
  const items = [];
  let line = "", start = null;
  for (let from = Math.max(0, total - 1024); from < total; from += 128) {
    const count = Math.min(128, total - from);
    const page = read(address, from, count);
    if (page?.total !== total || page.rows.length !== count) throw Error("Terminal changed");
    for (const [i, row] of page.rows.entries()) {
      if (start === null) start = from + i;
      line += row.cells.map(c => c.text || " ").join("");
      if (row.wrapped) continue;
      const match = /^<hc from="((?:[^/\s"]+\/)?t[a-z0-9]+)(?: [^"]*)?"(?: reach="[^"]*")?>(.+)<\/hc>$/.exec(line.trim());
      if (match) items.push({ source: "herdr", session: address, id: String(start), time: null,
        kind: "hc_marker", sender: match[1], recipient: address, text: match[2] });
      line = "";
      start = null;
    }
  }
  return items;
}

export function mergeHistory(previous, batch) {
  const files = {};
  for (const [hash, update] of Object.entries(batch.files)) {
    const items = new Map(update.reset ? [] : previous[hash]?.items);
    for (const m of update.items) items.set(key(m), m);
    files[hash] = { cursor: update.cursor, items };
  }
  return files;
}

function button(id, label, fn, t, active = false, disabled = false) {
  const color = disabled ? t.dim : active ? t.accent : t.muted;
  return div().id("msg-" + id).flex_none().rounded(6).px(7).py(5).text_size(12)
    .accessibility_label(label).text_color(color).bg(active ? t.accent + "18" : t.chrome)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); })).child(label);
}

function field(id, state, t) {
  return div().id("msg-" + id).flex_1().min_w(0).h(30).px(8).rounded(6)
    .border_1().border_color(t.border).child(Input.new(state).h_full().text_size(13).text_color(t.foreground));
}

function line(t, text) {
  return div().flex_none().text_color(t.dim).text_size(12).child(text);
}

function clock(ms) {
  if (!ms) return "—";
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-") + " " +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(":");
}

export class Messages {
  init(_props, cx) {
    this.files = {};
    this.journal = [];
    this.markers = new Map();
    this.sources = { codex: [], claude: [], root: "" };
    this.limit = 40;
    this.filter = "All";
    this.generation = 0;
    this.search = InputState.new({ placeholder: "Search text, agent or session" });
    this.thread = InputState.new({ placeholder: "Codex root thread ID" });
    this.draft = InputState.new({ placeholder: "Message" });
    this.search.on("change", (_e, cx) => { this.limit = 40; cx.notify(); });
    this.draft.on("change", (_e, cx) => cx.notify());
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(5000, ctx => {
      const root = layout();
      if (window()?.active && !findNode(root, "panel")?.hidden && findNode(root, "panel-body")?.active === "messages")
        this.refresh(ctx);
    });
  }

  refresh(cx) {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    const generation = this.generation;
    const home = appHome();
    const cursors = Object.fromEntries(Object.entries(this.files).map(([id, file]) => [id, file.cursor]));
    const request = JSON.stringify({ home, ...this.sources, cursors, stamp: this.stamp });
    cx.spawn(async ctx => {
      try {
        const r = await exec("python", ["-I", "-B", "-X", "utf8", home + "/mods/better-sidebar/agent_history.py", "--panel", request], { timeout: 30000 });
        if (generation !== this.generation) return;
        if (r.code !== 0) throw Error("Check Python, session paths and Codex thread ID.");
        const data = JSON.parse(r.stdout);
        this.files = mergeHistory(this.files, data);
        if (data.journal) this.journal = data.journal;
        this.stamp = data.stamp;
        const issues = (data.counts.missing || 0) + (data.counts.malformed || 0);
        this.issue = issues ? issues + " missing or invalid records" : "";
      } catch (e) {
        if (generation === this.generation) this.issue = "History unavailable. Check Python and selected sources.";
      } finally {
        this.busy = false;
        if (this.again) { this.again = false; this.refresh(ctx); }
        ctx.notify();
      }
    });
  }

  readTerminal(a, cx) {
    try {
      const rows = terminalMarkers(a.address, terminalRows);
      this.markers.set(a.address, rows);
      this.info = rows.length + " visible Herdr markers · original times unavailable";
      this.reading = this.showSources = false;
    } catch { this.info = "Terminal changed. Try reading again."; }
    cx.notify();
  }

  loadTree(cx) {
    const typed = this.thread.value().trim();
    const sessions = Object.values(this.files).map(f => f.cursor.session).filter(Boolean);
    const root = typed || (sessions.length === 1 && this.sources.codex.length === 1 ? sessions[0] : "");
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(root)) {
      this.issue = "Enter a Codex thread ID or select one Codex JSONL file first.";
      cx.notify();
      return;
    }
    this.thread.set_value(root);
    this.sources.root = root;
    this.reload(cx);
  }

  chooseFiles(type, cx) {
    cx.spawn(async ctx => {
      try {
        const paths = await pickFiles({ prompt: "Choose " + type + " JSONL sessions", multiple: true });
        if (!paths?.length) return;
        if (paths.some(p => !/\.jsonl$/i.test(p))) throw Error("Choose JSONL files only.");
        this.sources[type] = [...new Set([...this.sources[type], ...paths])];
        this.reload(ctx);
      } catch (e) { this.issue = String(e); ctx.notify(); }
    });
  }

  reload(cx) {
    this.generation++;
    this.files = {};
    this.issue = "";
    this.showSources = false;
    this.reading = false;
    this.limit = 40;
    this.refresh(cx);
    cx.notify();
  }

  select(a, cx) {
    if (this.sending || this.selecting) return;
    this.selecting = true;
    this.target = null;
    this.note = "";
    cx.spawn(async ctx => {
      try {
        const live = await inspectAgent(hc, a.address);
        if (a.app && live.app !== a.app) throw Error("Agent changed");
        if (!["working", "idle"].includes(live.state)) throw Error("Not accepting messages");
        this.target = { live, name: a.title || a.tab_name || live.app, pane: a.pane, space: a.space_name };
        this.picking = false;
      } catch { this.note = "Recipient unavailable. Pick a live agent."; }
      finally { this.selecting = false; ctx.notify(); }
    });
    cx.notify();
  }

  send(cx) {
    const target = this.target;
    const text = this.draft.value();
    if (!target || this.sending || !text.trim()) return;
    if (text.length > 8000) { this.note = "Maximum 8,000 characters."; cx.notify(); return; }
    this.sending = true;
    this.note = "Submitting…";
    cx.spawn(async ctx => {
      try {
        const result = await sendToAgent(hc, target.live, text);
        const time = Date.now(), id = time + "-" + Math.random().toString(36).slice(2);
        const m = { time, id, source: "diy", session: "journal", sender: "You", recipient: target.live.address,
          space: target.space, name: target.name, text, kind: result.status };
        this.note = result.status === "submitted" ? "Submitted to Core · read status unknown" : "Unconfirmed · check pane before retrying";
        if (this.draft.value() === text && result.status === "submitted") this.draft.set_value("");
        this.target = null;
        try {
          await writeTextFile(appHome() + "/data/diy-msg-" + id + ".json", JSON.stringify(m), null);
          this.refresh(ctx);
        } catch { this.note += " · not saved"; }
      } catch {
        this.note = "Not sent. Check the text and reselect the agent.";
        this.target = null;
      } finally { this.sending = false; ctx.notify(); }
    });
    cx.notify();
  }

  timeline() {
    const all = new Map();
    for (const rows of this.markers.values()) for (const m of rows) all.set(key(m), m);
    for (const file of Object.values(this.files)) for (const [id, m] of file.items) all.set(id, m);
    for (const m of this.journal) all.set(key(m), m);
    const q = this.search.value().trim().toLowerCase();
    return [...all.values()].filter(m => {
      const type = requests.has(m.kind) ? "Requests" : "Messages";
      if (this.filter !== "All" && type !== this.filter) return false;
      return !q || [m.sender, m.recipient, m.name, m.space, m.session, m.source, m.text].some(s => typeof s === "string" && s.toLowerCase().includes(q));
    }).sort((a, b) => (b.time || 0) - (a.time || 0));
  }

  card(m, i, t) {
    const body = m.text ?? (m.visibility === "encrypted" ? "Encrypted content" : "Content unavailable");
    const name = [m.sender, m.recipient].join(" → ");
    const open = this.expanded === key(m);
    const color = m.kind === "unconfirmed" ? t.blocked : m.source === "diy" ? t.accent : t.muted;
    return v_flex().id("msg-row-" + i).flex_none().p(10).gap(5).rounded(8).bg(t.chrome)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(color).tooltip(name).child(name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(m.time))))
      .child(line(t, [m.source.toUpperCase(), kinds[m.kind] || m.kind, m.space, m.name].filter(Boolean).join(" · ")))
      .child(div().text_color(m.text ? t.foreground : t.dim).child(open || body.length <= 240 ? body : body.slice(0, 240) + "…"))
      .when(open && m.source !== "diy", el => el.child(line(t, "Session " + m.session)))
      .when(body.length > 240 || m.source !== "diy", el => el.child(button("more-" + i, open ? "Less" : "Details", cx => {
        this.expanded = open ? null : key(m); cx.notify();
      }, t)));
  }

  render() {
    const t = theme();
    const live = agents();
    const target = this.target;
    const matches = this.timeline();
    const row = () => h_flex().flex_none().gap(5).items_center();
    const box = v_flex().size_full().min_h(0).bg(t.background).text_size(13).text_color(t.foreground).p(10).gap(8);
    box.child(row().child(div().flex_1().font_semibold().child("Messages · " + matches.length))
      .child(button("sources", "Sources", cx => {
        this.showSources = !this.showSources; this.picking = this.reading = false; cx.notify();
      }, t, this.showSources))
      .child(button("refresh", "↻", cx => this.refresh(cx), t, false, this.busy).tooltip("Refresh history"))
      .child(button("back", "Back", () => {
        const prev = shared("better-sidebar.messages.previous");
        run("layout.select", { stack: "panel-body", child: prev || "files" });
        if (!prev) run("layout.hide", { id: "panel" });
      }, t)));
    if (this.showSources) {
      box.child(line(t, "Load tree · one Codex file or a thread ID"))
        .child(row().children(["codex", "claude"].map(type =>
          button(type, type + " · " + this.sources[type].length, cx => this.chooseFiles(type, cx), t)))
          .child(button("markers", "Herdr", cx => { this.reading = !this.reading; cx.notify(); }, t, this.reading)))
        .child(row()
          .child(button("reset", "Clear", cx => {
            this.sources = { codex: [], claude: [], root: "" };
            this.markers.clear(); this.info = ""; this.reading = false;
            this.thread.set_value(""); this.reload(cx);
          }, t).tooltip("Remove selected sources from this view"))
          .child(field("root", this.thread, t))
          .child(button("tree", "Load tree", cx => this.loadTree(cx), t)));
    }
    box.child(row().child(field("search", this.search, t)))
      .child(row().children(["All", "Messages", "Requests"].map(f => button(f, f, cx => {
        this.filter = f; this.limit = 40; cx.notify();
      }, t, f === this.filter))));
    if (this.issue || this.info) box.child(line(t, this.issue || this.info));
    const list = v_flex().id("msg-history").flex_1().min_h(0).overflow_y_scrollbar().gap(8);
    if (!matches.length) list.child(line(t, this.busy ? "Loading…" : "No matching records. Use Sources to add history."));
    list.children(matches.slice(0, this.limit).map((m, i) => this.card(m, i, t)));
    if (matches.length > this.limit) list.child(button("older", "Show older", cx => { this.limit += 40; cx.notify(); }, t));
    box.child(list);
    if (this.picking || this.reading) {
      if (this.reading) box.child(line(t, "Read markers from one attached view · last 1,024 rows"));
      const picker = v_flex().id("msg-agents").max_h(160).overflow_y_scrollbar().gap(4);
      for (const a of live) picker.child(button("to-" + a.address,
        [a.address, a.space_name, a.title || a.tab_name, a.status].filter(Boolean).join(" · "),
        cx => this.reading ? this.readTerminal(a, cx) : this.select(a, cx), t, false,
        this.selecting || (!this.reading && a.status === "blocked")));
      if (!live.length) picker.child(line(t, "No live agents"));
      box.child(picker);
    }
    if (this.note) box.child(line(t, this.note));
    const to = row().child(button("to", this.picking ? "Close" : "To ▾", cx => {
      this.picking = !this.picking; this.reading = this.showSources = false; cx.notify();
    }, t, true, this.sending));
    if (target) {
      to.child(div().flex_1().min_w(0).truncate().child(target.live.address + " · " + target.name))
        .child(button("focus", "Pane ↗", () => {
          if (agents().some(a => a.address === target.live.address && a.pane === target.pane))
            run("pane.focus", { pane: target.pane });
        }, t));
    } else to.child(line(t, "Choose a recipient"));
    return box.child(to).child(row().child(field("draft", this.draft, t))
      .child(button("send", "Send", cx => this.send(cx), t, true, !target || this.sending || this.picking || !this.draft.value().trim())))
      .child(line(t, "DIY sends are saved locally · latest 300 shown"));
  }
}
