const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const file = path.join(__dirname, "../../mods/better-sidebar/views/usage-charts.js");
const source = fs.readFileSync(file, "utf8");

// Minimal element proxy matching what the views rely on: child/children/when
// return the element, id/handlers/props are recorded for assertions.
function element() {
  const node = { nodes: [], handlers: {}, props: {}, styles: {} };
  const proxy = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "child") {
        return (c) => {
          assert.ok(c != null, "Herdr rejects null children");
          target.nodes.push(c);
          return proxy;
        };
      }
      if (key === "children") {
        return (list) => {
          for (const c of list) {
            assert.ok(c != null, "Herdr rejects null children");
            target.nodes.push(c);
          }
          return proxy;
        };
      }
      if (key === "when") {
        return (cond, build) => {
          if (cond) build(proxy);
          return proxy;
        };
      }
      return (...args) => {
        if (key === "id") target.id = args[0];
        else if (key === "tooltip") target.props.tooltip = args[0];
        else if (key === "accessibility_label") target.props.label = args[0];
        else if (args.length === 0) target.styles[key] = true;
        else if (typeof args[0] === "string" || typeof args[0] === "number" || typeof args[0] === "boolean") {
          target.styles[key] = args[0];
        }
        return proxy;
      };
    },
  });
  return proxy;
}

const THEME = {
  accent: "#4a9eff",
  background: "#1e1e1e",
  chrome: "#181818",
  border: "#2f2f2f",
  foreground: "#e6e6e6",
  muted: "#a0a0a0",
  dim: "#808080",
};

function load() {
  const source = fs.readFileSync(file, "utf8");
  assert.ok(!/import[^;]*usage\.js/.test(source), "usage-charts.js must not import usage.js");
  const stripped = source
    .replace(/^import\s+[\s\S]*?;\r?\n/gm, "")
    .replace(/^export\s+/gm, "");
  const ctx = vm.createContext({
    Date, JSON, Map, Set, Math, Number, Object, Array, String, Error, console,
    div: element, v_flex: element, h_flex: element,
  });
  vm.runInContext(`(function () { ${stripped}\n globalThis.renderActivity = renderActivity; })()`, ctx);
  return ctx.renderActivity;
}

const renderActivity = load();

const allNodes = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.nodes ?? []) allNodes(child, out);
  return out;
};
const find = (node, id) => allNodes(node).find((n) => n.id === id);
const byIdPrefix = (node, prefix) => allNodes(node).filter((n) => typeof n.id === "string" && n.id.startsWith(prefix));
const text = (node) => (typeof node === "string" ? node : (node?.nodes ?? []).map(text).join(" "));

// Synthetic collector-shaped data (same fields usage.js reads from `daily`).
function data({ window = "7d", start = "2026-12-16", end = "2026-12-22", daily } = {}) {
  return {
    status: "ok",
    window,
    start_date: start,
    end_date: end,
    daily: daily ?? [
      { date: "2026-12-16", requests: 1, uncached_input_tokens: 10, output_tokens: 10, cache_creation_tokens: 0, cache_read_tokens: 80, cost_usd: 0.01 },
      { date: "2026-12-18", requests: 4, uncached_input_tokens: 100, output_tokens: 50, cache_creation_tokens: 10, cache_read_tokens: 900, cost_usd: 0.5 },
      { date: "2026-12-22", requests: 7, uncached_input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, cost_usd: 0.734 },
    ],
  };
}

test("exports renderActivity and does not import usage.js", () => {
  assert.equal(typeof renderActivity, "function");
  assert.ok(!/from\s+["'][^"']*usage\.js["']/.test(source));
});

test("calendar heatmap renders weekly cells with legend and hover values", () => {
  const tree = renderActivity(data(), "tokens", THEME, "calendar", "accent");
  assert.match(text(tree), /Calendar · Normalized tokens · 2 weeks/);
  const cells = byIdPrefix(tree, "usage-heat-20");
  assert.ok(cells.length > 0);
  // 2026-12-18 has 100 + 50 + 10 + 900 = 1,060 normalized tokens
  const cell = find(tree, "usage-heat-2026-12-18");
  assert.ok(cell, "calendar cell for 2026-12-18");
  assert.equal(cell.props.tooltip, "2026-12-18 · Normalized tokens 1,060");
  assert.equal(cell.props.label, cell.props.tooltip);
  assert.equal(cell.styles.h, 23);
  assert.equal(text(cell), "18");
  assert.equal(cells.length, 7);
  // Missing day inside the range is level 0 (border colour)
  assert.equal(find(tree, "usage-heat-2026-12-17").styles.bg, THEME.border);
  assert.equal(find(tree, "usage-heat-2026-12-17").props.tooltip, "2026-12-17 · no usage");
  // The max day gets the strongest fill
  assert.equal(find(tree, "usage-heat-2026-12-18").styles.bg, THEME.accent);
  // Legend has Less/More plus five swatches
  const legend = find(tree, "usage-activity-legend");
  assert.match(text(legend), /Less.*More/);
  assert.equal(byIdPrefix(legend, "usage-activity-swatch-").length, 5);
  // Range row shows first selected and last day
  assert.match(text(find(tree, "usage-heat-range")), /2026-12-16 2026-12-22/);
});

test("dots heatmap renders one dot per day in the series with legend and tooltips", () => {
  const tree = renderActivity(data(), "requests", THEME, "dots", "accent");
  assert.match(text(tree), /Dots · Requests · 7 days/);
  const dots = byIdPrefix(tree, "usage-dot-");
  assert.equal(dots.length, 7);
  assert.equal(find(tree, "usage-dot-2026-12-18").props.tooltip, "2026-12-18 · Requests 4");
  assert.equal(find(tree, "usage-dot-2026-12-17").props.tooltip, "2026-12-17 · no usage");
  assert.equal(find(tree, "usage-dot-2026-12-22").styles.bg, THEME.accent);
  assert.equal(find(tree, "usage-dot-2026-12-22").styles.rounded_full, true);
  assert.match(text(find(tree, "usage-activity-legend")), /Less.*More/);
});

test("bars render one bar per day with height scaled to the max and hover details", () => {
  const tree = renderActivity(data(), "cost", THEME, "bars", "accent");
  assert.match(text(tree), /Cost · daily/);
  const bars = byIdPrefix(tree, "usage-bar-");
  assert.equal(bars.length, 7);
  const top = find(tree, "usage-bar-2026-12-22");
  assert.equal(top.styles.h, 48);
  assert.match(top.props.tooltip, /2026-12-22 · Cost \$0\.73 · 7 req · 0 tok · \$0\.73/);
  assert.equal(top.styles.bg, THEME.accent);
  const missing = find(tree, "usage-bar-2026-12-17");
  assert.equal(missing.styles.h, 2);
  assert.equal(missing.styles.bg, THEME.border);
  assert.equal(missing.props.tooltip, "2026-12-17 · no usage");
  assert.match(text(find(tree, "usage-activity-legend")), /Daily · Cost/);
  assert.match(text(tree), /2026-12-16 2026-12-22/);
});

test("hitRate metric computes cache read / cacheable and shows -- for days without cache data", () => {
  const tree = renderActivity(data(), "hitRate", THEME, "calendar", "accent");
  assert.match(text(tree), /Calendar · Cache hit rate/);
  assert.equal(find(tree, "usage-heat-2026-12-18").props.tooltip, "2026-12-18 · Cache hit rate 89.1%");
  assert.equal(find(tree, "usage-heat-2026-12-22").props.tooltip, "2026-12-22 · Cache hit rate —");
  assert.equal(find(tree, "usage-heat-2026-12-22").styles.bg, THEME.border);
  const bars = renderActivity(data(), "hitRate", THEME, "bars", "accent");
  assert.match(find(bars, "usage-bar-2026-12-18").props.tooltip, /Cache hit rate 89\.1%/);
});

test("palettes accent, green and amber produce distinct fills that stay within one hue family", () => {
  const fills = ["accent", "green", "amber"].map((palette) => {
    const tree = renderActivity(data(), "tokens", THEME, "calendar", palette);
    return [0, 1, 2, 3, 4].map((level) => find(tree, "usage-activity-swatch-" + level).styles.bg);
  });
  for (const set of fills) {
    assert.equal(set[0], THEME.border);
    assert.equal(new Set(set.slice(1)).size, 4, "four distinct levels");
  }
  assert.notDeepEqual(fills[0], fills[1]);
  assert.notDeepEqual(fills[1], fills[2]);
  assert.notDeepEqual(fills[0], fills[2]);
  assert.equal(fills[0][4], "#4a9eff", "accent uses theme accent");
  // Fallbacks when the theme omits green/amber keys
  const green = renderActivity(data(), "tokens", { background: "#1e1e1e", border: "#2f2f2f" }, "bars", "green");
  assert.equal(find(green, "usage-bar-2026-12-18").styles.bg, "#3fb950");
  const amber = renderActivity(data(), "tokens", { background: "#1e1e1e", border: "#2f2f2f" }, "bars", "amber");
  assert.equal(find(amber, "usage-bar-2026-12-18").styles.bg, "#d29922");
  // Theme-provided keys win
  const themed = renderActivity(data(), "tokens", { ...THEME, green: "#00ff00" }, "bars", "green");
  assert.equal(find(themed, "usage-bar-2026-12-18").styles.bg, "#00ff00");
});

test("empty datasets, missing daily and all-zero days show the empty state for every style", () => {
  const zero = data({ daily: [{ date: "2026-12-18", requests: 0, cost_usd: 0 }] });
  for (const style of ["calendar", "dots", "bars"]) {
    for (const input of [null, {}, { daily: [] }, zero]) {
      const tree = renderActivity(input, "tokens", THEME, style, "accent");
      assert.ok(find(tree, "usage-activity-empty"), `${style} empty state`);
      assert.match(text(tree), /No data in this window\./);
      assert.equal(byIdPrefix(tree, "usage-bar-").length, 0);
      assert.equal(byIdPrefix(tree, "usage-dot-").length, 0);
      assert.equal(byIdPrefix(tree, "usage-heat-").length, 0);
    }
  }
});

test("render caps: bars and dots at 30 days, calendar at 18 weeks", () => {
  const daily = [];
  const startDay = new Date(2026, 0, 1);
  for (let i = 0; i < 400; i++) {
    const d = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() + i);
    daily.push({ date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`, requests: i + 1, cost_usd: 0.01 });
  }
  const wide = { status: "ok", window: "all", start_date: null, end_date: "2027-02-04", daily };
  const bars = renderActivity(wide, "requests", THEME, "bars", "accent");
  const barIds = byIdPrefix(bars, "usage-bar-");
  assert.equal(barIds.length, 30);
  assert.equal(barIds[0].id, "usage-bar-2027-01-06", "keeps the most recent 30 days");
  assert.equal(barIds.at(-1).id, "usage-bar-2027-02-04");
  assert.ok(barIds[0].styles.h > 0 && barIds[0].styles.h < 48);
  assert.equal(barIds.at(-1).styles.h, 48);
  const dots = renderActivity(wide, "requests", THEME, "dots", "accent");
  const dotIds = byIdPrefix(dots, "usage-dot-");
  assert.equal(dotIds.length, 30);
  assert.equal(dotIds[0].id, "usage-dot-2027-01-06");
  assert.equal(find(dots, "usage-dot-2027-02-04").props.tooltip, "2027-02-04 · Requests 400");
  const cal = renderActivity(wide, "requests", THEME, "calendar", "accent");
  assert.ok(byIdPrefix(cal, "usage-heat-").length <= 18 * 7);
  assert.match(text(cal), /18 weeks/);
  assert.ok(find(cal, "usage-heat-2027-02-04"));
  assert.equal(find(cal, "usage-heatmap-scroll").styles.overflow_x_scrollbar, true);
});

test("invalid days in daily are ignored and dates outside the window are not invented", () => {
  const tree = renderActivity({
    window: "7d", start_date: "2026-12-16", end_date: "2026-12-22",
    daily: [
      { date: "not-a-date", requests: 99 },
      null,
      { date: "2026-11-01", requests: 50, cost_usd: 9 },
      { date: "2026-12-20", requests: 2, cost_usd: 1 },
    ],
  }, "requests", THEME, "bars", "accent");
  assert.equal(byIdPrefix(tree, "usage-bar-").length, 7, "only the 7 window days render");
  assert.equal(find(tree, "usage-bar-2026-12-20").props.tooltip.startsWith("2026-12-20 · Requests 2"), true);
  assert.equal(find(tree, "usage-bar-2026-11-01"), undefined);
  // Calendar only shows the trailing 18 weeks ending at end_date
  const cal = renderActivity(
    { window: "all", end_date: "2026-12-22", daily: [{ date: "2020-01-01", requests: 1 }] },
    "requests", THEME, "calendar", "accent",
  );
  assert.equal(find(cal, "usage-heat-2020-01-01"), undefined);
  assert.ok(find(cal, "usage-activity-empty"), "no positive values in the visible 18 weeks");
});

test("narrow panel: chart containers wrap or scroll horizontally instead of forcing width", () => {
  for (const style of ["calendar", "dots", "bars"]) {
    const tree = renderActivity(data(), "tokens", THEME, style, "accent");
    const root = tree;
    assert.equal(root.styles.min_w, 0, `${style} root allows shrinking`);
    // Every flex row/column that could overflow has min_w(0) somewhere on its path
    for (const node of allNodes(root)) {
      if (node.styles.flex_wrap !== undefined || node.styles.overflow_x_scrollbar !== undefined) {
        assert.equal(node.styles.min_w, 0, `${style} wrapping/scrolling container sets min_w(0)`);
      }
    }
  }
  const dots = renderActivity(data(), "tokens", THEME, "dots", "accent");
  assert.equal(find(dots, "usage-dots").styles.flex_wrap, true);
  const cal = renderActivity(data(), "tokens", THEME, "calendar", "accent");
  assert.equal(find(cal, "usage-heatmap-scroll"), undefined);
  assert.equal(find(cal, "usage-heatmap").styles.flex_none, true);
  const bars = renderActivity(data(), "tokens", THEME, "bars", "accent");
  const columns = find(bars, "usage-trend").nodes;
  assert.equal(columns.length, 7);
  assert.equal(columns.every((col) => col.styles.flex_1 === true && col.styles.min_w === 0), true);
  assert.equal(byIdPrefix(bars, "usage-bar-").every((bar) => bar.styles.w_full === true), true);
});

test("bars and dots show visible peak and latest markers and stay within narrow widths", () => {
  const bars = renderActivity(data(), "cost", THEME, "bars", "accent");
  const barStats = find(bars, "usage-trend-stats");
  assert.match(text(find(bars, "usage-trend-stats-peak")), /Peak 12-22 · \$0\.73/);
  assert.match(text(find(bars, "usage-trend-stats-latest")), /Latest 12-22 · \$0\.73/);
  assert.equal(barStats.styles.flex_wrap, true);
  assert.equal(barStats.styles.min_w, 0);
  // Non-peak positive days use the mid-strong fill; the peak uses the strongest.
  assert.equal(find(bars, "usage-bar-2026-12-18").styles.bg, "#3e7ac0");
  const dots = renderActivity(data(), "requests", THEME, "dots", "accent");
  const dotStats = find(dots, "usage-dots-stats");
  assert.match(text(find(dots, "usage-dots-stats-peak")), /Peak 12-22 · 7/);
  assert.equal(dotStats.styles.flex_wrap, true);
  assert.equal(dotStats.styles.min_w, 0);
  // Dot area scales with heat level.
  assert.ok(find(dots, "usage-dot-2026-12-22").styles.size > find(dots, "usage-dot-2026-12-16").styles.size);

  // Separate peak and latest when the latest day is not the peak.
  const late = data({ daily: [
    { date: "2026-12-18", requests: 42 },
    { date: "2026-12-22", requests: 3 },
  ] });
  const peak = renderActivity(late, "requests", THEME, "bars", "accent");
  assert.match(text(find(peak, "usage-trend-stats-peak")), /Peak 12-18 · 42/);
  assert.match(text(find(peak, "usage-trend-stats-latest")), /Latest 12-22 · 3/);
  assert.equal(find(peak, "usage-bar-2026-12-18").styles.h, 48);
  // A 30 day series still renders markers and a wrapping, shrinkable stat row.
  const daily = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(2026, 10, 24 + i);
    daily.push({ date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`, cost_usd: 1 + i });
  }
  const wide = renderActivity({ window: "30d", start_date: "2026-11-24", end_date: "2026-12-23", daily }, "cost", THEME, "dots", "green");
  assert.equal(find(wide, "usage-dots-stats").styles.flex_wrap, true);
  assert.match(text(find(wide, "usage-dots-stats-peak")), /Peak 12-23/);
});

test("unknown style, palette or metric fall back to safe defaults", () => {
  const tree = renderActivity(data(), "bogus", THEME, "pie", "purple");
  assert.match(text(tree), /Normalized tokens · daily/);
  assert.equal(byIdPrefix(tree, "usage-bar-").length, 7);
  assert.equal(find(tree, "usage-bar-2026-12-18").styles.bg, THEME.accent);
});

test("renders under the old tests' element proxy too (no null children, tooltip is a string)", () => {
  for (const style of ["calendar", "dots", "bars"]) {
    for (const metric of ["cost", "requests", "tokens", "hitRate"]) {
      const tree = renderActivity(data(), metric, THEME, style, "green");
      for (const node of allNodes(tree)) {
        if (node.props.tooltip !== undefined) assert.equal(typeof node.props.tooltip, "string");
      }
    }
  }
});
