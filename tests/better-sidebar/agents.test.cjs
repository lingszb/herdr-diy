const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const runtime = path.join(__dirname, "../../mods/better-sidebar");

function harness(view) {
  const live = { agents: [], spaces: [], shared: {}, commands: [], root: null, terminals: [] };
  const stored = {};
  const overlays = [],
    order = [],
    commands = [];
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
  const context = {
    Date,
    JSON,
    Map,
    Set,
    Math,
    console,
    div: element,
    svg: element,
    image: element,
    v_flex: element,
    h_flex: element,
    Popover: { new: element },
    agents: () => live.agents,
    terminals: () => live.terminals,
    panes: () => [],
    focused: () => null,
    spaces: () => live.spaces,
    run: (name, args) => commands.push({ name, args }),
    theme: () => colors,
    shared: (key) => live.shared[key],
    setShared: (key, value) => {
      live.shared[key] = value;
    },
    setAgentOrder: (list) => {
      order.length = 0;
      order.push(...list);
    },
    openOverlay: (spec) => overlays.push(spec),
    closeOverlay() {},
    props: () => ({ view }),
    window: () => ({ platform: "macos" }),
    terminalRows: () => null,
    checking: () => false,
    layoutOptions: () => ({}),
    layout: () => live.root ?? { id: "sidebar", size: { px: 268 } },
    updates: () => ({ app: { ready: live.updateReady } }),
    nextCommand: () => new Promise((resolve) => live.commands.push(resolve)),
    localStorage: {
      getItem: (key) => stored[key] ?? null,
      setItem: (key, value) => {
        stored[key] = String(value);
      },
      removeItem: (key) => {
        delete stored[key];
      },
    },
    appHome: () => "/app",
    readTextFile: async (file) => live.files?.[file] ?? null,
  };
  vm.createContext(context);
  return { live, stored, overlays, order, commands, context };
}

function read(file) {
  return fs
    .readFileSync(path.join(runtime, file), "utf8")
    .replace(/^import\s+[\s\S]*?;\r?\n/gm, "")
    .replaceAll("export ", "");
}

function load(h, file, name) {
  if (!h.kitLoaded) {
    vm.runInContext(read("settings.js") + read("defaults.js") + read("views/find-node.js") + read("views/ui.js") + read("views/prompts.js") + read("views/needs.js") + read("views/a2a.js"), h.context);
    h.kitLoaded = true;
  }
  const source = read(file);
  vm.runInContext(
    `${source}\nglobalThis.${name} = ${name}; globalThis.namePrefix = typeof namePrefix === "function" ? namePrefix : undefined;`,
    h.context,
  );
  return new h.context[name]();
}

const find = (node, id) =>
  node?.id === id ? node : node?.nodes?.map((n) => find(n, id)).find(Boolean);
const strings = (node) =>
  typeof node === "string" ? node : (node?.nodes ?? []).map(strings).join(" ");
const cx = { timer: { every() {} }, notify() {}, stop_propagation() {}, focus_handle: () => ({}), spawn() {} };

function agents(sort) {
  const h = harness("agents");
  const mod = load(h, "views/agents.js", "Agents");
  mod.init({}, cx);
  h.live.shared["agents.sort"] = sort;
  const tab = (id, name) => ({ id, name });
  h.live.spaces = [
    { id: "shop", name: "shop", tabs: [tab("a", "Work"), tab("f", "INS-7 fix")] },
    { id: "wt", name: "PR-6", tabs: [tab("b", "Review")] },
    { id: "plat", name: "PLAT-2", tabs: [tab("c", "Work")] },
    { id: "notes", name: "herdr-mods", tabs: [tab("d", "Notes")] },
    { id: "wt2", name: "PR-9", tabs: [tab("e", "INS-1")] },
  ];
  const agent = (address, space, space_name, tabId, status = "idle") => ({
    address,
    space,
    space_name,
    tab: tabId,
    status,
    pane: `p-${address}`,
    seq: 1,
  });
  h.live.agents = [
    agent("t1", "shop", "shop", "a", "blocked"),
    agent("t2", "wt", "PR-6", "b"),
    agent("t3", "plat", "PLAT-2", "c"),
    agent("t4", "notes", "herdr-mods", "d"),
    agent("t5", "wt2", "PR-9", "e"),
    agent("t6", "shop", "shop", "f"),
  ];
  h.live.shared["better-sidebar.space-parents"] = {
    shop: { key: "repo1", label: "shop" },
    wt: { key: "repo1", label: "shop" },
    wt2: { key: "repo1", label: "shop" },
    plat: { key: "repo2", label: "platform" },
  };
  return { h, mod };
}

// Headers and agents in the order drawn.
const rows = (tree) => find(tree, "ag-list").nodes.map((n) => n.id);

test("agent rows prefer their own live title and fall back to tab and program names", () => {
  const { h, mod } = agents("grouped");
  mod.nameBy = JSON.parse(fs.readFileSync(path.join(runtime, "mod.json"), "utf8")).settings.agent_name;
  const [codex, claude, pathTitle, genericTitle, noTab] = h.live.agents;
  Object.assign(codex, {
    tab_name: "Shared tab", title: "修复 Graph", program: { name: "Codex", key: "codex" },
  });
  Object.assign(claude, {
    tab: codex.tab, tab_name: codex.tab_name, title: "Review API @ v2",
    program: { name: "Claude Code", key: "claude-code" },
  });
  Object.assign(pathTitle, { title: "D:\\repo", tab_name: "Platform tab" });
  Object.assign(genericTitle, { title: "CODEX", program: { name: "Codex", key: "codex" } });
  Object.assign(noTab, { tab: "missing", title: "user@host:~/repo", program: { name: "Pi", key: "pi" } });
  const name = (tree, agent) => strings(find(tree, `ag-${agent.address}`));
  const tree = mod.render(cx);
  assert.match(name(tree, codex), /修复 Graph/);
  assert.match(name(tree, claude), /Review API @ v2/);
  assert.doesNotMatch(name(tree, claude), /修复 Graph|Shared tab/);
  assert.match(name(tree, pathTitle), /Platform tab/);
  assert.match(name(tree, genericTitle), /Notes/);
  assert.match(name(tree, noTab), /Pi/);
  claude.title = "Updated Claude session";
  assert.match(name(mod.render(cx), claude), /Updated Claude session/);
});

test("agent rows prefer OSC 7501 report.title over a polluted terminal title", () => {
  const { h, mod } = agents("grouped");
  mod.nameBy = "title";
  const agy = h.live.agents[0];
  Object.assign(agy, {
    tab_name: "2",
    title: "管理员:chrome-devtools-mcp",
    program: { name: "Antigravity", key: "antigravity" },
  });
  h.live.terminals = [
    {
      address: agy.address,
      state: "live",
      report: { app: "antigravity", state: "working", title: "AGY And Herdr Compatibility Issues" },
    },
  ];
  const tree = mod.render(cx);
  const text = strings(find(tree, `ag-${agy.address}`));
  assert.match(text, /AGY And Herdr Compatibility Issues/);
  assert.doesNotMatch(text, /chrome-devtools-mcp/);

  // Unnamed tab label also prefers report.title when tab_name is empty.
  agy.tab_name = "";
  h.live.spaces[0].tabs[0] = { id: agy.tab, name: "2", named: false };
  mod.nameBy = "tab";
  assert.equal(mod.readView().label(agy), "AGY And Herdr Compatibility Issues");
});

test("name prefixes are ticket-like, in either case when numbered", () => {
  const h = harness("agents");
  load(h, "views/agents.js", "Agents");
  const prefix = h.context.namePrefix;
  assert.equal(prefix("PR-12"), "PR");
  assert.equal(prefix("pr-12"), "PR");
  assert.equal(prefix("INS-4 fix login"), "INS");
  assert.equal(prefix("PLAT-work"), "PLAT");
  assert.equal(prefix("feature/INS-4-login"), "INS");
  assert.equal(prefix("herdr-mods"), null);
  assert.equal(prefix("Fix PR-12"), null);
  assert.equal(prefix(null, undefined), null);
  assert.equal(prefix("herdr-mods", "INS-9"), "INS", "the tab name counts too");
  assert.equal(prefix("PR-1", "INS-9"), "PR", "the space name wins");
});

test("group by main space gathers worktrees under their main space", () => {
  const { h, mod } = agents("parent");
  const list = rows(mod.render(cx));
  assert.deepEqual(list, [
    "repo-repo1",
    "ag-t1",
    "ag-t2",
    "ag-t5",
    "ag-t6",
    "repo-repo2",
    "ag-t3",
    "sp-notes",
    "ag-t4",
  ]);
  assert.deepEqual(
    [...h.order],
    ["t1", "t2", "t5", "t6", "t3", "t4"],
    "next-agent keys follow what is drawn",
  );
  const tree = mod.render(cx);
  assert.match(strings(find(tree, "repo-repo1")), /shop/);
  assert.match(strings(find(tree, "ag-t2")), /PR-6/, "the row names its worktree");
});

test("group by prefix reads the space and tab names, with the rest last", () => {
  const { h, mod } = agents("prefix");
  const tree = mod.render(cx);
  assert.deepEqual(rows(tree), [
    "prefix-INS",
    "ag-t6",
    "prefix-PLAT",
    "ag-t3",
    "prefix-PR",
    "ag-t2",
    "ag-t5",
    "prefix-none",
    "ag-t1",
    "ag-t4",
  ]);
  assert.deepEqual([...h.order], ["t6", "t3", "t2", "t5", "t1", "t4"]);
  assert.match(strings(find(tree, "prefix-PR")), /PR-/);
  assert.match(strings(find(tree, "prefix-none")), /No prefix/);
});

test("priority and group by space keep working, and pinned agents stay on top", () => {
  const { mod, h } = agents("priority");
  assert.equal(rows(mod.render(cx))[0], "sec-4");
  h.live.shared["agents.sort"] = "grouped";
  h.live.agents.find((a) => a.address === "t5").pinned = true;
  assert.deepEqual(rows(mod.render(cx)).slice(0, 4), ["pinned", "ag-t5", "sp-shop", "ag-t1"]);
  h.live.shared["agents.sort"] = "prefix";
  assert.deepEqual(rows(mod.render(cx)).slice(0, 2), ["pinned", "ag-t5"]);
});

test("a done agent ranks as idle as soon as Herdr reports idle", () => {
  const { mod } = agents("priority");
  const agent = { address: "done-agent", status: "done" };
  assert.equal(mod.rank(agent), 3);
  agent.status = "idle";
  assert.equal(mod.rank(agent), 1);
});

test("agents sharing a tab use their own live terminal titles", () => {
  const { h, mod } = agents("grouped");
  const first = h.live.agents[0];
  const second = { ...first, address: "t7", title: "Second task" };
  first.title = "First task";
  h.live.agents = [first, second];
  h.context.panes = () => [
    { tab: "a", terminal: "t1", title: "First task", focused: true },
  ];
  const view = mod.readView();
  assert.equal(view.label(first), "First task");
  assert.equal(view.label(second), "Second task");
});

test("a kept sub-agent focuses its pane, while a parked one peeks", () => {
  const { h, mod } = agents("grouped");
  h.live.terminals = [
    { address: "t1", state: "live", name: "parent" },
    { address: "kid", parent: "t1", state: "live", name: "child" },
  ];
  h.live.agents.push({ address: "kid", status: "working", pane: "p-kid" });
  mod.listed = new Map([["kid", "working"]]);
  let row = mod.subRow(h.context.theme(), { t: h.live.terminals[1], lines: [] }, null, false);
  row.handlers.click();
  assert.equal(h.commands.at(-1).name, "pane.focus");
  assert.equal(h.commands.at(-1).args.terminal, "kid");
  h.live.agents = h.live.agents.filter((a) => a.address !== "kid");
  mod.render(cx);
  mod.listed = new Map();
  row = mod.subRow(h.context.theme(), { t: h.live.terminals[1], lines: [] }, null, false);
  row.handlers.click();
  assert.equal(h.overlays.at(-1).layout.children[0].content.mod, "better-sidebar");
  assert.equal(h.overlays.at(-1).layout.children[0].content.props.view, "peek");
  assert.equal(h.overlays.at(-1).layout.children[0].content.props.terminal, "kid");
});

test("peek header shows and copies the sub-agent terminal ID badge before its name", () => {
  for (const address of ["t96", "server/t4a"]) {
    const { h, mod } = agents("grouped");
    h.live.terminals = [
      { address: "t1", state: "live", name: "parent" },
      { address, parent: "t1", state: "live", name: "a2a-review", status: "done", program: { name: "Claude Code" } },
    ];
    const tree = mod.render(cx);
    assert.ok(!find(find(tree, `sub-${address}`), `terminal-${address}`), "sidebar subRow stays compact without badge");
    h.context.props = () => ({ view: "peek", terminal: address, overlay: "peek-ov" });
    const peek = load(h, "views/peek.js", "Peek");
    const header = peek.render();
    const badge = find(header, `terminal-${address}`);
    assert.ok(badge);
    assert.equal(strings(badge).trim(), address.split("/").pop());
    const nameIndex = header.nodes.findIndex((n) => strings(n).includes("a2a-review"));
    const badgeIndex = header.nodes.indexOf(badge);
    assert.ok(badgeIndex >= 0 && badgeIndex < nameIndex, "badge sits before the sub-agent name in peek header");
    const events = [];
    badge.handlers.click({}, {
      stop_propagation: () => events.push("stop"),
      write_to_clipboard: (text) => events.push(text),
    });
    assert.deepEqual(events, ["stop", address]);
  }
});

test("peek marks a done sub-agent dot locally seen as hollow ring and resets on a new turn", () => {
  const { h } = agents("grouped");
  const term = {
    address: "t96",
    parent: "t1",
    state: "live",
    name: "a2a-review",
    status: "done",
    turn: 1,
    status_ms: 1000,
    program: { name: "Claude Code" },
  };
  h.live.terminals = [term];
  h.context.props = () => ({ view: "peek", terminal: "t96", overlay: "peek-ov" });
  const peek = load(h, "views/peek.js", "Peek");
  peek.init();
  assert.ok(h.stored["peek.seen"], "opening a done peek records local seen stamp");
  const header = peek.render();
  assert.match(strings(header.nodes[0]), /○/, "done blue dot becomes hollow ring once opened");
  assert.doesNotMatch(strings(header.nodes[0]), /●/);
  assert.match(strings(header), /finished/, "label still shows finished");
  // Simulate a new completed turn: isSeenDone returns false until markSeen runs on the new stamp.
  term.turn = 2;
  term.status_ms = 2000;
  assert.equal(peek.isSeenDone("t96", term, "done"), false);
});

test("without parents published, main space grouping falls back to each space", () => {
  const { mod, h } = agents("parent");
  delete h.live.shared["better-sidebar.space-parents"];
  assert.ok(rows(mod.render(cx)).includes("sp-wt"));
});

test("the group menu offers all four and sets the choice", () => {
  const { h, mod } = agents("priority");
  mod.render(cx);
  const options = mod.sortOptions();
  assert.deepEqual(
    Array.from(options, (o) => o.id),
    ["sort-priority", "sort-grouped", "sort-parent", "sort-prefix"],
  );
  mod.sortOpen = true;
  options[3].handlers.click({}, cx);
  assert.equal(h.live.shared["agents.sort"], "prefix");
  assert.equal(mod.sortOpen, false);
});

test("the footer is one line of icons that still reaches Settings and Add machine", () => {
  const h = harness("footer");
  const footer = load(h, "views/footer.js", "Footer");
  footer.init();
  const tree = footer.render();
  find(tree, "settings").handlers.click({}, cx);
  find(tree, "machine").handlers.click({}, cx);
  assert.equal(h.commands[0].name, "app.settings");
  assert.equal(h.commands[1].name, "mod.open");
  assert.equal(h.commands[1].args.name, "machine-add");
  assert.equal(strings(tree).trim(), "", "icons only, labels live in the tooltips");
  assert.equal(find(tree, "settings").nodes.length, 1);
  h.live.updateReady = true;
  assert.equal(find(footer.render(), "settings").nodes.length, 2, "a ready update adds its dot");
  assert.ok(!find(tree, "mod-settings"), "no Better Config, no button");
});

test("Mod settings sits after Settings and opens Better Config, when it's installed", async () => {
  const h = harness("footer");
  h.live.files = { "/app/mods/better-config/mod.json": "{}" };
  const footer = load(h, "views/footer.js", "Footer");
  let notified = 0;
  footer.init(null, { notify: () => notified++ });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notified, 1);
  const tree = footer.render();
  const ids = tree.nodes.map((n) => n.id).filter((id) => typeof id === "string");
  assert.deepEqual(ids, ["settings", "mod-settings", "machine"]);
  assert.equal(tree.nodes.at(-1).id, "machine", "Add machine sits at the right end of the line");
  assert.notEqual(
    tree.nodes.at(-2).id,
    "mod-settings",
    "a gap between them puts Add machine at the right end",
  );
  find(tree, "mod-settings").handlers.click({}, cx);
  assert.equal(h.commands[0].name, "mod.open");
  assert.equal(h.commands[0].args.name, "better-config");
});

test("the panel toggle hides the right panel by click and key, and names what it will do", async () => {
  const h = harness("panel-toggle");
  const toggle = load(h, "views/panel-toggle.js", "PanelToggle");
  const spawned = [];
  toggle.init({}, { spawn: (fn) => spawned.push(fn()) });
  h.live.root = { id: "root", children: [{ id: "panel", hidden: false }] };
  find(toggle.render(), "panel-toggle").handlers.click({}, cx);
  assert.deepEqual({ ...h.commands[0] }, { name: "layout.toggle", args: h.commands[0].args });
  assert.equal(h.commands[0].args.id, "panel");
  h.live.commands.shift()("toggle-panel");
  await new Promise(setImmediate);
  assert.equal(h.commands.length, 2, "the key command does the same");
  h.live.commands.shift()("something-else");
  await new Promise(setImmediate);
  assert.equal(h.commands.length, 2);
  h.live.root = { id: "root", children: [{ id: "panel", hidden: true }] };
  assert.ok(find(toggle.render(), "panel-toggle"));
  h.live.root = { id: "root", children: [] };
  assert.equal(find(toggle.render(), "panel-toggle"), undefined, "no panel, no button");
});

test("Helpers follows the layout default and retains manual exceptions", () => {
  const h = harness("agents");
  const settings = { helpers: "folded" };
  let stored = null;
  h.context.layoutOptions = () => settings;
  h.context.localStorage = {
    getItem: () => stored,
    setItem: (_key, value) => { stored = value; },
  };
  const mod = load(h, "views/agents.js", "Agents");
  assert.equal(mod.helpersFolded("parent"), true);
  mod.toggleHelpers("parent", cx);
  assert.equal(mod.helpersFolded("parent"), false);
  settings.helpers = "show";
  assert.equal(mod.helpersFolded("other"), false);
  mod.toggleHelpers("other", cx);
  assert.equal(mod.helpersFolded("other"), true);
  assert.equal(new h.context.Agents().helpersFolded("other"), true);
});

test("agent_name: title names a row by the terminal's live title, falling back to its tab's name", async () => {
  const h = harness("agents");
  h.live.files = { "/app/mods/better-sidebar/mod.json": JSON.stringify({ settings: { agent_name: "title" } }) };
  const mod = load(h, "views/agents.js", "Agents");
  const pending = [];
  mod.init({}, { ...cx, spawn: (fn) => pending.push(fn(cx)) });
  assert.equal(mod.rowName({ tab_name: "2", title: "✳ Fix login redirect" }, "2"), "2", "the tab until the settings are read");
  await Promise.all(pending);
  assert.equal(mod.rowName({ tab_name: "2", title: "✳ Fix login redirect" }, "2"), "Fix login redirect");
  assert.equal(mod.rowName({ tab_name: "Work", title: "" }, "Work"), "Work", "no title: the tab");
  assert.equal(mod.rowName({ tab_name: "", title: "⠂ " }, "label"), "label", "a title that's only a spinner counts as none");
});

test("agent_name defaults to the tab's name, whatever the terminal's title", () => {
  const h = harness("agents");
  const mod = load(h, "views/agents.js", "Agents");
  mod.init({}, cx);
  assert.equal(mod.rowName({ tab_name: "Work", title: "Fix login redirect" }, "Work"), "Work");
  assert.equal(mod.rowName({ tab_name: "", title: "Fix login redirect" }, "label"), "label");
});

test("a title that starts with a bracket keeps it, and Codex's marker goes", () => {
  const h = harness("agents");
  const mod = load(h, "views/agents.js", "Agents");
  mod.init({}, cx);
  mod.nameBy = "title";
  assert.equal(mod.rowName({ tab_name: "2", title: "[web] login" }, "2"), "[web] login");
  assert.equal(mod.rowName({ tab_name: "2", title: "[ ! ] Working" }, "2"), "Working");
  assert.equal(mod.rowName({ tab_name: "2", title: "✳ Fix login" }, "2"), "Fix login");
});

test("a kept sub-agent shows once, under its parent", () => {
  const { h, mod } = agents("grouped");
  // The sub-agent has a pane, so it is in agents() and under its parent too.
  h.live.agents.push({
    address: "t9",
    space: "shop",
    space_name: "shop",
    tab: "a",
    status: "working",
    pane: "p-t9",
    seq: 2,
  });
  h.live.terminals = [
    { address: "t9", parent: "t1", state: "live", name: "helper", program: { name: "Claude Code" } },
  ];
  const drawn = rows(mod.render(cx));
  assert.ok(drawn.includes("sub-t9"), "it is under its parent");
  assert.ok(!drawn.includes("ag-t9"), "it has no row of its own");
});

test("the pin button asks the core to pin the agent", () => {
  const { h, mod } = agents("grouped");
  const agent = h.live.agents.find((a) => a.address === "t5");
  find(mod.pinButton(agent, h.context.theme()), "pin-t5").handlers.click({}, cx);
  assert.deepEqual(JSON.parse(JSON.stringify(h.commands.at(-1))), {
    name: "terminal.pin",
    args: { terminal: "t5", pinned: true },
  });
  agent.pinned = true;
  find(mod.pinButton(agent, h.context.theme()), "pin-t5").handlers.click({}, cx);
  assert.deepEqual(JSON.parse(JSON.stringify(h.commands.at(-1))), {
    name: "terminal.pin",
    args: { terminal: "t5", pinned: false },
  });
});

test("pins this mod kept are handed to the core, then dropped", () => {
  const h = harness("agents");
  h.stored["pins"] = JSON.stringify(["t5"]);
  h.live.terminals = [{ address: "t5", state: "live", labels: {} }];
  const mod = load(h, "views/agents.js", "Agents");
  mod.init({}, cx);
  mod.render(cx);
  assert.deepEqual(JSON.parse(JSON.stringify(h.commands.at(-1))), {
    name: "terminal.pin",
    args: { terminal: "t5", pinned: true },
  });
  assert.equal(h.stored["pins"], '["t5"]', "kept until the core says it is pinned");
  // The core keeps the pin with the terminal; then this mod's own list is done.
  h.live.terminals[0].labels["herdr.pinned"] = "1";
  mod.render(cx);
  assert.equal(h.stored["pins"], undefined, "the core holds them now");
});

test("a damaged saved state does not stop the list", () => {
  const h = harness("agents");
  h.stored["changed"] = "{not json";
  h.stored["pins"] = "{not json";
  const mod = load(h, "views/agents.js", "Agents");
  mod.init({}, cx);
  assert.equal(Object.keys(mod.changed).length, 0);
  assert.equal(mod.pendingPins.length, 0);
});

test("render reads host state once and reuses pre-indexed lookups across rows", () => {
  const { h, mod } = agents("grouped");
  h.live.spaces = Array.from({ length: 10 }, (_, i) => ({
    id: `sp${i}`,
    name: `space-${i}`,
    tabs: [{ id: `tb${i}`, name: `tab-${i}` }],
  }));
  h.live.agents = Array.from({ length: 10 }, (_, i) => ({
    address: `t${i}`,
    space: `sp${i}`,
    space_name: `space-${i}`,
    tab: `tb${i}`,
    status: i % 2 ? "working" : "idle",
    pane: `p${i}`,
    seq: i,
  }));
  h.live.terminals = Array.from({ length: 10 }, (_, i) => ({
    address: `sub${i}`,
    parent: `t${i}`,
    state: "live",
    name: `helper-${i}`,
    program: { name: "Claude Code" },
  }));
  const counts = { spaces: 0, panes: 0, terminals: 0, agents: 0, focused: 0, shared: 0 };
  for (const name of Object.keys(counts)) {
    const orig = h.context[name];
    h.context[name] = (...args) => {
      counts[name]++;
      return orig(...args);
    };
  }
  const tree = mod.render(cx);
  assert.deepEqual(counts, { spaces: 1, panes: 1, terminals: 1, agents: 1, focused: 1, shared: 1 });
  assert.ok(find(tree, "sub-sub0"));
});

test("only pane badges show and copy full terminal addresses without changing focus", () => {
  for (const address of ["t47", "server/t4a"]) {
    const { h, mod } = agents("grouped");
    h.live.agents[0].address = address;
    h.context.props = () => ({ pane: "p1" });
    h.context.panes = () => [{ pane: "p1", terminal: address, title: "Task" }];
    const pane = load(h, "views/pane.js", "Pane");
    for (const row of [mod.render(cx), mod.railRow(h.live.agents[0], h.context.theme())]) {
      assert.ok(!find(row, "terminal-" + address));
    }
    {
      const tree = pane.render();
      const badge = find(tree, "terminal-" + address);
      assert.ok(badge);
      assert.equal(strings(badge).trim(), address.split("/").pop());
      const events = [];
      badge.handlers.click({}, { stop_propagation: () => events.push("stop"), write_to_clipboard: text => events.push(text) });
      assert.deepEqual(events, ["stop", address]);
    }
    h.context.panes = () => [{ pane: "p1", terminal: null, name: "Files" }];
    assert.ok(!find(pane.render(), "terminal-" + address));
  }
});

function waitingMenu(app = "codex") {
  const { h, mod } = agents("priority");
  const a = h.live.agents[0];
  Object.assign(a, { app, since: 100, title: "Build preview" });
  const footer = app === "codex" ? "Press enter to confirm or esc to cancel" : "Esc to cancel · Tab to amend";
  const marker = app === "codex" ? "›" : "❯";
  let lines = ["Run tests?", marker + " 1. Yes", "2. No", footer];
  const queued = [], warnings = [];
  const ctx = { ...cx, timer: { after(_, fn) { queued.push(fn); } } };
  h.context.notify = n => warnings.push(n);
  h.context.terminalRows = (address, from, count) => {
    assert.equal(address, a.address);
    return { total: lines.length, rows: lines.slice(from, from + count).map(line => ({
      cells: [...line].map(text => ({ text })), wrapped: false,
    })) };
  };
  h.live.root = { id: "root", children: [{ id: "panel", children: [{ id: "panel-body", active: "changes" }] }] };
  const detail = vm.runInContext("new Needs()", h.context);
  const toast = load(h, "views/toast.js", "Toast");
  h.context.props = () => ({ overlay: "fixture", title: "Codex needs you", action: { name: "agent.focus", args: { terminal: a.address } } });
  toast.init();
  return { a, h, mod, detail, ctx, lines, warnings, footer, queued,
    toast,
    button(id) { return find(toast.render(ctx), id); },
    choice(i) {
      find(toast.render(ctx), "details-t1").handlers.click({}, ctx);
      return find(detail.render(), "choice-" + i);
    },
    tick() { queued.shift()(ctx); },
    keys() { return h.commands.filter(c => c.name === "terminal.send_key").map(c => c.args.keys); },
  };
}

test("Needs you sends only to the blocked agent and checks focus before Enter", () => {
  for (const app of ["codex", "claude-code"]) {
    const m = waitingMenu(app);
    const no = m.choice(1);
    assert.ok(no);
    no.handlers.click({}, m.ctx);
    no.handlers.click({}, m.ctx);
    assert.deepEqual(m.keys(), ["down"]);
    assert.equal(m.h.commands.find(c => c.name === "terminal.send_key").args.terminal, "t1");
    m.tick();
    assert.deepEqual(m.keys(), ["down"]);
    m.lines[1] = "1. Yes";
    m.lines[2] = (app === "codex" ? "›" : "❯") + " 2. No";
    m.tick();
    assert.deepEqual(m.keys(), ["down", "enter"]);
    m.a.status = "working";
    m.tick();
    assert.equal(m.warnings.length, 0);
    assert.ok(!find(m.mod.render(cx), "needs-t1"));
  }
});

test("Needs you refuses stale answers on any session, menu, or cursor change", () => {
  for (const change of [m => m.a.seq++, m => m.a.status = "idle", m => m.a.pane = "another",
    m => m.lines[0] = "Delete files?", m => m.lines[2] = "2. Other",
    m => m.lines[1] = "1. Yes", m => m.h.context.terminalRows = () => null]) {
    const m = waitingMenu();
    const yes = m.choice(0);
    change(m);
    yes.handlers.click({}, m.ctx);
    assert.deepEqual(m.keys(), []);
    assert.equal(m.warnings.length, 1);
  }
  const m = waitingMenu();
  m.choice(1).handlers.click({}, m.ctx);
  m.lines[0] = "A different request?";
  m.tick();
  assert.deepEqual(m.keys(), ["down"]);
});

test("Needs you displays full commands in Details, routes lasting consent to the live terminal and restores Changes", () => {
  const m = waitingMenu();
  m.lines.splice(0, 4, "Would you like to run the following command?", "Reason: verify tests", "$ npm test",
    "› 1. Yes, proceed (y)", "2. Yes, and don't ask again for commands that start with npm", "3. No (esc)", m.footer);
  const summary = m.toast.render(cx);
  assert.ok(!find(m.mod.render(cx), "needs-t1"));
  assert.match(strings(summary), /Codex needs you/);
  find(summary, "details-t1").handlers.click({}, m.ctx);
  assert.equal(m.h.commands[0].args.child, "needs");
  const full = m.detail.render();
  assert.match(strings(full), /Reason: verify tests/);
  assert.doesNotMatch(JSON.stringify(m.h.live.shared), /npm test/);
  find(full, "choice-1").handlers.click({}, m.ctx);
  assert.equal(m.h.overlays.at(-1).layout.children[1].content.terminal, "t1");
  assert.deepEqual(m.keys(), []);
  find(full, "choice-0").handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["enter"]);
  m.a.status = "working";
  assert.match(strings(m.detail.render()), /no longer active/);
  find(full, "needs-close").handlers.click({}, m.ctx);
  assert.equal(m.h.commands.at(-1).args.child, "changes");
});

test("Claude command context and unrecognized screens fail closed", () => {
  const m = waitingMenu("claude-code");
  m.lines.splice(0, 1, "Bash command", "npm test", "Do you want to proceed?");
  m.button("details-t1").handlers.click({}, m.ctx);
  assert.match(strings(m.detail.render()), /npm test/);
  assert.ok(find(m.detail.render(), "choice-0"));
  m.lines.shift();
  assert.ok(!find(m.detail.render(), "choice-0"));
  m.lines.push("new output");
  assert.ok(find(m.detail.render(), "key-down"));
  m.h.context.terminalRows = () => null;
  assert.ok(find(m.detail.render(), "needs-pane"));
  assert.deepEqual(m.keys(), []);
});

test("no answer when the cursor never moves or a numbered menu is incomplete", () => {
  const m = waitingMenu();
  m.choice(1).handlers.click({}, m.ctx);
  for (let i = 0; i < 6; i++) m.tick();
  assert.deepEqual(m.keys(), ["down"]);
  assert.equal(m.warnings.length, 1);
  m.lines[2] = "3. No";
  assert.ok(!m.choice(0));
  m.lines[2] = "2. No";
  m.a.app = "other";
  m.toast.init();
  assert.ok(m.choice(0));
});

test("short Codex command offers one-time answers and Back restores a hidden panel", () => {
  const m = waitingMenu();
  m.h.live.root.children[0].hidden = true;
  m.lines.splice(0, 4, "Would you like to run the following command?", "$ npm test",
    "› 1. Yes, proceed (y)", "2. Yes, and don't ask again", "3. No (esc)", m.footer);
  assert.ok(m.choice(0));
  assert.match(strings(m.choice(1)), /↗/);
  assert.ok(m.choice(2));
  m.button("details-t1").handlers.click({}, m.ctx);
  find(m.detail.render(), "needs-close").handlers.click({}, m.ctx);
  assert.equal(m.h.commands.at(-1).name, "layout.hide");
  m.lines[1] = "$ npm test…";
  assert.ok(!m.choice(0));
});

test("Agents heading keeps no duplicate Messages or Usage shortcuts after the tab row owns them", () => {
  const { mod } = agents("priority");
  const tree = mod.render(cx);
  assert.equal(find(tree, "open-messages"), undefined);
  assert.equal(find(tree, "open-usage"), undefined);
  assert.match(strings(tree), /^Agents\b/);
});

test("right-corner toast keeps the main action, Details only opens the matching request", () => {
  const m = waitingMenu();
  const root = m.toast.render(cx);
  assert.ok(!find(m.mod.render(cx), "details-t1"));
  root.handlers.click();
  assert.equal(m.h.commands.at(-1).name, "agent.focus");
  m.h.commands.length = 0;
  let stopped = false;
  find(root, "details-t1").handlers.click({}, { ...m.ctx, stop_propagation() { stopped = true; } });
  assert.ok(stopped);
  assert.deepEqual(m.h.commands.map(c => c.name), ["layout.select", "layout.show"]);
  m.h.context.props = () => ({ title: "Build complete", overlay: "done" });
  m.toast.init();
  assert.ok(!find(m.toast.render(cx), "details-t1"));
});

test("manual terminal controls recheck the frame and require a second Enter click", () => {
  const m = waitingMenu();
  m.lines.splice(0, 4, "Choose a setting:", "› Test", "  Build");
  m.button("details-t1").handlers.click({}, m.ctx);
  const click = key => find(m.detail.render(), "key-" + key).handlers.click({}, m.ctx);
  click("down");
  click("enter");
  assert.deepEqual(m.keys(), ["down"]);
  m.lines[0] = "Choose a different setting:";
  click("enter");
  assert.deepEqual(m.keys(), ["down"]);
  click("enter");
  assert.deepEqual(m.keys(), ["down", "enter"]);
});

test("working Codex question uses its explicit shortcut, no automatic Enter", () => {
  const m = waitingMenu();
  m.a.status = "working";
  m.lines.splice(0, 4, "? Which branch?", "• main", "• dev", "? 1 question", "shift+← to answer");
  m.toast.init();
  m.button("details-t1").handlers.click({}, m.ctx);
  const control = find(m.detail.render(), "needs-answer");
  control.handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["shift-left"]);
  m.lines.pop();
  control.handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["shift-left"]);
});

test("foreground and background alerts are deduplicated, including working Codex asks", async () => {
  const m = waitingMenu();
  let poll;
  const pending = [];
  const ctx = { timer: { every(_, fn) { poll = fn; } }, spawn(fn) { pending.push(fn()); } };
  m.h.context.watchQuestions(ctx);
  const check = async () => { poll(ctx); await Promise.all(pending.splice(0)); };
  await check();
  assert.equal(m.warnings.length, 0, "existing toast already displayed");
  m.a.focused = true;
  m.a.seq++;
  await check();
  await check();
  assert.equal(m.warnings.length, 1);
  m.a.status = "working";
  m.a.focused = false;
  m.lines.push("? 1 question", "shift+← to answer");
  await check();
  m.a.seq++;
  await check();
  assert.equal(m.warnings.length, 2);
  assert.equal(m.warnings.at(-1).action.args.terminal, "t1");
  m.lines.pop();
  await check();
  m.lines.push("shift+← to answer");
  await check();
  assert.equal(m.warnings.length, 3);
  assert.deepEqual(m.keys(), []);
});

test("arbitrary agents use numbered and arrow menus with independently verified cursor movement", () => {
  for (const [first, second] of [["1. Small", "2. Large"], ["Small", "Large"]]) {
    const m = waitingMenu("generic-cli");
    m.lines.splice(0, 4, "Choose a size:", "> " + first, second, "↑/↓ to navigate · Enter to select");
    m.choice(1).handlers.click({}, m.ctx);
    assert.deepEqual(m.keys(), ["down"]);
    m.lines[1] = first;
    m.lines[2] = "> " + second;
    m.tick();
    assert.deepEqual(m.keys(), ["down", "enter"]);
  }
});

test("multi select toggles one checkbox without submitting and validates state before submit", () => {
  const m = waitingMenu("other");
  m.lines.splice(0, 4, "Features:", "❯ [ ] UI", "[x] Tests", "Space to toggle, Enter to confirm");
  m.choice(0).handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["space"]);
  delete m.h.live.shared["better-sidebar.reply"];
  const stale = find(m.detail.render(), "needs-submit");
  m.lines[1] = "❯ [x] UI";
  stale.handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["space"]);
  find(m.detail.render(), "needs-submit").handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["space", "enter"]);
});

test("Y/N sends a single literal key and ignores ordinary output, secrets and working prompts", () => {
  const m = waitingMenu("unknown");
  m.lines.splice(0, 4, "Continue? [y/N]");
  m.choice(1).handlers.click({}, m.ctx);
  assert.deepEqual(m.keys(), ["n"]);
  const parse = m.h.context.parsePrompt;
  for (const line of ["Continue? [y/y]", "Enter password:", "Please enter API token:", "Continue? [y/N] output"])
    assert.equal(parse([line], "blocked").kind, "manual");
  assert.equal(parse(["Continue? [y/N]"], "working").kind, "manual");
  assert.equal(parse(["Select:", "1. Item", "2. Another"], "blocked").kind, "manual");
  assert.equal(parse(["? 2 questions", "shift+tab to answer"], "working").shortcut, "shift-tab");
});

test("typed answers require the original target and exact echo before Enter", () => {
  for (const changed of [true, false]) {
    const m = waitingMenu("generic-cli");
    m.lines.splice(0, 4, "Please enter project name:");
    m.button("details-t1").handlers.click({}, m.ctx);
    const q = m.h.context.readQuestion(m.a);
    assert.equal(q.kind, "text");
    m.detail.input = { value: () => "ab", set_value() {} };
    m.detail.reply(m.a, q, m.ctx);
    assert.deepEqual(m.keys(), ["a", "b"]);
    m.lines[0] += " a";
    m.tick();
    assert.deepEqual(m.keys(), ["a", "b"]);
    m.lines[0] += "b";
    if (changed) m.a.seq++;
    m.tick();
    assert.deepEqual(m.keys(), changed ? ["a", "b"] : ["a", "b", "enter"]);
  }
});
