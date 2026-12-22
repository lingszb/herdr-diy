// Read-only Usage panel, modelled on CC Switch's Usage page: a range dropdown with
// custom dates, a multi-select agents dropdown with CC Switch's icons, KPI strip
// that picks the trend metric, a daily bar chart or (All) a heatmap, and
// Logs / Providers / Models tabs.
// Data comes from usage_stats.py through `exec`; this view never touches the
// database or any auth file itself.
import { div, svg } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, layout, run, setShared, shared, theme, window } from "herdr";
import { findNode } from "./find-node.js";

const PERIODS = [
  { id: "today", label: "Today" },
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
  cost: "Cost · pricing-table estimate",
  requests: "Requests",
  tokens: "Normalized tokens",
  hitRate: "Cache hit rate",
};
// Apps whose session import stores no cache writes: a 0 there means "not reported".
const NO_CACHE_WRITE_APPS = new Set(["gemini", "grokbuild"]);
const PARTIAL_CACHE_WRITE_APPS = new Set(["pi", "omp", "mcode", "kimi", "workbuddy", "codebuddy"]);
const DAY_MS = 24 * 60 * 60 * 1000;
const BAR_LIMIT = 30;
const TREND_H = 48;
const BUDGET_W = 120;
const HEAT_WEEKS = 18;
const TOKEN_BREAKDOWN = "All = Fresh input + Output + Cache write + Cache read; providers that report input inclusive of cache read are normalized first.";
const HIT_RATE_HELP = "Cache read ÷ (Fresh input + Cache write + Cache read).";

const EMAIL = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

// App types as CC Switch names them, with the icons copied from CC Switch v4.0.60
// (src/icons/extracted). "mono" icons follow the theme's text colour.
const AGENT_ICON = "mods/better-sidebar/icons/agents/";
const APP_META = {
  claude: { name: "Claude Code", icon: AGENT_ICON + "claude.svg" },
  "claude-desktop": { name: "Claude Desktop", icon: AGENT_ICON + "claude.svg" },
  codex: { name: "Codex", icon: AGENT_ICON + "codex.svg", mono: true },
  gemini: { name: "Gemini CLI", icon: AGENT_ICON + "gemini.svg" },
  grokbuild: { name: "Grok Build" },
  opencode: { name: "OpenCode" },
  openclaw: { name: "OpenClaw", icon: AGENT_ICON + "openclaw.svg" },
  hermes: { name: "Hermes" },
  pi: { name: "Pi" },
  mcode: { name: "MiniMax Code", icon: AGENT_ICON + "mcode.svg" },
  kimi: { name: "Kimi Code", icon: AGENT_ICON + "kimi.svg", mono: true },
  dsh: { name: "DeepSeek Harness", icon: AGENT_ICON + "dsh.svg", mono: true },
  qoder: { name: "Qoder CLI", icon: AGENT_ICON + "qoder.svg", mono: true },
  agy: { name: "Antigravity", icon: AGENT_ICON + "agy.svg" },
  omp: { name: "Oh My Pi" },
  copilot: { name: "GitHub Copilot CLI", icon: AGENT_ICON + "copilot.svg", mono: true },
  workbuddy: { name: "WorkBuddy" },
  codebuddy: { name: "CodeBuddy CLI" },
  zcode: { name: "ZCode" },
};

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

export function appName(app) {
  return APP_META[app]?.name ?? (app || "Unknown");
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

export function metricValue(metric, row) {
  if (metric === "cost") return numberOf(row.cost_usd);
  if (metric === "requests") return numberOf(row.requests);
  if (metric === "hitRate") return hitRateOf(row);
  return realTokens(row);
}

function metricText(metric, value) {
  if (value === null || value === undefined) return "—";
  if (metric === "cost") return money(value, value !== 0 && Math.abs(value) < 0.01 ? 4 : 2);
  if (metric === "hitRate") return hitPercent(value);
  return compact(value);
}

function dayKey(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

// Window length in days; null for All (and for a custom range, which brings its own dates).
function windowDays(period) {
  return { today: 1, "7d": 7, "14d": 14, "30d": 30, all: null, custom: null }[period] ?? null;
}

// YYYY-MM-DD of a Date in local time.
export function isoDay(d) {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? dayKey(d) : "";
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

function sameRange(a, b) {
  if (!a || !b) return !a && !b;
  return a.start === b.start && a.end === b.end;
}

// A dense day series for the window: every calendar day from the start (or the
// earliest day with data for All) through the end, missing days filled with zeros.
export function daySeries(data, metricOf = "tokens") {
  const byDay = new Map((Array.isArray(data?.daily) ? data.daily : []).map((d) => [d.date, d]));
  const endText = data?.end_date || dayKey(new Date());
  const days = windowDays(data?.window);
  let startText = data?.start_date || null;
  if (startText) {
    // An All window up to the present: a year at most keeps the bars readable.
  } else {
    const first = [...byDay.keys()].sort()[0];
    if (!first) return [];
    const endDate = parseDay(endText) ?? parseDay(first);
    const limit = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - 364);
    startText = first < dayKey(limit) ? dayKey(limit) : first;
  }
  const start = parseDay(startText);
  const end = parseDay(endText) ?? start;
  if (!start || !end || start > end) return [];
  const out = [];
  for (let t = start.getTime(); t <= end.getTime() && out.length < 400; t += DAY_MS) {
    const key = dayKey(new Date(t));
    const stat = byDay.get(key);
    out.push({ date: key, stat, value: stat ? metricValue(metricOf, stat) : 0 });
  }
  return out;
}

export function seriesFor(data, metric) {
  return daySeries(data, metric);
}

// Quantile thresholds for the heatmap's four colour levels, like CC Switch's.
export function heatThresholds(values) {
  const sorted = values.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (!sorted.length) return [Infinity, Infinity, Infinity];
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return [at(0.25), at(0.5), at(0.75)];
}

export function heatLevel(value, thresholds) {
  if (value === null || value === undefined) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

// GitHub-style calendar: columns are weeks (Monday first), the last column holds today.
export function heatGrid(endText, states, weeks = HEAT_WEEKS) {
  const end = parseDay(endText) || new Date();
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  const weekday = (endDay.getDay() + 6) % 7; // Monday = 0
  const lastMonday = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - weekday);
  const firstMonday = new Date(lastMonday.getFullYear(), lastMonday.getMonth(), lastMonday.getDate() - (weeks - 1) * 7);
  const values = [];
  for (let t = firstMonday.getTime(); t <= endDay.getTime(); t += DAY_MS) {
    values.push(states.get(dayKey(new Date(t))));
  }
  const thresholds = heatThresholds(values);
  const columns = [];
  for (let w = 0; w < weeks; w++) {
    const column = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(firstMonday.getFullYear(), firstMonday.getMonth(), firstMonday.getDate() + w * 7 + d);
      if (date > endDay) break;
      const key = dayKey(date);
      const value = states.get(key);
      column.push({ date: key, value, level: heatLevel(value, thresholds) });
    }
    columns.push(column);
  }
  return columns;
}

function appIcon(app, size, color) {
  const meta = APP_META[app];
  if (!meta?.icon) return null;
  return svg(meta.icon).size(size).flex_none().text_color(meta.mono ? color : (meta.color || color));
}

// Icon when Herdr ships one for the app; otherwise the app's initial in a small badge.
function appGlyph(app, size, t) {
  const icon = appIcon(app, size, t.muted);
  if (icon) return icon;
  const label = appName(app);
  return div().size(size).flex_none().flex().items_center().justify_center().rounded(4)
    .bg(t.raised).text_size(Math.max(8, Math.round(size * 0.68))).font_semibold().text_color(t.muted)
    .child(label.slice(0, 1).toUpperCase());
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
      .child(div().flex_1().min_w(0).text_size(11).font_medium().text_color(t.dim).child(title))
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

function hex(value, fallback = "#000000") {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}/.test(value) ? value.slice(0, 7) : fallback;
}

// Heat levels: the accent, lighter and lighter toward the panel background.
export function heatColors(t) {
  const a = hex(t.accent, "#4a9eff");
  const bg = hex(t.background, "#1e1e1e");
  const mix = (weight) => "#" + [1, 3, 5].map((i) =>
    Math.round(parseInt(bg.slice(i, i + 2), 16) +
      (parseInt(a.slice(i, i + 2), 16) - parseInt(bg.slice(i, i + 2), 16)) * weight)
      .toString(16).padStart(2, "0")).join("");
  return [null, mix(0.28), mix(0.48), mix(0.72), mix(1)];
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
    this.dateDraftStart = InputState.new({ placeholder: "YYYY-MM-DD" });
    this.dateDraftEnd = InputState.new({ placeholder: "YYYY-MM-DD" });
    const seeded = customRange(isoDay(new Date(Date.now() - 6 * DAY_MS)), isoDay(new Date()));
    if (seeded) {
      this.dateDraftStart.set_value(seeded.start);
      this.dateDraftEnd.set_value(seeded.end);
    }
    this.agentOpen = false;
    this.metric = "tokens";
    this.tab = "logs";
    this.more = false;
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
      const picked = customRange(range?.start ?? this.customStart, range?.end ?? this.customEnd);
      if (!picked) return false;
      start = picked.start;
      end = picked.end;
    }
    if (period === this.period && start === this.customStart && end === this.customEnd) {
      if (this.dateOpen) { this.dateOpen = false; cx.notify(); }
      return true;
    }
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
    cx.notify();
  }

  setTab(tab, cx) {
    this.tab = tab;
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
      (period !== "custom" || (d.start_date === range.start && d.end_date === range.end)) &&
      sameApps(d.app_filter ?? [], apps);
    const previous = matches(this.data) && this.data.totals ? this.fingerprint : null;
    const args = [
      "-I", "-B", "-X", "utf8",
      home + "/mods/better-sidebar/usage_stats.py",
      "--window", period,
    ];
    if (range) args.push("--start", range.start, "--end", range.end);
    for (const app of apps) args.push("--app", app);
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

  back() {
    const prev = shared("better-sidebar.usage.previous");
    run("layout.select", { stack: "panel-body", child: prev || "files" });
    if (!prev) run("layout.hide", { id: "panel" });
  }

  render() {
    const t = theme();
    const data = this.data;
    const box = v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_mouse_down("left", (_e, cx) => {
        // A click anywhere else folds the dropdowns; their own triggers stop propagation.
        if (!this.dateOpen && !this.agentOpen) return;
        this.dateOpen = false;
        this.agentOpen = false;
        cx?.notify?.();
      });

    const since = agoText(this.checkedAt);
    const box_h = v_flex().flex_none().p(12).gap(8).border_b(1).border_color(t.border);
    box_h.child(h_flex().flex_none().items_center().gap(6)
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(15).child("Usage"))
      .child(div().id("usage-synced").flex_none().text_size(11).text_color(t.dim)
        .child(this.busy ? "Syncing…" : since ? `Synced ${since}` : "Not synced yet"))
      .child(button("usage-refresh", this.busy ? "…" : "↻", t, (cx) => this.refresh(cx), false, this.busy)
        .tooltip(this.refreshMs > 0 ? `Refresh now · auto ${refreshLabel(this.refreshMs).toLowerCase()}` : "Refresh now"))
      .child(button("usage-settings", "⚙", t, (cx) => { this.settingsOpen = !this.settingsOpen; cx.notify(); }, this.settingsOpen))
        .tooltip("Sync settings")
      .child(button("usage-back", "Back", t, () => this.back())));
    if (this.settingsOpen) box_h.child(this.renderSyncSettings(t));
    box_h.child(this.renderRangeRow(t, data));
    box.child(box_h);

    const content = v_flex().id("usage-content").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10);
    if (!data) {
      content.child(div().id("usage-loading").text_color(t.dim).child("Loading usage…"));
    } else if (data.status === "unavailable") {
      content.child(this.renderUnavailable(data, t));
    } else if (data.status === "degraded") {
      content.child(this.renderDegraded(data, t));
      if (data.totals) content.child(this.renderDashboard(data, t));
    } else {
      content.child(this.renderDashboard(data, t));
    }
    box.child(content);
    return box;
  }

  renderSyncSettings(t) {
    const row = (item) => button("usage-refresh-" + (item.ms || "manual"), item.label, t,
      (cx) => this.setRefreshMs(item.ms, cx), item.ms === this.refreshMs);
    return v_flex().id("usage-sync-settings").flex_none().p(8).rounded(7).gap(4)
      .bg(t.chrome).border_1().border_color(t.border)
      .child(div().text_size(11).text_color(t.dim).child("Auto-sync while Usage is visible"))
      .child(h_flex().flex_none().flex_wrap().gap(4).items_center()
        .children(REFRESH_OPTIONS.map(row)));
  }

  rangeLabel() {
    if (this.period === "custom") return `${this.customStart} → ${this.customEnd}`;
    return PERIOD_LABEL[this.period] || this.period;
  }

  renderRangeRow(t, data) {
    return h_flex().id("usage-range-row").flex_none().gap(6).items_center().flex_wrap()
      .child(this.renderDateDropdown(t))
      .child(this.renderAgentDropdown(t, data));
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
        this.agentOpen = false;
        cx?.notify?.();
      })
      .child(div().text_size(12).text_color(t.foreground).child(this.rangeLabel()))
      .child(div().text_size(10).text_color(t.dim).child(open ? "▴" : "▾"));
    wrap.child(trigger);
    if (!open) return wrap;
    const menu = v_flex().id("usage-date-menu").flex_none().mt(4).p(6).gap(2).rounded(8)
      .bg(t.popover).border_1().border_color(t.border).w(220)
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.());
    for (const p of PERIODS) {
      const on = p.id === this.period;
      menu.child(h_flex().id("usage-window-" + p.id).flex_none().h(26).px(7).rounded(5).gap(6).items_center()
        .bg(on ? t.accent + "18" : t.chrome).cursor_pointer().hover((s) => s.bg(t.hover))
        .accessibility_label(`Time range ${p.label}`)
        .on_click((_e, cx) => { cx?.stop_propagation?.(); this.setPeriod(p.id, cx); })
        .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(on ? "✓" : ""))
        .child(div().text_size(12).text_color(on ? t.foreground : t.muted).child(p.label)));
    }
    const picked = customRange(this.dateDraftStart.value(), this.dateDraftEnd.value());
    const customForm = v_flex().id("usage-custom-range").flex_none().pt(4).mt(2).gap(4).border_t(1).border_color(t.border)
      .child(div().text_size(10).text_color(t.dim).child("Custom range · YYYY-MM-DD · inclusive"))
      .child(h_flex().flex_none().gap(4).items_center()
        .child(this.dateInput("usage-date-start", this.dateDraftStart, t))
        .child(div().text_size(11).text_color(t.dim).child("→"))
        .child(this.dateInput("usage-date-end", this.dateDraftEnd, t)))
      .child(h_flex().flex_none().gap(4).items_center()
        .child(button("usage-date-apply", "Apply", t, (cx) => {
          if (!this.setPeriod("custom", cx, { start: this.dateDraftStart.value(), end: this.dateDraftEnd.value() })) cx?.notify?.();
        }, this.period === "custom", !picked))
        .when(!picked, (el) => el.child(div().text_size(10).text_color(t.blocked).child("Start must be on or before end."))))
      .when(Boolean(picked), (el) => el.child(div().text_size(10).text_color(t.dim).child(
        `${picked.start} → ${picked.end} · ${Math.round((parseDay(picked.end) - parseDay(picked.start)) / DAY_MS) + 1} day(s)`)));
    menu.child(customForm);
    return wrap.child(menu);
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
    const allApps = open ? this.menuApps : null;
    const label = picked.length === 0 ? "All agents"
      : picked.length <= 2 ? picked.map((a) => appName(a)).join(", ")
      : `${picked.length} agents`;
    const wrap = v_flex().id("usage-agent-wrap").flex_none().gap(0).items_start();
    const trigger = h_flex().id("usage-agent-trigger").flex_none().h(28).px(9).gap(6).rounded(6).items_center()
      .bg(open ? t.hover : t.chrome).border_1().border_color(t.border).cursor_pointer()
      .accessibility_label("Agents: " + label).tooltip(label)
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
      .on_click((_e, cx) => {
        cx?.stop_propagation?.();
        this.agentOpen = !this.agentOpen;
        if (this.agentOpen) this.menuApps = agentOptions(data, picked);
        this.dateOpen = false;
        cx?.notify?.();
      })
      .children(picked.slice(0, 3).map((app) => div().flex_none().child(appGlyph(app, 14, t))))
      .child(div().text_size(12).text_color(t.foreground).child(label))
      .child(div().text_size(10).text_color(t.dim).child(open ? "▴" : "▾"));
    wrap.child(trigger);
    if (!open) return wrap;
    const menu = v_flex().id("usage-agent-menu").flex_none().mt(4).p(6).gap(2).rounded(8)
      .bg(t.popover).border_1().border_color(t.border).w(220)
      .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.());
    menu.child(h_flex().id("usage-agent-all").flex_none().h(26).px(7).rounded(5).gap(6).items_center()
      .bg(picked.length === 0 ? t.accent + "18" : t.chrome).cursor_pointer().hover((s) => s.bg(t.hover))
      .accessibility_label("All agents")
      .on_click((_e, cx) => { cx?.stop_propagation?.(); this.setApps([], cx, true); })
      .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(picked.length === 0 ? "✓" : ""))
      .child(div().text_size(12).text_color(picked.length === 0 ? t.foreground : t.muted).child("All agents")));
    const list = v_flex().id("usage-agent-list").flex_none().gap(1)
      .when(allApps.length > 12, (el) => el.max_h(230).overflow_y_scrollbar());
    for (const app of allApps) {
      const on = picked.includes(app);
      list.child(h_flex().id("usage-agent-option-" + app).flex_none().h(26).px(7).rounded(5).gap(6).items_center()
        .bg(on ? t.accent + "18" : t.chrome).cursor_pointer().hover((s) => s.bg(t.hover))
        .accessibility_label(appName(app))
        .on_click((_e, cx) => { cx?.stop_propagation?.(); this.toggleApp(app, cx); })
        .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(on ? "✓" : ""))
        .child(appGlyph(app, 15, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(appName(app)))
        .child(div().flex_none().text_size(10).text_color(t.dim).child(app)));
    }
    menu.child(list);
    menu.child(h_flex().flex_none().gap(4).pt(2).mt(2).border_t(1).border_color(t.border)
      .child(button("usage-agent-clear", "Clear", t, (cx) => { this.setApps([], cx, true); }))
      .child(button("usage-agent-close", "Done", t, (cx) => { this.agentOpen = false; cx?.notify?.(); })));
    return wrap.child(menu);
  }

  renderUnavailable(data, t) {
    return v_flex().id("usage-state-unavailable").flex_none().p(10).rounded(8).gap(4)
      .bg(t.chrome).border_1().border_color(t.border)
      .child(div().font_semibold().text_color(t.blocked).child("Usage unavailable"))
      .child(div().text_size(12).text_color(t.muted).child(unavailableMessage(data.reason)))
      .child(div().text_size(10).text_color(t.dim).child("Reason: " + (data.reason || "unknown")));
  }

  renderDegraded(data, t) {
    const warnings = Array.isArray(data.warnings) && data.warnings.length
      ? " · " + data.warnings.join(" · ") : "";
    return v_flex().id("usage-state-degraded").flex_none().p(10).rounded(8).gap(4)
      .bg(t.chrome).border_1().border_color(t.border)
      .child(div().font_semibold().text_color(t.blocked).child("Usage degraded"))
      .child(div().text_size(12).text_color(t.muted).child(degradedMessage(data) + warnings))
      .child(div().text_size(10).text_color(t.dim).child("Reason: " + (data.reason || "unknown")));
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

    dash.child(this.renderHero(data, t));
    dash.child(this.renderApps(data, t));
    if (data.window === "all") dash.child(this.renderHeatmap(data, t));
    else dash.child(this.renderTrend(data, t));
    dash.child(this.renderDetails(data, t));
    const providers = this.renderProviders(data, t);
    if (providers) dash.child(providers);

    const sources = data.sources || {};
    dash.child(div().text_size(10).text_color(t.dim).child(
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
      ["usage-kpi-cost", "Cost · pricing-table estimate", empty ? dash : money(totals.cost_usd, 2), "cost",
        `Full cost ${money(totals.cost_usd, 6)} · Zero-cost requests: ${num(totals.zero_cost_requests)}`],
      ["usage-kpi-requests", "Requests", empty ? dash : num(requests), "requests",
        `Non-200: ${num(totals.non_200_requests)} (${hitPercent(totals.non_200_ratio)})`],
      ["usage-kpi-tokens", "Normalized tokens", empty ? dash : compact(realTokens(totals)), "tokens",
        `In ${compact(totals.total_input_tokens)} (cache read ${compact(totals.cache_read_tokens)}) · Out ${compact(totals.output_tokens)} · ` +
        `${num(realTokens(totals))} tokens\n${TOKEN_BREAKDOWN}`],
      ["usage-kpi-cache", "Cache hit rate", empty || rate === null ? dash : hitPercent(rate), "hitRate",
        `${hitPercent(rate ?? 0)} = ${HIT_RATE_HELP}`],
    ];
    const strip = h_flex().flex_none().gap(8).items_center().children(cells.map(([id, label, value, metric, tip]) => {
      const on = this.metric === metric;
      return v_flex().id(id).flex_1().min_w(0).p(9).rounded(8).gap(2)
        .bg(t.chrome).border_1().border_color(on ? t.accent : t.border)
        .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); this.setMetric(metric, cx); })
        .child(div().text_size(10).text_color(t.dim).child(label))
        .child(div().text_size(16).font_semibold().text_color(on ? t.foreground : t.muted).child(value));
    }));
    const sub = this.more ? h_flex().id("usage-kpi-more").flex_none().gap(8).items_center()
      .children([
        ["Fresh input", compact(totals.uncached_input_tokens)],
        ["Output", compact(totals.output_tokens)],
        ["Cache write", cacheWrite === "na" ? "N/A" : compact(totals.cache_creation_tokens)],
        ["Cache read", compact(totals.cache_read_tokens)],
      ].map(([label, value], i) => v_flex().id("usage-kpi-more-" + i).flex_1().min_w(0).p(7).rounded(6).gap(2)
        .bg(t.background).border_1().border_color(t.border)
        .child(div().text_size(10).text_color(t.dim).child(label))
        .child(div().text_size(13).text_color(cacheWrite === "na" && i === 2 ? t.dim : t.foreground).child(value)))) : null;
    return v_flex().id("usage-hero").flex_none().gap(6).child(strip).when(Boolean(sub), (el) => el.child(sub))
      .child(h_flex().flex_none().justify_center()
        .child(button("usage-kpi-toggle", this.more ? "Show less ⌃" : "Token breakdown ⌄", t,
          (cx) => { this.more = !this.more; cx.notify(); })));
  }

  renderApps(data, t) {
    const byApp = Array.isArray(data.by_app) ? data.by_app : [];
    const filter = this.apps.length ? ` · ${this.apps.map((a) => appName(a)).join(", ")}` : "";
    return section(t, `By app type${filter}`, byApp.length
      ? byApp.map((a) => {
        const app = a.app_type || "";
        return metricRow("usage-app-row-" + (app || "unknown"), appName(app || "unknown"),
          [`${num(a.requests)} req`, `${compact(realTokens(a))} tok`, money(a.cost_usd)], t,
          appGlyph(app, 14, t));
      })
      : [div().text_size(11).text_color(t.dim).child("No usage in this window.")], "usage-section-apps");
  }

  renderTrend(data, t) {
    const series = seriesFor(data, this.metric);
    const title = `${METRIC_LABEL[this.metric]} · daily`;
    if (!series.length || series.every((p) => !numberOf(p.value))) {
      return section(t, title, [
        div().text_size(11).text_color(t.dim).child("No data in this window."),
      ], "usage-section-trend");
    }
    const bars = data.window === "all" ? series.slice(-BAR_LIMIT) : series;
    const values = bars.map((b) => b.value === null ? 0 : b.value);
    const max = Math.max(1e-9, ...values);
    const chart = h_flex().id("usage-trend").flex_none().h(TREND_H + 10).gap(2).items_end()
      .children(bars.map((d, i) => {
        const v = numberOf(d.value);
        const height = Math.max(2, Math.round(v / max * TREND_H));
        const tip = d.stat
          ? `${d.date} · ${METRIC_LABEL[this.metric]} ${metricText(this.metric, d.value)} · ${num(d.stat.requests)} req · ${compact(realTokens(d.stat))} tok · ${money(d.stat.cost_usd)}`
          : `${d.date} · no usage`;
        return v_flex().id("usage-bar-" + d.date).flex_1().min_w(0).h_full().justify_end()
          .when(i === bars.length - 1, (el) => el.child(div().flex_none().text_size(9).text_color(t.dim).child(
            [data.window === "custom" || data.window === "today" ? d.date.slice(5) : "now"].filter(Boolean).join(" "))))
          .child(div().h(height).w_full().rounded(2).tooltip(tip)
            .bg(d.stat?.source === "rollup" ? t.accent + "99" : t.accent)
            .when(!d.stat || v === 0, (el) => el.bg(t.border)));
      }));
    return section(t, title, [
      chart,
      h_flex().flex_none().justify_between().text_size(10).text_color(t.dim)
        .child(bars[0].date).child(bars[bars.length - 1].date),
    ], "usage-section-trend");
  }

  // All-range view: GitHub-style calendar of days, coloured by the selected metric.
  renderHeatmap(data, t) {
    const series = seriesFor(data, this.metric);
    const states = new Map(series.map((p) => [p.date, p.value]));
    const columns = heatGrid(data.end_date, states);
    const colors = heatColors(t);
    const grid = h_flex().id("usage-heatmap").flex_none().gap(3).items_start()
      .children(columns.map((column, w) => v_flex().flex_none().gap(3)
        .children(column.map((cell) => div().id("usage-heat-" + cell.date).size(11).rounded(2)
          .when(cell.level === 0, (el) => el.bg(t.border))
          .when(cell.level > 0, (el) => el.bg(colors[cell.level]))
          .tooltip(`${cell.date} · ${METRIC_LABEL[this.metric]} ${metricText(this.metric, cell.value)}`)))));
    const range = h_flex().id("usage-heat-range").flex_none().justify_between().text_size(10).text_color(t.dim)
      .child(columns[0]?.[0]?.date || "").child(data.end_date || "");
    const legend = h_flex().flex_none().gap(3).items_center().text_size(10).text_color(t.dim)
      .child("Less").children([0, 1, 2, 3, 4].map((l) => div().size(9).rounded(2)
        .when(l === 0, (el) => el.bg(t.border)).when(l > 0, (el) => el.bg(colors[l])))).child("More");
    return section(t, `Calendar · ${METRIC_LABEL[this.metric]} · last ${columns.length} week(s)`, [grid, range, legend],
      "usage-section-trend");
  }

  renderDetails(data, t) {
    const tally = {
      logs: numberOf(data.totals?.requests),
      providers: Array.isArray(data.by_provider) ? data.by_provider.length : 0,
      models: Array.isArray(data.top_models) ? data.top_models.length : 0,
    };
    const tabs = h_flex().id("usage-tabs").flex_none().gap(4).items_center()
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
    if (!models.length) return list.child(div().text_size(11).text_color(t.dim).child("No model data."));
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
    if (!rows.length) return list.child(div().text_size(11).text_color(t.dim).child("No provider data."));
    const providers = Array.isArray(data.providers) ? data.providers : [];
    return list.children(rows.map((r, i) => {
      const known = findProvider(providers, r);
      const app = r.app_type || known?.app_type || "";
      const name = maskProviderName(known?.name || r.provider_id || "Provider");
      return metricRow("usage-provider-stat-" + i, name,
        [`${num(r.requests)} req`, `${compact(realTokens(r))} tok`, money(r.cost_usd)], t,
        app ? appGlyph(app, 14, t) : null);
    }));
  }

  renderLogs(data, t) {
    const logs = Array.isArray(data.recent_logs) ? data.recent_logs : [];
    const list = v_flex().id("usage-logs").flex_none().gap(2);
    if (!logs.length) return list.child(div().text_size(11).text_color(t.dim).child("No requests in this window."));
    const head = h_flex().id("usage-log-head").flex_none().gap(6).text_size(10).text_color(t.dim).py(2)
      .child(div().w(44).flex_none().child("Time"))
      .child(div().w(18).flex_none())
      .child(div().flex_1().min_w(0).child("Model / Provider"))
      .child(div().flex_none().w(64).text_right().child("Tokens"))
      .child(div().flex_none().w(64).text_right().child("Cost"));
    const rows = logs.map((log, i) => {
      const app = log.app_type || "";
      const time = log.created_at ? new Date(numberOf(log.created_at) * 1000) : null;
      const hhmm = time ? String(time.getHours()).padStart(2, "0") + ":" + String(time.getMinutes()).padStart(2, "0") : "—";
      const ok = numberOf(log.status_code) >= 200 && numberOf(log.status_code) < 300;
      const detail = [
        `${appName(app)} · ${log.model || "unknown"}`,
        `${log.source || "proxy"} · status ${log.status_code ?? "?"}${ok ? "" : " (failed)"}`,
        `in ${num(log.uncached_input_tokens)} · cache write ${num(log.cache_creation_tokens)} · cache read ${num(log.cache_read_tokens)} · out ${num(log.output_tokens)}`,
        `latency ${duration(log.latency_ms)}${log.first_token_ms !== null && log.first_token_ms !== undefined ? ` · first token ${duration(log.first_token_ms)}` : ""}` +
          (log.cache_hit_rate !== null ? ` · hit ${hitPercent(log.cache_hit_rate)}` : ""),
        `cost ${money(log.cost_usd, 6)}${numberOf(log.cost_usd) === 0 ? " (zero-cost)" : ""}`,
      ].join("\n");
      return h_flex().id("usage-log-" + i).flex_none().gap(6).items_center().tooltip(detail).text_size(11)
        .when(!ok, (el) => el.rounded(4).bg(t.blocked + "18"))
        .child(div().w(44).flex_none().text_color(t.muted).child(hhmm))
        .child(div().w(18).flex_none().child(appGlyph(app, 14, t)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(log.model || "unknown"))
        .child(div().flex_none().w(64).text_right().text_color(t.muted).child(compact(realTokens(log))))
        .child(div().flex_none().w(64).text_right().text_color(numberOf(log.cost_usd) === 0 ? t.dim : t.foreground)
          .child(money(log.cost_usd, numberOf(log.cost_usd) < 0.01 ? 4 : 2)));
    });
    const note = data.recent_logs_truncated
      ? `Latest ${logs.length} of ${num(data.totals?.requests)} requests (totals include all of them).` : null;
    return list.child(head).children(rows).when(Boolean(note), (el) => el.child(div().text_size(10).text_color(t.dim).child(note)));
  }

  renderProviders(data, t) {
    const providers = Array.isArray(data.providers) ? data.providers : [];
    if (!providers.length) return null;
    if (this.apps.length) return v_flex().id("usage-section-providers").flex_none();
    const spends = providerSpends(providers, data.by_provider);
    const rows = providers.map((p) => {
      const id = p.app_type + ":" + p.id;
      const name = maskProviderName(p.name ?? p.id ?? "Provider");
      const healthy = p.is_healthy === true ? "Healthy"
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
          .when(Boolean(p.app_type), (el) => el.child(appGlyph(p.app_type, 14, t)))
          .child(div().flex_1().min_w(0).truncate().tooltip(name).font_medium().child(name))
          .child(div().flex_none().text_size(10).text_color(healthColor).child(healthy)))
        .when(Boolean(p.app_type || p.is_current), (el) => el.child(div().text_size(10).text_color(t.dim).child(
          [p.app_type, p.is_current ? "current" : null].filter(Boolean).join(" · "))))
        .when(budgets.length > 0, (el) => el.child(v_flex().id("usage-budget-" + id).flex_none().gap(3)
          .children(budgets)));
    });
    return section(t, `Providers · ${PERIOD_LABEL[this.period] || this.period} window`, rows, "usage-section-providers");
  }
}

let grid = null;
