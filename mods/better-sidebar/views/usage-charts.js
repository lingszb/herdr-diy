// Daily activity charts for the Usage panel: calendar heatmap, dot heatmap and
// bar chart. Pure view helpers on top of the local gpui-kit / gpui-base API.
//
// Supported metrics (same ids and formulas as the Usage KPIs):
//   cost     -> cost_usd
//   requests -> requests
//   tokens   -> normalized tokens (uncached input + output + cache write + cache read)
//   hitRate  -> cache read / (uncached input + cache write + cache read)
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

const METRIC_LABEL = {
  cost: "Cost",
  requests: "Requests",
  tokens: "Normalized tokens",
  hitRate: "Cache hit rate",
};
const STYLE_IDS = ["calendar", "dots", "bars"];
const PALETTE_SPEC = {
  accent: { keys: ["accent", "primary"], fallback: "#4a9eff" },
  green: { keys: ["green", "ansi2"], fallback: "#3fb950" },
  amber: { keys: ["amber", "ansi3", "yellow"], fallback: "#d29922" },
};
const TREND_H = 48;
const BAR_LIMIT = 30;
const DOT_LIMIT = 30;
const DOT_SIZE = 11;
// Dot diameter per heat level: quiet days recede, peak days stand out.
const DOT_SIZES = [6, 8, 9, 10, 11];
const CELL_SIZE = 10;
const HEAT_WEEKS = 18;
const HEX = /^#[0-9a-fA-F]{6}/;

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

function compact(value) {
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

function money(value, digits = 2) {
  const n = finiteOrNull(value);
  if (n === null) return "—";
  const fixed = n.toFixed(digits);
  if (digits > 2 && n !== 0 && Number(fixed) === 0) return "$" + Number(n.toPrecision(2));
  return "$" + groupThousands(fixed);
}

function hitPercent(rate) {
  const percent = Math.max(0, Math.min(100, numberOf(rate) * 100));
  return `${percent.toFixed(percent >= 99.95 ? 0 : 1)}%`;
}

// Normalized tokens: uncached input + output + cache write + cache read.
function realTokens(row) {
  return numberOf(row?.uncached_input_tokens) + numberOf(row?.output_tokens) +
    numberOf(row?.cache_creation_tokens) + numberOf(row?.cache_read_tokens);
}

function hitRateOf(row) {
  const cacheable = numberOf(row?.uncached_input_tokens) +
    numberOf(row?.cache_creation_tokens) + numberOf(row?.cache_read_tokens);
  return cacheable > 0 ? numberOf(row?.cache_read_tokens) / cacheable : null;
}

function metricValue(metric, row) {
  if (metric === "cost") return numberOf(row?.cost_usd);
  if (metric === "requests") return numberOf(row?.requests);
  if (metric === "hitRate") return hitRateOf(row);
  return realTokens(row);
}

function metricText(metric, value) {
  const n = finiteOrNull(value);
  if (n === null) return "—";
  if (metric === "cost") return money(n, n !== 0 && Math.abs(n) < 0.01 ? 4 : 2);
  if (metric === "hitRate") return hitPercent(n);
  return compact(n);
}

function normalizeMetric(metric) {
  return typeof metric === "string" && Object.prototype.hasOwnProperty.call(METRIC_LABEL, metric)
    ? metric : "tokens";
}

function normalizeStyle(style) {
  const key = typeof style === "string" ? style.trim().toLowerCase() : "";
  return STYLE_IDS.includes(key) ? key : "bars";
}

function normalizePalette(palette) {
  const key = typeof palette === "string" ? palette.trim().toLowerCase() : "";
  return Object.prototype.hasOwnProperty.call(PALETTE_SPEC, key) ? key : "accent";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function dayKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function isoDay(d) {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? dayKey(d) : "";
}

function parseDay(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ""));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return null;
  return date;
}

function isDayKey(text) {
  return Boolean(parseDay(text));
}

function firstHex(theme, keys, fallback) {
  for (const key of keys) {
    const value = theme?.[key];
    if (typeof value === "string" && HEX.test(value)) return value.slice(0, 7);
  }
  return fallback;
}

function mixHex(background, foreground, weight) {
  return "#" + [1, 3, 5].map((i) => {
    const from = parseInt(background.slice(i, i + 2), 16);
    const to = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(from + (to - from) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function themeTokens(t) {
  const theme = t && typeof t === "object" ? t : {};
  return {
    background: theme.background ?? "#1e1e1e",
    chrome: theme.chrome ?? "#181818",
    border: theme.border ?? "#2f2f2f",
    foreground: theme.foreground ?? "#e6e6e6",
    muted: theme.muted ?? "#a0a0a0",
    dim: theme.dim ?? "#808080",
  };
}

// Five fills for level 0..4: the quiet border plus one hue blended up from the
// panel background, like the existing Usage heatmap.
function activityColors(t, palette) {
  const theme = t && typeof t === "object" ? t : {};
  const ui = themeTokens(t);
  const spec = PALETTE_SPEC[palette];
  const base = firstHex(theme, spec.keys, spec.fallback);
  const background = firstHex(theme, ["background"], "#1e1e1e");
  return [
    ui.border,
    mixHex(background, base, 0.28),
    mixHex(background, base, 0.48),
    mixHex(background, base, 0.72),
    base,
  ];
}

function heatThresholds(values) {
  const sorted = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!sorted.length) return [Infinity, Infinity, Infinity];
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return [at(0.25), at(0.5), at(0.75)];
}

function heatLevel(value, thresholds) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value < thresholds[0]) return 1;
  if (value < thresholds[1]) return 2;
  if (value < thresholds[2]) return 3;
  return 4;
}

function dailyRows(data) {
  const rows = new Map();
  for (const row of Array.isArray(data?.daily) ? data.daily : []) {
    if (!row || typeof row !== "object" || !isDayKey(row.date)) continue;
    rows.set(row.date, row);
  }
  return rows;
}

function endDateFor(data, rows) {
  if (isDayKey(data?.end_date)) return data.end_date;
  const dates = [...rows.keys()].sort();
  return dates.length ? dates[dates.length - 1] : isoDay(new Date());
}

// Dense day series ending at end_date, capped to the last maxDays days so a wide
// range (All / Custom) never builds or renders more marks than the cap.
function daySeries(data, rows, metric, maxDays) {
  const endText = endDateFor(data, rows);
  const end = parseDay(endText);
  if (!end) return [];
  const dates = [...rows.keys()].sort();
  let startText = isDayKey(data?.start_date)
    ? data.start_date : (dates.length ? dates[0] : endText);
  let start = parseDay(startText);
  if (!start || start > end) return [];
  const earliest = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (maxDays - 1));
  if (start < earliest) start = earliest;
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const out = [];
  while (cursor <= end && out.length < maxDays) {
    const date = dayKey(cursor);
    const row = rows.get(date) || null;
    out.push({ date, stat: row, value: row ? metricValue(metric, row) : null });
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

// GitHub-style calendar: columns are weeks (Monday first), ending at end_date.
function calendarColumns(data, rows, metric) {
  const endText = endDateFor(data, rows);
  const endDay = parseDay(endText);
  if (!endDay) return { columns: [], endText: "" };
  const states = new Map();
  for (const [date, row] of rows) states.set(date, { stat: row, value: metricValue(metric, row) });
  const weekday = (endDay.getDay() + 6) % 7; // Monday = 0
  const firstMonday = new Date(
    endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - weekday - (HEAT_WEEKS - 1) * 7,
  );
  const from = isDayKey(data?.start_date) ? data.start_date : dayKey(firstMonday);
  const columns = [];
  for (let w = 0; w < HEAT_WEEKS; w++) {
    const column = [];
    for (let d = 0; d < 7; d++) {
      const cursor = new Date(
        firstMonday.getFullYear(), firstMonday.getMonth(), firstMonday.getDate() + w * 7 + d,
      );
      if (cursor > endDay) break;
      const date = dayKey(cursor);
      if (date < from) continue;
      const state = states.get(date);
      column.push({ date, stat: state?.stat ?? null, value: state ? state.value : null });
    }
    if (column.length) columns.push(column);
  }
  return { columns, endText };
}

function hasPositive(points) {
  return points.some((point) => Number.isFinite(point.value) && point.value > 0);
}

function markTooltip(point, metric) {
  if (!point.stat) return `${point.date} · no usage`;
  return `${point.date} · ${METRIC_LABEL[metric]} ${metricText(metric, point.value)}`;
}

function barTooltip(point, metric) {
  if (!point.stat) return `${point.date} · no usage`;
  const row = point.stat;
  return `${point.date} · ${METRIC_LABEL[metric]} ${metricText(metric, point.value)}` +
    ` · ${num(row.requests)} req · ${compact(realTokens(row))} tok · ${money(row.cost_usd)}`;
}

function card(ui, title, children) {
  return v_flex().id("usage-section-trend").flex_none().min_w(0).p(10).rounded(8).gap(5)
    .bg(ui.chrome).border_1().border_color(ui.border)
    .child(h_flex().flex_none().items_center().gap(6)
      .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium()
        .text_color(ui.foreground).child(title)))
    .children(children);
}

function rangeRow(id, startText, endText, ui) {
  return h_flex().id(id).flex_none().w_full().min_w(0).gap(4).items_center()
    .text_size(10).text_color(ui.muted)
    .child(div().flex_1().min_w(0).truncate().child(startText))
    .child(div().flex_none().child(endText));
}

function peakPoint(points) {
  let best = null;
  for (const point of points) {
    if (!Number.isFinite(point.value) || point.value <= 0) continue;
    if (!best || point.value >= best.value) best = point;
  }
  return best;
}

// Visible markers for the peak and latest day, as a wrapping caption row so
// long labels never push the card wider than a narrow panel.
function statItem(id, label, point, metric, ui) {
  const tip = markTooltip(point, metric);
  return h_flex().id(id).flex_none().min_w(0).gap(4).items_center()
    .tooltip(tip)
    .child(div().flex_none().text_color(ui.muted).child(label))
    .child(div().flex_none().text_color(ui.foreground).font_medium()
      .child(`${point.date.slice(5)} · ${metricText(metric, point.value)}`));
}

function statRow(id, points, metric, ui) {
  const peak = peakPoint(points);
  const latest = points[points.length - 1];
  const row = h_flex().id(id).flex_none().w_full().min_w(0).flex_wrap()
    .gap_x(10).gap_y(2).items_center().text_size(10).text_color(ui.muted);
  if (peak) row.child(statItem(id + "-peak", "Peak", peak, metric, ui));
  if (latest) row.child(statItem(id + "-latest", "Latest", latest, metric, ui));
  return row;
}

function legend(metric, style, colors, ui) {
  const row = h_flex().id("usage-activity-legend").flex_none().min_w(0).flex_wrap()
    .gap_x(4).gap_y(2).items_center().text_size(10).text_color(ui.muted);
  if (style === "bars") {
    return row
      .child(div().id("usage-activity-swatch-0").size(9).rounded(2).flex_none().bg(colors[4]))
      .child(`Daily · ${METRIC_LABEL[metric]}`);
  }
  row.child("Less");
  for (let level = 0; level <= 4; level++) {
    row.child(div().id("usage-activity-swatch-" + level).size(9).rounded(2).flex_none()
      .bg(colors[level]));
  }
  return row.child("More");
}

function emptyCard(metric, ui) {
  return card(ui, `${METRIC_LABEL[metric]} · daily`, [
    div().id("usage-activity-empty").text_size(11).text_color(ui.muted)
      .child("No data in this window."),
  ]);
}

// Short ranges read like a month planner. Longer periods use one column per week.
function weekRows(columns, metric, thresholds, colors, ui) {
  const grid = v_flex().id("usage-heatmap").flex_none().min_w(0).gap(3);
  grid.child(h_flex().flex_none().gap(3).children(["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]
    .map(label => div().flex_1().min_w(0).text_center().text_size(10).text_color(ui.muted).child(label))));
  for (const week of columns) {
    const row = h_flex().flex_none().gap(3);
    const offset = (parseDay(week[0].date).getDay() + 6) % 7;
    for (let i = 0; i < 7; i++) {
      const cell = week[i - offset];
      const tile = div().flex_1().min_w(0).h(23).rounded(4).flex().items_center().justify_center();
      if (cell) {
        const fill = colors[heatLevel(cell.value, thresholds)];
        const tip = markTooltip(cell, metric);
        const light = HEX.test(fill) && [0.299, 0.587, 0.114].reduce((sum, weight, j) =>
          sum + weight * parseInt(fill.slice(1 + j * 2, 3 + j * 2), 16), 0) >= 145;
        tile.id("usage-heat-" + cell.date).bg(fill).tooltip(tip).accessibility_label(tip)
          .text_color(HEX.test(fill) ? (light ? "#13181e" : "#ffffff") : ui.foreground)
          .text_size(11).child(String(Number(cell.date.slice(-2))));
      }
      row.child(tile);
    }
    grid.child(row);
  }
  return grid;
}

function renderCalendar(data, rows, metric, ui, colors) {
  const { columns, endText } = calendarColumns(data, rows, metric);
  const cells = columns.flatMap((column) => column);
  if (!cells.length || !hasPositive(cells)) return emptyCard(metric, ui);
  const thresholds = heatThresholds(cells.map((cell) => cell.value));
  const grid = columns.length <= 6 ? weekRows(columns, metric, thresholds, colors, ui)
    : h_flex().id("usage-heatmap-scroll").flex_none().w_full().min_w(0)
    .max_w("100%").h(92).overflow_x_scrollbar()
    .child(h_flex().id("usage-heatmap").flex_none().gap(2).items_start()
      .children(columns.map((column) => v_flex().flex_none().gap(2)
        .pt(((parseDay(column[0].date).getDay() + 6) % 7) * (CELL_SIZE + 2))
        .children(column.map((cell) => {
          const level = heatLevel(cell.value, thresholds);
          const tip = markTooltip(cell, metric);
          return div().id("usage-heat-" + cell.date).size(CELL_SIZE).rounded(2).flex_none()
            .bg(colors[level]).tooltip(tip).accessibility_label(tip);
        })))));
  const title = `Calendar · ${METRIC_LABEL[metric]} · ${columns.length} week${columns.length === 1 ? "" : "s"}`;
  return card(ui, title, [
    grid,
    rangeRow("usage-heat-range", columns[0]?.[0]?.date || "", endText, ui),
    legend(metric, "calendar", colors, ui),
  ]);
}

function renderDots(data, rows, metric, ui, colors) {
  const points = daySeries(data, rows, metric, DOT_LIMIT);
  if (!points.length || !hasPositive(points)) return emptyCard(metric, ui);
  const thresholds = heatThresholds(points.map((point) => point.value));
  const grid = h_flex().id("usage-dots").flex_none().w_full().min_w(0).flex_wrap().gap(5)
    .items_center()
    .children(points.map((point) => {
      const level = heatLevel(point.value, thresholds);
      const tip = markTooltip(point, metric);
      return div().id("usage-dot-" + point.date).size(DOT_SIZES[level]).rounded_full().flex_none()
        .bg(colors[level]).tooltip(tip).accessibility_label(tip);
    }));
  const title = `Dots · ${METRIC_LABEL[metric]} · ${points.length} day${points.length === 1 ? "" : "s"}`;
  return card(ui, title, [
    statRow("usage-dots-stats", points, metric, ui),
    grid,
    rangeRow("usage-dots-range", points[0].date, points[points.length - 1].date, ui),
    legend(metric, "dots", colors, ui),
  ]);
}

function renderBars(data, rows, metric, ui, colors) {
  const points = daySeries(data, rows, metric, BAR_LIMIT);
  if (!points.length || !hasPositive(points)) return emptyCard(metric, ui);
  const max = Math.max(1e-9, ...points.map((point) =>
    Number.isFinite(point.value) && point.value > 0 ? point.value : 0));
  const peak = peakPoint(points);
  const narrowGap = points.length > 14 ? 1 : 2;
  const bars = h_flex().id("usage-trend").flex_none().w_full().min_w(0).h(TREND_H + 10)
    .gap(narrowGap).items_end()
    .children(points.map((point, index) => {
      const value = Number.isFinite(point.value) && point.value > 0 ? point.value : 0;
      const height = Math.max(2, Math.round(value / max * TREND_H));
      const tip = barTooltip(point, metric);
      const lastLabel = data?.window === "custom" || data?.window === "today"
        ? point.date.slice(5) : "now";
      const fill = value <= 0 ? colors[0] : (point === peak ? colors[4] : colors[3]);
      return v_flex().flex_1().min_w(0).h_full().justify_end()
        .when(index === points.length - 1, (el) => el.child(div().flex_none().text_size(9)
          .text_color(ui.muted).child(lastLabel)))
        .child(div().id("usage-bar-" + point.date).h(height).w_full().rounded(2)
          .bg(fill).tooltip(tip).accessibility_label(tip));
    }));
  const title = `${METRIC_LABEL[metric]} · daily`;
  return card(ui, title, [
    statRow("usage-trend-stats", points, metric, ui),
    bars,
    rangeRow("usage-trend-range", points[0].date, points[points.length - 1].date, ui),
    legend(metric, "bars", colors, ui),
  ]);
}

// Render the daily activity chart for the selected metric.
// style: "calendar" | "dots" | "bars"; palette: "accent" | "green" | "amber".
// Unknown style/palette/metric fall back to "bars" / "accent" / "tokens".
export function renderActivity(data, metric, t, style, palette) {
  const metricId = normalizeMetric(metric);
  const styleId = normalizeStyle(style);
  const paletteId = normalizePalette(palette);
  const ui = themeTokens(t);
  const colors = activityColors(t, paletteId);
  const rows = dailyRows(data);
  if (styleId === "calendar") return renderCalendar(data, rows, metricId, ui, colors);
  if (styleId === "dots") return renderDots(data, rows, metricId, ui, colors);
  return renderBars(data, rows, metricId, ui, colors);
}
