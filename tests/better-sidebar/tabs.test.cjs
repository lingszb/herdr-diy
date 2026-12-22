const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const runtime = path.join(__dirname, "../../mods/better-sidebar");

function harness(propsData = { view: "tabs" }) {
  const live = { spaces: [], panes: [], terminals: [], shared: {}, root: null, settings: { zoom: 1 } };
  const commands = [];
  const overlays = [];
  function element() {
    const node = { nodes: [], handlers: {} };
    const proxy = new Proxy(node, {
      get(target, key) {
        if (key in target) return target[key];
        if (key === "child") return (c) => (target.nodes.push(c), proxy);
        if (key === "children") return (c) => (target.nodes.push(...c), proxy);
        if (key === "when") return (c, build) => (c && build(proxy), proxy);
        return (...args) => {
          if (key === "id") target.id = args[0];
          if (key === "on_click") target.handlers.click = args[0];
          return proxy;
        };
      },
    });
    return proxy;
  }
  const colors = new Proxy({}, { get: (_t, k) => String(k) });
  const scrollHandle = () => ({ scroll_to_item() {}, offset: () => ({ x: 0 }), viewport_size: () => ({ width: 500 }) });
  const context = {
    JSON,
    Map,
    Set,
    Math,
    Date,
    Number,
    Boolean,
    String,
    Object,
    Array,
    Infinity,
    div: element,
    svg: element,
    image: element,
    h_flex: element,
    v_flex: element,
    Button: { new: element },
    ScrollHandle: { new: scrollHandle },
    PathBuilder: { fill: () => ({ move_to() { return this; }, line_to() { return this; }, close() { return this; }, build: () => ({}) }) },
    Background: { linear_gradient: () => ({}) },
    spaces: () => live.spaces,
    panes: () => live.panes,
    terminals: () => live.terminals,
    checking: () => false,
    run: (name, args) => commands.push({ name, args }),
    openOverlay: (spec) => overlays.push(spec),
    closeOverlay() {},
    props: () => propsData,
    theme: () => colors,
    window: () => ({ platform: "windows", buttons: false, paint_path: element }),
    shared: (k) => live.shared[k],
    setShared: (k, v) => { live.shared[k] = v; },
    layout: () => live.root ?? { id: "root", children: [] },
    layoutOptions: () => ({}),
    settings: () => live.settings,
    localStorage: { getItem: () => null, setItem() {} },
  };
  context.globalThis = context;
  vm.createContext(context);
  const read = (file) =>
    fs
      .readFileSync(path.join(runtime, file), "utf8")
      .replace(/^import\s+[\s\S]*?;\r?\n/gm, "")
      .replace(/^export\s+\{[\s\S]*?\};\r?\n/gm, "")
      .replaceAll("export ", "");
  vm.runInContext(
    read("views/find-node.js") + read("views/sidebar.js") + read("views/tabs.js") + "\nglobalThis.Tabs = Tabs;",
    context,
  );
  return { live, commands, overlays, mod: new context.Tabs() };
}

const find = (node, id) => (node?.id === id ? node : node?.nodes?.map((n) => find(n, id)).find(Boolean));
const strings = (node) => (typeof node === "string" ? node : (node?.nodes ?? []).map(strings).join(" "));
const cx = { timer: { after() {} }, notify() {}, focus_handle: () => ({ focus() {} }) };

test("sheet tabs prefer OSC 7501 report.title over a polluted terminal title", () => {
  const { live, mod } = harness();
  mod.init({}, cx);
  live.spaces = [{ id: "s1", active: true, tabs: [{ id: "tb1", name: "2", named: false, active: true, status: "working" }] }];
  live.panes = [
    {
      pane: "p1",
      tab: "tb1",
      terminal: "t94",
      title: "管理员:chrome-devtools-mcp",
      program: { name: "Antigravity", key: "antigravity", agent: true },
    },
  ];
  live.terminals = [
    {
      address: "t94",
      state: "live",
      report: { app: "antigravity", state: "working", title: "AGY And Herdr Compatibility Issues" },
    },
  ];
  const tree = mod.render(cx);
  const tabText = strings(find(tree, "tab-tb1"));
  assert.match(tabText, /AGY And Herdr Compatibility Issues/);
  assert.doesNotMatch(tabText, /chrome-devtools-mcp/);

  // User-named tab stays unchanged.
  live.spaces[0].tabs[0] = { id: "tb1", name: "Custom Tab", named: true, active: true, status: "working" };
  assert.match(strings(find(mod.render(cx), "tab-tb1")), /Custom Tab/);
});

test("hidden tabs popup prefers OSC 7501 report.title and uses better-sidebar tabs view", () => {
  const { live, mod } = harness({ view: "tabs", hidden: ["tb1"] });
  mod.init({}, cx);
  live.spaces = [{ id: "s1", active: true, tabs: [{ id: "tb1", name: "2", named: false, active: false, status: "idle" }] }];
  live.panes = [
    {
      pane: "p1",
      tab: "tb1",
      terminal: "t94",
      title: "管理员:chrome-devtools-mcp",
      program: { name: "Antigravity", key: "antigravity", agent: true },
    },
  ];
  live.terminals = [
    {
      address: "t94",
      state: "live",
      report: { app: "antigravity", state: "idle", title: "AGY And Herdr Compatibility Issues" },
    },
  ];
  const text = strings(find(mod.render(cx), "hidden-tab-tb1"));
  assert.match(text, /AGY And Herdr Compatibility Issues/);
  assert.doesNotMatch(text, /chrome-devtools-mcp/);
});

test("Messages and Usage sit beside Files and Changes in the tab row with their own icons", () => {
  const { live, mod, commands } = harness();
  live.shared["workspace.panels"] = ["files", "changes"];
  mod.init({}, cx);
  live.spaces = [{ id: "s1", active: true, tabs: [{ id: "tb1", name: "Codex", named: true, active: true, status: "idle" }] }];
  live.root = { id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", active: "files" }] }] };
  const tree = mod.render(cx);
  const ids = ["panel-files", "panel-changes", "panel-messages", "panel-usage"].map((id) => find(tree, id));
  assert.ok(ids.every(Boolean), "all four panel buttons render");
  const walk = (n) => (n && typeof n === "object" ? [n, ...(n.nodes ?? []).flatMap(walk)] : []);
  const order = walk(tree).filter((n) => typeof n.id === "string" && n.id.startsWith("panel-"))
    .map((n) => n.id);
  assert.deepEqual(order, ["panel-files", "panel-changes", "panel-messages", "panel-usage"]);
  // Clicking Usage opens that stack child and shows the panel.
  find(tree, "panel-usage").handlers.click({}, cx);
  assert.deepEqual(JSON.parse(JSON.stringify(commands)), [
    { name: "layout.select", args: { stack: "panel-body", child: "usage" } },
    { name: "layout.show", args: { id: "panel" } },
  ]);
});

test("the DIY panel buttons stay when the welcome list only knows files and changes", () => {
  const { live, mod } = harness();
  mod.init({}, cx);
  live.spaces = [{ id: "s1", active: true, tabs: [] }];
  live.root = { id: "root", children: [{ id: "panel", hidden: true, children: [{ id: "panel-body", active: "files" }] }] };
  live.shared["workspace.panels"] = [];
  const empty = mod.render(cx);
  assert.ok(find(empty, "panel-messages"));
  assert.ok(find(empty, "panel-usage"));
  assert.equal(find(empty, "panel-files"), undefined, "an explicit empty list still hides Files");
  live.shared["workspace.panels"] = ["files", "changes"];
  const legacy = mod.render(cx);
  assert.ok(find(legacy, "panel-files"));
  assert.ok(find(legacy, "panel-messages"));
  assert.ok(find(legacy, "panel-usage"));
});

const MESSAGES_PREV = "better-sidebar.messages.previous";
const USAGE_PREV = "better-sidebar.usage.previous";

function panelHarness(active = "files", hidden = false) {
  const h = harness();
  h.mod.init({}, cx);
  h.live.spaces = [{ id: "s1", active: true, tabs: [] }];
  h.show = (next, nextHidden = false) => {
    h.live.root = { id: "root", children: [{ id: "panel", hidden: nextHidden, children: [{ id: "panel-body", active: next }] }] };
    return h.mod.render(cx);
  };
  h.show(active, hidden);
  return h;
}

function clickPanel(h, id) {
  const tree = h.mod.render(cx);
  find(tree, `panel-${id}`).handlers.click({}, cx);
}

test("Back from Usage and Messages returns to the Files or Changes panel they were opened from", () => {
  const h = panelHarness("files");
  clickPanel(h, "usage");
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], "files");
  // Staying on the panel does not rewrite the return target.
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], "files");

  // Leaving and entering from Changes updates the target.
  h.show("changes");
  clickPanel(h, "messages");
  h.show("messages");
  assert.equal(h.live.shared[MESSAGES_PREV], "changes");

  // Leaving again and entering from Files updates it too.
  h.show("files");
  clickPanel(h, "messages");
  h.show("messages");
  assert.equal(h.live.shared[MESSAGES_PREV], "files");
});

test("opening Usage or Messages while the panel is hidden leaves no previous panel", () => {
  const h = panelHarness("files", true);
  assert.equal(h.live.shared[USAGE_PREV], undefined);
  clickPanel(h, "usage");
  assert.equal(h.live.shared[USAGE_PREV], undefined, "wait for the layout to confirm the transition");
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], null);

  // A stale active child under a hidden panel is still treated as hidden.
  h.show("changes");
  h.mod.render(cx);
  h.show("usage", true);
  h.mod.render(cx);
  clickPanel(h, "usage");
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], null);

  // Reopening from a hidden panel replaces an earlier Files return target.
  const stale = panelHarness("files");
  clickPanel(stale, "usage");
  stale.show("usage");
  assert.equal(stale.live.shared[USAGE_PREV], "files");
  stale.show("usage", true);
  stale.mod.render(cx);
  clickPanel(stale, "usage");
  stale.show("usage");
  assert.equal(stale.live.shared[USAGE_PREV], null);
});

test("switching between Messages and Usage keeps the original return target and never cycles", () => {
  const h = panelHarness("files");
  clickPanel(h, "usage");
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], "files");

  clickPanel(h, "messages");
  h.show("messages");
  assert.equal(h.live.shared[MESSAGES_PREV], "files", "inherits Usage's return target instead of pointing at Usage");
  assert.notEqual(h.live.shared[MESSAGES_PREV], "usage");
  assert.notEqual(h.live.shared[USAGE_PREV], "messages");

  // Back from Messages goes to Files, and a later Back from Usage still goes to Files.
  clickPanel(h, "usage");
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], "files");
  assert.equal(h.live.shared[MESSAGES_PREV], "files");

  // Starting at Changes with a null Usage target carries the null over.
  const hidden = panelHarness("changes", true);
  clickPanel(hidden, "usage");
  hidden.show("usage");
  assert.equal(hidden.live.shared[USAGE_PREV], null);
  hidden.show("changes");
  hidden.mod.render(cx);
  clickPanel(hidden, "messages");
  hidden.show("messages");
  assert.equal(hidden.live.shared[MESSAGES_PREV], "changes");
  hidden.show("usage");
  assert.equal(hidden.live.shared[USAGE_PREV], "changes", "inherits Changes from Messages");
  assert.notEqual(hidden.live.shared[USAGE_PREV], "messages");
});

test("a layout-driven switch between DIY panels updates previous without a stale value", () => {
  const h = panelHarness("changes");
  clickPanel(h, "messages");
  h.show("messages");
  assert.equal(h.live.shared[MESSAGES_PREV], "changes");
  // Switching to Usage through layout (not a button) inherits Changes as well.
  h.show("usage");
  assert.equal(h.live.shared[USAGE_PREV], "changes");
  assert.equal(h.live.shared[MESSAGES_PREV], "changes");
});
