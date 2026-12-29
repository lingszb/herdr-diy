const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const runtime = path.join(__dirname, "../../mods/better-sidebar");

function element() {
  const node = { nodes: [], handlers: {}, props: {} };
  const proxy = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "child") return (c) => { assert.ok(c != null, "Herdr rejects null children"); target.nodes.push(c); return proxy; };
      if (key === "children") return (c) => (target.nodes.push(...c), proxy);
      if (key === "when") return (cond, build) => (cond && build(proxy), proxy);
      return (...args) => {
        if (key === "id") target.id = args[0];
        if (key === "on_click") target.handlers.click = args[0];
        if (key === "tooltip") target.props.tooltip = args[0];
        else if (typeof args[0] === "string" && args[0].length <= 40) target.props[key] = args[0];
        else if (typeof args[0] === "number" || typeof args[0] === "boolean") target.props[key] = args[0];
        return proxy;
      };
    },
  });
  return proxy;
}

const find = (node, id) => (node?.id === id ? node : node?.nodes?.map((n) => find(n, id)).find(Boolean));
const text = (node) => (typeof node === "string" ? node : (node?.nodes ?? []).map(text).join(" "));
const cx = {
  notify() {},
  stop_propagation() {},
  focus_handle: () => ({}),
  timer: { every() {} },
  spawn(fn) { return fn(cx); },
};
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };

function okData({ window = "7d", db = "abc", start = "2026-12-16" } = {}) {
  return {
    status: "ok",
    window,
    start_date: start,
    end_date: "2026-12-22",
    generated_at: 1766400000,
    fingerprint: "fp-" + window,
    db,
    user_version: 32,
    expected_user_version: 32,
    totals: {
      requests: 12, success_requests: 11, non_200_requests: 1, non_200_ratio: 0.083333,
      uncached_input_tokens: 100, total_input_tokens: 1000, cache_read_tokens: 900,
      cache_creation_tokens: 10, output_tokens: 50, total_tokens: 1050, cache_hit_rate: 0.9,
      cost_usd: 1.234, zero_cost_requests: 3, avg_latency_ms: 150,
    },
    mixed_semantics: false,
    unknown_semantics_rows: 0,
    app_filter: null,
    available_apps: ["claude", "codex"],
    sources_by_app: [{ app_type: "claude", data_source: "proxy", requests: 8 }, { app_type: "codex", data_source: "codex_session", requests: 4 }],
    semantics_rows: { "1": 5, "2": 7 },
    by_app: [
      { app_type: "claude", requests: 8, uncached_input_tokens: 100, output_tokens: 50, total_input_tokens: 1000, cache_read_tokens: 900, cache_creation_tokens: 10, total_tokens: 1050, cost_usd: 0.9 },
      { app_type: "codex", requests: 4, uncached_input_tokens: 0, output_tokens: 0, total_input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 250, cost_usd: 0.334 },
    ],
    top_models: [
      { model: "claude-sonnet", requests: 8, uncached_input_tokens: 100, output_tokens: 50, total_input_tokens: 1000, cache_read_tokens: 900, cache_creation_tokens: 10, total_tokens: 1050, cost_usd: 0.9 },
      { model: "gpt-5", requests: 4, uncached_input_tokens: 0, output_tokens: 0, total_input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 250, cost_usd: 0.334 },
    ],
    recent_logs: [
      { created_at: 1797921428, app_type: "claude", provider_id: "p1", model: "deepseek-ai/DeepSeek-V4.1-Flash", source: "proxy", status_code: 200, uncached_input_tokens: 515, total_input_tokens: 76163, output_tokens: 9, cache_read_tokens: 75648, cache_creation_tokens: 0, cache_hit_rate: 0.993238, cost_usd: 0.0006, latency_ms: 516, first_token_ms: null },
      { created_at: 1797921400, app_type: "codex", provider_id: "p2", model: "gpt-6.2-sol", source: "codex_session", status_code: 500, uncached_input_tokens: 10, total_input_tokens: 10, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cache_hit_rate: null, cost_usd: 0, latency_ms: 120, first_token_ms: 40 },
    ],
    recent_logs_truncated: true,
    daily: [
      { date: "2026-12-21", source: "logs", uncached_input_tokens: 100, output_tokens: 50, total_input_tokens: 1000, cache_read_tokens: 900, cache_creation_tokens: 10, total_tokens: 1050, requests: 5, cost_usd: 0.5 },
      { date: "2026-12-22", source: "rollup", uncached_input_tokens: 0, output_tokens: 0, total_input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 0, requests: 7, cost_usd: 0.734 },
    ],
    providers: [
      {
        id: "p1", app_type: "claude", name: "Alice.Smith@Example.COM (Work)", is_current: true,
        limit_daily_usd: 5, limit_monthly_usd: 20, is_healthy: true, consecutive_failures: 0,
      },
      {
        id: "p2", app_type: "codex", name: "Plain Provider", is_current: false,
        limit_daily_usd: null, limit_monthly_usd: null, is_healthy: false, consecutive_failures: 3,
      },
    ],
    by_provider: [
      { provider_id: "p1", requests: 8, total_tokens: 800, cost_usd: 2.5 },
      { provider_id: "p2", requests: 4, total_tokens: 250, cost_usd: 0.1 },
    ],
    sources: { rollup_rows: 1, rollup_days: 1, log_rows: 5, log_days: 1, overlap_days_excluded: 0 },
    warnings: [],
  };
}

// Shared VM context: each view file is evaluated in its own scope and its exports
// become globals, as lists.test.cjs does. State is swapped through `vm.current`.
const inputs = new Map();
const inputState = {
  new: (opts) => {
    let value = opts?.placeholder && false ? "" : "";
    const state = {
      opts,
      value: () => value,
      set_value: (next) => { value = String(next ?? ""); },
      on: () => {},
      focus() {}, blur() {}, release() {},
    };
    inputs.set(state, state);
    return state;
  },
};
const vmContext = vm.createContext({
  Date, JSON, Map, Set, Math, Number, Object, Array, String, Error, Promise, console,
  div: element, v_flex: element, h_flex: element, svg: element, image: element,
  Input: { new: (state) => element().id("input") },
  InputState: inputState, ScrollHandle: { new: () => ({}) },
  theme: () => new Proxy({}, { get: (_t, k) => String(k) }),
});

function loadView(file, cxFor) {
  const source = fs.readFileSync(path.join(runtime, file), "utf8").replace(/^import\s+[\s\S]*?;\r?\n/gm, "");
  const names = [...source.matchAll(/^export (?:async )?(?:class|function|const) (\w+)/gm)].map((m) => m[1]);
  vm.runInContext(`Object.assign(globalThis, (() => { ${source.replaceAll("export ", "")}\nreturn { ${names.join(", ")} }; })());`, vmContext);
  return names;
}

function harness({ response = okData(), active = "usage", hidden = false, winActive = true, shared = {} } = {}) {
  // Real nodes, not the element proxy: the view inspects panel hidden/active via findNode.
  const state = {
    root: { id: "root", children: [{ id: "panel", hidden, children: [{ id: "panel-body", active }] }] },
    winActive, execCalls: [], commands: [], shared: { ...shared }, timers: [], responses: [],
  };
  const c = {};
  c.notify = () => {};
  c.stop_propagation = () => {};
  c.focus_handle = () => ({});
  c.spawn = (fn) => fn(c);
  c.timer = { every: (ms, fn) => { const task = { ms, fn, cancelled: false, cancel() { task.cancelled = true; } }; state.timers.push(task); return task; } };
  Object.assign(vmContext, {
    layout: () => state.root,
    window: () => ({ active: state.winActive }),
    appHome: () => "/app",
    run: (name, args) => state.commands.push({ name, args }),
    shared: (k) => state.shared[k],
    setShared: (k, v) => (state.shared[k] = v),
    checking: () => false,
    exec: async (cmd, args, opts) => {
      state.execCalls.push({ cmd, args, opts });
      let next = state.responses.length ? state.responses.shift() : response;
      if (next && typeof next.then === "function") next = await next;
      if (next instanceof Error) throw next;
      return { code: 0, stdout: JSON.stringify(next) };
    },
  });
  loadView("views/find-node.js");
  loadView("views/usage-charts.js");
  loadView("views/agent-icons.js");
  loadView("views/usage.js");
  const mod = new vmContext.Usage();
  mod.init({}, c);
  return { mod, state, cx: c, tick: async (ctx = cx) => { state.timers[0].fn(ctx); await flush(); } };
}

test("ok state renders masked KPI cards with compact cost label, breakdowns, trend and providers", async () => {
  const { mod, state } = harness();
  await flush();
  assert.equal(state.execCalls.length, 1);
  const call = state.execCalls[0];
  assert.equal(call.cmd, "python");
  assert.deepEqual(Array.from(call.args), ["-I", "-B", "-X", "utf8", "/app/mods/better-sidebar/usage_stats.py", "--window", "7d"]);
  const tree = mod.render();
  assert.match(text(find(tree, "usage-kpi-tokens")), /Normalized tokens 1,060/);
  assert.match(find(tree, "usage-kpi-tokens").props.tooltip, /In 1,000 \(cache read 900\) · Out 50/);
  // 900 cache read ÷ (100 uncached + 10 cache write + 900 cache read), CC Switch's口径
  assert.match(text(find(tree, "usage-kpi-cache")), /Cache hit rate 89\.1%/);
  assert.match(text(find(tree, "usage-kpi-cost")), /Cost \$1\.23/);
  assert.match(find(tree, "usage-kpi-cost").props.tooltip, /Zero-cost requests: 3/);
  assert.match(find(tree, "usage-kpi-requests").props.tooltip, /Non-200: 1 \(8\.3%\)/);
  assert.match(text(find(tree, "usage-section-apps")), /Claude Code 8 req/);
  assert.match(text(find(tree, "usage-section-apps")), /Codex 4 req/);
  assert.ok(find(tree, "usage-bar-2026-12-21"));
  assert.ok(find(tree, "usage-bar-2026-12-22"));
  assert.ok(find(tree, "usage-tab-logs"), "details tabs are shown");
  assert.match(text(find(tree, "usage-tab-panel")), /deepseek-ai\/DeepSeek-V4\.1-Flash/);
  assert.ok(!find(tree, "usage-state-unavailable"));
  assert.ok(!find(tree, "usage-state-degraded"));
  assert.ok(!find(tree, "usage-semantics-warning"));
  assert.ok(!find(tree, "usage-dashboard")?.nodes?.some((n) => n?.props?.bg === "blocked18"), "failed log row is not in the list");
  // The agents dropdown is closed by default; its trigger shows "All agents" and the menu opens with icons.
  assert.match(text(find(tree, "usage-agent-trigger")), /All agents/);
  assert.ok(!find(tree, "usage-agent-menu"));
  assert.match(text(find(tree, "usage-date-trigger")), /7d/);
});

test("provider names are masked and budget bars only appear when limits are non-null", async () => {
  const { mod } = harness();
  await flush();
  const tree = mod.render();
  const all = text(tree);
  assert.match(all, /A\*\*\*@Example\.COM \(Work\)/);
  assert.ok(!all.includes("Alice.Smith"), "email local part is masked");
  assert.ok(find(tree, "usage-budget-claude:p1-daily"), "daily limit shows a budget row");
  assert.ok(find(tree, "usage-budget-claude:p1-monthly"), "monthly limit shows a budget row");
  assert.match(text(find(tree, "usage-budget-claude:p1-daily")), /Daily limit \$5\.00 · window spend \$2\.50/);
  assert.equal(find(tree, "usage-budget-fill-claude:p1-daily").props.w, 60, "2.5 of 5 fills half of 120px");
  assert.equal(find(tree, "usage-budget-codex:p2"), undefined, "provider p2 has no limits, so no budget block");
  assert.ok(find(tree, "usage-provider-codex:p2"));
  assert.match(text(find(tree, "usage-provider-codex:p2")), /Unhealthy · 3 failures/);
  assert.match(text(find(tree, "usage-provider-claude:p1")), /Healthy/);
});

test("only a daily limit shows only a daily bar; a provider with one null limit hides that bar", async () => {
  const data = okData();
  data.providers = [
    { id: "p3", app_type: "claude", name: "Only Daily", is_current: false, limit_daily_usd: 1, limit_monthly_usd: null, is_healthy: null },
  ];
  data.by_provider = [];
  const { mod } = harness({ response: data });
  await flush();
  const tree = mod.render();
  assert.ok(find(tree, "usage-budget-claude:p3-daily"));
  assert.equal(find(tree, "usage-budget-claude:p3-monthly"), undefined);
  assert.match(text(find(tree, "usage-provider-claude:p3")), /Health unknown/);
});

test("window switch requests the new window, clears stale data, and drops outdated responses", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { mod, state, cx: c } = harness();
  await flush();
  state.responses.push(pending); // 30d request stays in flight
  find(mod.render(), "usage-date-trigger").handlers.click({}, c);
  find(mod.render(), "usage-window-30d").handlers.click({}, c);
  assert.equal(mod.period, "30d");
  assert.equal(mod.data, null, "old window data is not shown under the new window");
  assert.match(text(mod.render()), /Loading usage/);
  const args = state.execCalls.at(-1).args;
  assert.deepEqual(Array.from(args.slice(-2)), ["--window", "30d"]);
  assert.ok(!args.includes("--fingerprint"), "a window switch never reuses another window's fingerprint");
  assert.equal(mod.busy, true);
  // Switching again while 30d is in flight bumps the generation; 30d's late answer is ignored.
  state.responses.push(okData({ window: "today", start: "2026-12-22" }));
  mod.setPeriod("today", c);
  assert.equal(mod.period, "today");
  assert.equal(mod.again, true, "refresh during a running call is queued, not dropped");
  release(okData({ window: "30d", start: "2026-11-23" }));
  await flush();
  assert.equal(mod.data.window, "today", "late 30d answer is ignored and the queued today refresh ran");
  assert.equal(mod.data.start_date, "2026-12-22");
  assert.equal(state.execCalls.at(-1).args.at(-1), "today");
});

test("date dropdown shows presets and supports a custom inclusive range", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  let tree = mod.render();
  assert.match(text(find(tree, "usage-date-trigger")), /7d/);
  assert.equal(find(tree, "usage-date-menu"), undefined, "the dropdown starts folded");
  find(tree, "usage-date-trigger").handlers.click({}, c);
  tree = mod.render();
  assert.ok(find(tree, "usage-window-14d"), "14d preset like CC Switch");
  assert.equal(find(tree, "usage-window-7d").props.bg, "accent18");
  assert.equal(find(tree, "usage-window-today").props.bg, "chrome");
  assert.ok(find(tree, "usage-date-start"), "custom start input is shown");
  const before = state.execCalls.length;
  find(tree, "usage-window-7d").handlers.click({}, c);
  await flush();
  assert.equal(state.execCalls.length, before, "clicking the active preset does nothing");
  assert.equal(find(mod.render(), "usage-date-menu"), undefined);
  find(mod.render(), "usage-date-trigger").handlers.click({}, c);
  state.responses.push(okData({ window: "all", start: null }));
  find(mod.render(), "usage-window-all").handlers.click({}, c);
  await flush();
  assert.equal(mod.period, "all");
  assert.equal(state.execCalls.at(-1).args.at(-1), "all");
  const all = mod.render();
  assert.match(text(all), /up to 2026-12-22/);
  assert.ok(find(all, "usage-heatmap"), "All draws the calendar heatmap");
  assert.ok(find(all, "usage-heat-2026-12-21"));

  // Custom range: date inputs collect YYYY-MM-DD and send --start/--end.
  find(mod.render(), "usage-date-trigger").handlers.click({}, c);
  mod.dateDraftStart.set_value("2026-12-10");
  mod.dateDraftEnd.set_value("2026-12-15");
  const responses = mod.render();
  assert.ok(find(responses, "usage-date-apply"));
  state.responses.push(okData({ window: "custom", start: "2026-12-10" }));
  find(responses, "usage-date-apply").handlers.click({}, c);
  await flush();
  const args = Array.from(state.execCalls.at(-1).args);
  assert.deepEqual(args.slice(-6), ["--window", "custom", "--start", "2026-12-10", "--end", "2026-12-15"]);
  assert.equal(mod.period, "custom");
  assert.match(text(mod.render()), /2026-12-10 → 2026-12-15/);
  // An invalid range is refused without clearing the current data.
  assert.equal(mod.setPeriod("custom", c, { start: "2026-12-15", end: "2026-12-10" }), false);
  assert.equal(mod.period, "custom");
});

test("agents dropdown opens a multi-select list with icons and sends --app per agent", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  let tree = mod.render();
  assert.match(text(find(tree, "usage-agent-trigger")), /All agents/);
  assert.equal(find(tree, "usage-agent-menu"), undefined, "the dropdown starts folded");
  find(tree, "usage-agent-trigger").handlers.click({}, c);
  tree = mod.render();
  assert.ok(find(tree, "usage-agent-menu"));
  assert.ok(find(tree, "usage-agent-option-claude"));
  assert.ok(find(tree, "usage-agent-option-codex"));
  assert.ok(find(tree, "usage-agent-option-agy"), "agents with CC Switch icons are listed");
  state.responses.push(okData({ window: "7d" }));
  find(tree, "usage-agent-option-codex").handlers.click({}, c);
  await flush();
  assert.deepEqual(Array.from(mod.apps), ["codex"]);
  assert.deepEqual(Array.from(state.execCalls.at(-1).args.slice(-2)), ["--app", "codex"]);
  assert.ok(!state.execCalls.at(-1).args.includes("--fingerprint"));
  let filtered = mod.render();
  assert.match(text(find(filtered, "usage-agent-trigger")), /Codex/);
  // Multi-select: the menu is still open after the first pick; add Claude Code too.
  assert.ok(find(filtered, "usage-agent-menu"), "the menu stays open after toggling");
  assert.ok(find(filtered, "usage-agent-option-claude"));
  state.responses.push(okData({ window: "7d" }));
  find(filtered, "usage-agent-option-claude").handlers.click({}, c);
  await flush();
  assert.deepEqual(Array.from(mod.apps).sort(), ["claude", "codex"]);
  assert.deepEqual(Array.from(state.execCalls.at(-1).args.slice(-4)), ["--app", "claude", "--app", "codex"]);
  // Clear resets to all agents and closes the dropdown.
  filtered = mod.render();
  state.responses.push(okData({ window: "7d" }));
  find(filtered, "usage-agent-clear").handlers.click({}, c);
  await flush();
  assert.deepEqual(Array.from(mod.apps), []);
  assert.ok(!state.execCalls.at(-1).args.includes("--app"));
  assert.equal(mod.agentOpen, false);
});

test("KPI cells pick the trend metric and the arrow expands the token breakdown", async () => {
  const { mod, cx: c } = harness();
  await flush();
  let tree = mod.render();
  assert.equal(mod.metric, "tokens");
  assert.ok(!find(tree, "usage-kpi-more"));
  assert.match(text(find(tree, "usage-section-trend")), /Normalized tokens · daily/);
  find(tree, "usage-kpi-cost").handlers.click({}, c);
  tree = mod.render();
  assert.equal(mod.metric, "cost");
  assert.match(text(find(tree, "usage-section-trend")), /Cost · daily/);
  find(tree, "usage-kpi-toggle").handlers.click({}, c);
  tree = mod.render();
  assert.ok(find(tree, "usage-kpi-more"));
  assert.match(text(find(tree, "usage-kpi-more")), /Fresh input 100 Output 50 Cache write 10 Cache read 900/);
});

test("sync interval options reschedule the timer and Manual only stops polling", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  assert.equal(state.timers.at(-1).ms, 30000, "default 30s like before");
  find(mod.render(), "usage-settings").handlers.click({}, c);
  find(mod.render(), "usage-refresh-10000").handlers.click({}, c);
  assert.equal(state.timers.length, 2);
  assert.equal(state.timers[0].cancelled, true);
  assert.equal(state.timers[1].ms, 10000);
  assert.equal(state.shared["better-sidebar.usage.refresh_ms"], 10000);
  find(mod.render(), "usage-refresh-manual").handlers.click({}, c);
  assert.equal(state.timers.at(-1).cancelled, true);
  assert.equal(state.shared["better-sidebar.usage.refresh_ms"], 0);
  // The visible label tells when the panel last synced.
  assert.match(text(mod.render()), /Synced (just now|\d+m ago)/);
});

test("Logs, Providers and Models tabs switch the details panel", async () => {
  const { mod, cx: c } = harness();
  await flush();
  let tree = mod.render();
  assert.match(text(find(tree, "usage-log-0")), /deepseek-ai\/DeepSeek-V4\.1-Flash/);
  find(tree, "usage-tab-models").handlers.click({}, c);
  tree = mod.render();
  assert.match(text(find(tree, "usage-tab-panel")), /claude-sonnet.*gpt-5/);
  find(tree, "usage-tab-providers").handlers.click({}, c);
  tree = mod.render();
  assert.match(text(find(tree, "usage-tab-panel")), /A\*\*\*@Example\.COM \(Work\)/);
});

test("fingerprint hit (unchanged) keeps current data and sends the previous fingerprint on poll", async () => {
  const { mod, state, tick } = harness();
  await flush();
  state.responses.push({ unchanged: true, fingerprint: "fp-7d" });
  await tick();
  const pollArgs = state.execCalls.at(-1).args;
  assert.deepEqual(Array.from(pollArgs.slice(-4)), ["--window", "7d", "--fingerprint", "fp-7d"]);
  assert.equal(mod.data.status, "ok", "data kept on unchanged");
  assert.match(text(mod.render()), /Normalized tokens/);
});

test("unavailable state shows a message and no dashboard", async () => {
  const { mod } = harness({ response: { status: "unavailable", reason: "missing_db", window: "7d", db: "x" } });
  await flush();
  const tree = mod.render();
  const box = find(tree, "usage-state-unavailable");
  assert.ok(box);
  assert.match(text(box), /No CC Switch database found/);
  assert.match(text(box), /Reason: missing_db/);
  assert.equal(find(tree, "usage-dashboard"), undefined);
  assert.equal(find(tree, "usage-kpi-cost"), undefined);
  const locked = harness({ response: { status: "unavailable", reason: "db_locked", window: "7d" } });
  await flush();
  assert.match(text(find(locked.mod.render(), "usage-state-unavailable")), /locked or busy/);
});

test("degraded state shows the banner and still renders available data", async () => {
  const mismatch = { ...okData(), status: "degraded", reason: "user_version_mismatch", user_version: 30, warnings: ["user_version_mismatch: expected 32, got 30"] };
  const { mod } = harness({ response: mismatch });
  await flush();
  const tree = mod.render();
  const banner = find(tree, "usage-state-degraded");
  assert.ok(banner);
  assert.match(text(banner), /version 30 \(expected 32\)/);
  assert.ok(find(tree, "usage-dashboard"), "data still shown");
  const schema = harness({
    response: { status: "degraded", reason: "schema_changed", window: "7d", missing_tables: ["usage_daily_rollups"], missing_columns: { proxy_request_logs: ["latency_ms"] }, warnings: ["schema_changed"] },
  });
  await flush();
  const tree2 = schema.mod.render();
  const banner2 = find(tree2, "usage-state-degraded");
  assert.match(text(banner2), /schema changed/i);
  assert.match(text(banner2), /usage_daily_rollups/);
  assert.match(text(banner2), /proxy_request_logs\(latency_ms\)/);
  assert.equal(find(tree2, "usage-dashboard"), undefined, "no totals means no dashboard");
});

test("collector failure becomes a graceful unavailable state", async () => {
  const { mod } = harness({ response: new Error("boom") });
  await flush();
  const tree = mod.render();
  assert.match(text(find(tree, "usage-state-unavailable")), /Usage collector failed/);
  assert.equal(find(tree, "usage-dashboard"), undefined);
});

test("mixed token semantics shows a warning banner", async () => {
  const data = { ...okData(), mixed_semantics: true, unknown_semantics_rows: 4, semantics_rows: { "0": 4, "1": 5, "2": 3 } };
  const { mod } = harness({ response: data });
  await flush();
  assert.match(text(find(mod.render(), "usage-semantics-warning")), /Mixed token semantics.*4 row\(s\) had unknown semantics/);
});

test("polling is gated on active window, visible panel and usage being the active panel", async () => {
  const { state, tick } = harness({ active: "messages" });
  await flush();
  assert.equal(state.timers.length, 1);
  assert.equal(state.timers[0].ms, 30000);
  const count = () => state.execCalls.length;
  const base = count();
  await tick();
  assert.equal(count(), base, "active panel is messages, so no poll");
  state.root.children[0].children[0].active = "usage";
  state.root.children[0].hidden = true;
  await tick();
  assert.equal(count(), base, "hidden panel does not poll");
  state.root.children[0].hidden = false;
  state.winActive = false;
  await tick();
  assert.equal(count(), base, "inactive window does not poll");
  state.winActive = true;
  await tick();
  assert.equal(count(), base + 1, "polls when visible and active on usage");
});

test("Usage leaves panel toggling to the tab row", async () => {
  const { mod } = harness();
  await flush();
  assert.equal(find(mod.render(), "usage-back"), undefined);
});

test("the Agents heading no longer duplicates the Usage shortcut now that the tab row owns it", () => {
  const live = {
    commands: [], shared: {},
    root: { id: "root", children: [{ id: "panel", children: [{ id: "panel-body", active: "changes" }] }] },
  };
  const ctx = vm.createContext({
    Date, JSON, Map, Set, Math, console,
    div: element, svg: element, image: element, v_flex: element, h_flex: element,
    Popover: { new: element },
    agents: () => [], terminals: () => [], panes: () => [], focused: () => null, spaces: () => [],
    run: (name, args) => live.commands.push({ name, args }),
    theme: () => new Proxy({}, { get: (_t, k) => String(k) }),
    shared: (k) => live.shared[k], setShared: (k, v) => (live.shared[k] = v),
    setAgentOrder() {}, openOverlay() {}, closeOverlay() {},
    props: () => ({ view: "agents" }), window: () => ({ platform: "windows" }),
    terminalRows: () => null, checking: () => true, layoutOptions: () => ({}),
    layout: () => live.root, updates: () => ({ app: { ready: false } }),
    nextCommand: () => new Promise(() => {}), appHome: () => "/app", readTextFile: async () => null, writeTextFile: async () => null,
  });
  for (const file of ["settings.js", "defaults.js", "views/find-node.js", "views/ui.js", "views/prompts.js", "views/needs.js", "views/a2a.js", "views/agents.js"]) {
    const source = fs.readFileSync(path.join(runtime, file), "utf8").replace(/^import\s+[\s\S]*?;\r?\n/gm, "").replaceAll("export ", "");
    const names = [...source.matchAll(/^(?:export )?(?:async )?(?:class|function|const) (\w+)/gm)].map((m) => m[1]);
    vm.runInContext(`Object.assign(globalThis, (() => { ${source}\nreturn { ${names.join(", ")} }; })());`, ctx);
  }
  const mod = new ctx.Agents();
  mod.init({}, cx);
  const tree = mod.render();
  assert.equal(find(tree, "open-usage"), undefined);
  assert.equal(find(tree, "open-messages"), undefined);
});

test("agents dropdown keeps a stable candidate order and lists extra data apps alphabetically", async () => {
  const metaOrder = ["claude", "claude-desktop", "codex", "gemini", "grokbuild", "opencode", "openclaw", "hermes", "pi", "mcode", "kimi", "dsh", "qoder", "agy", "omp", "copilot", "workbuddy", "codebuddy", "zcode"];
  const data = okData();
  data.available_apps = ["zz-extra", "codex", "aa-extra", "claude", "zz-extra", ...metaOrder];
  data.by_app = [
    { app_type: "mm-extra", requests: 1 },
    { app_type: "codex", requests: 4 },
    { app_type: "aa-extra", requests: 1 },
  ];
  const { mod, cx: c } = harness({ response: data });
  await flush();
  const optionIds = (menu) => (find(menu, "usage-agent-list")?.nodes ?? [])
    .map((n) => n.id.slice("usage-agent-option-".length));
  find(mod.render(), "usage-agent-trigger").handlers.click({}, c);
  const first = optionIds(find(mod.render(), "usage-agent-menu"));
  const scroll = mod.menuScroll;
  assert.deepEqual(first.slice(0, metaOrder.length), metaOrder, "known apps in APP_META order");
  assert.deepEqual(first.slice(metaOrder.length), ["aa-extra", "mm-extra", "zz-extra"], "extra apps sorted after known apps");
  // Toggling a selection must not reshuffle the list.
  find(mod.render(), "usage-agent-option-zz-extra").handlers.click({}, c);
  assert.deepEqual(optionIds(find(mod.render(), "usage-agent-menu")), first);
  await flush();
  assert.deepEqual(optionIds(find(mod.render(), "usage-agent-menu")), first);
  assert.equal(mod.menuScroll, scroll);
  // A reversed collector order still yields the same candidate list.
  const reversed = okData();
  reversed.available_apps = [...data.available_apps].reverse();
  reversed.by_app = [...data.by_app].reverse();
  const other = harness({ response: reversed });
  await flush();
  find(other.mod.render(), "usage-agent-trigger").handlers.click({}, c);
  assert.deepEqual(optionIds(find(other.mod.render(), "usage-agent-menu")), first);

});

test("agentOptions keeps APP_META order then sorts extra apps", () => {
  const metaOrder = ["claude", "claude-desktop", "codex", "gemini", "grokbuild", "opencode", "openclaw", "hermes", "pi", "mcode", "kimi", "dsh", "qoder", "agy", "omp", "copilot", "workbuddy", "codebuddy", "zcode"];
  const direct = Array.from(vmContext.agentOptions(
    { available_apps: ["zz", "b", "a", "claude", ...metaOrder.slice(1)], by_app: [{ app_type: "c" }, { app_type: "codex" }] },
    ["a"],
  ));
  assert.deepEqual(direct.slice(0, metaOrder.length), metaOrder);
  assert.deepEqual(direct.slice(metaOrder.length), ["a", "b", "c", "zz"]);
});

test("consecutive agent toggles merge into one trailing refresh and drop stale answers", async () => {
  const releases = [];
  const pending = () => new Promise((resolve) => { releases.push(resolve); });
  const { mod, state, cx: c } = harness();
  await flush();
  assert.equal(state.execCalls.length, 1);
  // Keep the next read in flight, then toggle twice quickly.
  state.responses.push(pending());
  find(mod.render(), "usage-agent-trigger").handlers.click({}, c);
  find(mod.render(), "usage-agent-option-codex").handlers.click({}, c);
  assert.equal(state.execCalls.length, 2, "first toggle starts a read");
  find(mod.render(), "usage-agent-option-claude").handlers.click({}, c);
  assert.equal(state.execCalls.length, 2, "second toggle queues instead of reading again");
  assert.equal(mod.again, true);
  // The first answer belongs to the obsolete {codex} selection and must be discarded.
  state.responses.push({ ...okData(), app_filter: ["claude", "codex"] });
  releases[0]({ ...okData(), app_filter: ["codex"] });
  await flush();
  assert.equal(state.execCalls.length, 3, "exactly one trailing read for the final selection");
  const args = Array.from(state.execCalls.at(-1).args);
  assert.deepEqual(args.slice(-4), ["--app", "claude", "--app", "codex"]);
  assert.ok(!args.includes("--fingerprint"));
  assert.deepEqual(Array.from(mod.data.app_filter), ["claude", "codex"]);
  assert.equal(mod.busy, false);
  assert.equal(mod.again, false);
});

test("a manual refresh during an in-flight read is dropped, not queued", async () => {
  const releases = [];
  const pending = () => new Promise((resolve) => { releases.push(resolve); });
  const { mod, state, cx: c } = harness();
  await flush();
  state.responses.push(pending());
  mod.setPeriod("30d", c);
  assert.equal(state.execCalls.length, 2);
  mod.refresh(c);
  mod.refresh(c);
  assert.equal(mod.again, false, "same-filter refresh is not queued");
  assert.equal(state.execCalls.length, 2);
  releases[0](okData({ window: "30d", start: "2026-11-23" }));
  await flush();
  assert.equal(state.execCalls.length, 2, "no redundant second read");
  assert.equal(mod.data.window, "30d");
  assert.ok(!mod.busy);
});

test("a late response from an obsolete filter never overwrites the current data", async () => {
  const releases = [];
  const pending = () => new Promise((resolve) => { releases.push(resolve); });
  const { mod, state, cx: c } = harness();
  await flush();
  // A response for an obsolete selection is discarded even when nothing is queued.
  state.responses.push(pending());
  mod.setApps(["claude"], c);           // superseded before it answers
  state.responses.push(pending());
  mod.setApps(["codex"], c);            // queued; starts once claude's late answer lands
  releases[0]({ ...okData(), app_filter: ["claude"] });
  await flush();
  assert.equal(state.execCalls.length, 3);
  assert.deepEqual(Array.from(state.execCalls.at(-1).args.slice(-2)), ["--app", "codex"]);
  // 7d/codex is in flight; clear back to all agents before it lands.
  state.responses.push(pending());
  mod.setApps([], c);                   // queued; supersedes codex
  releases[1]({ ...okData(), app_filter: ["codex"] });
  await flush();
  assert.equal(state.execCalls.length, 4);
  assert.ok(!Array.from(state.execCalls.at(-1).args).includes("--app"));
  assert.ok(mod.busy, "cleared filter read is in flight");
  state.responses.push(okData());
  releases[2](okData());
  await flush();
  assert.equal(mod.data.app_filter, null);
  assert.ok(!mod.busy);
  assert.equal(mod.again, false);
});

test("polling is skipped when hidden or inactive and a timer tick during a busy read coalesces", async () => {
  const releases = [];
  const pending = () => new Promise((resolve) => { releases.push(resolve); });
  const { mod, state, tick } = harness();
  await flush();
  assert.equal(state.execCalls.length, 1);
  state.root.children[0].hidden = true;
  await tick();
  assert.equal(state.execCalls.length, 1, "hidden panel does not poll");
  state.root.children[0].hidden = false;
  state.winActive = false;
  await tick();
  assert.equal(state.execCalls.length, 1, "inactive window does not poll");
  state.winActive = true;
  state.responses.push(pending());
  state.timers[0].fn(cx); // poll starts a read
  assert.equal(state.execCalls.length, 2);
  state.timers[0].fn(cx); // tick while busy -> coalesced
  state.timers[0].fn(cx);
  assert.equal(state.execCalls.length, 2, "ticks while busy do not spawn extra reads");
  releases[0]({ unchanged: true, fingerprint: "fp-7d" });
  await flush();
  assert.equal(state.execCalls.length, 2, "ticks for the same filter are dropped, not queued");
  // A filter change during an in-flight poll still gets its own trailing read.
  state.responses.push(pending());
  await tick();
  assert.equal(state.execCalls.length, 3);
  state.responses.push(okData({ window: "14d" }));
  mod.setPeriod("14d", cx);
  releases[1]({ unchanged: true, fingerprint: "fp-7d" });
  await flush();
  assert.equal(state.execCalls.length, 4);
  assert.equal(mod.data.window, "14d");
  // Manual-only: even a late callback from the old timer issues no read, and no new timer is registered.
  const before = state.timers.length;
  mod.setRefreshMs(0, cx);
  assert.equal(state.timers.length, before, "Manual only registers no timer");
  state.timers[before - 1].fn(cx);
  await flush();
  assert.equal(state.execCalls.length, 4);
});

test("providers and budgets match on (app_type, provider_id) when ids collide across apps", async () => {
  const data = okData();
  data.providers = [
    { id: "shared", app_type: "claude", name: "Claude Shared", is_current: true, limit_daily_usd: 10, limit_monthly_usd: null, is_healthy: true, consecutive_failures: 0 },
    { id: "shared", app_type: "codex", name: "Codex Shared", is_current: true, limit_daily_usd: 4, limit_monthly_usd: null, is_healthy: true, consecutive_failures: 0 },
    { id: "solo", app_type: "gemini", name: "Gemini Solo", is_current: false, limit_daily_usd: 2, limit_monthly_usd: 8, is_healthy: true, consecutive_failures: 0 },
  ];
  data.by_provider = [
    { provider_id: "shared", app_type: "claude", requests: 3, total_tokens: 300, cost_usd: 2 },
    { provider_id: "shared", app_type: "codex", requests: 2, total_tokens: 200, cost_usd: 3 },
    { provider_id: "solo", requests: 1, total_tokens: 100, cost_usd: 1 },
  ];
  const { mod, cx: c } = harness({ response: data });
  await flush();
  let tree = mod.render();
  assert.equal(find(tree, "usage-budget-fill-claude:shared-daily").props.w, 24);
  assert.equal(find(tree, "usage-budget-fill-codex:shared-daily").props.w, 90);
  // Unambiguous id without app_type on the spend row still matches.
  assert.match(text(find(tree, "usage-budget-gemini:solo-daily")), /Daily limit \$2\.00 · window spend \$1\.00/);
  assert.match(text(find(tree, "usage-budget-gemini:solo-monthly")), /Monthly limit \$8\.00 · window spend \$1\.00/);
  // Providers tab (all agents) resolves names by (app_type, provider_id) too.
  find(tree, "usage-tab-providers").handlers.click({}, c);
  tree = mod.render();
  const stats = text(find(tree, "usage-provider-stats"));
  assert.match(stats, /Claude Shared/);
  assert.match(stats, /Codex Shared/);
  assert.match(stats, /Gemini Solo/);
  // Ambiguous id without app_type on the spend row does not leak across providers.
  data.by_provider = [{ provider_id: "shared", requests: 1, cost_usd: 9 }];
  const other = harness({ response: data });
  await flush();
  const t2 = other.mod.render();
  const t2all = text(t2);
  assert.ok(!/window spend \$9\.00/.test(t2all), "bare ambiguous id is not attributed to either provider");
  // A spend row for another app with the same id is ignored.
  data.by_provider = [{ provider_id: "shared", app_type: "gemini", requests: 1, cost_usd: 7 }];
  const third = harness({ response: data });
  await flush();
  assert.ok(!/window spend \$7\.00/.test(text(third.mod.render())));
});

test("wiring: main.js registers usage, layout declares the usage block, sync script includes the files", () => {
  const main = fs.readFileSync(path.join(runtime, "main.js"), "utf8");
  assert.match(main, /usage: .*import\("\.\/views\/usage\.js"\).*\.Usage/);
  assert.doesNotMatch(main, /^import .*from "\.\/views\/usage\.js"/m);
  const layout = JSON.parse(fs.readFileSync(path.join(runtime, "../../layouts/Herdr-DIY.json"), "utf8"));
  const walk = (n) => [n, ...(n.children ?? []).flatMap(walk)];
  const stack = walk(layout).find((n) => n.id === "panel-body");
  const usage = stack.children.find((n) => n.id === "usage");
  assert.deepEqual(usage.content, { mod: "better-sidebar", props: { view: "usage" } });
  assert.equal(usage.type, "block");
  const sync = fs.readFileSync(path.join(runtime, "../../scripts/sync-herdr-019.ps1"), "utf8");
  assert.match(sync, /'mods\/better-sidebar\/views\/usage\.js'/);
  assert.match(sync, /'mods\/better-sidebar\/usage_stats\.py'/);
  assert.match(sync, /'needs', 'messages', 'usage'/);
});


test("empty providers render without a null child and rapid agent picks trigger one read", async () => {
  const { mod, state, cx: c } = harness({ response: { ...okData(), providers: [] } });
  await flush();
  assert.equal(find(mod.render(), "usage-section-providers"), undefined);
  const callbacks = [];
  c.timer.after = (ms, fn) => { callbacks.push(fn); return { cancel() {} }; };
  mod.toggleApp("codex", c);
  mod.toggleApp("claude", c);
  assert.equal(state.execCalls.length, 1);
  callbacks.forEach(fn => fn(c));
  await flush();
  assert.equal(state.execCalls.length, 2);
  assert.deepEqual(Array.from(state.execCalls[1].args.slice(-4)), ["--app", "claude", "--app", "codex"]);
});

test("a transient database error is retried even when the file signature is unchanged", async () => {
  const { mod, state, cx: c } = harness({ response: {
    status: "unavailable", reason: "db_locked", window: "7d", fingerprint: "locked"
  } });
  await flush();
  state.responses.push(okData());
  mod.refresh(c);
  await flush();
  assert.ok(!state.execCalls[1].args.includes("--fingerprint"));
  assert.equal(mod.data.status, "ok");
});

test("date overlay picks a calendar day, exact time, follow now and rolling 24h", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  const click = id => find(mod.render(), id).handlers.click({}, c);
  click("usage-date-trigger");
  assert.equal(find(mod.render(), "usage-popover").props.max_h, 366);
  click("usage-month-prev");
  click("usage-month-next");
  click("usage-day-2026-12-18");
  assert.equal(mod.dateDraftStart.value(), "2026-12-18");
  click("usage-time");
  click("usage-now");
  mod.startTime.set_value("26:60");
  click("usage-date-apply");
  assert.equal(state.execCalls.length, 1);
  assert.match(text(mod.render()), /Check dates/);
  mod.startTime.set_value("10:30");
  click("usage-date-apply");
  await flush();
  assert.deepEqual(Array.from(state.execCalls.at(-1).args.slice(-4)), ["--start", "2026-12-18T10:30", "--end", "now"]);
  click("usage-date-trigger");
  click("usage-window-24h");
  await flush();
  assert.equal(state.execCalls.at(-1).args.at(-1), "24h");
  click("usage-date-trigger");
  click("usage-date-cancel");
  assert.equal(mod.period, "24h");
});

test("chart and palette are persistent local display preferences without extra reads", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  const click = id => find(mod.render(), id).handlers.click({}, c);
  click("usage-settings");
  click("usage-chart-dots");
  click("usage-palette-amber");
  click("usage-breakdown-setting");
  assert.ok(find(mod.render(), "usage-dots"));
  assert.equal(state.execCalls.length, 1);
  const next = harness({ shared: state.shared });
  await flush();
  assert.equal(next.mod.style, "dots");
  assert.equal(next.mod.palette, "amber");
  assert.ok(next.mod.more);
});

test("recap is opt-in and expands a project into its matching sessions", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  const click = id => find(mod.render(), id).handlers.click({}, c);
  assert.ok(!state.execCalls[0].args.includes("--recap"));
  const session = { id: "demo-thread", app_type: "codex", requests: 5, tokens: 400, cost_usd: 2, first: 1700000000, last: 1700000300 };
  state.responses.push({ ...okData(), recap: { projects: [{ ...session, path: "D:/demo/alpha", sessions: [session] }],
    log_requests: 6, unmatched_requests: 1, truncated: true } });
  click("usage-recap");
  await flush();
  assert.ok(state.execCalls[1].args.includes("--recap"));
  assert.match(text(mod.render()), /1 unassigned/);
  assert.match(text(mod.render()), /Matched 83%/);
  assert.equal(find(mod.render(), "usage-project-0-share").props.w, "83.33%");
  assert.match(text(mod.render()), /D:\/demo\/alpha/);
  assert.doesNotMatch(text(mod.render()), /demo-thread/);
  click("usage-project-0");
  assert.match(text(mod.render()), /Codex · demo-thread/);
  click("usage-recap");
  assert.equal(state.execCalls.length, 2);
  assert.equal(find(mod.render(), "usage-projects"), undefined);
});

test("Token usage requests hours only on demand, moves through active days and reuses data", async () => {
  const { mod, state, cx: c } = harness();
  await flush();
  assert.ok(!state.execCalls[0].args.includes("--hourly"));
  const click = id => find(mod.render(), id).handlers.click({}, c);
  state.responses.push({ ...okData(), hourly: [
    { hour: "2026-12-19 16:00", uncached_input_tokens: 10, output_tokens: 25, requests: 1 },
    { hour: "2026-12-22 03:00", cache_read_tokens: 75, cache_creation_tokens: 15, requests: 2 },
  ], hourly_truncated: true });
  click("usage-hour");
  await flush();
  assert.ok(state.execCalls.at(-1).args.includes("--hourly"));
  assert.match(text(find(mod.render(), "usage-hours")), /90 tok.*03:00.*168/);
  click("usage-prev-hour-day");
  assert.match(text(find(mod.render(), "usage-hours")), /35 tok.*16:00/);
  click("usage-day");
  assert.ok(find(mod.render(), "usage-section-trend"));
  click("usage-hour");
  assert.equal(state.execCalls.length, 2);
});

test("Logs show TTFT, generation speed and cache hit, including unavailable and estimated values", async () => {
  const data = okData();
  Object.assign(data.recent_logs[0], {ttft_ms: 250, output_tps: 135.56, cache_hit_rate: 0.9999, source: "proxy"});
  Object.assign(data.recent_logs[1], {ttft_ms: null, first_token_ms: null, output_tps: 52, cache_hit_rate: null, source: "codex_session"});
  const { mod } = harness({ response: data });
  await flush();
  assert.match(text(find(mod.render(), "usage-log-metrics-0")), /TTFT 250ms Output 135.6 tok\/s Cache hit 99.9%/);
  assert.match(text(find(mod.render(), "usage-log-metrics-1")), /TTFT — Output ≈52.0 tok\/s Cache hit —/);
});

test("all registered agent icons exist and sync", () => {
  const sync = fs.readFileSync(path.join(runtime, "../../scripts/sync-herdr-019.ps1"), "utf8");
  for (const meta of Object.values(vmContext.APP_META)) {
    assert.ok(fs.existsSync(path.join(runtime, "../..", meta.icon)), meta.icon);
    assert.ok(sync.includes(meta.icon), meta.icon);
  }
});
