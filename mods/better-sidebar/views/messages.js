import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { agents, appHome, checking, exec, hc, layout, openOverlay, pickFiles, run, shared, spaces, terminalRows, terminals, theme, window, writeTextFile } from "herdr";
import { inspectAgent, sendToAgent } from "../transport.js";
import { A2A_REV_KEY, buildThreads, cachedA2ARecords, clearA2ALog, detectReview, extractFileRefs, loadA2ALog, resolveFilePath, scanAndPersistA2A, watchA2A } from "./a2a.js";
import { findNode } from "./find-node.js";

const kinds = {
  submitted: "Submitted", unconfirmed: "Unconfirmed", received: "Received", final: "Final report",
  send_message: "Send request", followup_task: "Follow-up", spawn_agent: "Assignment",
  hc_marker: "Herdr report", hc_send: "hc send", hc_spawn: "hc run", teammate_marker: "Team marker",
};
const requests = new Set(["send_message", "followup_task", "spawn_agent", "hc_spawn"]);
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
  return div().id("msg-" + id).flex_none().rounded(6).px(7).py(4).text_size(11.5)
    .accessibility_label(label).text_color(color).bg(active ? t.accent + "18" : t.chrome)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); })).child(label);
}

function badge(text, color, bg) {
  return div().flex_none().px(5).py(1).rounded(4).text_size(10.5).font_medium()
    .text_color(color).bg(bg ?? color + "1f").child(text);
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

function shortClock(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(":");
}

function partyName(id, label) {
  return label && label !== id ? `${label} (${id})` : id;
}

export class Messages {
  init(_props, cx) {
    this.files = {};
    this.journal = [];
    this.a2a = cachedA2ARecords();
    this.a2aRev = -1;
    this.markers = new Map();
    this._journalRev = 0;
    this._filesRev = 0;
    this._markersRev = 0;
    this._timelineVersion = 0;
    this._timelineCache = null;
    this._threadsCache = null;
    this._metaCache = new WeakMap();
    this.sources = { codex: [], claude: [], root: "" };
    this.limit = 40;
    this.filter = "All";
    this.mode = "Threads";
    this.openThreads = new Set();
    this.collapsedThreads = new Set();
    this.generation = 0;
    this.search = InputState.new({ placeholder: "Search text, agent, file or command" });
    this.thread = InputState.new({ placeholder: "Codex root thread ID" });
    this.draft = InputState.new({ placeholder: "Message" });
    this.search.on("change", (_e, cx) => { this.limit = 40; cx.notify(); });
    this.draft.on("change", (_e, cx) => cx.notify());
    if (checking()) return;
    watchA2A(cx);
    this.syncA2A(cx);
    this.refresh(cx);
    cx.timer.every(5000, ctx => {
      const root = layout();
      if (window()?.active && !findNode(root, "panel")?.hidden && findNode(root, "panel-body")?.active === "messages") {
        this.refresh(ctx);
        this.syncA2A(ctx);
      }
    });
  }

  syncA2A(cx) {
    const revBefore = shared(A2A_REV_KEY) ?? 0;
    if (revBefore !== this.a2aRev) {
      this.a2aRev = revBefore;
      this.a2a = cachedA2ARecords();
    }
    if (cachedA2ARecords().length || revBefore > 0) return;
    cx.spawn(async ctx => {
      const records = await loadA2ALog();
      this.a2a = records;
      const revNow = shared(A2A_REV_KEY) ?? 0;
      if (revNow === revBefore) this.a2aRev = revNow;
      ctx.notify();
    });
  }

  scanNow(cx) {
    if (this.scanning) return;
    this.scanning = true;
    this.info = "Scanning live terminals for A2A…";
    cx.spawn(async ctx => {
      try {
        const res = await scanAndPersistA2A();
        this.a2a = res.records;
        this.a2aRev = shared(A2A_REV_KEY) ?? 0;
        this.info = `A2A synced · ${res.records.length} stored`;
      } catch {
        this.info = "A2A scan failed.";
      } finally {
        this.scanning = false;
        ctx.notify();
      }
    });
    cx.notify();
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
        this._filesRev = (this._filesRev ?? 0) + 1;
        if (data.journal) {
          this.journal = data.journal;
          this._journalRev = (this._journalRev ?? 0) + 1;
        }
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
      this._markersRev = (this._markersRev ?? 0) + 1;
      this.info = rows.length + " visible Herdr markers · original times unavailable";
      this.reading = this.showSources = false;
    } catch { this.info = "Terminal changed. Try reading again."; }
    cx.notify();
  }

  openFile(ref, record) {
    const activeSpace = spaces().find(s => s.active);
    const live = terminals();
    const senderCwd = live.find(t => t.address === record?.sender)?.cwd;
    const recipientCwd = live.find(t => t.address === record?.recipient)?.cwd;
    const baseDirs = [record?.cwd, senderCwd, recipientCwd, activeSpace?.folder].filter(Boolean);
    const isWindows = window()?.platform === "windows";
    const resolved = resolveFilePath(ref.path, baseDirs, isWindows);
    if (!resolved) {
      this.info = "Cannot resolve path: " + ref.path;
      return;
    }
    openOverlay({
      mod: "better-sidebar",
      kind: "window",
      key: "a2a-file-" + ref.path,
      width: 0.68,
      height: 0.78,
      props: { view: "file-preview", path: resolved, line: ref.line, endLine: ref.endLine },
    });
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
    this._filesRev = (this._filesRev ?? 0) + 1;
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

  recordMeta(m) {
    if (!m || typeof m !== "object") return { files: [], review: { isReview: false, verdict: null, comments: [] } };
    if (!this._metaCache) this._metaCache = new WeakMap();
    const cached = this._metaCache.get(m);
    if (cached && cached.text === m.text && cached.isReview === m.isReview && cached.filesRef === m.files) {
      return cached;
    }
    const files = m.files?.length
      ? m.files
      : (typeof extractFileRefs === "function" ? extractFileRefs(m.text) : []);
    const review = m.isReview
      ? { isReview: true, verdict: m.verdict, comments: m.comments ?? [] }
      : (typeof detectReview === "function" ? detectReview(m) : { isReview: false, verdict: null, comments: [] });
    const entry = { files, review, text: m.text, isReview: m.isReview, filesRef: m.files };
    this._metaCache.set(m, entry);
    return entry;
  }

  timeline() {
    const a2a = this.a2a ?? null;
    const a2aRev = this.a2aRev ?? -1;
    const journal = this.journal;
    const journalRev = this._journalRev ?? 0;
    const files = this.files;
    const filesRev = this._filesRev ?? 0;
    const markers = this.markers;
    const markersRev = this._markersRev ?? 0;
    const q = this.search.value().trim().toLowerCase();
    const filter = this.filter;
    const c = this._timelineCache;
    if (
      c &&
      c.a2a === a2a &&
      c.a2aRev === a2aRev &&
      c.journal === journal &&
      c.journalRev === journalRev &&
      c.files === files &&
      c.filesRev === filesRev &&
      c.markers === markers &&
      c.markersRev === markersRev &&
      c.q === q &&
      c.filter === filter
    ) {
      return c.items;
    }
    const all = new Map();
    const diyKeys = new Set();
    for (const m of journal) {
      all.set(key(m), m);
      if (m?.recipient && m?.text) {
        diyKeys.add(`${m.recipient}\x1f${String(m.text).replace(/\s+/g, " ").trim()}`);
      }
    }
    for (const m of a2a ?? []) {
      const rk = m?.command === "agent_history --send-to" && m?.recipient && m?.text
        ? `${m.recipient}\x1f${String(m.text).replace(/\s+/g, " ").trim()}`
        : null;
      if (rk && diyKeys.has(rk)) continue;
      all.set(key(m), m);
    }
    for (const rows of markers.values()) for (const m of rows) all.set(key(m), m);
    for (const file of Object.values(files)) for (const [id, m] of file.items) all.set(id, m);
    const items = [...all.values()].filter(m => {
      const isRev = Boolean(m.isReview);
      if (filter === "Reviews" && !isRev) return false;
      const type = requests.has(m.kind) ? "Requests" : "Messages";
      if ((filter === "Requests" || filter === "Messages") && type !== filter) return false;
      return !q || [m.sender, m.recipient, m.senderLabel, m.recipientLabel, m.command, m.name, m.space, m.session, m.source, m.text]
        .some(s => typeof s === "string" && s.toLowerCase().includes(q));
    }).sort((a, b) => (b.time || 0) - (a.time || 0));
    this._timelineVersion = (this._timelineVersion ?? 0) + 1;
    this._timelineCache = {
      a2a, a2aRev, journal, journalRev, files, filesRev, markers, markersRev, q, filter,
      items,
      version: this._timelineVersion,
    };
    return items;
  }

  fileChips(m, i, t) {
    const files = this.recordMeta(m).files;
    if (!files.length) return null;
    return h_flex().flex_none().flex_wrap().gap(4).pt(2).children(
      files.slice(0, 6).map((f, j) =>
        div().id(`msg-file-${i}-${j}`).flex_none().px(6).py(2).rounded(4)
          .bg(t.accent + "16").text_size(11).text_color(t.accent)
          .cursor_pointer().hover(s => s.bg(t.accent + "2e"))
          .tooltip(f.path + (f.line ? `:${f.line}` : "") + " · Click to preview")
          .on_click((_e, cx) => { cx.stop_propagation(); this.openFile(f, m); })
          .child(`${f.label} ↗`)),
    );
  }

  reviewBlock(m, i, t) {
    const review = this.recordMeta(m).review;
    if (!review.isReview || !review.comments?.length) return null;
    const tone = sev => sev === "critical" ? t.blocked : sev === "warning" ? t.working : t.accent;
    return v_flex().flex_none().p(6).gap(3).rounded(6).bg(t.background)
      .child(line(t, `Review comments (${review.comments.length})`))
      .children(review.comments.slice(0, 5).map((c, j) =>
        h_flex().gap(5).items_start().text_size(11.5)
          .child(badge(c.severity.toUpperCase(), tone(c.severity)))
          .child(div().flex_1().min_w(0).text_color(t.foreground).child(c.text))));
  }

  card(m, i, t) {
    const body = m.text ?? (m.visibility === "encrypted" ? "Encrypted content" : "Content unavailable");
    const from = partyName(m.sender, m.senderLabel);
    const to = partyName(m.recipient, m.recipientLabel);
    const name = `${from} → ${to}`;
    const open = this.expanded === key(m);
    const color = m.kind === "unconfirmed" ? t.blocked : m.kind === "hc_spawn" ? t.working : m.source === "diy" ? t.accent : t.muted;
    const files = this.fileChips(m, i, t);
    const rev = this.reviewBlock(m, i, t);
    return v_flex().id("msg-row-" + i).flex_none().p(10).gap(5).rounded(8).bg(t.chrome)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(color).tooltip(name).child(name))
        .when(Boolean(m.command), el => el.child(badge(m.command, t.accent)))
        .when(Boolean(m.isReview), el => el.child(badge(m.verdict === "lgtm" ? "LGTM" : m.verdict === "changes" ? "CHANGES" : "REVIEW", m.verdict === "lgtm" ? t.done : t.blocked)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(m.time))))
      .child(line(t, [m.source.toUpperCase(), kinds[m.kind] || m.kind, m.space, m.name].filter(Boolean).join(" · ")))
      .child(div().text_color(m.text ? t.foreground : t.dim).child(open || body.length <= 240 ? body : body.slice(0, 240) + "…"))
      .when(Boolean(rev), el => el.child(rev))
      .when(Boolean(files), el => el.child(files))
      .when(open && m.source !== "diy", el => el.child(line(t, m.rawCommand ? `Cmd: ${m.rawCommand}` : `Session ${m.session}`)))
      .when(body.length > 240 || (m.source !== "diy" && m.rawCommand), el => el.child(button("more-" + i, open ? "Less" : "Details", cx => {
        this.expanded = open ? null : key(m); cx.notify();
      }, t)));
  }

  bubble(m, thread, idx, t) {
    const leadParty = thread.parent || thread.parties[0];
    const right = m.sender !== leadParty;
    const from = partyName(m.sender, m.senderLabel);
    const body = m.text ?? (m.visibility === "encrypted" ? "Encrypted content" : "Content unavailable");
    const open = this.expanded === key(m);
    const files = this.fileChips(m, `${thread.id}-${idx}`, t);
    const rev = this.reviewBlock(m, `${thread.id}-${idx}`, t);
    const bubbleBox = v_flex().flex_initial().max_w(290).p(8).gap(4).rounded(8)
      .bg(right ? t.accent + "14" : t.chrome)
      .border_1().border_color(m.isReview ? t.blocked + "55" : t.border)
      .child(h_flex().gap(5).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(right ? t.accent : t.foreground).child(from))
        .when(Boolean(m.command), el => el.child(badge(m.command, m.kind === "hc_spawn" ? t.working : t.muted)))
        .when(Boolean(m.isReview), el => el.child(badge(m.verdict === "lgtm" ? "LGTM" : m.verdict === "changes" ? "CHANGES" : "REVIEW", m.verdict === "lgtm" ? t.done : t.blocked)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(shortClock(m.time))))
      .child(div().text_size(12.2).text_color(m.text ? t.foreground : t.dim).child(open || body.length <= 260 ? body : body.slice(0, 260) + "…"))
      .when(Boolean(rev), el => el.child(rev))
      .when(Boolean(files), el => el.child(files))
      .when(body.length > 260 || Boolean(m.rawCommand), el => el.child(button(`bmore-${thread.id}-${idx}`, open ? "Less" : "Cmd", cx => {
        this.expanded = open ? null : key(m); cx.notify();
      }, t)))
      .when(open && Boolean(m.rawCommand), el => el.child(line(t, m.rawCommand)));
    return h_flex().flex_none().w_full().when(right, el => el.justify_end()).child(bubbleBox);
  }

  threadCard(thread, idx, t) {
    const isOpen = this.openThreads.has(thread.id) || (!this.collapsedThreads.has(thread.id) && idx === 0);
    const title = thread.parent && thread.child ? `${thread.parent} → ${thread.child}` : thread.id;
    const meta = [
      `${thread.records.length} msg${thread.records.length === 1 ? "" : "s"}`,
      thread.spawnCount ? `${thread.spawnCount} spawn` : null,
      thread.reviewCount ? `${thread.reviewCount} review` : null,
      thread.files.length ? `${thread.files.length} file${thread.files.length === 1 ? "" : "s"}` : null,
    ].filter(Boolean).join(" · ");
    const card = v_flex().id(`msg-thread-${idx}`).flex_none().rounded(8).bg(t.background).border_1().border_color(t.border).overflow_hidden()
      .child(h_flex().id(`msg-thread-head-${idx}`).px(9).py(7).gap(6).items_center().bg(t.chrome).cursor_pointer()
        .hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (isOpen) {
            this.openThreads.delete(thread.id);
            this.collapsedThreads.add(thread.id);
          } else {
            this.collapsedThreads.delete(thread.id);
            this.openThreads.add(thread.id);
          }
          cx.notify();
        })
        .child(div().flex_none().text_size(11).text_color(t.dim).child(isOpen ? "▾" : "▸"))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_size(12.2).text_color(t.foreground).tooltip(title).child(title))
        .when(thread.reviewCount > 0, el => el.child(badge("REVIEW", t.blocked)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(shortClock(thread.lastTime))))
      .when(!isOpen, el => el.child(div().px(9).py(4).text_size(11).text_color(t.dim).child(meta)));
    if (isOpen) {
      const body = v_flex().p(8).gap(6)
        .child(div().text_size(11).text_color(t.dim).child(meta))
        .children(thread.records.map((m, j) => this.bubble(m, thread, j, t)));
      if (thread.files.length) {
        body.child(h_flex().flex_wrap().gap(4).pt(4).border_t(1).border_color(t.border)
          .child(div().flex_none().text_size(10.5).text_color(t.dim).pr(2).child("Files:"))
          .children(thread.files.slice(0, 8).map((f, j) =>
            div().id(`tfile-${idx}-${j}`).flex_none().px(5).py(1).rounded(4).bg(t.accent + "14")
              .text_size(10.5).text_color(t.accent).cursor_pointer().hover(s => s.bg(t.accent + "2c"))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                const owner = thread.records.find(r => r.files?.some(rf => rf.path === f.path)) ?? thread.records[0];
                this.openFile(f, owner);
              })
              .child(`${f.label} ↗`))));
      }
      card.child(body);
    }
    if (!thread.tree) return card;
    return h_flex().flex_none().gap(4).items_start()
      .child(div().w(10).flex_none().pt(8).text_size(11).text_color(t.dim).child(thread.tree))
      .child(card.flex_1().min_w(0));
  }

  render() {
    const rev = shared(A2A_REV_KEY) ?? 0;
    if (rev !== this.a2aRev) {
      this.a2aRev = rev;
      this.a2a = cachedA2ARecords();
    }
    const t = theme();
    const live = agents();
    const target = this.target;
    const matches = this.timeline();
    let threads = [];
    if (this.mode === "Threads") {
      const liveTerms = terminals();
      const termSig = liveTerms.map(lt => `${lt.address || ""}:${lt.name || ""}:${lt.parent || ""}`).join("|");
      const timelineVer = this._timelineVersion ?? 0;
      const tc = this._threadsCache;
      if (tc && tc.timelineVer === timelineVer && tc.matches === matches && tc.termSig === termSig && tc.mode === this.mode) {
        threads = tc.threads;
      } else {
        threads = buildThreads(matches, liveTerms);
        this._threadsCache = { timelineVer, matches, termSig, mode: this.mode, threads };
      }
    }
    const row = () => h_flex().flex_none().gap(5).items_center();
    const box = v_flex().size_full().min_h(0).bg(t.background).text_size(13).text_color(t.foreground).p(10).gap(8);
    box.child(row().child(div().flex_1().font_semibold().child(`Messages · ${this.mode === "Threads" ? threads.length + " threads" : matches.length}`))
      .child(button("scan", this.scanning ? "…" : "Scan", cx => this.scanNow(cx), t, false, this.scanning).tooltip("Scan live terminals for hc send/run and <hc> reports"))
      .child(button("sources", "Sources", cx => {
        this.showSources = !this.showSources; this.picking = this.reading = false; cx.notify();
      }, t, this.showSources))
      .child(button("refresh", "↻", cx => { this.refresh(cx); this.syncA2A(cx); }, t, false, this.busy).tooltip("Refresh history"))
      .child(button("back", "Back", () => {
        const prev = shared("better-sidebar.messages.previous");
        run("layout.select", { stack: "panel-body", child: prev || "files" });
        if (!prev) run("layout.hide", { id: "panel" });
      }, t)));
    if (this.showSources) {
      box.child(line(t, "Auto-captures hc send, hc run, <hc> markers & reviews into data/diy-a2a-log.json"))
        .child(row().children(["codex", "claude"].map(type =>
          button(type, type + " · " + this.sources[type].length, cx => this.chooseFiles(type, cx), t)))
          .child(button("markers", "Herdr", cx => { this.reading = !this.reading; cx.notify(); }, t, this.reading))
          .child(button("clear-a2a", "Clear A2A", cx => {
            cx.spawn(async ctx => {
              await clearA2ALog();
              this.a2a = [];
              this.a2aRev = shared(A2A_REV_KEY) ?? 0;
              this.info = "Cleared stored A2A log.";
              ctx.notify();
            });
          }, t).tooltip("Clear persisted A2A log")))
        .child(row()
          .child(button("reset", "Clear", cx => {
            this.sources = { codex: [], claude: [], root: "" };
            this.markers.clear(); this._markersRev = (this._markersRev ?? 0) + 1;
            this.info = ""; this.reading = false;
            this.thread.set_value(""); this.reload(cx);
          }, t).tooltip("Remove selected sources from this view"))
          .child(field("root", this.thread, t))
          .child(button("tree", "Load tree", cx => this.loadTree(cx), t)));
    }
    box.child(row().child(field("search", this.search, t)))
      .child(row()
        .children(["Threads", "Timeline"].map(m => button("mode-" + m, m, cx => {
          this.mode = m; cx.notify();
        }, t, m === this.mode)))
        .child(div().w(1).h(14).bg(t.border))
        .children(["All", "Messages", "Requests", "Reviews"].map(f => button(f, f, cx => {
          this.filter = f; this.limit = 40; cx.notify();
        }, t, f === this.filter))));
    if (this.issue || this.info) box.child(line(t, this.issue || this.info));
    const list = v_flex().id("msg-history").flex_1().min_h(0).overflow_y_scrollbar().gap(8);
    if (!matches.length) list.child(line(t, this.busy ? "Loading…" : "No matching A2A records yet. Auto-scan watches live terminals every 2s."));
    if (this.mode === "Threads") {
      list.children(threads.slice(0, this.limit).map((th, i) => this.threadCard(th, i, t)));
    } else {
      list.children(matches.slice(0, this.limit).map((m, i) => this.card(m, i, t)));
      if (matches.length > this.limit) list.child(button("older", "Show older", cx => { this.limit += 40; cx.notify(); }, t));
    }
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
      .child(line(t, "Auto-captures A2A to data/diy-a2a-log.json · DIY sends saved separately"));
  }
}
