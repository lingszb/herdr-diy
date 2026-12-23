// Read-only Usage panel, modelled on CC Switch's Usage page: a range dropdown with
// custom dates, a multi-select agents dropdown with CC Switch's icons, KPI strip
// that picks the trend metric, a daily bar chart or (All) a heatmap, and
// Logs / Providers / Models tabs.
// Data comes from usage_stats.py through `exec`; this view never touches the
// database or any auth file itself.
import { div, svg } from "gpui-kit";
import { Input, InputState, ScrollHandle, h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, layout, setShared, shared, theme, window } from "herdr";
import { APP_META, appName, agentGlyph } from "./agent-icons.js";
import { renderActivity } from "./usage-charts.js";
import { findNode } from "./find-node.js";

const PERIODS = [
  { id: "today", label: "Today" },
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "14d", label: "14d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All" },
];
const PERIOD_LABEL = { ...Object.fromEntries(PERIODS.map((p) => [p.id, p.label])), custom: "Custom" };
const MAX_CUSTOM_DAYS = 366;
// How the panel keeps itself current, as CC Switch's usage settings offer it.
const REFRESH_OPTIONS = [
  { ms: 5000, label: "Every 5s" },
  { ms: 10000, label: "Every 10s" },
  { ms: 30000, label: "Every 30s" },
  { ms: 60000, label: "Every 60s" },
  { ms: 0, label: "Manual only" },
];
const DEFAULT_REFRESH_MS = 30000;
const TABS = [
  { id: "logs", label: "Logs" },
  { id: "providers", label: "Providers" },
  { id: "models", label: "Models" },
];
const METRIC_LABEL = {
  cost: "Cost",
  requests: "Requests",
  tokens: "Normalized tokens",
  hitRate: "Cache hit rate",
};
// Apps whose session import stores no cache writes: a 0 there means "not reported".
const NO_CACHE_WRITE_APPS = new Set(["gemini", "grokbuild"]);
const PARTIAL_CACHE_WRITE_APPS = new Set(["pi", "omp", "mcode", "kimi", "workbuddy", "codebuddy"]);
const BUDGET_W = 120;
const TOKEN_BREAKDOWN = "All = Fresh input + Output + Cache write + Cache read; providers that report input inclusive of cache read are normalized first.";
const HIT_RATE_HELP = "Cache read ÷ (Fresh input + Cache write + Cache read).";

const EMAIL = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

const UNAVAILABLE_MESSAGES = {
  missing_db: "No CC Switch database found at ~/.cc-switch/cc-switch.db.",
  db_locked: "The CC Switch database is locked or busy. Try refresh.",
  corrupt_db: "The CC Switch database could not be read.",
  unreadable: "The CC Switch database could not be opened.",
  schema_changed: "The CC Switch database schema changed.",
  collector_failed: "Usage collector failed. Check Python and the CC Switch database.",
  invalid_window: "Unknown time window.",
  invalid_range: "The date range is invalid.",
  invalid_app: "Unknown app filter.",
  internal_error: "Usage collector hit an unexpected error.",
};

export function maskProviderName(name) {
  return String(name ?? "").replace(EMAIL, (_, local, domain) => (local ? local[0] : "") + "***@" + domain);
}

// Agent dropdown candidates in a stable order: known apps in APP_META order,
// followed by any extra apps seen in the data (sorted) so their position never
// depends on the order the collector happened to return.
export function agentOptions(data, picked = []) {
  const present = new Set([
    ...(Array.isArray(data?.available_apps) ? data.available_apps : []),
    ...(Array.isArray(data?.by_app) ? data.by_app.map((a) => a?.app_type) : []),
    ...(Array.isArray(data?.by_provider) ? data.by_provider.map((r) => r?.app_type) : []),
    ...(Array.isArray(picked) ? picked : []),
  ].filter((app) => typeof app === "string" && app));
  const known = Object.keys(APP_META).filter((app) => APP_META[app].icon || present.has(app));
  const extra = [...present].filter((app) => !Object.prototype.hasOwnProperty.call(APP_META, app)).sort();
  return [...known, ...extra];
}

function providerKey(appType, id) {
  return `${appType ?? ""}\u0000${id ?? ""}`;
}

// Match a by_provider / recent log row to its provider entry by (app_type, id).
// Rows without app_type only match when the provider id occurs under one app.
function findProvider(providers, row) {
  const id = String(row?.provider_id ?? "");
  if (!id) return null;
  if (row?.app_type) {
    return providers.find((p) => String(p.id ?? "") === id && (p.app_type ?? "") === row.app_type) || null;
  }
  const matches = providers.filter((p) => String(p.id ?? "") === id);
  return matches.length === 1 ? matches[0] : null;
}

// Window spend per provider entry, keyed by the provider object, matched on
// (app_type, provider_id) so the same id under two apps does not collide.
function providerSpends(providers, byProvider) {
  const exact = new Map();
  const bare = new Map();
  for (const row of Array.isArray(byProvider) ? byProvider : []) {
    if (!row || typeof row.provider_id !== "string") continue;
    if (row.app_type) exact.set(providerKey(row.app_type, row.provider_id), row);
    else if (!bare.has(row.provider_id)) bare.set(row.provider_id, row);
  }
  const appsById = new Map();
  for (const p of providers) {
    const id = String(p.id ?? "");
    if (!appsById.has(id)) appsById.set(id, new Set());
    appsById.get(id).add(p.app_type ?? "");
  }
  const spends = new Map();
  for (const p of providers) {
    const id = String(p.id ?? "");
    const row = exact.get(providerKey(p.app_type ?? "", id)) ||
      (appsById.get(id)?.size === 1 ? bare.get(id) : null);
    spends.set(p, row || null);
  }
  return spends;
}

export function unavailableMessage(reason) {
  return UNAVAILABLE_MESSAGES[reason] ?? "Usage data is not available.";
}

export function degradedMessage(data) {
  if (data?.reason === "user_version_mismatch") {
    return `Database schema version ${data.user_version} (expected ${data.expected_user_version}); results may be incomplete.`;
  }
  if (data?.reason === "schema_changed") {
    const missing = [];
    for (const table of data.missing_tables ?? []) missing.push(table);
    for (const [table, columns] of Object.entries(data.missing_columns ?? {})) {
      missing.push(`${table}(${columns.join(", ")})`);
    }
    return "Database schema changed; usage tables or columns are missing." +
      (missing.length ? ` Missing: ${missing.join(", ")}.` : "");
  }
  return "Usage data may be incomplete.";
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function numberOf(value) {
  return finiteOrNull(value) ?? 0;
}

function groupThousands(text) {
  const [whole, frac] = String(text).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac !== undefined ? grouped + "." + frac : grouped;
}

function num(value) {
  return groupThousands(String(Math.round(Number(value) || 0)));
}

// CC Switch shows whole numbers under 10,000 and 3 significant digits (K/M/B) above.
export function compact(value) {
  const n = finiteOrNull(value);
  if (n === null) return "--";
  const abs = Math.abs(n);
  if (abs < 10000) return num(n);
  const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (let i = 0; i < units.length; i++) {
    const [size, suffix] = units[i];
    if (abs >= size) {
      const scaled = Number((n / size).toPrecision(3));
      if (Math.abs(scaled) >= 1000 && i > 0) {
        const [bigger, biggerSuffix] = units[i - 1];
        return `${Number((n / bigger).toPrecision(3))}${biggerSuffix}`;
      }
      return `${scaled}${suffix}`;
    }
  }
  return String(n);
}

// $1.23 shown digits; very small amounts keep two significant digits ($0.0034).
export function money(value, digits = 2) {
  const n = finiteOrNull(value);
  if (n === null) return "—";
  const fixed = n.toFixed(digits);
  if (digits > 2 && n !== 0 && Number(fixed) === 0) return "$" + Number(n.toPrecision(2));
  return "$" + groupThousands(fixed);
}

// 98.6%; rounds to 100% only when the rate really is full.
export function hitPercent(rate) {
  const percent = Math.max(0, Math.min(100, numberOf(rate) * 100));
  return `${percent.toFixed(percent >= 99.95 ? 0 : 1)}%`;
}

export function refreshLabel(ms) {
  return REFRESH_OPTIONS.find((o) => o.ms === ms)?.label ?? `Every ${Math.round(ms / 1000)}s`;
}

export function savedRefreshMs() {
  const stored = finiteOrNull(shared("better-sidebar.usage.refresh_ms"));
  if (stored !== null && REFRESH_OPTIONS.some((o) => o.ms === stored)) return stored;
  return DEFAULT_REFRESH_MS;
}

// "just now", "5m ago", "2h ago", "3d ago" — the same wording as CC Switch's sync button.
export function agoText(then, now = Date.now()) {
  if (!then) return null;
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function cacheWriteState(apps) {
  if (!apps.length) return "ok";
  const unavailable = apps.filter((app) => NO_CACHE_WRITE_APPS.has(app)).length;
  if (unavailable === apps.length) return "na";
  const partial = apps.some((app) => PARTIAL_CACHE_WRITE_APPS.has(app));
  return unavailable === 0 && !partial ? "ok" : "partial";
}

// Normalized tokens (the "real total"): uncached input + output + cache write + cache read.
export function realTokens(row) {
  return numberOf(row.uncached_input_tokens) + numberOf(row.output_tokens) +
    numberOf(row.cache_creation_tokens) + numberOf(row.cache_read_tokens);
}

// Cache hit rate = cache read ÷ (uncached input + cache write + cache read); null when nothing was cacheable.
export function hitRateOf(row) {
  const cacheable = numberOf(row.uncached_input_tokens) + numberOf(row.cache_creation_tokens) +
    numberOf(row.cache_read_tokens);
  return cacheable > 0 ? numberOf(row.cache_read_tokens) / cacheable : null;
}

function dayKey(d) {
  const pad = (n) => String(n).padStart(2, "0");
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

// Inclusive custom range selected in the dropdown, validated and clamped to one year.
export function customRange(startText, endText, today = new Date()) {
  const todayDate = parseCalendarDay(dayKey(today)) || new Date();
  const end = endText ? parseCalendarDay(String(endText).trim()) : todayDate;
  if (!end) return null;
  const start = startText
    ? parseCalendarDay(String(startText).trim())
    : new Date(end.getFullYear(), end.getMonth(), end.getDate() - 6);
  if (!start) return null;
  if (end > todayDate) {
    if (endText) return null;
    end.setTime(todayDate.getTime());
  }
  if (start > end) return null;
  const earliest = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (MAX_CUSTOM_DAYS - 1));
  if (start < earliest) start.setTime(earliest.getTime());
  return { start: dayKey(start), end: dayKey(end) };
}

function sameApps(a, b) {
  const left = Array.isArray(a) ? [...a].sort() : [];
  const right = Array.isArray(b) ? [...b].sort() : [];
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

function button(id, label, t, fn, active = false, disabled = false) {
  const color = disabled ? t.dim : active ? t.accent : t.muted;
  return div().id(id).flex_none().rounded(6).px(7).py(4).text_size(12)
    .accessibility_label(label).text_color(color).bg(active ? t.accent + "18" : t.chrome)
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }))
    .child(label);
}

function section(t, title, children, id = null, trailing = null) {
  return v_flex().when(Boolean(id), (el) => el.id(id)).flex_none().p(10).rounded(8).gap(5)
    .bg(t.chrome).border_1().border_color(t.border)
    .child(h_flex().flex_none().items_center().gap(6)
      .child(div().flex_1().min_w(0).text_size(11).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(trailing), (el) => el.child(trailing)))
    .children(children);
}

function metricRow(id, title, parts, t, icon = null) {
  return h_flex().id(id).flex_none().gap(6).items_center()
    .when(Boolean(icon), (el) => el.child(icon))
    .child(div().flex_1().min_w(0).truncate().tooltip(title).text_color(t.foreground).child(title))
    .child(div().flex_none().text_size(10).text_color(t.muted).child(parts.join(" · ")));
}

function budgetRow(id, kind, label, limit, spend, t) {
  const ratio = spend !== null && limit > 0 ? Math.max(0, Math.min(1, spend / limit)) : 0;
  const fill = ratio > 0 ? Math.max(1, Math.round(BUDGET_W * ratio)) : 0;
  const text = `${label} ${money(limit)}` + (spend !== null ? ` · window spend ${money(spend)}` : "");
  return v_flex().id(`usage-budget-${id}-${kind}`).flex_none().gap(2)
    .child(div().text_size(10).text_color(t.muted).child(text))
    .child(h_flex().id(`usage-budget-track-${id}-${kind}`).w(BUDGET_W).h(4).rounded(2).bg(t.border)
      .when(fill > 0, (el) => el.child(div().id(`usage-budget-fill-${id}-${kind}`)
        .h(4).w(fill).rounded(2).bg(ratio >= 1 ? t.blocked : t.accent))));
}

function duration(ms) {
  const v = finiteOrNull(ms);
  if (v === null) return "—";
  return v >= 1000 ? (v / 1000).toFixed(2) + "s" : Math.round(v) + "ms";
}

export class Usage {
  init(_props, cx) {
    this.period = "7d";
    this.apps = [];
    this.customStart = "";
    this.customEnd = "";
    this.dateOpen = false;
    this.startTime = InputState.new({ placeholder: "HH:mm" });
    this.endTime = InputState.new({ placeholder: "HH:mm" });
    this.style = shared("better-sidebar.usage.chart") || "auto";
    this.palette = shared("better-sidebar.usage.palette") || "accent";
    this.expandedProject = null;
    this.dateDraftStart = InputState.new({ placeholder: "YYYY-MM-DD" });
    this.dateDraftEnd = InputState.new({ placeholder: "YYYY-MM-DD" });
    this.agentOpen = false;
    this.metric = "tokens";
    this.hourly = false;
    this.hourDay = null;
    this.tab = "logs";
    this.more = shared("better-sidebar.usage.breakdown") === true;
    this.settingsOpen = false;
    this.data = null;
    this.fingerprint = null;
    this.busy = false;
    this.again = false;
    this.running = null;
    this.generation = 0;
    this.checkedAt = 0;
    this.timer = null;
    if (checking()) return;
    this.refresh(cx);
    this.schedule(cx);
  }

  get refreshMs() {
    return savedRefreshMs();
  }

  visible() {
    const root = layout();
    return Boolean(window()?.active && !findNode(root, "panel")?.hidden &&
      findNode(root, "panel-body")?.active === "usage");
  }

  // Timer matching the chosen sync interval; cancelled and rebuilt when it changes.
  schedule(cx) {
    this.timer?.cancel?.();
    this.timer = null;
    const ms = this.refreshMs;
    if (ms <= 0 || typeof cx?.timer?.every !== "function") return;
    this.timer = cx.timer.every(ms, (ctx) => {
      if (this.refreshMs === ms && this.visible()) this.refresh(ctx);
    });
  }

  setRefreshMs(ms, cx) {
    if (!REFRESH_OPTIONS.some((o) => o.ms === ms)) return;
    setShared("better-sidebar.usage.refresh_ms", ms);
    this.schedule(cx);
    cx.notify();
  }

  // Select a preset (or "custom" with start/end YYYY-MM-DD). Returns false when the
  // input is not a valid range, leaving the current selection alone.
  setPeriod(period, cx, range = null) {
    if (!PERIOD_LABEL[period]) return false;
    let start = "";
    let end = "";
    if (period === "custom") {
      start = range?.start ?? this.customStart;
      end = range?.end ?? this.customEnd;
      const clock = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d$/;
      const now = new Date();
      const until = end === "now" ? dayKey(now) + "T" + now.toTimeString().slice(0, 5) : end;
      const timed = start.includes("T");
      if (timed && (!clock.test(start) || !clock.test(until) || start > until ||
        until > dayKey(now) + "T" + now.toTimeString().slice(0, 5))) return false;
      const picked = customRange(start.slice(0, 10), until.slice(0, 10));
      if (!picked || picked.start !== start.slice(0, 10) || picked.end !== until.slice(0, 10) ||
          (!timed && (start !== picked.start || end !== picked.end))) return false;
    }
    if (period === this.period && start === this.customStart && end === this.customEnd) {
      if (this.dateOpen) { this.dateOpen = false; cx.notify(); }
      return true;
    }
    this.hourDay = null;
    this.period = period;
    this.customStart = start;
    this.customEnd = end;
    this.dateOpen = false;
    this.generation++;
    this.data = null;
    this.fingerprint = null;
    this.checkedAt = 0;
    this.refresh(cx);
    cx?.notify?.();
    return true;
  }

  // Multi-select agents: toggle one, or replace the whole set.
  toggleApp(app, cx) {
    const next = this.apps.includes(app) ? this.apps.filter((a) => a !== app) : [...this.apps, app];
    this.setApps(next, cx, false);
  }

  setApps(apps, cx, close = true) {
    const next = [...new Set((apps ?? []).filter((a) => typeof a === "string" && a))].sort();
    if (sameApps(next, this.apps)) {
      if (close && this.agentOpen) { this.agentOpen = false; cx.notify(); }
      return;
    }
    this.hourDay = null;
    this.apps = next;
    if (close) this.agentOpen = false;
    this.generation++;
    this.data = null;
    this.fingerprint = null;
    this.checkedAt = 0;
    // Delay rapid ticks in the open menu so only the final selection starts Python.
    if (!close && !this.busy && cx.timer?.after) {
      const generation = this.generation;
      this.filterTimer?.cancel?.();
      this.filterTimer = cx.timer.after(180, (ctx) => {
        if (this.generation === generation && this.filterTimer) this.refresh(ctx);
      });
    } else {
      this.refresh(cx);
    }
    cx?.notify?.();
  }

  setMetric(metric, cx) {
    if (!METRIC_LABEL[metric]) return;
    this.metric = metric;
    if (metric !== "tokens" && this.hourly) this.setHourly(false, cx);
    else cx.notify();
  }

  setHourly(enabled, cx) {
    if (enabled === this.hourly) return;
    this.hourly = enabled;
    this.hourDay = null;
    this.generation++;
    // Returning to already-loaded hourly data can reuse its fingerprint.
    // The collector itself keys the fingerprint by the requested breakdown.
    if (this.busy || (enabled && !Array.isArray(this.data?.hourly))) this.refresh(cx);
    cx.notify();
  }

  setTab(tab, cx) {
    const changed = (tab === "recap") !== (this.tab === "recap");
    this.tab = tab;
    if (changed) {
      this.expandedProject = null;
      this.projectLimit = 12;
      this.sessionLimit = 10;
    }
    if (changed) {
      this.generation++;
      this.fingerprint = null;
      if (tab === "recap" || this.busy || this.hourly) this.refresh(cx);
    }
    cx.notify();
  }

  refresh(cx) {
    this.filterTimer?.cancel?.();
    this.filterTimer = null;
    // Coalesce: while a read is in flight, only a changed filter queues a single
    // trailing read. Overlapping polls for the same filter are dropped.
    if (this.busy) {
      if (this.generation !== this.running) {
        this.again = true;
      }
      return;
    }
    this.busy = true;
    this.again = false;
    const generation = this.generation;
    this.running = generation;
    const period = this.period;
    const apps = [...this.apps];
    const range = period === "custom" ? { start: this.customStart, end: this.customEnd } : null;
    const home = appHome();
    const matches = (d) => d && d.window === period &&
      (period !== "custom" || (d.start_date === range.start.slice(0, 10) && (range.end === "now" || d.end_date === range.end.slice(0, 10)))) &&
      sameApps(d.app_filter ?? [], apps);
    const previous = matches(this.data) && this.data.totals && this.data.recap?.status !== "unavailable"
      ? this.fingerprint : null;
    const args = [
      "-I", "-B", "-X", "utf8",
      home + "/mods/better-sidebar/usage_stats.py",
      "--window", period,
    ];
    if (range) args.push("--start", range.start, "--end", range.end);
    for (const app of apps) args.push("--app", app);
    if (this.tab === "recap") args.push("--recap");
    else if (this.hourly) args.push("--hourly");
    if (previous) args.push("--fingerprint", previous);
    cx.spawn(async (ctx) => {
      try {
        const r = await exec("python", args, { timeout: 30000 });
        if (generation !== this.generation) return;
        if (!r || r.code !== 0) throw Error("collector failed");
        const raw = JSON.parse(r.stdout);
        if (!raw || typeof raw !== "object") throw Error("invalid collector output");
        if (raw.unchanged) {
          // The database did not change: keep the current window's data.
          if (matches(this.data)) {
            if (typeof raw.fingerprint === "string") this.fingerprint = raw.fingerprint;
            this.checkedAt = Date.now();
          }
        } else {
          this.data = raw;
          this.fingerprint = typeof raw.fingerprint === "string" ? raw.fingerprint : null;
          this.checkedAt = Date.now();
        }
      } catch {
        if (generation === this.generation) {
          this.data = {
            status: "unavailable", reason: "collector_failed", window: period,
            app_filter: apps.length ? apps : null, ...(range ? { start_date: range.start, end_date: range.end } : {}),
          };
          this.fingerprint = null;
        }
      } finally {
        this.busy = false;
        if (this.again) this.refresh(ctx);
        ctx?.notify?.();
      }
    });
  }

  render() {
    const t = theme();
    const data = this.data;
    const box = v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_mouse_down("left", (_e, cx) => {
        // A click anywhere else folds the dropdowns; their own triggers stop propagation.
        if (!this.dateOpen && !this.agentOpen && !this.settingsOpen) return;
        this.settingsOpen = false;
        this.dateOpen = false;
        this.agentOpen = false;
        cx?.notify?.();
      });

    const since = agoText(this.checkedAt);
    const statusColor = this.busy ? t.accent : data?.status === "ok" ? (t.ansi2 || t.accent) : t.dim;
    const box_h = v_flex().flex_none().p(12).gap(8).border_b(1).border_color(t.border);
    box_h.child(h_flex().flex_none().items_center().gap(6)
      .child(svg("mods/better-sidebar/icons/usage.svg").size(16).flex_none().text_color(t.accent))
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(15).child("Usage"))
      .child(div().size(6).rounded_full().flex_none().bg(statusColor))
      .child(div().id("usage-synced").flex_none().text_size(11).text_color(t.muted)
        .child(this.busy ? "Syncing…" : since ? `Synced ${since}` : "Not synced yet"))
      .child(button("usage-refresh", this.busy ? "…" : "↻", t, (cx) => this.refresh(cx), false, this.busy)
        .tooltip(this.refreshMs > 0 ? `Refresh now · auto ${refreshLabel(this.refreshMs).toLowerCase()}` : "Refresh now"))
      .child(button("usage-settings", "⚙", t, (cx) => {
        this.settingsOpen = !this.settingsOpen;
        this.dateOpen = this.agentOpen = false;
        cx.notify();
      }, this.settingsOpen).on_mouse_down("left", (_, cx) => cx.stop_propagation()).tooltip("Usage settings")));
    box_h.child(this.renderRangeRow(t, data));
    if (this.period === "custom") box_h.child(div().truncate().tooltip(this.rangeLabel())
      .text_size(10).text_color(t.muted).child(this.rangeLabel()));
    box.child(box_h);
    const content = v_flex().id("usage-content").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10);
    if (!data) {
      content.child(div().id("usage-loading").text_color(t.muted).child("Loading usage…"));
    } else if (data.status === "unavailable") {
      content.child(this.renderUnavailable(data, t));
    } else if (data.status === "degraded") {
      content.child(this.renderDegraded(data, t));
      if (data.totals) content.child(this.renderDashboard(data, t));
    } else {
      content.child(this.renderDashboard(data, t));
    }
    const body = v_flex().relative().flex_1().min_h(0).child(content);
    if (this.dateOpen || this.agentOpen || this.settingsOpen) {
      const menu = this.dateOpen ? this.renderDateMenu(t)
        : this.agentOpen ? this.renderAgentMenu(t) : this.renderSyncSettings(t);
      body.child(v_flex().absolute().inset_0().px(10)
        .on_scroll_wheel((_, cx) => cx.stop_propagation())
        .child(div().id("usage-dismiss").absolute().inset_0().on_mouse_down("left", (_, cx) => {
          cx.stop_propagation();
          this.settingsOpen = this.dateOpen = this.agentOpen = false;
          cx.notify();
        }))
        .child(v_flex().id("usage-popover").min_h(0).max_h(this.dateOpen ? 366 : this.agentOpen ? 252 : 239)
          .overflow_y_scrollbar().p(8).rounded(8).gap(4).border_1().border_color(t.border).bg(t.popover)
          .on_mouse_down("left", (_, cx) => cx.stop_propagation()).child(menu)));
    }
    box.child(body);
    return box;
  }

  renderSyncSettings(t) {
    const row = (item) => button("usage-refresh-" + (item.ms || "manual"), item.ms ? item.ms / 1000 + "s" : "Manual", t,
      (cx) => this.setRefreshMs(item.ms, cx), item.ms === this.refreshMs);
    const choice = (key, values, selected, change) => h_flex().flex_none().flex_wrap().gap(3)
      .children(values.map(value => button("usage-" + key + "-" + value, value[0].toUpperCase() + value.slice(1), t, cx => {
        change(value);
        setShared("better-sidebar.usage." + key, value);
        cx.notify();
      }, value === selected)
        .when(key === "palette", el => el.border_b(2).border_color(
          value === "green" ? (t.ansi2 || t.accent) : value === "amber" ? (t.ansi3 || t.accent) : t.accent))));
    return v_flex().id("usage-sync-settings").flex_none().p(4).gap(6)
      .child(div().text_size(11).text_color(t.muted).child("Auto-sync while Usage is visible"))
      .child(h_flex().flex_none().flex_wrap().gap(4).items_center()
        .children(REFRESH_OPTIONS.map(row)))
      .child(div().text_size(11).text_color(t.muted).child("Activity chart"))
      .child(choice("chart", ["auto", "calendar", "dots", "bars"], this.style, value => { this.style = value; }))
      .child(div().text_size(11).text_color(t.muted).child("Chart color"))
      .child(choice("palette", ["accent", "green", "amber"], this.palette, value => { this.palette = value; }))
      .child(button("usage-breakdown-setting", (this.more ? "✓ " : "") + "Token breakdown", t,
        cx => this.toggleBreakdown(cx), this.more));
  }

  toggleBreakdown(cx) {
    this.more = !this.more;
    setShared("better-sidebar.usage.breakdown", this.more);
    cx.notify();
  }

  rangeLabel() {
    if (this.period === "custom") return this.customStart.replace("T", " ") + " → " + this.customEnd.replace("T", " ");
    return PERIOD_LABEL[this.period] || this.period;
  }

  renderRangeRow(t, data) {
    return h_flex().id("usage-range-row").flex_none().gap(6).items_center().flex_wrap()
      .child(this.renderDateDropdown(t))
      .child(this.renderAgentDropdown(t, data))
      .child(button("usage-recap", this.tab === "recap" ? "Overview" : "Recap", t,
        cx => this.setTab(this.tab === "recap" ? "logs" : "recap", cx), this.tab === "recap")
        .h(28).flex().items_center().rounded(6).border_1().border_color(t.border).tooltip("Review projects and sessions from local request logs"));
  }

  // Date range dropdown: presets plus a custom start/end pair (inclusive local dates).
  renderDateDropdown(t) {
    const open = this.dateOpen;
    const wrap = v_flex().id("usage-date-wrap").flex_none().gap(0).items_start();
    const trigger = h_flex().id("usage-date-trigger").flex_none().h(28).px(9).gap(6).rounded(6).items_center()
      .bg(open ? t.hover : t.chrome).border_1().border_color(t.border).cursor_pointer()
      .accessibility_label("Time range: " + this.rangeLabel())
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.dateOpen = !this.dateOpen;
        this.settingsOpen = false;
        if (this.dateOpen) this.editRange();
        this.agentOpen = false;
        cx?.notify?.();
      })
      .child(div().text_size(12).text_color(t.foreground).child(this.period === "custom" ? "Custom" : this.rangeLabel()))
      .child(div().text_size(10).text_color(t.muted).child(open ? "▴" : "▾"));
    return wrap.child(trigger);
  }

  editRange() {
    const now = new Date();
    const start = this.customStart || this.data?.start_date || dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
    const end = this.customEnd || dayKey(now);
    this.dateDraftStart.set_value(start.slice(0, 10));
    this.dateDraftEnd.set_value(end === "now" ? dayKey(now) : end.slice(0, 10));
    this.startTime.set_value(start.slice(11) || "00:00");
    this.endTime.set_value(end.slice(11) || now.toTimeString().slice(0, 5));
    this.timed = start.includes("T");
    this.follow = end === "now";
    this.editingEnd = false;
    this.month = parseDay(start.slice(0, 10));
    this.rangeError = "";
  }

  calendar(t) {
    const today = dayKey(new Date());
    const y = this.month.getFullYear(), m = this.month.getMonth();
    const move = (delta, cx) => { this.month = new Date(y, m + delta, 1); cx.notify(); };
    const first = new Date(y, m, 1).getDay();
    const a = this.dateDraftStart.value(), b = this.follow ? today : this.dateDraftEnd.value();
    const grid = v_flex().gap(2).flex_none().id("usage-calendar");
    grid.child(h_flex().flex_none().items_center()
      .child(button("usage-month-prev", "‹", t, cx => move(-1, cx)))
      .child(div().flex_1().text_center().text_size(12).child(dayKey(this.month).slice(0, 7)))
      .child(button("usage-month-next", "›", t, cx => move(1, cx), false, dayKey(new Date(y, m + 1, 1)) > today)));
    grid.child(h_flex().flex_none().children(["Su","Mo","Tu","We","Th","Fr","Sa"].map(
      day => div().flex_1().text_center().text_size(10).text_color(t.muted).child(day))));
    for (let week = 0; week < 6; week++) {
      const row = h_flex().flex_none().gap(2);
      for (let i = 0; i < 7; i++) {
        const d = new Date(y, m, week * 7 + i - first + 1);
        const key = dayKey(d), edge = key === a || key === b;
        row.child(div().id("usage-day-" + key).flex_1().h(21).rounded(4).text_center().text_size(11)
          .bg(edge ? t.accent + "24" : key > a && key < b ? t.accent + "0e" : t.popover)
          .text_color(key > today || d.getMonth() !== m ? t.dim : edge ? t.accent : t.foreground)
          .accessibility_label(key)
          .when(key <= today, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_, cx) => {
            if (this.editingEnd) {
              this.follow = false;
              this.dateDraftEnd.set_value(key);
            } else {
              this.dateDraftStart.set_value(key);
              if (key > b) this.dateDraftEnd.set_value(key);
            }
            this.editingEnd = !this.editingEnd;
            this.rangeError = "";
            cx.notify();
          })).child(String(d.getDate())));
      }
      grid.child(row);
    }
    return grid;
  }

  renderDateMenu(t) {
    const menu = v_flex().id("usage-date-menu").flex_none().gap(5);
    menu.child(h_flex().flex_none().flex_wrap().gap(3).children(PERIODS.map(p =>
      button("usage-window-" + p.id, p.label, t, cx => this.setPeriod(p.id, cx), this.period === p.id))));
    for (const end of [false, true]) {
      const date = end ? this.dateDraftEnd : this.dateDraftStart;
      const id = end ? "usage-date-end" : "usage-date-start";
      const locked = end && this.timed && this.follow;
      menu.child(h_flex().flex_none().items_center().gap(4)
        .child(button(id + "-pick", end ? "End" : "Start", t, cx => {
          this.editingEnd = end;
          this.month = parseCalendarDay(date.value()) || new Date();
          cx.notify();
        }, this.editingEnd === end))
        .when(locked, el => el.child(div().text_size(12).text_color(t.accent).child("Now")))
        .when(!locked, el => el.child(this.dateInput(id, date, t)))
        .when(!locked && this.timed, el => el.child(div().w(69).flex_none().flex().child(
          this.dateInput(id + "-time", end ? this.endTime : this.startTime, t)))));
    }
    menu.child(h_flex().flex_none().gap(4).flex_wrap()
      .child(button("usage-time", this.timed ? "✓ Time" : "+ Time", t, cx => {
        this.timed = !this.timed;
        this.follow = false;
        cx.notify();
      }, this.timed))
      .when(this.timed, el => el.child(button("usage-now", this.follow ? "✓ Follow now" : "Follow now", t,
        cx => { this.follow = !this.follow; cx.notify(); }, this.follow))));
    menu.child(this.calendar(t));
    if (this.rangeError) menu.child(div().text_size(11).text_color(t.blocked).child(this.rangeError));
    menu.child(h_flex().flex_none().gap(5).justify_end()
      .child(button("usage-date-cancel", "Cancel", t, cx => { this.dateOpen = false; cx.notify(); }))
      .child(button("usage-date-apply", "Apply", t, cx => {
        const start = this.dateDraftStart.value() + (this.timed ? "T" + this.startTime.value() : "");
        const end = this.follow ? "now" : this.dateDraftEnd.value() + (this.timed ? "T" + this.endTime.value() : "");
        if (!this.setPeriod("custom", cx, { start, end })) {
          this.rangeError = "Check dates and HH:mm times (up to 366 days).";
          cx.notify();
        }
      }, true)));
    return menu;
  }

  dateInput(id, state, t) {
    return div().id(id).flex_1().min_w(0).h(28).px(6).rounded(5).border_1().border_color(t.border)
      .bg(t.background)
      .child(Input.new(state).h_full().text_size(12).text_color(t.foreground));
  }

  // Agents dropdown: one row per agent CC Switch knows, with its icon; multi-select.
  renderAgentDropdown(t, data) {
    const open = this.agentOpen;
    const picked = this.apps;
    const label = picked.length === 0 ? "All agents"
      : picked.length === 1 ? appName(picked[0])
      : `${picked.length} agents`;
    const wrap = v_flex().id("usage-agent-wrap").flex_1().min_w(0).gap(0).items_start();
    const trigger = h_flex().id("usage-agent-trigger").w_full().min_w(0).h(28).px(9).gap(6).rounded(6).items_center()
      .bg(open ? t.hover : t.chrome).border_1().border_color(t.border).cursor_pointer()
      .accessibility_label("Agents: " + label).tooltip(picked.map(appName).join(", ") || label)
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.agentOpen = !this.agentOpen;
        this.settingsOpen = false;
        if (this.agentOpen) {
          this.menuApps = agentOptions(data, picked);
          this.menuScroll = ScrollHandle.new();
        }
        this.dateOpen = false;
        cx?.notify?.();
      })
      .children(picked.slice(0, 2).map((app) => div().flex_none().child(agentGlyph(app, 14, t))))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(label))
      .child(div().text_size(10).text_color(t.muted).child(open ? "▴" : "▾"));
    return wrap.child(trigger);
  }

  renderAgentMenu(t) {
    const picked = this.apps, allApps = this.menuApps;
    const menu = v_flex().id("usage-agent-menu").flex_none().gap(3).w_full()
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.());
    menu.child(h_flex().id("usage-agent-all").flex_none().h(26).px(7).rounded(5).gap(6).items_center()
      .bg(picked.length === 0 ? t.accent + "18" : t.chrome).cursor_pointer().hover((s) => s.bg(t.hover))
      .accessibility_label("All agents")
      .on_click((_e, cx) => { cx?.stop_propagation?.(); this.setApps([], cx, true); })
      .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(picked.length === 0 ? "✓" : ""))
      .child(div().text_size(12).text_color(picked.length === 0 ? t.foreground : t.muted).child("All agents")));
    const list = v_flex().id("usage-agent-list").flex_none().gap(1)
      .h(Math.min(168, allApps.length * 27)).overflow_y_scrollbar().track_scroll(this.menuScroll);
    for (const app of allApps) {
      const on = picked.includes(app);
      list.child(h_flex().id("usage-agent-option-" + app).flex_none().h(26).px(7).rounded(5).gap(6).items_center()
        .bg(on ? t.accent + "18" : t.chrome).cursor_pointer().hover((s) => s.bg(t.hover))
        .accessibility_label(appName(app))
        .on_click((_e, cx) => { cx?.stop_propagation?.(); this.toggleApp(app, cx); })
        .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(on ? "✓" : ""))
        .child(agentGlyph(app, 15, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(appName(app)))
        .child(div().flex_none().text_size(10).text_color(t.muted).child(app)));
    }
    menu.child(list);
    menu.child(h_flex().flex_none().gap(4).pt(2).mt(2).border_t(1).border_color(t.border)
      .child(button("usage-agent-clear", "Clear", t, (cx) => { this.setApps([], cx, true); }))
      .child(button("usage-agent-close", "Done", t, (cx) => { this.agentOpen = false; cx?.notify?.(); })));
    return menu;
  }

  renderUnavailable(data, t) {
    return v_flex().id("usage-state-unavailable").flex_none().p(10).rounded(8).gap(4)
      .bg(t.chrome).border_1().border_color(t.border)
      .child(div().font_semibold().text_color(t.blocked).child("Usage unavailable"))
      .child(div().text_size(12).text_color(t.muted).child(unavailableMessage(data.reason)))
      .child(div().text_size(10).text_color(t.muted).child("Reason: " + (data.reason || "unknown")));
  }

  renderDegraded(data, t) {
    const warnings = Array.isArray(data.warnings) && data.warnings.length
      ? " · " + data.warnings.join(" · ") : "";
    return v_flex().id("usage-state-degraded").flex_none().p(10).rounded(8).gap(4)
      .bg(t.chrome).border_1().border_color(t.border)
      .child(div().font_semibold().text_color(t.blocked).child("Usage degraded"))
      .child(div().text_size(12).text_color(t.muted).child(degradedMessage(data) + warnings))
      .child(div().text_size(10).text_color(t.muted).child("Reason: " + (data.reason || "unknown")));
  }

  renderDashboard(data, t) {
    const totals = data.totals || {};
    const dash = v_flex().id("usage-dashboard").flex_none().gap(10);

    if (data.mixed_semantics || numberOf(data.unknown_semantics_rows) > 0) {
      const unknown = numberOf(data.unknown_semantics_rows);
      dash.child(v_flex().id("usage-semantics-warning").flex_none().p(8).rounded(6).gap(2)
        .bg(t.chrome).border_1().border_color(t.border)
        .child(div().text_size(11).text_color(t.blocked).child("Mixed token semantics"))
        .child(div().text_size(10).text_color(t.muted).child(
          (unknown ? `${num(unknown)} row(s) had unknown semantics (treated as excluding cache read). ` : "") +
          "Input tokens are normalized before summing.")));
    }

    if (data.detail_only) dash.child(div().text_size(11).text_color(t.muted).child("Timed range · retained request logs only"));
    dash.child(this.renderHero(data, t));
    if (this.tab === "recap") {
      dash.child(this.renderRecap(data, t));
      return dash;
    }
    const style = this.style === "auto" ? (data.window === "all" ? "calendar" : "bars") : this.style;
    if (this.metric === "tokens") {
      dash.child(h_flex().id("usage-granularity").flex_none().items_center().gap(4)
        .child(div().flex_1().font_semibold().text_size(12).child("Token usage"))
        .child(button("usage-hour", "Hour", t, cx => this.setHourly(true, cx), this.hourly))
        .child(button("usage-day", "Day", t, cx => this.setHourly(false, cx), !this.hourly)));
    }
    dash.child(this.hourly ? this.renderHours(data, t) : renderActivity(data, this.metric, t, style, this.palette));
    dash.child(this.renderApps(data, t));
    dash.child(this.renderDetails(data, t));
    const providers = this.renderProviders(data, t);
    if (providers) dash.child(providers);

    const sources = data.sources || {};
    dash.child(div().text_size(10).text_color(t.muted).child(
      `Pricing-table cost estimate · Sources: rollups ${num(sources.rollup_days)} day(s) · logs ${num(sources.log_days)} day(s)` +
      (numberOf(sources.overlap_days_excluded) ? ` · overlap excluded ${num(sources.overlap_days_excluded)}` : "") +
      (data.start_date ? ` · ${data.start_date} → ${data.end_date}` : ` · up to ${data.end_date || ""}`)));
    return dash;
  }

  // KPI strip: Cost, Requests, Normalized tokens, Cache hit rate. Clicking a cell
  // picks the metric the trend chart or heatmap draws; the arrow expands the
  // tokens breakdown into a second row.
  renderHero(data, t) {
    const totals = data.totals || {};
    const requests = numberOf(totals.requests);
    const empty = requests === 0;
    const dash = "—";
    const apps = this.apps.length ? this.apps : (Array.isArray(data.by_app) ? data.by_app.map((a) => a.app_type) : []);
    const cacheWrite = cacheWriteState(apps);
    const rate = hitRateOf(totals);
    const cells = [
      ["usage-kpi-cost", "Cost", empty ? dash : money(totals.cost_usd, 2), "cost",
        `Pricing-table estimate · Full cost ${money(totals.cost_usd, 6)} · Zero-cost requests: ${num(totals.zero_cost_requests)}`],
      ["usage-kpi-requests", "Requests", empty ? dash : num(requests), "requests",
        `Non-200: ${num(totals.non_200_requests)} (${hitPercent(totals.non_200_ratio)})`],
      ["usage-kpi-tokens", "Normalized tokens", empty ? dash : compact(realTokens(totals)), "tokens",
        `In ${compact(totals.total_input_tokens)} (cache read ${compact(totals.cache_read_tokens)}) · Out ${compact(totals.output_tokens)} · ` +
        `${num(realTokens(totals))} tokens\n${TOKEN_BREAKDOWN}`],
      ["usage-kpi-cache", "Cache hit rate", empty || rate === null ? dash : hitPercent(rate), "hitRate",
        `${hitPercent(rate ?? 0)} = ${HIT_RATE_HELP}`],
    ];
    const grid = items => {
      const row = children => h_flex().flex_none().gap(8).children(children);
      return this.narrow ? v_flex().flex_none().gap(6).child(row(items.slice(0, 2))).child(row(items.slice(2)))
        : row(items);
    };
    const strip = grid(cells.map(([id, label, value, metric, tip]) => {
      const on = this.metric === metric;
      return v_flex().id(id).flex_1().min_w(0).h(70).justify_between().p(7).rounded(8).gap(2)
        .bg(on ? t.accent + "10" : t.chrome).border_1().border_color(on ? t.accent : t.border)
        .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); this.setMetric(metric, cx); })
        .child(div().text_size(10).font_medium().text_color(on ? t.accent : t.muted).child(label))
        .child(div().truncate().text_size(value.length > 7 ? 12 : 15).font_semibold().text_color(t.foreground).child(value));
    }));
    const sub = this.more ? grid([
        ["Fresh input", compact(totals.uncached_input_tokens)],
        ["Output", compact(totals.output_tokens)],
        ["Cache write", cacheWrite === "na" ? "N/A" : compact(totals.cache_creation_tokens)],
        ["Cache read", compact(totals.cache_read_tokens)],
      ].map(([label, value], i) => v_flex().id("usage-kpi-more-" + i).flex_1().min_w(0).h(62).justify_between().p(7).rounded(6).gap(2)
        .bg(t.background).border_1().border_color(t.border)
        .child(div().text_size(10).text_color(t.muted).child(label))
        .child(div().text_size(13).text_color(cacheWrite === "na" && i === 2 ? t.dim : t.foreground).child(value)))).id("usage-kpi-more") : null;
    return v_flex().id("usage-hero").flex_none().gap(6)
      .on_size_change(({ width }, cx) => {
        const narrow = width < 316 || (width < 420 && cells.some(cell => cell[2].length > 7));
        if (this.narrow !== narrow) { this.narrow = narrow; cx.notify(); }
      }).child(strip).when(Boolean(sub), (el) => el.child(sub))
      .child(h_flex().flex_none().justify_center()
        .child(button("usage-kpi-toggle", this.more ? "Show less ⌃" : "Token breakdown ⌄", t,
          (cx) => { this.toggleBreakdown(cx); })));
  }

  renderHours(data, t) {
    const rows = Array.isArray(data.hourly) ? data.hourly : [];
    const box = v_flex().id("usage-hours").flex_none().min_w(0).p(10).gap(7)
      .bg(t.chrome).border_1().border_color(t.border).rounded(8);
    const note = message => div().text_size(10).text_color(t.muted).child(message);
    if (!rows.length) return box.child(note(this.busy ? "Loading hourly usage…" :
      "No retained request logs in this range. Daily rollups have no hour."));
    const days = [...new Set(rows.map(r => r.hour.slice(0, 10)))].sort();
    const day = days.includes(this.hourDay) ? this.hourDay : days[days.length - 1];
    const index = days.indexOf(day);
    const move = (step, cx) => { this.hourDay = days[index + step]; cx.notify(); };
    const slots = Array(24).fill(null);
    for (const row of rows) if (row.hour.startsWith(day)) slots[Number(row.hour.slice(11, 13))] = row;
    const values = slots.map(r => r ? realTokens(r) : 0);
    const max = Math.max(...values);
    const peak = values.lastIndexOf(max);
    const stamp = h => String(h).padStart(2, "0") + ":00";
    const tint = this.palette === "green" ? t.ansi2 : this.palette === "amber" ? t.ansi3 : t.accent;
    const color = tint || t.accent;
    box.child(h_flex().items_center().gap(5)
      .child(button("usage-prev-hour-day", "‹", t, cx => move(-1, cx), false, index === 0).tooltip("Previous active day"))
      .child(div().flex_1().text_center().font_medium().child(day))
      .child(button("usage-next-hour-day", "›", t, cx => move(1, cx), false, index === days.length - 1).tooltip("Next active day")));
    box.child(h_flex().flex_wrap().gap(8).items_center()
      .child(div().font_semibold().child(compact(values.reduce((sum, v) => sum + v, 0)) + " tok"))
      .child(note(max ? "Peak " + stamp(peak) + " · " + compact(max) : "No tokens recorded")));
    box.child(h_flex().w_full().flex_none().min_w(0).h(70).gap(2).items_end()
      .children(slots.map((r, h) => {
        const tip = stamp(h) + (r ? " · " + num(values[h]) + " tok · " + num(r.requests) + " req" +
          "\nFresh " + num(r.uncached_input_tokens) + " · Output " + num(r.output_tokens) +
          "\nCache read " + num(r.cache_read_tokens) + " · Write " + num(r.cache_creation_tokens) : " · No request logs");
        return div().id("usage-hour-slot-" + h).flex_1().min_w(0).h(70).flex().flex_col().justify_end()
          .tooltip(tip).accessibility_label(tip)
          .child(div().w_full().rounded(2).h(Math.max(2, Math.round(values[h] * 68 / (max || 1))))
            .bg(values[h] ? (h === peak ? color : color + "aa") : t.border));
      })));
    box.child(h_flex().justify_between().children(["00", "06", "12", "18", "23"].map(note)));
    box.child(note("Local time · Retained logs only" + (data.hourly_truncated ? " · Latest 168 active hours" : "")));
    return box;
  }

  renderApps(data, t) {
    const byApp = Array.isArray(data.by_app) ? data.by_app : [];
    const filter = this.apps.length ? ` · ${this.apps.map((a) => appName(a)).join(", ")}` : "";
    return section(t, `By app type${filter}`, byApp.length
      ? byApp.map((a) => {
        const app = a.app_type || "";
        return metricRow("usage-app-row-" + (app || "unknown"), appName(app || "unknown"),
          [`${num(a.requests)} req`, `${compact(realTokens(a))} tok`, money(a.cost_usd)], t,
          agentGlyph(app, 14, t));
      })
      : [div().text_size(11).text_color(t.muted).child("No usage in this window.")], "usage-section-apps");
  }

  renderRecap(data, t) {
    const recap = data.recap;
    const box = v_flex().id("usage-projects").flex_none().gap(7);
    const note = text => div().text_size(11).text_color(t.muted).child(text);
    const totals = row => [num(row.requests) + " req", compact(row.tokens) + " tok", money(row.cost_usd)].join(" · ");
    const stamp = seconds => {
      if (!seconds) return "—";
      const d = new Date(seconds * 1000);
      return dayKey(d) + " " + d.toTimeString().slice(0, 5);
    };
    const quantity = (n, label) => num(n) + " " + label + (n === 1 ? "" : "s");
    const days = (data.daily || []).filter(day => day.requests > 0);
    const peak = days.reduce((best, d) => !best || d.requests >= best.requests ? d : best, null);
    box.child(h_flex().items_center().flex_none().gap(6)
      .child(div().w(3).h(14).rounded(2).bg(t.accent))
      .child(div().text_size(14).font_semibold().child("Development recap")));
    if (peak) box.child(note(quantity(days.length, "active day") + " · Peak " + peak.date + " · " + quantity(peak.requests, "request")));
    if (!Array.isArray(recap?.projects)) {
      return box.child(note(this.busy ? "Matching local sessions…" : "Project metadata unavailable."));
    }
    const projects = recap.projects;
    const count = projects.reduce((n, project) => n + project.sessions.length, 0);
    const matched = recap.log_requests - recap.unmatched_requests;
    const coverage = recap.log_requests ? Math.round(100 * matched / recap.log_requests) + "%" : "—";
    const summary = h_flex().flex_none().gap(6);
    for (const [label, value] of [["Projects", projects.length], ["Sessions", count], ["Matched", coverage]]) {
      summary.child(v_flex().flex_1().min_w(0).rounded(6).gap(2).p(8).bg(t.chrome)
        .child(div().text_size(10).text_color(t.muted).child(label))
        .child(div().text_size(14).font_semibold().child(String(value))));
    }
    box.child(summary);
    box.child(note(num(matched) + " of " + num(recap.log_requests) + " logged requests · " +
      num(recap.unmatched_requests) + " unassigned"));
    box.child(div().text_size(10).text_color(t.muted).child("Shares use logged requests only. Daily rollups excluded."));
    if (recap.truncated) box.child(note("Limited to the most active sessions. Remaining requests are unassigned."));
    if (!projects.length) return box.child(note("No matching local Codex or Claude Code sessions for this range."));
    projects.slice(0, this.projectLimit).forEach((project, index) => {
      const open = this.expandedProject === project.path;
      const id = "usage-project-" + index;
      const share = 100 * project.requests / Math.max(1, recap.log_requests);
      const color = [t.accent, t.ansi2, t.ansi3, t.ansi5][index % 4] || t.accent;
      const card = v_flex().flex_none().gap(7).p(10).rounded(8).bg(t.chrome)
        .border_1().border_color(open ? t.accent : t.border);
      const name = project.path.split(/[\\/]/).filter(Boolean).pop() || project.path;
      card.child(v_flex().id(id).flex_none().gap(3).cursor_pointer().tooltip(project.path)
        .on_click((_, cx) => {
          this.expandedProject = open ? null : project.path;
          this.sessionLimit = 10;
          cx.notify();
        })
        .child(h_flex().items_center().gap(5)
          .child(div().text_color(t.muted).child(open ? "▾" : "▸"))
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(name))
          .child(div().text_size(10).text_color(t.muted).child(quantity(project.sessions.length, "session")))
          .child(div().font_semibold().text_size(12).child(share.toFixed(1) + "%")))
        .child(div().truncate().text_size(10).text_color(t.muted).child(project.path))
        .child(div().w_full().h(4).rounded(2).bg(t.border).my(3)
          .child(div().id(id + "-share").h(4).rounded(2).w(share.toFixed(2) + "%").bg(color)))
        .child(note(totals(project))));
      if (open) {
        for (const session of project.sessions.slice(0, this.sessionLimit)) {
          card.child(v_flex().flex_none().gap(3).border_t(1).border_color(t.border).pt(6)
            .child(h_flex().items_center().gap(5)
              .child(agentGlyph(session.app_type, 14, t))
              .child(div().flex_1().min_w(0).truncate().tooltip(session.id).text_size(12).text_color(t.accent)
                .child(appName(session.app_type) + " · " + session.id)))
            .child(note(stamp(session.first) + " → " + stamp(session.last)))
            .child(note(totals(session))));
        }
        if (project.sessions.length > this.sessionLimit) card.child(button(id + "-more", "More sessions", t,
          cx => { this.sessionLimit += 10; cx.notify(); }));
      }
      box.child(card);
    });
    if (projects.length > this.projectLimit) box.child(button("usage-more-projects", "More projects", t,
      cx => { this.projectLimit += 12; cx.notify(); }));
    return box;
  }

  renderDetails(data, t) {
    const tally = {
      logs: numberOf(data.totals?.requests),
      providers: Array.isArray(data.by_provider) ? data.by_provider.length : 0,
      models: Array.isArray(data.top_models) ? data.top_models.length : 0,
    };
    const tabs = h_flex().id("usage-tabs").flex_none().gap(4).items_center().flex_wrap().pb(6).border_b(1).border_color(t.border)
      .children(TABS.map((tab) => button("usage-tab-" + tab.id, `${tab.label} ${num(tally[tab.id])}`, t,
        (cx) => this.setTab(tab.id, cx), this.tab === tab.id)));
    const panel = v_flex().id("usage-tab-panel").flex_none().gap(4);
    if (this.tab === "models") panel.child(this.renderModels(data, t));
    else if (this.tab === "providers") panel.child(this.renderProviderStats(data, t));
    else panel.child(this.renderLogs(data, t));
    return v_flex().id("usage-section-details").flex_none().p(10).rounded(8).gap(6)
      .bg(t.chrome).border_1().border_color(t.border)
      .child(tabs).child(panel);
  }

  renderModels(data, t) {
    const models = Array.isArray(data.top_models) ? data.top_models : [];
    const list = v_flex().id("usage-models").flex_none().gap(6);
    if (!models.length) return list.child(div().text_size(11).text_color(t.muted).child("No model data."));
    const max = Math.max(1e-9, ...models.map((m) => realTokens(m)));
    return list.children(models.map((m, i) => v_flex().id("usage-model-" + i).flex_none().gap(2)
      .child(metricRow("usage-model-row-" + i, m.model || "unknown",
        [`${num(m.requests)} req`, `${compact(realTokens(m))} tok`, money(m.cost_usd)], t))
      .child(h_flex().id("usage-model-bar-" + i).flex_none().h(3).rounded(2).bg(t.border)
        .child(div().h(3).rounded(2).bg(m.app_type && APP_META[m.app_type]?.color ? APP_META[m.app_type].color : t.accent)
          .w(Math.max(2, Math.round(200 * realTokens(m) / max)))))));
  }

  renderProviderStats(data, t) {
    const rows = Array.isArray(data.by_provider) ? data.by_provider : [];
    const list = v_flex().id("usage-provider-stats").flex_none().gap(5);
    if (!rows.length) return list.child(div().text_size(11).text_color(t.muted).child("No provider data."));
    const providers = Array.isArray(data.providers) ? data.providers : [];
    return list.children(rows.map((r, i) => {
      const known = findProvider(providers, r);
      const app = r.app_type || known?.app_type || "";
      const name = maskProviderName(known?.name || r.provider_id || "Provider");
      return metricRow("usage-provider-stat-" + i, name,
        [`${num(r.requests)} req`, `${compact(realTokens(r))} tok`, money(r.cost_usd)], t,
        app ? agentGlyph(app, 14, t) : null);
    }));
  }

  renderLogs(data, t) {
    const logs = Array.isArray(data.recent_logs) ? data.recent_logs : [];
    const list = v_flex().id("usage-logs").flex_none().gap(2);
    if (!logs.length) return list.child(div().text_size(11).text_color(t.muted).child("No requests in this window."));
    const head = h_flex().id("usage-log-head").flex_none().gap(6).text_size(10).text_color(t.muted).py(2)
      .child(div().w(44).flex_none().child("Time"))
      .child(div().w(18).flex_none())
      .child(div().flex_1().min_w(0).child("Model / Provider"))
      .child(div().flex_none().w(64).text_right().child("Tokens"))
      .child(div().flex_none().w(64).text_right().child("Cost"));
    let lastDay = "";
    const rows = logs.flatMap((log, i) => {
      const app = log.app_type || "";
      const time = log.created_at ? new Date(numberOf(log.created_at) * 1000) : null;
      const hhmm = time ? String(time.getHours()).padStart(2, "0") + ":" + String(time.getMinutes()).padStart(2, "0") : "—";
      const ok = numberOf(log.status_code) >= 200 && numberOf(log.status_code) < 300;
      const estimate = Boolean(log.source && log.source !== "proxy");
      const speed = finiteOrNull(log.output_tps);
      const ttft = finiteOrNull(log.ttft_ms ?? log.first_token_ms);
      const hit = finiteOrNull(log.cache_hit_rate);
      const timing = ttft === null || ttft < 0 ? "—" : (estimate ? "≈" : "") + duration(ttft);
      const rate = speed === null ? "—" : (estimate ? "≈" : "") + speed.toFixed(1) + " tok/s";
      const cache = hit === null ? "—" : hit >= 1 ? "100%" : (Math.floor(hit * 1000) / 10).toFixed(1) + "%";
      const detail = [
        `${appName(app)} · ${log.model || "unknown"}`,
        `${log.source || "proxy"} · status ${log.status_code ?? "?"}${ok ? "" : " (failed)"}`,
        `in ${num(log.uncached_input_tokens)} · cache write ${num(log.cache_creation_tokens)} · cache read ${num(log.cache_read_tokens)} · out ${num(log.output_tokens)}`,
        "Latency " + duration(log.latency_ms),
        "TTFT " + timing + " · Output " + rate + " · Cache hit " + cache,
        estimate ? "Session timing is estimated and includes the initial wait." : "Speed excludes the wait for the first token.",
        `cost ${money(log.cost_usd, 6)}${numberOf(log.cost_usd) === 0 ? " (zero-cost)" : ""}`,
      ].join("\n");
      const day = time ? dayKey(time) : "";
      const dailyHeader = day && day !== lastDay && data.start_date !== data.end_date;
      lastDay = day;
      const line = h_flex().id("usage-log-" + i).flex_none().gap(6).items_center().tooltip(detail).text_size(11)
        .py(3).rounded(4).hover(el => el.bg(t.hover))
        .when(!ok, (el) => el.rounded(4).bg(t.blocked + "18"))
        .child(div().w(44).flex_none().text_color(t.muted).child(hhmm))
        .child(div().w(18).flex_none().child(agentGlyph(app, 14, t)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(log.model || "unknown"))
        .child(div().flex_none().w(64).text_right().text_color(t.muted).child(compact(realTokens(log))))
        .child(div().flex_none().w(64).text_right().text_color(numberOf(log.cost_usd) === 0 ? t.dim : t.foreground)
          .child(money(log.cost_usd, numberOf(log.cost_usd) < 0.01 ? 4 : 2)));
      const block = v_flex().id("usage-request-" + i).flex_none().gap(2).pb(5).border_b(1).border_color(t.border)
        .child(line)
        .child(h_flex().id("usage-log-metrics-" + i).flex_wrap().gap(8).text_size(10).text_color(t.muted).tooltip(detail)
          .child(div().child("TTFT " + timing))
          .child(div().child("Output " + rate))
          .child(div().child("Cache hit " + cache)));
      return dailyHeader ? [
        div().id("usage-log-date-" + day).flex_none().pt(4).pb(2).font_medium().text_size(10).text_color(t.accent).child(day),
        block,
      ] : [block];
    });
    const note = data.recent_logs_truncated
      ? `Latest ${logs.length} of ${num(data.totals?.requests)} requests (totals include all of them).` : null;
    return list.child(head).children(rows).when(Boolean(note), (el) => el.child(div().text_size(10).text_color(t.muted).child(note)));
  }

  renderProviders(data, t) {
    const providers = Array.isArray(data.providers) ? data.providers : [];
    if (!providers.length) return null;
    const spends = providerSpends(providers, data.by_provider);
    const rows = providers.filter(p => !this.apps.length || this.apps.includes(p.app_type)).map((p) => {
      const id = p.app_type + ":" + p.id;
      const name = maskProviderName(p.name ?? p.id ?? "Provider");
      const healthy = p.is_healthy === true ? "Healthy" + (p.consecutive_failures ? " · " + num(p.consecutive_failures) + " failed" : "")
        : p.is_healthy === false
          ? "Unhealthy" + (numberOf(p.consecutive_failures) ? ` · ${num(p.consecutive_failures)} failures` : "")
          : "Health unknown";
      const healthColor = p.is_healthy === true ? t.accent : p.is_healthy === false ? t.blocked : t.dim;
      const daily = finiteOrNull(p.limit_daily_usd);
      const monthly = finiteOrNull(p.limit_monthly_usd);
      const spendRow = spends.get(p);
      const spend = spendRow ? finiteOrNull(spendRow.cost_usd) : null;
      const budgets = [];
      if (daily !== null) budgets.push(budgetRow(id, "daily", "Daily limit", daily, spend, t));
      if (monthly !== null) budgets.push(budgetRow(id, "monthly", "Monthly limit", monthly, spend, t));
      return v_flex().id("usage-provider-" + id).flex_none().p(7).rounded(6).gap(3)
        .bg(t.background).border_1().border_color(t.border)
        .child(h_flex().flex_none().gap(6).items_center()
          .when(Boolean(p.app_type), (el) => el.child(agentGlyph(p.app_type, 14, t)))
          .child(div().flex_1().min_w(0).truncate().tooltip(name).font_medium().child(name))
          .child(div().flex_none().text_size(10).text_color(healthColor).tooltip([
            "CC Switch routing health · not a live probe",
            "Consecutive failures: " + (p.consecutive_failures ?? "—"),
            "Last success: " + (p.last_success_at || "—"), "Last failure: " + (p.last_failure_at || "—"),
            "Updated: " + (p.updated_at || "—"),
          ].join("\n")).child(healthy)))
        .when(Boolean(p.app_type || p.is_current), (el) => el.child(div().text_size(10).text_color(t.muted).child(
          [p.app_type, p.is_current ? "current" : null].filter(Boolean).join(" · "))))
        .when(budgets.length > 0, (el) => el.child(v_flex().id("usage-budget-" + id).flex_none().gap(3)
          .children(budgets)));
    });
    if (!rows.length) return null;
    return section(t, `Providers · ${PERIOD_LABEL[this.period] || this.period} window`, rows, "usage-section-providers");
  }
}

let grid = null;
