const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const runtime = path.join(__dirname, "../../mods/better-sidebar");

// Real a2a.js helpers evaluated once in an isolated context (no Herdr runtime needed).
const a2aHelpers = (() => {
  const source = fs.readFileSync(path.join(runtime, "views/a2a.js"), "utf8")
    .replace(/^import\s+[\s\S]*?;\r?\n/gm, "").replaceAll("export ", "");
  const sandbox = vm.createContext({
    Map, Set, Math, Date, JSON, Promise, Number, String, Boolean, Array, Object, RegExp, console,
  });
  vm.runInContext(source + "\nglobalThis.__helpers = { inferAgentApp, detectTerminalApp };", sandbox);
  return sandbox.__helpers;
})();

// Minimal element proxy: records children, ids, click handlers and plain props.
function element() {
  const node = { nodes: [], handlers: {}, props: {} };
  const proxy = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "child") return (c) => { assert.ok(c != null, "null children are rejected"); target.nodes.push(c); return proxy; };
      if (key === "children") return (c) => (target.nodes.push(...c), proxy);
      if (key === "when") return (cond, build) => (cond && build(proxy), proxy);
      return (...args) => {
        if (key === "id") target.id = args[0];
        if (key === "on_click") target.handlers.click = args[0];
        if (key === "on_key_down") target.handlers.keyDown = args[0];
        if (key === "tooltip") target.props.tooltip = args[0];
        else if (key === "flex_none") target.props.flex_none = true;
        else if (key === "track_scroll") target.props.trackScroll = args[0];
        else if (key === "overflow_y_scrollbar") target.props.overflow_y_scrollbar = true;
        else if (typeof args[0] === "string" && args[0].length <= 40) target.props[key] = args[0];
        else if (typeof args[0] === "number" || typeof args[0] === "boolean") target.props[key] = args[0];
        return proxy;
      };
    },
  });
  return proxy;
}

// Fake glyph returned by the stubbed ./agent-icons.js; tags the agent at construction.
function fakeGlyph(app, size, t) {
  const el = element().id("glyph-" + (app || "unknown"));
  el.props.isGlyph = true;
  el.props.glyphApp = app ?? null;
  el.props.size = size;
  return el;
}

const find = (node, id) => (node?.id === id ? node : node?.nodes?.map((n) => find(n, id)).find(Boolean));
const findAll = (node, pred, out = []) => {
  if (!node || typeof node === "string") return out;
  if (pred(node)) out.push(node);
  for (const n of node.nodes ?? []) findAll(n, pred, out);
  return out;
};
const glyphs = (node) => findAll(node, (n) => n?.props?.isGlyph === true);
const describe = (n) => (typeof n === "string" ? n
  : n?.props?.isGlyph ? "glyph:" + n.props.glyphApp
  : glyphs(n).length ? "glyph:" + glyphs(n)[0].props.glyphApp
  : text(n));
const text = (node) => (typeof node === "string" ? node : (node?.nodes ?? []).map(text).join(" "));

// Thread grouping mirroring a2a.js buildThreads for the synthetic records used here:
// pairs messages both ways, attaches parent/child from spawn records or live parents.
function buildThreadsStub(records, liveTerms = []) {
  const liveParent = new Map(liveTerms.filter((t) => t.parent).map((t) => [t.address, t.parent]));
  const spawnParent = new Map();
  const byPair = new Map();
  for (const r of [...records].sort((a, b) => (a.time || 0) - (b.time || 0))) {
    const pair = [r.sender, r.recipient].sort();
    if (r.kind === "hc_spawn" || r.kind === "spawn_agent") spawnParent.set(r.recipient, r.sender);
    const id = pair.join(" ↔ ");
    let th = byPair.get(id);
    if (!th) byPair.set(id, (th = { id, parties: pair, parent: null, child: null, records: [], files: [], reviewCount: 0, spawnCount: 0, lastTime: 0 }));
    th.records.push(r);
    th.lastTime = Math.max(th.lastTime, r.time || 0);
    if (r.isReview) th.reviewCount++;
    if (r.kind === "hc_spawn" || r.kind === "spawn_agent") th.spawnCount++;
  }
  const threads = [...byPair.values()];
  for (const th of threads) {
    const [p0, p1] = th.parties;
    const parentOfP1 = spawnParent.get(p1) ?? liveParent.get(p1);
    const parentOfP0 = spawnParent.get(p0) ?? liveParent.get(p0);
    if (parentOfP1 === p0) { th.parent = p0; th.child = p1; }
    else if (parentOfP0 === p1) { th.parent = p1; th.child = p0; }
  }
  threads.sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0));
  return threads.map((th) => ({ ...th, tree: null }));
}

const ctxObj = {
  notify() {},
  stop_propagation() {},
  focus_handle: () => ({}),
  timer: { every() {} },
  spawn(fn) { return fn(ctxObj); },
};

function harness({ records = [], liveTerms = [], liveAgents = null, glyph = fakeGlyph } = {}) {
  const state = {
    records: [...records],
    liveTerms: [...liveTerms],
    liveAgents: liveAgents ?? liveTerms.map((t) => ({ address: t.address, title: t.name, tab_name: t.name, space_name: "s", status: "idle" })),
    picked: [],
  };
  const context = {
    Date, JSON, Map, Set, Math, Number, Object, Array, String, Boolean, Promise, WeakMap, Error, RegExp, console,
    div: element, svg: (p) => { const e = element(); e.props.svg = p; return e; }, v_flex: element, h_flex: element,
    ScrollHandle: { new: () => ({}) },
    Input: { new: () => element() },
    InputState: {
      new(opts) {
        let value = "";
        return { opts, value: () => value, set_value: (v) => { value = String(v ?? ""); }, on: () => {}, focus() {}, blur() {}, release() {} };
      },
    },
    Textarea: { new: () => element() },
    TextareaState: {
      new(opts) {
        let value = "";
        const st = {
          opts, autoGrow: null, softWrap: null,
          value: () => value,
          set_value: (v) => { value = String(v ?? ""); },
          set_auto_grow: (min, max) => { st.autoGrow = [min, max]; },
          set_soft_wrap: (wrap) => { st.softWrap = wrap; },
          on: () => {}, focus() {}, blur() {}, release() {},
        };
        return st;
      },
    },
    theme: () => new Proxy({}, { get: (_t, k) => String(k) }),
    agents: () => state.liveAgents,
    appHome: () => "/app",
    checking: () => false,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ files: {}, journal: [], stamp: "x", counts: {} }) }),
    hc: null,
    layout: () => ({ id: "root", children: [] }),
    openOverlay() {},
    pickFiles: async (opts) => (state.picked.push(opts), []),
    run() {},
    shared: () => 0,
    spaces: () => [],
    terminalRows: () => null,
    terminals: () => state.liveTerms,
    window: () => ({ active: false, platform: "windows" }),
    writeTextFile: async () => {},
  };
  vm.createContext(context);
  const runFile = (rel, exportsList) => {
    const src = fs.readFileSync(path.join(runtime, rel), "utf8")
      .replace(/^import\s+[\s\S]*?;\r?\n/gm, "")
      .replaceAll("export ", "");
    vm.runInContext(src + (exportsList ? `\nglobalThis.__x = { ${exportsList.join(", ")} };` : ""), context);
    if (exportsList) return context.__x;
  };
  // Node ESM cache-busting: each harness gets its own module namespace, so keep
  // the loader files single-parse by evaluating everything in one context.
  runFile("views/find-node.js", ["findNode"]);
  Object.assign(context, {
    A2A_REV_KEY: "a2aRev",
    watchA2A: () => {},
    loadA2ALog: async () => state.records,
    cachedA2ARecords: () => state.records,
    clearA2ALog: async () => {},
    scanAndPersistA2A: async () => ({ records: state.records }),
    inferAgentApp: a2aHelpers.inferAgentApp,
    detectTerminalApp: a2aHelpers.detectTerminalApp,
    // Pure helpers the view uses directly; the real a2a.js is not re-evaluated per harness
    // to avoid duplicate state across synthetic runs.
    buildThreads: buildThreadsStub,
    detectReview: () => ({ isReview: false, verdict: null, comments: [] }),
    extractFileRefs: () => [],
    resolveFilePath: () => null,
  });
  context.inspectAgent = async () => ({ app: "x", state: "idle" });
  context.sendToAgent = async () => ({ status: "submitted" });
  // Stub ./agent-icons.js with the same named export contract.
  context.agentIcons = {
    agentGlyph: glyph,
    APP_META: {
      claude: { name: "Claude Code" }, codex: { name: "Codex" }, agy: { name: "Antigravity" },
      gemini: { name: "Gemini CLI" }, openclaw: { name: "OpenClaw" }, opencode: { name: "OpenCode" },
    },
    appName: (app) => ({
      claude: "Claude Code", codex: "Codex", agy: "Antigravity",
      gemini: "Gemini CLI", openclaw: "OpenClaw", opencode: "OpenCode",
    })[app] ?? "Unknown",
  };
  const api = runFile("views/messages.js", ["Messages", "AGENT_TYPES", "agentType", "glyph", "customRange", "timeBoundsFor", "agentDisplayName", "formatTargetCwd", "formatTargetLabel", "draftKeyAction"]);
  const mod = new api.Messages();
  mod.init({}, ctxObj);
  mod.a2a = state.records; // skip watcher load: feed synthetic records directly
  mod.a2aRev = 0;
  return { mod, api, state, context };
}

// Synthetic conversation set:
// t1 (Codex lead) spawned t2 (claude-code) and t3 is an agy worker under t1.
const liveTerms = [
  { address: "t1", name: "lead", state: "live", argv: ["codex"], program: { key: "codex", name: "Codex" } },
  { address: "t2", parent: "t1", name: "reviewer", state: "live", argv: ["claude", "review"], template: "claude" },
  { address: "t3", parent: "t1", name: "antigravity", state: "live", argv: ["agy", "work"] },
  { address: "t9", name: "mystery", state: "live", argv: ["unknown-tool"] },
];
const records = [
  { source: "a2a", session: "a2a", id: "r1", kind: "hc_spawn", command: "hc run", sender: "t1", recipient: "t2", template: "claude", text: "Review the patch", time: 300 },
  { source: "a2a", session: "a2a", id: "r2", kind: "hc_send", command: "hc send", sender: "t1", recipient: "t2", text: "Please check line 10", time: 400 },
  { source: "a2a", session: "a2a", id: "r3", kind: "hc_marker", sender: "t2", recipient: "t1", text: "<hc from=\"t2\">LGTM</hc>", time: 500 },
  { source: "a2a", session: "a2a", id: "r4", kind: "hc_send", command: "hc send", sender: "t1", recipient: "t3", text: "Draft the doc", time: 600 },
  { source: "a2a", session: "a2a", id: "r5", kind: "hc_marker", sender: "t3", recipient: "t1", text: "done", time: 700 },
  { source: "a2a", session: "a2a", id: "r6", kind: "hc_send", command: "hc send", sender: "t1", recipient: "t9", text: "hello stranger", time: 800 },
  { source: "a2a", session: "a2a", id: "r7", kind: "hc_send", command: "hc send", sender: "t9", recipient: "t1", text: "hi", time: 900 },
];

test("agentType maps templates/programs to canonical agent types", () => {
  const { api } = harness();
  assert.equal(api.agentType("claude"), "claude-code");
  assert.equal(api.agentType("claude-code"), "claude-code");
  assert.equal(api.agentType("Claude Code"), "claude-code");
  assert.equal(api.agentType("codex"), "codex");
  assert.equal(api.agentType("agy"), "agy");
  assert.equal(api.agentType("unknown-tool"), null);
  assert.equal(api.agentType(undefined), null);
  // Glyph falls back safely when agentGlyph returns nothing or throws.
  const h = harness({ glyph: () => null });
  assert.ok(h.api.glyph("codex", 12, { dim: "d", muted: "m" }));
  const h2 = harness({ glyph: () => { throw Error("boom"); } });
  assert.ok(h2.api.glyph("codex", 12, { dim: "d", muted: "m" }));
});

test("agentType recognizes hyphenated aliases and display names for all agents", () => {
  const { api } = harness();
  const cases = [
    ["grok-build", "grokbuild"],
    ["Grok Build", "grokbuild"],
    ["kimi-code", "kimi"],
    ["Kimi Code", "kimi"],
    ["github-copilot", "copilot"],
    ["copilot-cli", "copilot"],
    ["GitHub Copilot CLI", "copilot"],
    ["qoder-cli", "qoder"],
    ["Qoder CLI", "qoder"],
    ["oh-my-pi", "omp"],
    ["Oh My Pi", "omp"],
    ["deepseek-harness", "dsh"],
    ["DeepSeek Harness", "dsh"],
    ["minimax-code", "mcode"],
    ["MiniMax Code", "mcode"],
    ["codebuddy-cli", "codebuddy"],
    ["CodeBuddy CLI", "codebuddy"],
    ["workbuddy", "workbuddy"],
    ["WorkBuddy", "workbuddy"],
    ["zcode", "zcode"],
    ["ZCode", "zcode"],
    ["hermes", "hermes"],
    ["Hermes", "hermes"],
    ["pi", "pi"],
    ["Pi", "pi"],
    ["opencode", "opencode"],
    ["OpenCode", "opencode"],
    ["gemini-cli", "gemini"],
    ["Gemini CLI", "gemini"],
    ["claude-desktop", "claude-desktop"],
    ["Claude Desktop", "claude-desktop"],
    ["openclaw", "openclaw"],
    ["C:\\Tools\\kimi-code.exe", "kimi"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(api.agentType(raw), expected, `agentType(${raw})`);
  }
  const terminal = { address: "t1", state: "live", argv: ["pwsh.exe"], report: { app: "grok-build" } };
  const map = harness({ records: [], liveTerms: [terminal] }).mod.appByAddress([], [terminal]);
  assert.equal(map.get("t1"), "grokbuild");
});

test("Sources import UI and thread tree are removed; Clear A2A and Scan stay in the header", async () => {
  const { mod } = harness({ records, liveTerms });
  const tree = mod.render();
  const box = tree;
  const idx = (pred) => box.nodes.findIndex(pred);
  const headerIdx = idx((n) => (n.nodes || []).some((c) => c.id === "msg-scan"));
  const filterRowIdx = idx((n) => n.id === "msg-range-row");
  assert.equal(headerIdx, 0, "header row first");
  assert.equal(filterRowIdx, 1, "Usage-style filter row is at the top, right under the header");
  for (const id of ["msg-scan", "msg-clear-a2a", "msg-refresh", "msg-date-trigger", "msg-agent-trigger", "msg-party-trigger"]) {
    assert.ok(find(tree, id), id + " present");
  }
  for (const id of ["msg-sources", "msg-codex", "msg-claude", "msg-markers", "msg-reset", "msg-root", "msg-tree"]) {
    assert.equal(find(tree, id), undefined, id + " removed");
  }
  const plain = text(tree);
  assert.doesNotMatch(plain, /\bSources\b|\bLoad tree\b|Codex \+|Claude \+|\bHerdr\b/);
  assert.equal(findAll(tree, (n) => n?.props?.accessibility_label === "More").length, 0, "More toggle removed");
  const clear = find(tree, "msg-clear-a2a");
  assert.match(clear.props.tooltip, /Clear saved A2A log/i);
  clear.handlers.click({}, ctxObj);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(mod.info, /Cleared saved A2A log/i);
});

test("Usage-style agent dropdown multi-selects agents and filters in both directions", () => {
  const { mod } = harness({ records, liveTerms });
  const tree = mod.render();
  const row = find(tree, "msg-range-row");
  assert.ok(row, "filter row present");
  find(tree, "msg-agent-trigger").handlers.click({}, ctxObj);
  assert.ok(mod.agentMenuScroll, "ScrollHandle created when opening agents dropdown");
  const openTree = mod.render();
  assert.ok(find(openTree, "msg-popover"), "floating popover rendered");
  const list = find(openTree, "msg-agent-list");
  assert.ok(list, "agent list present");
  assert.equal(list.props.flex_none, true);
  assert.equal(typeof list.props.h, "number");
  assert.equal(list.props.trackScroll, mod.agentMenuScroll);
  for (const [app, glyphApp] of [["claude-code", "claude"], ["codex", "codex"], ["agy", "agy"]]) {
    const opt = find(openTree, "msg-agent-option-" + app);
    assert.ok(opt, "option for " + app);
    const g = glyphs(opt);
    assert.equal(g.length, 1);
    assert.equal(g[0].props.glyphApp, glyphApp);
  }
  const all = () => mod.timeline();
  // Single select claude-code: covers t1→t2 (spawn + send) and t2→t1 (reverse marker).
  find(openTree, "msg-agent-option-claude-code").handlers.click({}, ctxObj);
  assert.deepEqual([...all()].map((m) => m.id).sort(), ["r1", "r2", "r3"]);
  // Threads mode shows only the t1↔t2 thread.
  assert.equal(mod.mode, "Threads");
  const th = mod.render();
  const history = text(find(th, "msg-history"));
  assert.match(history, /t1\s+→\s+t2/);
  assert.doesNotMatch(history, /t1\s+→\s+t3/);
  // Multi-select claude-code + agy: matches both t1↔t2 and t1↔t3 conversations.
  find(th, "msg-agent-option-agy").handlers.click({}, ctxObj);
  assert.deepEqual([...all()].map((m) => m.id).sort(), ["r1", "r2", "r3", "r4", "r5"]);
  // Toggle claude-code off -> only agy remains.
  find(mod.render(), "msg-agent-option-claude-code").handlers.click({}, ctxObj);
  assert.deepEqual([...all()].map((m) => m.id).sort(), ["r4", "r5"]);
  // Clear resets to all records and closes popover.
  find(mod.render(), "msg-agent-clear").handlers.click({}, ctxObj);
  assert.deepEqual([...mod.agentFilters], []);
  assert.equal(mod.agentOpen, false);
  assert.equal(all().length, records.length);
});

test("Usage-style time range filter filters records by preset and custom dates", () => {
  const now = Date.now();
  const hour = 3600 * 1000;
  const day = 24 * hour;
  const timedRecords = [
    { source: "a2a", session: "a2a", id: "t_now", kind: "hc_send", sender: "t1", recipient: "t2", text: "recent", time: now - 2 * hour },
    { source: "a2a", session: "a2a", id: "t_3d", kind: "hc_send", sender: "t1", recipient: "t2", text: "three days", time: now - 3 * day },
    { source: "a2a", session: "a2a", id: "t_10d", kind: "hc_send", sender: "t1", recipient: "t2", text: "ten days", time: now - 10 * day },
    { source: "a2a", session: "a2a", id: "t_40d", kind: "hc_send", sender: "t1", recipient: "t2", text: "forty days", time: now - 40 * day },
    { source: "a2a", session: "a2a", id: "t_none", kind: "hc_marker", sender: "t2", recipient: "t1", text: "undated", time: null },
  ];
  const { mod, api } = harness({ records: timedRecords, liveTerms });
  // Default is All (includes undated).
  assert.equal(mod.period, "all");
  assert.equal(mod.timeline().length, 5);

  find(mod.render(), "msg-date-trigger").handlers.click({}, ctxObj);
  const dateTree = mod.render();
  assert.ok(find(dateTree, "msg-date-menu"), "date menu rendered");
  assert.ok(find(dateTree, "msg-calendar"), "calendar rendered");
  find(dateTree, "msg-window-24h").handlers.click({}, ctxObj);
  assert.deepEqual([...mod.timeline().map(m => m.id)], ["t_now"]);

  mod.setPeriod("7d", ctxObj);
  assert.deepEqual([...mod.timeline()].map(m => m.id).sort(), ["t_3d", "t_now"]);

  mod.setPeriod("30d", ctxObj);
  assert.deepEqual([...mod.timeline()].map(m => m.id).sort(), ["t_10d", "t_3d", "t_now"]);

  // Custom range validation & filtering.
  assert.equal(api.customRange("2026-12-20", "2026-12-10", new Date("2026-12-24T12:00:00")), null);
  assert.equal(api.customRange("2026-12-20T25:00", "2026-12-21", new Date("2026-12-24T12:00:00")), null);
  const valid = api.customRange("2026-12-20T09:00", "2026-12-24T12:00", new Date("2026-12-24T12:00:00"));
  assert.ok(valid && valid.startMs < valid.endMs);
  assert.equal(mod.setPeriod("all", ctxObj), true);
  assert.equal(mod.timeline().length, 5);
});

test("timeline cards put From/To glyphs before both IDs", () => {
  const { mod } = harness({ records, liveTerms });
  mod.mode = "Timeline";
  mod.agentFilter = null;
  mod.render();
  const card = mod.card(records[1], 0, new Proxy({}, { get: (_t, k) => String(k) }));
  const row = card.nodes[0];
  // From party: codex (t1); arrow; To party: claude-code (t2).
  const party = row.nodes[0];
  const seq = party.nodes.map(describe);
  assert.deepEqual(seq, ["glyph:codex", "t1", "→", "glyph:claude-code", "t2"]);
});

test("thread header shows a glyph before each party ID in the title", () => {
  const { mod } = harness({ records, liveTerms });
  mod.agentFilter = null;
  mod.render();
  const thread = { id: "t1 → t2", parties: ["t1", "t2"], parent: "t1", child: "t2", records: records.slice(0, 3), files: [], reviewCount: 0, spawnCount: 1, lastTime: 500, tree: null };
  const card = mod.threadCard(thread, 0, new Proxy({}, { get: (_t, k) => String(k) }));
  const head = card.nodes[0];
  // head: chevron, title, clock
  const title = head.nodes[1];
  const seq = title.nodes.map(describe);
  assert.deepEqual(seq, ["glyph:codex", "t1", "→", "glyph:claude-code", "t2"]);
  // Bubble author line also carries the sender glyph.
  const body = card.nodes[1];
  const firstBubbleRow = body.nodes[1];
  const firstBubbleBox = firstBubbleRow.nodes[0];
  const author = firstBubbleBox.nodes[0];
  assert.equal(glyphs(author)[0].props.glyphApp, "codex");
});

test("non-spawn thread title glyphs both parties and unknown agents fall back to generic", () => {
  const { mod } = harness({ records, liveTerms, glyph: (app, size, t) => {
    const el = fakeGlyph(app, size, t);
    return el;
  } });
  mod.agentFilter = null;
  mod.render();
  const thread = { id: "t1 ↔ t9", parties: ["t1", "t9"], parent: null, child: null, records: [records[5], records[6]], files: [], reviewCount: 0, spawnCount: 0, lastTime: 900, tree: null };
  const card = mod.threadCard(thread, 0, new Proxy({}, { get: (_t, k) => String(k) }));
  const seq = card.nodes[0].nodes[1].nodes.map(describe);
  // Without a spawn template, t9 stays unknown and gets the generic glyph (null app).
  assert.deepEqual(seq, ["glyph:codex", "t1", "↔", "glyph:null", "t9"]);
  // Give t9 a spawn template of its own so each side differs.
  const withSpawn = [...records, { source: "a2a", session: "a2a", id: "r8", kind: "hc_spawn", command: "hc run", sender: "t1", recipient: "t9", template: "agy", text: "Spawned", time: 250 }];
  const h = harness({ records: withSpawn, liveTerms });
  h.mod.agentFilter = null;
  h.mod.render();
  const card2 = h.mod.threadCard(thread, 0, new Proxy({}, { get: (_t, k) => String(k) }));
  const seq2 = card2.nodes[0].nodes[1].nodes.map(describe);
  // Spawn-derived type wins for t9 (agy); parts come from the thread id, not the latest sender.
  assert.deepEqual(seq2, ["glyph:codex", "t1", "↔", "glyph:agy", "t9"]);
  // A party with no known type gets the generic (null) pass-through to agentGlyph.
  const t3 = { id: "ghost ↔ t1", parties: ["ghost", "t1"], parent: null, child: null, records: [records[5]], files: [], reviewCount: 0, spawnCount: 0, lastTime: 900, tree: null };
  const seq3 = h.mod.threadCard(t3, 0, new Proxy({}, { get: (_t, k) => String(k) })).nodes[0].nodes[1].nodes.map(describe);
  assert.deepEqual(seq3, ["glyph:null", "ghost", "↔", "glyph:codex", "t1"]);
});

test("exact ID selection isolates a single agent without changing the send target", () => {
  const { mod } = harness({ records, liveTerms });
  const initial = mod.target;
  find(mod.render(), "msg-party-trigger").handlers.click({}, ctxObj);
  find(mod.render(), "msg-party-t2").handlers.click({}, ctxObj);
  assert.deepEqual([...mod.timeline()].map(m => m.id).sort(), ["r1", "r2", "r3"]);
  assert.equal(mod.target, initial);
  find(mod.render(), "msg-party-trigger").handlers.click({}, ctxObj);
  find(mod.render(), "msg-party-all").handlers.click({}, ctxObj);
  assert.equal(mod.timeline().length, records.length);
});
test("the child template cannot identify its parent and imported histories retain their agent", () => {
  const { mod } = harness();
  const map = mod.appByAddress([
    {kind:"hc_spawn", sender:"t1", recipient:"t2", template:"claude-code"},
    {kind:"received", sender:"a", recipient:"b", source:"codex"},
  ], []);
  assert.equal(map.get("t1"), undefined);
  assert.equal(map.get("t2"), "claude-code");
  assert.equal(map.get("a"), "codex");
  assert.equal(map.get("b"), "codex");
});

test("draft composer uses auto-grow soft-wrap TextareaState with Enter send and Shift+Enter newline", async () => {
  const { mod, api, context } = harness();
  assert.equal(mod.draft.opts.rows, 1);
  assert.deepEqual(mod.draft.autoGrow, [1, 6]);
  assert.equal(mod.draft.softWrap, true);

  assert.equal(api.draftKeyAction({ key: "enter", keystroke: "enter", modifiers: {} }), "send");
  assert.equal(api.draftKeyAction({ key: "enter", keystroke: "shift-enter", modifiers: { shift: true } }), "newline");
  assert.equal(api.draftKeyAction({ key: "enter", keystroke: "ctrl-enter", modifiers: { control: true } }), "ignore");
  assert.equal(api.draftKeyAction({ key: "a", keystroke: "a", modifiers: {} }), "ignore");

  const sent = [];
  context.sendToAgent = async (_hc, live, text) => { sent.push([live.address, text]); return { status: "submitted" }; };
  mod.target = { live: { address: "t9", app: "agy", state: "idle" }, app: "agy", name: "Antigravity", cwd: "herdr diy", status: "idle", pane: "p1", space: "herdr diy" };
  mod.draft.set_value("line 1\nline 2\n");
  const tree = mod.render();
  const box = find(tree, "msg-draft-box");
  assert.ok(box && typeof box.handlers.keyDown === "function");

  // Shift+Enter does NOT send.
  box.handlers.keyDown({ key: "enter", keystroke: "shift-enter", modifiers: { shift: true } }, ctxObj);
  assert.equal(sent.length, 0);

  // Plain Enter sends and strips the stray trailing newline.
  box.handlers.keyDown({ key: "enter", keystroke: "enter", modifiers: {} }, ctxObj);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent, [["t9", "line 1\nline 2"]]);
  assert.equal(mod.draft.value(), "");
});

test("To targets sync agy name and format strictly as agent · id · cwd · status", () => {
  const { mod, api, state } = harness({
    liveTerms: [{ address: "t9v", cwd: "D:\\code\\herdr diy", status: { app: "antigravity" } }],
  });
  state.liveAgents = [
    {
      address: "t9v",
      app: "antigravity",
      program: { key: "agy", name: "Antigravity" },
      title: "Very long polluted terminal title that should never be shown in To picker",
      tab_name: "Very long tab title",
      space_name: "herdr diy",
      status: "working",
      pane: "p9",
    },
    {
      address: "t9c",
      app: "codex",
      cwd: "D:\\code\\other-repo\\",
      title: "阅读记录并审查工作树 | herdr diy",
      space_name: "workspace",
      status: "idle",
      pane: "p1",
    },
  ];
  assert.equal(api.formatTargetCwd("D:\\code\\herdr diy\\", "fallback"), "herdr diy");
  assert.equal(api.formatTargetCwd("", "my-space"), "my-space");
  assert.equal(api.formatTargetLabel(state.liveAgents[0], "agy", state.liveTerms), "Antigravity · t9v · herdr diy · working");
  assert.equal(api.formatTargetLabel(state.liveAgents[1], "codex", state.liveTerms), "Codex · t9c · other-repo · idle");

  mod.picking = true;
  const tree = mod.render();
  const agyBtn = find(tree, "msg-to-t9v");
  assert.ok(agyBtn);
  assert.equal(text(agyBtn).trim(), "Antigravity · t9v · herdr diy · working");
});

test("messages sent by You render the user.svg avatar instead of a generic dot", () => {
  const records = [
    { source: "diy", session: "journal", id: "m-you", kind: "submitted", sender: "You", recipient: "t9c", time: 1000, text: "hello" },
  ];
  const { mod } = harness({ records, liveTerms: [{ address: "t9c", status: { app: "codex" } }] });
  const icon = mod.partyIcon("You", records[0], new Map(), { accent: "#fff", foreground: "#eee" }, 12);
  const rendered = findAll(icon, (n) => n?.props?.svg === "mods/better-sidebar/icons/user.svg");
  assert.equal(rendered.length, 1);
  assert.equal(text(icon).includes("•"), false);
});

test("thread title, bubble and timeline preserve You and the Core agent avatar", () => {
  const message = { source: "diy", session: "journal", id: "local", kind: "submitted",
    sender: "You", recipient: "t11w", time: 1000, text: "hello" };
  const { mod } = harness({ records: [message], liveTerms: [{ address: "t11w", agent: "grok" }] });
  mod.render();
  const t = new Proxy({}, { get: (_, k) => String(k) });
  const thread = { id: "You ↔ t11w", parties: ["You", "t11w"], records: [message],
    files: [], reviewCount: 0, spawnCount: 0, lastTime: 1000 };
  const card = mod.threadCard(thread, 0, t);
  const users = node => findAll(node, n => n?.props?.svg === "mods/better-sidebar/icons/user.svg");
  assert.equal(users(card.nodes[1]).length, 1);
  for (const node of [card.nodes[0], mod.card(message, 0, t)]) {
    assert.equal(users(node).length, 1);
    assert.deepEqual(glyphs(node).map(g => g.props.glyphApp), ["grokbuild"]);
  }
});

test("parent agents under a shell are detected from foreground/report metadata or agents()", () => {
  const pwshLead = {
    address: "t1", name: "lead", state: "live", argv: ["pwsh.exe"],
    foreground: { name: "codex.exe", argv: ["C:\\Tools\\codex.exe"] },
  };
  const { mod } = harness({ records: [], liveTerms: [pwshLead] });
  const fromForeground = mod.appByAddress(
    [{ id: "s1", kind: "hc_send", sender: "t1", recipient: "t2" }],
    [pwshLead],
  );
  assert.equal(fromForeground.get("t1"), "codex");
  const reportLead = { address: "t8", state: "live", argv: ["pwsh.exe"], foreground: { name: "pwsh.exe" }, report: { app: "agy" } };
  assert.equal(mod.appByAddress([], [reportLead]).get("t8"), "agy");

  // agents() entries ({ address, app, program }) feed refreshAppMap and its cache signature.
  const h = harness({ records: [], liveTerms: [], liveAgents: [{ address: "t5", app: "codex", program: "codex" }] });
  const map1 = h.mod.refreshAppMap([], [{ address: "t5", app: "codex", program: "codex" }]);
  assert.equal(map1.get("t5"), "codex");
  const map2 = h.mod.refreshAppMap([], [{ address: "t5", app: "claude", program: "claude" }]);
  assert.equal(map2.get("t5"), "claude-code", "agents() changes invalidate the cached app map");
});

test("persisted senderApp/recipientApp identify closed terminals without using child templates", () => {
  const { mod } = harness();
  const map = mod.appByAddress([
    { id: "m1", kind: "hc_send", sender: "t1", recipient: "t2", senderApp: "codex", recipientApp: "claude-code" },
    { id: "m2", kind: "hc_spawn", sender: "t1", recipient: "t3", template: "claude" },
  ], []);
  assert.equal(map.get("t1"), "codex");
  assert.equal(map.get("t2"), "claude-code");
  assert.equal(map.get("t3"), "claude-code");
});

test("ID and To dropdowns are fixed-height scroll containers with ScrollHandle", () => {
  const { mod } = harness({ records, liveTerms });
  mod.render();
  find(mod.render(), "msg-party-trigger").handlers.click({}, ctxObj);
  assert.ok(mod.partyScroll, "ScrollHandle created when opening IDs");
  const tree = mod.render();
  assert.ok(find(tree, "msg-popover"), "ID dropdown renders in floating popover");
  const list = find(tree, "msg-party-list");
  assert.ok(list, "party list present");
  assert.equal(list.props.flex_none, true);
  assert.equal(typeof list.props.h, "number");
  assert.equal(list.props.trackScroll, mod.partyScroll);
  const row = find(tree, "msg-party-t2");
  assert.ok(row, "ID row present");
  assert.equal(row.props.h, 25);
  assert.equal(row.props.flex_none, true);

  find(tree, "msg-to").handlers.click({}, ctxObj);
  assert.ok(mod.agentsScroll, "ScrollHandle created when opening To");
  const tree2 = mod.render();
  const picker = find(tree2, "msg-agents");
  assert.ok(picker, "To picker present");
  assert.equal(picker.props.flex_none, true);
  assert.equal(typeof picker.props.h, "number");
  assert.equal(picker.props.trackScroll, mod.agentsScroll);
});
