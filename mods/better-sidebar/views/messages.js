import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle, Textarea, TextareaState } from "gpui-base";
import { agents, appHome, checking, exec, hc, layout, openOverlay, run, shared, spaces, terminals, theme, window, writeTextFile } from "herdr";
import { inspectAgent, sendToAgent } from "../transport.js";
import { A2A_REV_KEY, buildThreads, cachedA2ARecords, clearA2ALog, detectReview, detectTerminalApp, extractFileRefs, inferAgentApp, loadA2ALog, resolveFilePath, scanAndPersistA2A, watchA2A } from "./a2a.js";
import { findNode } from "./find-node.js";
import * as agentIcons from "./agent-icons.js";

const kinds = {
  submitted: "Submitted", unconfirmed: "Unconfirmed", received: "Received", final: "Final report",
  send_message: "Send request", followup_task: "Follow-up", spawn_agent: "Assignment",
  hc_marker: "Herdr report", hc_send: "hc send", hc_spawn: "hc run", teammate_marker: "Team marker",
};
const requests = new Set(["send_message", "followup_task", "spawn_agent", "hc_spawn"]);
const key = m => JSON.stringify([m.source, m.session, m.id]);

export const PERIODS = [
  { id: "today", label: "Today" },
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "14d", label: "14d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All" },
];
const PERIOD_LABEL = { ...Object.fromEntries(PERIODS.map(p => [p.id, p.label])), custom: "Custom" };
const MAX_CUSTOM_DAYS = 366;

function dayKey(d) {
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function parseCalendarDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
  return d;
}

function parseClockTime(text) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return { hh, mm };
}

export function customRange(startText, endText, now = new Date()) {
  const todayDate = parseCalendarDay(dayKey(now)) || new Date();
  const sRaw = String(startText ?? "").trim();
  const eRaw = String(endText ?? "").trim();
  if (!sRaw) return null;
  const sDate = parseCalendarDay(sRaw.slice(0, 10));
  if (!sDate) return null;
  const sHasTime = sRaw.includes("T");
  const sTime = sHasTime ? parseClockTime(sRaw.slice(11)) : { hh: 0, mm: 0 };
  if (!sTime) return null;
  const startMs = new Date(sDate.getFullYear(), sDate.getMonth(), sDate.getDate(), sTime.hh, sTime.mm, 0, 0).getTime();

  let endMs = null;
  let end = "now";
  if (eRaw && eRaw !== "now") {
    const eDate = parseCalendarDay(eRaw.slice(0, 10));
    if (!eDate) return null;
    const eHasTime = eRaw.includes("T");
    const eTime = eHasTime ? parseClockTime(eRaw.slice(11)) : { hh: 23, mm: 59 };
    if (!eTime) return null;
    endMs = new Date(eDate.getFullYear(), eDate.getMonth(), eDate.getDate(), eTime.hh, eTime.mm, 59, 999).getTime();
    if (startMs > endMs) return null;
    const maxSpan = MAX_CUSTOM_DAYS * 86400000;
    if (endMs - startMs > maxSpan) return null;
    end = eHasTime ? `${dayKey(eDate)}T${eRaw.slice(11)}` : dayKey(eDate);
  } else {
    if (startMs > now.getTime()) return null;
    const maxSpan = MAX_CUSTOM_DAYS * 86400000;
    if (todayDate.getTime() + 86400000 - startMs > maxSpan) return null;
  }
  const start = sHasTime ? `${dayKey(sDate)}T${sRaw.slice(11)}` : dayKey(sDate);
  return { start, end, startMs, endMs };
}

export function timeBoundsFor(period, customStart = "", customEnd = "", nowMs = Date.now()) {
  if (!period || period === "all") return { startMs: null, endMs: null };
  const now = new Date(nowMs);
  if (period === "24h") return { startMs: nowMs - 86400000, endMs: null };
  if (period === "today") {
    return { startMs: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(), endMs: null };
  }
  const days = period === "7d" ? 7 : period === "14d" ? 14 : period === "30d" ? 30 : 0;
  if (days > 0) {
    return { startMs: new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime(), endMs: null };
  }
  if (period === "custom") {
    const r = customRange(customStart, customEnd, now);
    return r ? { startMs: r.startMs, endMs: r.endMs } : { startMs: null, endMs: null };
  }
  return { startMs: null, endMs: null };
}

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

function button(id, label, fn, t, active = false, disabled = false, iconApp = undefined) {
  const color = disabled ? t.dim : active ? t.accent : t.muted;
  const hasIcon = iconApp !== undefined;
  const ic = hasIcon ? agentIcon(iconApp, 12, t) : null;
  return div().id("msg-" + id).flex_none().rounded(6).px(5).py(4).text_size(11)
    .when(hasIcon, el => el.flex().items_center().gap(3))
    .accessibility_label(label).text_color(color).bg(active ? t.accent + "18" : t.chrome)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }))
    .when(Boolean(ic), el => el.child(ic)).child(label);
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

// Agent types with their own icon in the filter row. Icons come from the shared agentGlyph;
// any other known CC Switch app type gets a chip when records mention it.
export const AGENT_TYPES = [
  { app: "claude-code", glyphApp: "claude", key: "claude", label: "Claude", name: "Claude Code" },
  { app: "codex", glyphApp: "codex", key: "codex", label: "Codex", name: "Codex" },
  { app: "agy", glyphApp: "agy", key: "agy", label: "Antigravity", name: "Antigravity" },
  { app: "gemini", glyphApp: "gemini", key: "gemini", label: "Gemini", name: "Gemini CLI" },
  { app: "openclaw", glyphApp: "openclaw", key: "openclaw", label: "OpenClaw", name: "OpenClaw" },
];
export function agentType(raw) {
  const canonical = typeof inferAgentApp === "function" ? inferAgentApp(raw) : null;
  if (canonical) return canonical;
  const s = typeof raw === "string" ? raw.trim().toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/, "") : "";
  if (!s) return null;
  // Accept any other app type the shared glyph table knows, using its own name as key.
  if (Object.prototype.hasOwnProperty.call(agentIcons.APP_META, s)) return s;
  const slug = s.replace(/[\s_]+/g, "-");
  return Object.prototype.hasOwnProperty.call(agentIcons.APP_META, slug) ? slug : null;
}

// Map a record's spawn template / agent metadata / terminal program onto an agent type.
function recordAgent(m) {
  return agentType(m?.template) ?? agentType(m?.app) ?? agentType(m?.program) ?? agentType(m?.source);
}

// Detected from report/program/foreground/argv metadata (shell wrappers like pwsh.exe ignored),
// then fall back to the glyph table for any app detectTerminalApp does not canonicalize.
function terminalApp(term) {
  if (!term) return null;
  const detected = typeof detectTerminalApp === "function" ? detectTerminalApp(term) : null;
  if (detected) return detected;
  const fgArgv0 = Array.isArray(term.foreground?.argv) ? term.foreground.argv[0] : null;
  const argv0 = Array.isArray(term.argv) ? term.argv[0] : null;
  return agentType(term.report?.app) ?? agentType(term.status?.app) ?? agentType(term.app)
    ?? agentType(term.template) ?? agentType(term.program?.key) ?? agentType(term.program?.id)
    ?? agentType(term.program?.name) ?? agentType(term.program?.agent)
    ?? agentType(term.foreground?.app) ?? agentType(term.foreground?.name)
    ?? agentType(fgArgv0) ?? agentType(argv0) ?? agentType(term.name);
}

// App type reported by an agents() entry ({ address, app, program }).
function liveAgentApp(a) {
  if (!a) return null;
  const program = typeof a.program === "string" ? a.program : (a.program?.key ?? a.program?.name ?? a.program?.id);
  return terminalApp(a) ?? agentType(program);
}

function newScrollHandle() {
  try {
    if (typeof ScrollHandle !== "undefined" && ScrollHandle && typeof ScrollHandle.new === "function") {
      return ScrollHandle.new();
    }
  } catch {}
  return null;
}

// The agent glyph from ./agent-icons.js, or a generic glyph when it is unavailable.
export function glyph(app, size, t) {
  const a = typeof app === "string" ? app : null;
  try {
    const el = agentIcons.agentGlyph?.(a, size, t);
    if (el) return el;
  } catch {}
  return div().size(size).flex_none().text_size(Math.max(9, size - 2)).text_color(t?.muted)
    .child(a ? a[0].toUpperCase() : "?");
}

function agentIcon(app, size, t) {
  return h_flex().size(size).flex_none().items_center().justify_center().child(glyph(app, size, t));
}

// Human-readable agent name for target labels; never falls back to a long terminal title.
export function agentDisplayName(a, appHint = null) {
  const key = agentType(appHint) ?? terminalApp(a) ?? agentType(a?.app);
  if (key && typeof agentIcons.appName === "function") {
    const label = agentIcons.appName(key === "claude-code" ? "claude" : key);
    if (label && label !== "Unknown") return label;
  }
  const meta = AGENT_TYPES.find((x) => x.app === key || x.key === key);
  if (meta) return meta.name;
  return a?.program?.name || a?.app || "Agent";
}

// Short working directory name (basename of cwd, falling back to space_name).
export function formatTargetCwd(cwd, spaceName) {
  const raw = typeof cwd === "string" && cwd.trim() ? cwd.trim() : "";
  if (raw) {
    const parts = raw.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return typeof spaceName === "string" ? spaceName.trim() : "";
}

// Compact To-target label: <agent name> · <id> · <cwd> · <status>.
export function formatTargetLabel(a, appHint = null, liveTerms = []) {
  if (!a) return "";
  const term = Array.isArray(liveTerms) ? liveTerms.find((x) => x?.address === a.address) : null;
  const cwd = formatTargetCwd(a.cwd || term?.cwd, a.space_name);
  const name = agentDisplayName(a, appHint);
  const status = typeof a.status === "string" ? a.status : a.status?.state || "";
  return [name, a.address, cwd, status].filter(Boolean).join(" · ");
}

// Draft textarea keyboard shortcut rule: Enter sends, Shift+Enter inserts a newline.
export function draftKeyAction(e) {
  const chord = String(e?.keystroke ?? e?.key ?? "").toLowerCase();
  const key = String(e?.key ?? "").toLowerCase();
  const isEnter = chord === "enter" || chord === "return" || key === "enter" || key === "return";
  if (!isEnter) return "ignore";
  const m = e?.modifiers ?? {};
  if (m.shift || chord.startsWith("shift-")) return "newline";
  if (m.control || m.alt || m.platform || /^(ctrl|alt|cmd)-/.test(chord)) return "ignore";
  return "send";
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
    this.limit = 40;
    this.filter = "All";
    this.agentFilters = [];
    this.partyFilter = null;
    this.period = "all";
    this.customStart = "";
    this.customEnd = "";
    this.dateOpen = false;
    this.agentOpen = false;
    this.partyOpen = false;
    this.editingEnd = false;
    this.timed = false;
    this.follow = false;
    this.rangeError = "";
    this.month = new Date();
    this.partyLimit = 40;
    this._appMap = null;
    this._renderMap = null;
    this.mode = "Threads";
    this.openThreads = new Set();
    this.collapsedThreads = new Set();
    this.generation = 0;
    this.search = InputState.new({ placeholder: "Search text, agent, file or command" });
    this.draft = TextareaState.new({ placeholder: "Message (Enter send · Shift+Enter newline)", rows: 1 });
    this.draft.set_auto_grow?.(1, 6);
    this.draft.set_soft_wrap?.(true);
    this.dateDraftStart = InputState.new({ placeholder: "YYYY-MM-DD" });
    this.dateDraftEnd = InputState.new({ placeholder: "YYYY-MM-DD" });
    this.startTime = InputState.new({ placeholder: "00:00" });
    this.endTime = InputState.new({ placeholder: "23:59" });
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
    const request = JSON.stringify({ home, cursors, stamp: this.stamp });
    cx.spawn(async ctx => {
      try {
        const r = await exec("python", ["-I", "-B", "-X", "utf8", home + "/mods/better-sidebar/agent_history.py", "--panel", request], { timeout: 30000 });
        if (generation !== this.generation) return;
        if (r.code !== 0) throw Error("Check Python and the Herdr app home.");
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
        if (generation === this.generation) this.issue = "History unavailable. Check Python and app data.";
      } finally {
        this.busy = false;
        if (this.again) { this.again = false; this.refresh(ctx); }
        ctx.notify();
      }
    });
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
        const resolvedApp = this._renderMap?.get(a.address) ?? terminalApp(a) ?? agentType(live.app);
        const liveTerms = typeof terminals === "function" ? terminals() : [];
        const term = liveTerms.find(x => x?.address === a.address);
        const cwd = formatTargetCwd(a.cwd || term?.cwd, a.space_name);
        const name = agentDisplayName({ ...a, app: a.app || live.app }, resolvedApp);
        this.target = {
          live,
          app: resolvedApp,
          name,
          cwd,
          status: live.state,
          label: [name, live.address, cwd, live.state].filter(Boolean).join(" · "),
          pane: a.pane,
          space: a.space_name,
        };
        this.picking = false;
      } catch { this.note = "Recipient unavailable. Pick a live agent."; }
      finally { this.selecting = false; ctx.notify(); }
    });
    cx.notify();
  }

  send(cx, opts = {}) {
    const target = this.target;
    const raw = this.draft.value();
    const text = opts.stripTrailingNewline ? raw.replace(/\r?\n$/, "") : raw;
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
        if (result.status === "submitted" && (this.draft.value() === raw || this.draft.value() === text)) this.draft.set_value("");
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

  // Address → agent type, from spawn templates/persisted apps on records, live terminals and agents().
  appByAddress(records, liveTerminals, liveAgents = []) {
    const map = new Map();
    // Spawn records are authoritative: the recipient of hc run carries its template;
    // process oldest → newest so the latest spawn wins.
    for (const r of records.filter(r => r.kind === "hc_spawn" || r.kind === "spawn_agent").sort((a, b) => (a.time || 0) - (b.time || 0))) {
      const app = agentType(r.recipientApp) ?? recordAgent(r);
      if (app && r.recipient && r.recipient !== "You" && r.recipient !== "journal") map.set(r.recipient, app);
    }
    for (const term of liveTerminals || []) {
      const app = terminalApp(term);
      if (app && term?.address && !map.has(term.address)) map.set(term.address, app);
    }
    for (const a of liveAgents || []) {
      const app = liveAgentApp(a);
      if (app && a?.address && !map.has(a.address)) map.set(a.address, app);
    }
    for (const r of records) {
      // A spawn template describes the child only. Never infer the parent from it.
      const imported = r.source === "codex" || r.source === "claude" ? agentType(r.source) : null;
      for (const [id, app] of [[r.sender, agentType(r.senderApp) ?? imported],
        [r.recipient, agentType(r.recipientApp) ?? imported]]) {
        if (app && id && id !== "You" && id !== "journal" && !map.has(id)) map.set(id, app);
      }
    }
    return map;
  }

  refreshAppMap(liveTerms, liveAgents = typeof agents === "function" ? agents() : []) {
    const terms = Array.isArray(liveTerms) ? liveTerms : [];
    const agentList = Array.isArray(liveAgents) ? liveAgents : [];
    const sig = terms.map(term => (term?.address || "") + ":" + terminalApp(term)).join("|")
      + "||" + agentList.map(a => (a?.address || "") + ":" + liveAgentApp(a)).join("|");
    const prev = this._appMap;
    const refs = [this.a2a, this.a2aRev, this.journal, this._journalRev, this.files, this._filesRev,
      this.markers, this._markersRev];
    if (prev?.sig === sig && refs.every((value, i) => prev.refs[i] === value)) return prev.map;
    const records = [...(this.a2a ?? []), ...(this.journal ?? []),
      ...Object.values(this.files ?? {}).flatMap(f => [...f.items.values()]), ...[...this.markers.values()].flat()];
    const map = this.appByAddress(records, terms, agentList);
    const parties = new Set();
    for (const m of records) {
      for (const id of [m.sender, m.recipient]) {
        if (id && id !== "You" && id !== "journal") parties.add(id);
      }
    }
    this._appMap = { sig, refs, map, parties: [...parties].sort() };
    return map;
  }

  // Every agent type a record touches (sender, recipient, owner template).
  recordApps(m, appMap) {
    const apps = new Set();
    const add = a => { if (a) apps.add(a); };
    const owner = recordAgent(m);
    for (const id of [m.sender, m.recipient]) {
      if (id === "You" || id === "journal") { add(owner); continue; }
      add(appMap.get(id) ?? null);
      if (owner && id === m.recipient) add(owner);
    }
    if (!apps.size) add(owner);
    return apps;
  }

  recordMatchesAgent(m, appMap, agentFilters) {
    const list = Array.isArray(agentFilters) ? agentFilters : (agentFilters ? [agentFilters] : []);
    if (!list.length) return true;
    const apps = this.recordApps(m, appMap);
    return list.some(a => apps.has(a));
  }

  // Keep the local user distinct from the receiving agent.
  partyApp(id, record, appMap) {
    if (id === "You" || id === "journal") return null;
    const mapped = appMap.get(id);
    if (mapped) return mapped;
    if (!record) return null;
    if (record.recipient === id) return agentType(record.recipientApp) ?? recordAgent(record) ?? null;
    if (record.sender === id) return agentType(record.senderApp) ?? null;
    return null;
  }

  // A thread's party icon: live/template map first, then the spawn that created it.
  threadPartyApp(id, records, appMap) {
    if (!id) return null;
    if (appMap.has(id)) return appMap.get(id);
    const spawn = records
      .filter(r => (r.kind === "hc_spawn" || r.kind === "spawn_agent") && r.recipient === id)
      .sort((a, b) => (b.time || 0) - (a.time || 0))[0];
    return spawn ? (agentType(spawn.recipientApp) ?? recordAgent(spawn)) : null;
  }

  partyIcon(id, record, appMap, t, size = 16, app = null) {
    if (id === "You") {
      return h_flex().size(size).flex_none().items_center().justify_center()
        .child(svg("mods/better-sidebar/icons/user.svg").size(size).flex_none().text_color(t.accent ?? t.foreground));
    }
    return agentIcon(app ?? this.partyApp(id, record, appMap), size, t);
  }

  // From → To line with each party's agent glyph before its ID.
  partyLine(m, t) {
    const map = this._renderMap ?? this.refreshAppMap(terminals());
    const from = partyName(m.sender, m.senderLabel);
    const to = partyName(m.recipient, m.recipientLabel);
    const color = m.source === "diy" ? t.accent : t.muted;
    const fromIcon = this.partyIcon(m.sender, m, map, t);
    const toIcon = this.partyIcon(m.recipient, m, map, t);
    return h_flex().flex_1().min_w(0).gap(4).items_center().tooltip(`${from} → ${to}`)
      .child(fromIcon)
      .child(div().min_w(0).truncate().font_medium().text_color(color).child(from))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("→"))
      .child(toIcon)
      .child(div().min_w(0).truncate().font_medium().text_color(color).child(to));
  }

  // All known agent options for the multi-select dropdown: common defaults first, then any present in records/maps.
  agentOptions() {
    const chips = [...AGENT_TYPES];
    const known = new Set(chips.map(c => c.app));
    const meta = agentIcons.APP_META ?? {};
    const apps = new Set([...(this._appMap?.map?.values() ?? []), ...(this.agentFilters ?? [])]);
    for (const app of apps) {
      if (!app || known.has(app)) continue;
      const name = meta[app]?.name ?? app;
      chips.push({ app, glyphApp: app, key: app, label: name.split(" ")[0], name });
    }
    return chips;
  }

  agentChips() {
    return this.agentOptions();
  }

  rangeLabel() {
    if (this.period === "custom") return this.customStart.replace("T", " ") + " → " + this.customEnd.replace("T", " ");
    return PERIOD_LABEL[this.period] || this.period;
  }

  setPeriod(period, cx, custom = null) {
    if (period === "custom") {
      const r = customRange(custom?.start, custom?.end);
      if (!r) return false;
      this.period = "custom";
      this.customStart = r.start;
      this.customEnd = r.end;
    } else {
      this.period = period;
      this.customStart = "";
      this.customEnd = "";
    }
    this.dateOpen = false;
    this.rangeError = "";
    this.limit = 40;
    cx?.notify?.();
    return true;
  }

  setAgents(nextApps, cx, close = false) {
    this.agentFilters = [...new Set((nextApps ?? []).filter(Boolean))];
    if (this.agentFilters.length) this.partyFilter = null;
    if (close) this.agentOpen = false;
    this.limit = 40;
    cx?.notify?.();
  }

  toggleAgent(app, cx) {
    const cur = this.agentFilters ?? [];
    const next = cur.includes(app) ? cur.filter(a => a !== app) : [...cur, app];
    this.setAgents(next, cx, false);
  }

  editRange() {
    const now = new Date();
    const start = this.customStart || dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
    const end = this.customEnd || dayKey(now);
    this.dateDraftStart.set_value(start.slice(0, 10));
    this.dateDraftEnd.set_value(end === "now" ? dayKey(now) : end.slice(0, 10));
    this.startTime.set_value(start.slice(11) || "00:00");
    this.endTime.set_value(end.slice(11) || now.toTimeString().slice(0, 5));
    this.timed = start.includes("T");
    this.follow = end === "now";
    this.editingEnd = false;
    this.month = parseDay(start.slice(0, 10)) || new Date();
    this.rangeError = "";
  }

  dateInput(id, state, t) {
    return div().id(id).flex_1().min_w(0).h(28).px(6).rounded(5).border_1().border_color(t.border)
      .bg(t.background)
      .child(Input.new(state).h_full().text_size(12).text_color(t.foreground));
  }

  calendar(t) {
    const today = dayKey(new Date());
    const y = this.month.getFullYear(), m = this.month.getMonth();
    const move = (delta, cx) => { this.month = new Date(y, m + delta, 1); cx.notify(); };
    const first = new Date(y, m, 1).getDay();
    const a = this.dateDraftStart.value(), b = this.follow ? today : this.dateDraftEnd.value();
    const grid = v_flex().gap(2).flex_none().id("msg-calendar");
    grid.child(h_flex().flex_none().items_center()
      .child(button("month-prev", "‹", cx => move(-1, cx), t))
      .child(div().flex_1().text_center().text_size(12).child(dayKey(this.month).slice(0, 7)))
      .child(button("month-next", "›", cx => move(1, cx), t, false, dayKey(new Date(y, m + 1, 1)) > today)));
    grid.child(h_flex().flex_none().children(["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map(
      day => div().flex_1().text_center().text_size(10).text_color(t.muted).child(day))));
    for (let week = 0; week < 6; week++) {
      const r = h_flex().flex_none().gap(2);
      for (let i = 0; i < 7; i++) {
        const d = new Date(y, m, week * 7 + i - first + 1);
        const k = dayKey(d), edge = k === a || k === b;
        r.child(div().id("msg-day-" + k).flex_1().h(21).rounded(4).text_center().text_size(11)
          .bg(edge ? t.accent + "24" : k > a && k < b ? t.accent + "0e" : (t.popover || t.chrome))
          .text_color(k > today || d.getMonth() !== m ? t.dim : edge ? t.accent : t.foreground)
          .accessibility_label(k)
          .when(k <= today, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => {
            cx.stop_propagation();
            if (this.editingEnd) {
              this.follow = false;
              this.dateDraftEnd.set_value(k);
            } else {
              this.dateDraftStart.set_value(k);
              if (k > b) this.dateDraftEnd.set_value(k);
            }
            this.editingEnd = !this.editingEnd;
            this.rangeError = "";
            cx.notify();
          })).child(String(d.getDate())));
      }
      grid.child(r);
    }
    return grid;
  }

  renderDateDropdown(t) {
    const open = this.dateOpen;
    const label = this.period === "custom" ? "Custom" : this.rangeLabel();
    return h_flex().id("msg-date-trigger").flex_none().h(28).px(9).gap(6).rounded(6).items_center()
      .bg(open ? t.hover : t.chrome).border_1().border_color(t.border).cursor_pointer()
      .accessibility_label("Time range: " + this.rangeLabel()).tooltip("Time range: " + this.rangeLabel())
      .hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.dateOpen = !this.dateOpen;
        if (this.dateOpen) this.editRange();
        this.agentOpen = this.partyOpen = false;
        cx?.notify?.();
      })
      .child(div().text_size(12).text_color(this.period !== "all" ? t.accent : t.foreground).child(label))
      .child(div().text_size(10).text_color(t.muted).child(open ? "▴" : "▾"));
  }

  renderDateMenu(t) {
    const menu = v_flex().id("msg-date-menu").flex_none().gap(5);
    menu.child(h_flex().flex_none().flex_wrap().gap(3).children(PERIODS.map(p =>
      button("window-" + p.id, p.label, cx => this.setPeriod(p.id, cx), t, this.period === p.id))));
    for (const end of [false, true]) {
      const date = end ? this.dateDraftEnd : this.dateDraftStart;
      const id = end ? "date-end" : "date-start";
      const locked = end && this.timed && this.follow;
      menu.child(h_flex().flex_none().items_center().gap(4)
        .child(button(id + "-pick", end ? "End" : "Start", cx => {
          this.editingEnd = end;
          this.month = parseCalendarDay(date.value()) || new Date();
          cx.notify();
        }, t, this.editingEnd === end))
        .when(locked, el => el.child(div().text_size(12).text_color(t.accent).child("Now")))
        .when(!locked, el => el.child(this.dateInput("msg-" + id, date, t)))
        .when(!locked && this.timed, el => el.child(div().w(69).flex_none().flex().child(
          this.dateInput("msg-" + id + "-time", end ? this.endTime : this.startTime, t)))));
    }
    menu.child(h_flex().flex_none().gap(4).flex_wrap()
      .child(button("time", this.timed ? "✓ Time" : "+ Time", cx => {
        this.timed = !this.timed;
        this.follow = false;
        cx.notify();
      }, t, this.timed))
      .when(this.timed, el => el.child(button("now", this.follow ? "✓ Follow now" : "Follow now",
        cx => { this.follow = !this.follow; cx.notify(); }, t, this.follow))));
    menu.child(this.calendar(t));
    if (this.rangeError) menu.child(div().text_size(11).text_color(t.blocked).child(this.rangeError));
    menu.child(h_flex().flex_none().gap(5).justify_end()
      .child(button("date-cancel", "Cancel", cx => { this.dateOpen = false; cx.notify(); }, t))
      .child(button("date-apply", "Apply", cx => {
        const start = this.dateDraftStart.value() + (this.timed ? "T" + this.startTime.value() : "");
        const end = this.follow ? "now" : this.dateDraftEnd.value() + (this.timed ? "T" + this.endTime.value() : "");
        if (!this.setPeriod("custom", cx, { start, end })) {
          this.rangeError = "Check dates and HH:mm times (up to 366 days).";
          cx.notify();
        }
      }, t, true)));
    return menu;
  }

  renderAgentDropdown(t) {
    const open = this.agentOpen;
    const picked = this.agentFilters ?? [];
    const meta = agentIcons.APP_META ?? {};
    const labelOf = app => meta[app]?.name ?? AGENT_TYPES.find(a => a.app === app)?.name ?? app;
    const label = picked.length === 0 ? "All agents"
      : picked.length === 1 ? labelOf(picked[0])
      : `${picked.length} agents`;
    return h_flex().id("msg-agent-trigger").flex_1().min_w(0).h(28).px(9).gap(6).rounded(6).items_center()
      .bg(open ? t.hover : t.chrome).border_1().border_color(t.border).cursor_pointer()
      .accessibility_label("Agents: " + label).tooltip(picked.map(labelOf).join(", ") || label)
      .hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.agentOpen = !this.agentOpen;
        if (this.agentOpen) this.agentMenuScroll = newScrollHandle();
        this.dateOpen = this.partyOpen = false;
        cx?.notify?.();
      })
      .children(picked.slice(0, 2).map(app => div().flex_none().child(glyph(app, 14, t))))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(picked.length ? t.accent : t.foreground).child(label))
      .child(div().text_size(10).text_color(t.muted).child(open ? "▴" : "▾"));
  }

  renderAgentMenu(t) {
    const picked = this.agentFilters ?? [];
    const options = this.agentOptions();
    const menu = v_flex().id("msg-agent-menu").flex_none().gap(3).w_full()
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.());
    menu.child(h_flex().id("msg-agent-all").flex_none().h(26).px(7).rounded(5).gap(6).items_center()
      .bg(picked.length === 0 ? t.accent + "18" : t.chrome).cursor_pointer().hover(s => s.bg(t.hover))
      .accessibility_label("All agents")
      .on_click((_e, cx) => { cx?.stop_propagation?.(); this.setAgents([], cx, true); })
      .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(picked.length === 0 ? "✓" : ""))
      .child(div().text_size(12).text_color(picked.length === 0 ? t.foreground : t.muted).child("All agents")));
    const list = v_flex().id("msg-agent-list").flex_none().gap(1)
      .h(Math.min(168, Math.max(1, options.length) * 27)).overflow_y_scrollbar().track_scroll(this.agentMenuScroll);
    for (const a of options) {
      const on = picked.includes(a.app);
      list.child(h_flex().id("msg-agent-option-" + a.app).flex_none().h(26).px(7).rounded(5).gap(6).items_center()
        .bg(on ? t.accent + "18" : t.chrome).cursor_pointer().hover(s => s.bg(t.hover))
        .accessibility_label(a.name)
        .on_click((_e, cx) => { cx?.stop_propagation?.(); this.toggleAgent(a.app, cx); })
        .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(on ? "✓" : ""))
        .child(glyph(a.glyphApp, 15, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(a.name))
        .child(div().flex_none().text_size(10).text_color(t.muted).child(a.app)));
    }
    menu.child(list);
    menu.child(h_flex().flex_none().gap(4).pt(2).mt(2).border_t(1).border_color(t.border)
      .child(button("agent-clear", "Clear", cx => this.setAgents([], cx, true), t))
      .child(button("agent-close", "Done", cx => { this.agentOpen = false; cx?.notify?.(); }, t)));
    return menu;
  }

  renderPartyDropdown(t) {
    const open = this.partyOpen;
    const raw = this.partyFilter ? String(this.partyFilter) : "ID";
    const label = raw.length > 14 ? raw.slice(0, 11) + "…" : raw;
    const ic = this.partyFilter ? agentIcon(this._renderMap?.get(this.partyFilter) ?? null, 13, t) : null;
    return h_flex().id("msg-party-trigger").flex_none().h(28).px(9).gap(5).rounded(6).items_center()
      .bg(open ? t.hover : t.chrome).border_1().border_color(t.border).cursor_pointer()
      .accessibility_label(this.partyFilter ? "ID: " + this.partyFilter : "Filter by ID")
      .tooltip(this.partyFilter || "Filter by sender or recipient ID")
      .hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.partyOpen = !this.partyOpen;
        this.partyLimit = 40;
        if (this.partyOpen) this.partyScroll = newScrollHandle();
        this.dateOpen = this.agentOpen = false;
        cx?.notify?.();
      })
      .when(Boolean(ic), el => el.child(ic))
      .child(div().text_size(12).text_color(this.partyFilter ? t.accent : t.foreground).child(label))
      .child(div().text_size(10).text_color(t.muted).child(open ? "▴" : "▾"));
  }

  renderPartyMenu(t) {
    const allParties = this._appMap?.parties ?? [];
    const parties = allParties.slice(0, this.partyLimit);
    const menu = v_flex().id("msg-party-menu").flex_none().gap(3).w_full()
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.());
    menu.child(h_flex().id("msg-party-all").flex_none().h(26).px(7).rounded(5).gap(6).items_center()
      .bg(!this.partyFilter ? t.accent + "18" : t.chrome).cursor_pointer().hover(s => s.bg(t.hover))
      .accessibility_label("All IDs")
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.partyFilter = null;
        this.partyOpen = false;
        this.limit = 40;
        cx?.notify?.();
      })
      .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(!this.partyFilter ? "✓" : ""))
      .child(div().text_size(12).text_color(!this.partyFilter ? t.foreground : t.muted).child("All IDs")));
    const list = v_flex().id("msg-party-list").flex_none().gap(1)
      .h(Math.min(180, Math.max(1, parties.length) * 26))
      .overflow_y_scrollbar().track_scroll(this.partyScroll);
    for (const id of parties) {
      const selected = this.partyFilter === id;
      const ic = agentIcon(this._renderMap?.get(id) ?? null, 13, t);
      list.child(h_flex().id("msg-party-" + id).flex_none().h(25).px(7).rounded(5).gap(6).items_center()
        .bg(selected ? t.accent + "18" : t.chrome)
        .accessibility_label(id).tooltip(id)
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx?.stop_propagation?.();
          this.partyFilter = selected ? null : id;
          this.agentFilters = [];
          this.partyOpen = false;
          this.limit = 40;
          cx?.notify?.();
        })
        .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(selected ? "✓" : ""))
        .when(Boolean(ic), el => el.child(ic))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(selected ? t.accent : t.foreground).child(id)));
    }
    if (!parties.length) {
      list.child(div().flex_none().h(25).px(7).items_center().text_size(11).text_color(t.dim).child("No participants yet"));
    }
    menu.child(list);
    menu.child(h_flex().flex_none().gap(4).pt(2).mt(2).border_t(1).border_color(t.border)
      .when(allParties.length > this.partyLimit, el => el.child(button("more-parties", "More IDs", cx => {
        this.partyLimit += 40;
        cx.notify();
      }, t)))
      .child(button("party-clear", "Clear", cx => {
        this.partyFilter = null;
        this.partyOpen = false;
        this.limit = 40;
        cx.notify();
      }, t))
      .child(button("party-close", "Done", cx => { this.partyOpen = false; cx?.notify?.(); }, t)));
    return menu;
  }

  // Usage-style filter row: time range dropdown, multi-select agents dropdown, exact ID dropdown.
  renderFilterRow(t) {
    return h_flex().id("msg-range-row").flex_none().gap(6).items_center().flex_wrap()
      .child(this.renderDateDropdown(t))
      .child(this.renderAgentDropdown(t))
      .child(this.renderPartyDropdown(t));
  }

  timeline(liveTerms = typeof terminals === "function" ? terminals() : []) {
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
    const agentFilters = Array.isArray(this.agentFilters) ? this.agentFilters : [];
    const agentSig = [...agentFilters].sort().join(",");
    const period = this.period || "all";
    const customStart = this.customStart || "";
    const customEnd = this.customEnd || "";
    const bounds = timeBoundsFor(period, customStart, customEnd);
    const appMap = this.refreshAppMap(liveTerms);
    const appsSig = this._appMap;
    const partyFilter = this.partyFilter ?? null;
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
      c.filter === filter &&
      c.agentSig === agentSig &&
      c.period === period &&
      c.customStart === customStart &&
      c.customEnd === customEnd &&
      c.startMs === bounds.startMs &&
      c.endMs === bounds.endMs &&
      c.partyFilter === partyFilter && c.appsSig === appsSig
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
      if (bounds.startMs !== null || bounds.endMs !== null) {
        if (!Number.isFinite(m.time)) return false;
        if (bounds.startMs !== null && m.time < bounds.startMs) return false;
        if (bounds.endMs !== null && m.time > bounds.endMs) return false;
      }
      // Agent type filter matches either side of a message and its owning spawn template.
      if (partyFilter && m.sender !== partyFilter && m.recipient !== partyFilter) return false;
      if (!this.recordMatchesAgent(m, appMap, agentFilters)) return false;
      return !q || [m.sender, m.recipient, m.senderLabel, m.recipientLabel, m.command, m.name, m.space, m.session, m.source, m.text]
        .some(s => typeof s === "string" && s.toLowerCase().includes(q));
    }).sort((a, b) => (b.time || 0) - (a.time || 0));
    this._timelineVersion = (this._timelineVersion ?? 0) + 1;
    this._timelineCache = {
      a2a, a2aRev, journal, journalRev, files, filesRev, markers, markersRev, q, filter,
      agentSig, period, customStart, customEnd, startMs: bounds.startMs, endMs: bounds.endMs,
      partyFilter, appsSig,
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
    const open = this.expanded === key(m);
    const files = this.fileChips(m, i, t);
    const rev = this.reviewBlock(m, i, t);
    return v_flex().id("msg-row-" + i).flex_none().p(10).gap(5).rounded(8).bg(t.chrome)
      .child(h_flex().gap(6).items_center()
        .child(this.partyLine(m, t)))
      .child(h_flex().gap(5).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child([m.source.toUpperCase(), kinds[m.kind] || m.kind, m.space, m.name].filter(Boolean).join(" · ")))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(m.time))))
      .when(Boolean(m.command || m.isReview), row => row.child(h_flex().gap(5).items_center()
        .when(Boolean(m.command), el => el.child(badge(m.command, t.accent)))
        .when(Boolean(m.isReview), el => el.child(badge(m.verdict === "lgtm" ? "LGTM" : m.verdict === "changes" ? "CHANGES" : "REVIEW", m.verdict === "lgtm" ? t.done : t.blocked)))))
      .child(div().text_color(m.text ? t.foreground : t.dim).child(open || body.length <= 240 ? body : body.slice(0, 240) + "…"))
      .when(Boolean(rev), el => el.child(rev))
      .when(Boolean(files), el => el.child(files))
      .when(open && m.source !== "diy", el => el.child(line(t, m.rawCommand ? `Cmd: ${m.rawCommand}` : `Session ${m.session}`)))
      .when(body.length > 240 || (m.source !== "diy" && m.rawCommand), el => el.child(button("more-" + i, open ? "Less" : "Details", cx => {
        this.expanded = open ? null : key(m); cx.notify();
      }, t)));
  }

  bubble(m, thread, idx, t) {
    const map = this._renderMap ?? this.refreshAppMap(terminals());
    const leadParty = thread.parent || thread.parties[0];
    const right = thread.parties.includes("You") ? m.sender === "You" : m.sender !== leadParty;
    const from = partyName(m.sender, m.senderLabel);
    const body = m.text ?? (m.visibility === "encrypted" ? "Encrypted content" : "Content unavailable");
    const open = this.expanded === key(m);
    const files = this.fileChips(m, `${thread.id}-${idx}`, t);
    const rev = this.reviewBlock(m, `${thread.id}-${idx}`, t);
    const bubbleBox = v_flex().flex_initial().min_w(0).max_w(360).p(10).gap(6).rounded(8)
      .bg(right ? t.accent + "14" : t.chrome)
      .border_1().border_color(m.isReview ? t.blocked + "55" : t.border)
      .child(h_flex().gap(5).items_center()
        .child(this.partyIcon(m.sender, m, map, t, 18))
        .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(right ? t.accent : t.foreground).child(from))
        .when(Boolean(m.command), el => el.child(badge(m.command, m.kind === "hc_spawn" ? t.working : t.muted)))
        .when(Boolean(m.isReview), el => el.child(badge(m.verdict === "lgtm" ? "LGTM" : m.verdict === "changes" ? "CHANGES" : "REVIEW", m.verdict === "lgtm" ? t.done : t.blocked)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(shortClock(m.time))))
      .child(div().text_size(13).text_color(m.text ? t.foreground : t.dim).child(open || body.length <= 260 ? body : body.slice(0, 260) + "…"))
      .when(Boolean(rev), el => el.child(rev))
      .when(Boolean(files), el => el.child(files))
      .when(body.length > 260 || Boolean(m.rawCommand), el => el.child(button(`bmore-${thread.id}-${idx}`, open ? "Less" : "Details", cx => {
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
    const map = this._renderMap ?? this.refreshAppMap(terminals());
    // 左上角 ID 前加对应 agent 小图标；parent → child 或双方 ID 都带图标。
    const titleNode = h_flex().flex_1().min_w(0).gap(4).items_center().tooltip(title);
    const titleText = text => div().min_w(0).truncate().font_medium().text_size(12.2).text_color(t.foreground).child(text);
    const addParty = (id, label) => {
      const app = this.threadPartyApp(id, thread.records, map);
      titleNode.child(this.partyIcon(id, null, map, t, 16, app)).child(titleText(label));
      return titleNode;
    };
    if (thread.parent && thread.child) {
      addParty(thread.parent, thread.parent)
        .child(div().flex_none().text_size(11).text_color(t.dim).child("→"));
      addParty(thread.child, thread.child);
    } else {
      const parts = String(thread.id ?? "").split(" ↔ ");
      const ids = thread.parties ?? [];
      if (parts.length > 1 && parts.length === ids.length) {
        parts.forEach((part, k) => {
          if (k) titleNode.child(div().flex_none().text_size(11).text_color(t.dim).child("↔"));
          addParty(ids[k], part);
        });
      } else {
        addParty(ids[0], title);
      }
    }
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
        .child(titleNode)
        .when(thread.reviewCount > 0, el => el.child(badge("REVIEW", t.blocked)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(shortClock(thread.lastTime))))
      .when(!isOpen, el => el.child(div().px(9).py(4).text_size(11).text_color(t.dim).child(meta)));
    if (isOpen) {
      const body = v_flex().p(8).gap(9)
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
    const liveTerms = terminals();
    const matches = this.timeline(liveTerms);
    this._renderMap = this._appMap?.map ?? this.refreshAppMap(liveTerms, live);
    let threads = [];
    if (this.mode === "Threads") {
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
    // Top of the panel: scan/clear/refresh controls, then Usage-style time/agent/ID filter row.
    box.child(row().child(div().flex_1().min_w(0).truncate().font_semibold()
        .child(`Messages · ${this.mode === "Threads" ? threads.length + (threads.length === 1 ? " thread" : " threads") : matches.length}`))
      .child(button("scan", this.scanning ? "…" : "Scan", cx => this.scanNow(cx), t, false, this.scanning).tooltip("Scan live terminals for hc send/run and <hc> reports"))
      .child(button("clear-a2a", "Clear", cx => {
        cx.spawn(async ctx => {
          await clearA2ALog();
          this.a2a = [];
          this.a2aRev = shared(A2A_REV_KEY) ?? 0;
          this.info = "Cleared saved A2A log.";
          ctx.notify();
        });
      }, t).tooltip("Clear saved A2A log"))
      .child(button("refresh", "↻", cx => { this.refresh(cx); this.syncA2A(cx); }, t, false, this.busy).tooltip("Refresh history")));
    box.child(this.renderFilterRow(t));
    if (this.period === "custom") {
      box.child(div().truncate().tooltip(this.rangeLabel()).text_size(10).text_color(t.muted).child(this.rangeLabel()));
    }
    box.child(row().child(field("search", this.search, t)))
      .child(row().flex_wrap()
        .children(["Threads", "Timeline"].map(m => button("mode-" + m, m, cx => {
          this.mode = m; cx.notify();
        }, t, m === this.mode)))
        .child(row().flex_wrap()
          .children(["All", "Messages", "Requests", "Reviews"].map(f => button(f, f === "Messages" ? "Msgs" : f, cx => {
            this.filter = f; this.limit = 40; cx.notify();
          }, t, f === this.filter)))));
    if (this.issue || this.info) box.child(line(t, this.issue || this.info));
    const list = v_flex().id("msg-history").flex_1().min_h(0).overflow_y_scrollbar().gap(8);
    if (!matches.length) list.child(line(t, this.busy ? "Loading…" : "No matching A2A records yet. Auto-scan watches live terminals every 2s."));
    if (this.mode === "Threads") {
      list.children(threads.slice(0, this.limit).map((th, i) => this.threadCard(th, i, t)));
    } else {
      list.children(matches.slice(0, this.limit).map((m, i) => this.card(m, i, t)));
      if (matches.length > this.limit) list.child(button("older", "Show older", cx => { this.limit += 40; cx.notify(); }, t));
    }
    const body = v_flex().relative().flex_1().min_h(0).child(list);
    if (this.dateOpen || this.agentOpen || this.partyOpen) {
      const menu = this.dateOpen ? this.renderDateMenu(t)
        : this.agentOpen ? this.renderAgentMenu(t)
        : this.renderPartyMenu(t);
      body.child(v_flex().absolute().inset_0()
        .on_scroll_wheel((_e, cx) => cx.stop_propagation())
        .child(div().id("msg-dismiss").absolute().inset_0().on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          this.dateOpen = this.agentOpen = this.partyOpen = false;
          cx.notify();
        }))
        .child(v_flex().id("msg-popover").min_h(0).max_h(this.dateOpen ? 366 : 264)
          .overflow_y_scrollbar().p(8).rounded(8).gap(4).border_1().border_color(t.border).bg(t.popover || t.chrome)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(menu)));
    }
    box.child(body);
    if (this.note) box.child(line(t, this.note));
    const to = row().child(button("to", this.picking ? "To ▴" : "To ▾", cx => {
      this.picking = !this.picking;
      if (this.picking) this.agentsScroll = newScrollHandle();
      cx.notify();
    }, t, true, this.sending));
    if (target) {
      const targetApp = target.app ?? this._renderMap?.get(target.live.address) ?? terminalApp(target.live);
      const liveTarget = live.find(a => a.address === target.live.address);
      const label = liveTarget
        ? formatTargetLabel(liveTarget, targetApp, liveTerms)
        : (target.label || [target.name, target.live.address, target.cwd, target.status].filter(Boolean).join(" · "));
      to.child(agentIcon(targetApp, 12, t))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .child(button("focus", "Pane ↗", () => {
          if (agents().some(a => a.address === target.live.address && a.pane === target.pane))
            run("pane.focus", { pane: target.pane });
        }, t));
    } else to.child(line(t, "Choose a recipient"));
    let picker = null;
    if (this.picking || this.reading) {
      picker = v_flex().id("msg-agents").flex_none().w_full()
        .h(Math.min(168, Math.max(1, live.length) * 28))
        .overflow_y_scrollbar().track_scroll(this.agentsScroll).p(4).gap(2)
        .rounded(6).border_1().border_color(t.border).bg(t.popover || t.chrome || t.background);
      if (this.reading) picker.child(div().px(6).py(3).child(line(t, "Read markers from one attached view · last 1,024 rows")));
      for (const a of live) {
        const aApp = this._renderMap?.get(a.address) ?? terminalApp(a) ?? null;
        const selected = !this.reading && target?.live?.address === a.address;
        const disabled = this.selecting || (!this.reading && a.status === "blocked");
        const name = agentDisplayName(a, aApp);
        const term = liveTerms.find(x => x?.address === a.address);
        const cwd = formatTargetCwd(a.cwd || term?.cwd, a.space_name);
        const status = typeof a.status === "string" ? a.status : a.status?.state || "";
        const meta = [a.address, cwd, status].filter(Boolean).join(" · ");
        picker.child(h_flex().id("msg-to-" + a.address).w_full().px(7).py(5).gap(6).items_center().rounded(5)
          .bg(selected ? (t.accent + "18") : "transparent")
          .text_size(11.5).text_color(disabled ? t.dim : selected ? t.accent : t.foreground)
          .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.reading ? this.readTerminal(a, cx) : this.select(a, cx); }))
          .child(agentIcon(aApp, 13, t))
          .child(div().flex_none().font_medium().child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child("· " + meta))
          .when(selected, el => el.child(div().flex_none().text_size(11).text_color(t.accent).child("✓"))));
      }
      if (!live.length) picker.child(div().px(6).py(4).child(line(t, "No live agents")));
    }
    const draftBox = div()
      .id("msg-draft-box")
      .flex_1()
      .min_w(0)
      .rounded(6)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .px(8)
      .py(5)
      .on_key_down((e, cx) => {
        if (draftKeyAction(e) !== "send") return;
        cx?.stop_propagation?.();
        this.send(cx, { stripTrailingNewline: true });
      })
      .child(Textarea.new(this.draft).id("msg-draft").w_full().min_h(20).text_size(12).text_color(t.foreground));
    box.child(to);
    if (picker) box.child(picker);
    return box.child(h_flex().flex_none().gap(6).items_end()
      .child(draftBox)
      .child(button("send", "Send", cx => this.send(cx), t, true, !target || this.sending || this.picking || !this.draft.value().trim())))
      .child(line(t, "Enter send · Shift+Enter newline · Local A2A history"));
  }
}
