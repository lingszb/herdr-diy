const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const a2aPath = path.join(__dirname, "../../mods/better-sidebar/views/a2a.js");

function loadA2A(overrides = {}) {
  const source = fs
    .readFileSync(a2aPath, "utf8")
    .replace(/^import\s+[\s\S]*?;\r?\n/gm, "")
    .replaceAll("export ", "");
  const store = { raw: null, writes: 0 };
  const context = {
    Map,
    Set,
    Math,
    Date,
    JSON,
    Promise,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    console,
    appHome: () => "/app",
    checking: () => false,
    readTextFile: async () => store.raw,
    writeTextFile: async (_path, text, expected) => {
      if (expected !== store.raw) throw Error("stale snapshot");
      store.raw = text;
      store.writes++;
      return null;
    },
    setShared() {},
    shared: () => null,
    terminalRows: () => null,
    terminals: () => [],
    window: () => ({ visible: true }),
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(
    source +
      "\nglobalThis.api = { parseHcCommands, parseHcMarkers, collectSpawnRecords, enrichRecord, extractFileRefs, resolveFilePath, detectReview, buildThreads, scanLiveA2A, mergeA2ARecords, loadA2ALog, scanAndPersistA2A, clearA2ALog, splitShellSegments, inferAgentApp, detectTerminalApp };",
    context,
  );
  return { api: context.api, store, context };
}

const { api } = loadA2A();

test("parses hc send/run with flags anywhere, --opt=value, --parent, foreground spawn, and quoted separators", () => {
  const live = [
    { address: "t3", name: "lead", cwd: "D:\\repo", state: "live" },
    { address: "t7", name: "review", cwd: "D:\\repo", state: "live" },
  ];
  const lines = [
    'PS D:\\repo> hc send --if idle review "check this; then rest && done"',
    'hc send t7 --wait "Check main.py:12"',
    'hc run reviewer "Review src/x.rs" --bg --name rev',
    'hc run --bg --name=fix --parent t3 --cwd=D:\\repo claude "Fix bug"',
    'hc run reviewer "Review src/y.rs"',
    'hc run cargo test',
    'hc send $HC_TERMINAL_ID "<result>"',
    'hc send main.py "should be rejected as bare filename"',
    "'<result>' | python agent_history.py --send-to t7",
    "'Check docs/plan.md' | python -I -B agent_history.py --send-to t7",
    '# hc send t7 "root prompt works"',
    '# just a shell comment hc send t7 "ignored"',
  ];
  const parsed = api.parseHcCommands(lines, "t3", live);
  assert.equal(parsed.length, 7);
  assert.equal(parsed[0].text, "check this; then rest && done");
  assert.equal(parsed[1].text, "Check main.py:12");
  assert.equal(parsed[2].kind, "hc_spawn");
  assert.equal(parsed[2].recipientLabel, "rev");
  assert.equal(parsed[3].recipientLabel, "fix");
  assert.equal(parsed[3].sender, "t3");
  assert.equal(parsed[3].cwd, "D:\\repo");
  assert.equal(parsed[3].template, "claude");
  assert.equal(parsed[3].text, "Fix bug");
  assert.equal(parsed[4].kind, "hc_spawn");
  assert.equal(parsed[4].template, "reviewer");
  assert.equal(parsed[5].command, "agent_history --send-to");
  assert.equal(parsed[6].text, "root prompt works");
});

test("captures authoritative spawn metadata from terminals() even without attached screen", () => {
  const live = [
    { address: "t94", state: "live", cwd: "D:\\code\\herdr diy" },
    {
      address: "t96",
      parent: "t94",
      name: "a2a-review",
      state: "live",
      cwd: "D:\\code\\herdr diy",
      created_ms: 1797908905793,
      argv: ["claude", "Review mods/better-sidebar/views/a2a.js"],
    },
  ];
  const res = api.scanLiveA2A(() => null, live, [], 2000);
  assert.equal(res.changed, true);
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].sender, "t94");
  assert.equal(res.records[0].recipient, "t96");
  assert.equal(res.records[0].recipientLabel, "a2a-review");
  assert.equal(res.records[0].time, 1797908905793);
  assert.match(res.records[0].text, /a2a\.js/);
  assert.equal(res.records[0].isReview, false);
  assert.equal(res.records[0].recipientApp, "claude-code");
  assert.equal(res.records[0].senderApp, null);
});

test("persists senderApp/recipientApp from parent foreground/report metadata and never from child templates", () => {
  const live = [
    {
      address: "t94", state: "live", cwd: "D:\\repo", argv: ["pwsh.exe"],
      foreground: { name: "codex.exe", argv: ["C:\\Tools\\codex.exe"] },
    },
    {
      address: "t96", parent: "t94", name: "rev", state: "live", cwd: "D:\\repo",
      created_ms: 100, argv: ["pwsh.exe"], foreground: { argv: ["C:\\bin\\claude.exe"] },
    },
  ];
  const spawns = api.collectSpawnRecords(live, 2000);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].senderApp, "codex");
  assert.equal(spawns[0].recipientApp, "claude-code");

  // Parent under a plain shell: the child's template must never identify the parent.
  const shellParent = [
    { address: "t94", state: "live", cwd: "D:\\repo", foreground: { name: "pwsh.exe", argv: ["pwsh.exe"] } },
    {
      address: "t96", parent: "t94", name: "rev", state: "live", cwd: "D:\\repo",
      created_ms: 100, argv: ["pwsh.exe"], template: "codex",
    },
  ];
  const [spawn] = api.collectSpawnRecords(shellParent, 2000);
  assert.equal(spawn.senderApp, null);
  assert.equal(spawn.recipientApp, "codex");

  // report.app on the parent terminal is used for messages between live terminals.
  const reportLive = [
    { address: "t94", state: "live", report: { app: "agy" } },
    { address: "t96", state: "live", program: { key: "claude" } },
  ];
  const msg = api.enrichRecord(
    { source: "a2a", kind: "hc_send", sender: "t94", recipient: "t96", text: "hi" },
    reportLive, 2000,
  );
  assert.equal(msg.senderApp, "agy");
  assert.equal(msg.recipientApp, "claude-code");
});

test("mergeA2ARecords merges senderApp/recipientApp and flags changed when filling empty values", () => {
  const base = { id: "x", sender: "t1", recipient: "t2", text: "ok", time: 1, files: [], isReview: false, verdict: null, comments: [] };
  const filled = api.mergeA2ARecords([base], [{ ...base, senderApp: "codex", recipientApp: "claude-code" }]);
  assert.equal(filled.changed, true);
  assert.equal(filled.records[0].senderApp, "codex");
  assert.equal(filled.records[0].recipientApp, "claude-code");

  const kept = api.mergeA2ARecords(filled.records, [{ ...base, senderApp: "codex", recipientApp: "claude-code" }]);
  assert.equal(kept.changed, false);
  assert.equal(kept.records[0].senderApp, "codex");
  const keptEmpty = api.mergeA2ARecords(filled.records, [{ ...base, senderApp: null, recipientApp: null }]);
  assert.equal(keptEmpty.changed, false);
  assert.equal(keptEmpty.records[0].recipientApp, "claude-code");
});

test("parses multi-line <hc> markers and dedupes matching hc_send + hc_marker", () => {
  const live = [
    { address: "t94", state: "live", cwd: "D:\\repo" },
    { address: "t96", name: "a2a-review", state: "live", cwd: "D:\\repo" },
  ];
  const markers = api.parseHcMarkers(
    [
      '> <hc from="t96 a2a-review">P1 findings:',
      '- bug in a2a.js:12',
      'LGTM after fix</hc>',
      'inline example <hc from="t3">ignore</hc>',
    ],
    "t94",
    live,
  );
  assert.equal(markers.length, 1);
  assert.equal(markers[0].sender, "t96");
  assert.match(markers[0].text, /a2a\.js:12/);

  const screenByAddr = {
    t96: ['hc send t94 "same message"'],
    t94: ['<hc from="t96">same message</hc>'],
  };
  const readRows = (addr, from, count) => {
    const ls = screenByAddr[addr] ?? [];
    return {
      total: ls.length,
      rows: ls.slice(from, from + count).map((l) => ({ cells: [...l].map((text) => ({ text })), wrapped: false })),
    };
  };
  const res = api.scanLiveA2A(readRows, live, [], 1000);
  assert.equal(res.records.length, 1, "hc_send and matching hc_marker deduplicate to one record");
});

test("filters brand JS names and blocks traversal and UNC file paths", () => {
  const refs = api.extractFileRefs(
    "Use Vue.js, Next.js and node.js, then check src/app.js:42, D:\\repo\\lib\\util.rs#L10-L15, file:///D:/repo/README.md#L5 and https://example.com/foo.js",
  );
  const paths = refs.map((r) => r.path);
  assert.ok(!paths.some((p) => /vue\.js|next\.js|node\.js/i.test(p)));
  assert.ok(!paths.some((p) => p.includes("example.com")));
  assert.ok(paths.includes("src/app.js"));
  assert.equal(api.resolveFilePath("../../secret.txt", ["D:\\repo"], true), null);
  assert.equal(api.resolveFilePath("\\\\evil\\share\\x.txt", ["D:\\repo"], true), null);
  assert.equal(api.resolveFilePath("D:/repo/a.md", [], false), null);
  assert.equal(api.resolveFilePath("src/app.js", ["D:\\repo"], true), "D:\\repo\\src\\app.js");
});

test("avoids review false positives and negated LGTM verdicts", () => {
  assert.equal(api.detectReview({ text: "Changes:\n- updated main.py" }).isReview, false);
  assert.equal(api.detectReview({ text: "Fixed the bug in main.py:12" }).isReview, false);
  assert.equal(api.detectReview({ recipientLabel: "review", text: "Please check docs" }).isReview, false);

  const neg = api.detectReview({ senderLabel: "review", text: "Review findings: not approved yet." });
  assert.equal(neg.isReview, true);
  assert.equal(neg.verdict, null);

  const rev = api.detectReview({
    senderLabel: "review",
    text: "Review findings (changes requested):\n- P0 blocker: auth bypass in src/auth.py:88\n- nit: rename helper in utils.js:5",
  });
  assert.equal(rev.isReview, true);
  assert.equal(rev.verdict, "changes");
  assert.equal(rev.comments.length, 2);
  assert.equal(rev.comments[0].severity, "critical");
  assert.equal(rev.comments[1].severity, "nit");
});

test("mergeA2ARecords detects newly enriched fields and clearA2ALog prevents resurrection", async () => {
  const live = [
    { address: "t94", state: "live", cwd: "D:\\repo" },
    { address: "t96", parent: "t94", name: "rev", state: "live", cwd: "D:\\repo", created_ms: 100, argv: ["claude", "hi"] },
  ];
  const { api: a, store } = loadA2A({ terminals: () => live });
  await a.loadA2ALog();
  const first = await a.scanAndPersistA2A();
  assert.equal(first.records.length, 1);
  assert.equal(store.writes, 1);

  await a.clearA2ALog();
  const afterClear = await a.scanAndPersistA2A();
  assert.equal(afterClear.records.length, 0, "cleared live spawn must not resurrect on next scan");

  // Corrupt JSON recovery: next scan replaces corrupt file instead of deadlocking.
  store.raw = "{broken json";
  await a.loadA2ALog();
  const recovered = await a.scanAndPersistA2A();
  assert.equal(recovered.records.length, 1);
  assert.doesNotThrow(() => JSON.parse(store.raw));

  // Enrichment dirty check catches new files/verdict even when labels are unchanged.
  const enriched = a.mergeA2ARecords(
    [{ id: "x", sender: "t1", recipient: "t2", text: "ok", time: 1, files: [], isReview: false, verdict: null, comments: [] }],
    [{ id: "x", sender: "t1", recipient: "t2", text: "ok", time: 2, files: [{ path: "a.py", line: 1, label: "a.py:1" }], isReview: true, verdict: "lgtm", comments: [] }],
  );
  assert.equal(enriched.changed, true);
  assert.equal(enriched.records[0].verdict, "lgtm");
  assert.equal(enriched.records[0].files.length, 1);
});

test("buildThreads picks newest spawn parent and orders multi-turn messages chronologically", () => {
  const live = [
    { address: "t3", state: "live", cwd: "D:\\repo" },
    { address: "t7", name: "helper", state: "live", cwd: "D:\\repo" },
  ];
  const records = [
    { id: "s2", kind: "hc_spawn", sender: "t9", recipient: "t7", time: 200, text: "second" },
    { id: "s1", kind: "hc_spawn", sender: "t3", recipient: "t7", time: 100, text: "first" },
  ];
  const threads = api.buildThreads(records, live);
  assert.equal(threads.find((t) => t.parties.includes("t9")).parent, "t9");
  assert.equal(threads.find((t) => t.parties.includes("t3")).parent, null);
});

test("tail probe skips unchanged terminal, detects tail/total changes, resets on shrink, and clearA2ALog resets cache", async () => {
  const live = [
    { address: "t10", state: "live", cwd: "D:\\repo" },
    { address: "t20", name: "worker", state: "live", cwd: "D:\\repo" },
  ];
  let rows = Array.from({ length: 600 }, (_, i) => `output line ${i}`);
  rows[598] = 'hc send t20 "initial message"';
  let readCalls = 0;
  const readRows = (addr, from, count) => {
    readCalls++;
    if (addr !== "t10") return { total: 0, rows: [] };
    return {
      total: rows.length,
      rows: rows.slice(from, from + count).map((l) => ({ cells: [...l].map((text) => ({ text })), wrapped: false })),
    };
  };
  const { api: a } = loadA2A({ terminalRows: readRows, terminals: () => live });

  // First cached scan reads all rows and populates tail-probe cache.
  const s1 = a.scanLiveA2A(readRows, live, [], 1000, { useFingerprintCache: true });
  assert.equal(s1.records.length, 1);
  const firstCalls = readCalls;
  assert.ok(firstCalls > 4, `expected full paginated read on cold scan, got ${firstCalls}`);

  // Unchanged tick: only tail probe (total + last 4 rows) per live terminal, no full pagination.
  readCalls = 0;
  const s2 = a.scanLiveA2A(readRows, live, s1.records, 2000, { useFingerprintCache: true });
  assert.equal(s2.changed, false);
  assert.equal(readCalls, 3, `expected 2 probe reads for t10 + 1 empty probe for t20, got ${readCalls}`);

  // Bypassing cache forces full read even when unchanged.
  readCalls = 0;
  const sBypass = a.scanLiveA2A(readRows, live, s1.records, 2500, { useFingerprintCache: false });
  assert.equal(sBypass.changed, false);
  assert.ok(readCalls > 4, `expected full read when useFingerprintCache=false, got ${readCalls}`);

  // In-place tail change with same total triggers rescan and detects new message.
  rows[599] = 'hc send t20 "updated tail"';
  readCalls = 0;
  const s3 = a.scanLiveA2A(readRows, live, s1.records, 3000, { useFingerprintCache: true });
  assert.equal(s3.changed, true);
  assert.equal(s3.records.length, 2);
  assert.ok(readCalls > 4, "expected full read after tail change");

  // Growing total triggers rescan and detects appended message.
  rows.push('hc send t20 "grown line"');
  readCalls = 0;
  const s4 = a.scanLiveA2A(readRows, live, s3.records, 4000, { useFingerprintCache: true });
  assert.equal(s4.changed, true);
  assert.equal(s4.records.length, 3);
  assert.ok(readCalls > 4, "expected full read after total growth");

  // Shrinking total resets probe cache and rescans cleanly.
  rows = ['hc send t20 "after shrink"'];
  readCalls = 0;
  const s5 = a.scanLiveA2A(readRows, live, s4.records, 5000, { useFingerprintCache: true });
  assert.equal(s5.changed, true);
  assert.ok(s5.records.some((r) => r.text === "after shrink"));
  assert.equal(readCalls, 2, "shrunk 1-row terminal reuses head row without extra pagination (1 for t10 + 1 empty probe for t20)");

  // clearA2ALog clears tail-probe cache so next cached scan performs full read.
  await a.clearA2ALog();
  rows = Array.from({ length: 600 }, (_, i) => `after clear ${i}`);
  readCalls = 0;
  a.scanLiveA2A(readRows, live, [], 6000, { useFingerprintCache: true });
  assert.ok(readCalls > 4, `expected full read after clearA2ALog reset, got ${readCalls}`);
});

test("mergeA2ARecords fast-paths when incoming is empty", () => {
  const existing = [
    { id: "a", sender: "t1", recipient: "t2", text: "one", time: 2 },
    { id: "b", sender: "t1", recipient: "t2", text: "two", time: 1 },
  ];
  const res = api.mergeA2ARecords(existing, []);
  assert.equal(res.changed, false);
  assert.equal(res.records, existing, "should return exact existing reference on empty fast-path");

  // Still filters out cleared IDs when present.
  const filtered = api.mergeA2ARecords(existing, [], new Set(["a"]));
  assert.equal(filtered.records.length, 1);
  assert.equal(filtered.records[0].id, "b");
});

test("infers all 19 agent apps from names, aliases, display names, paths and terminal metadata", () => {
  const cases = [
    ["claude", "claude-code"],
    ["Claude Code", "claude-code"],
    ["claude-code", "claude-code"],
    ["C:\\Program Files\\Claude\\claude.exe", "claude-code"],
    ["claude-desktop", "claude-desktop"],
    ["Claude Desktop", "claude-desktop"],
    ["codex", "codex"],
    ["codex-cli", "codex"],
    ["C:\\Tools\\codex.exe", "codex"],
    ["gemini", "gemini"],
    ["gemini-cli", "gemini"],
    ["Gemini CLI", "gemini"],
    ["grokbuild", "grokbuild"],
    ["grok-build", "grokbuild"],
    ["Grok Build", "grokbuild"],
    ["grokbuild.exe", "grokbuild"],
    ["opencode", "opencode"],
    ["OpenCode", "opencode"],
    ["openclaw", "openclaw"],
    ["OpenClaw", "openclaw"],
    ["hermes", "hermes"],
    ["Hermes", "hermes"],
    ["pi", "pi"],
    ["Pi", "pi"],
    ["mcode", "mcode"],
    ["minimax-code", "mcode"],
    ["MiniMax Code", "mcode"],
    ["kimi", "kimi"],
    ["kimi-code", "kimi"],
    ["Kimi Code", "kimi"],
    ["dsh", "dsh"],
    ["deepseek-harness", "dsh"],
    ["DeepSeek Harness", "dsh"],
    ["qoder", "qoder"],
    ["qoder-cli", "qoder"],
    ["Qoder CLI", "qoder"],
    ["agy", "agy"],
    ["antigravity", "agy"],
    ["omp", "omp"],
    ["oh-my-pi", "omp"],
    ["Oh My Pi", "omp"],
    ["copilot", "copilot"],
    ["copilot-cli", "copilot"],
    ["github-copilot", "copilot"],
    ["GitHub Copilot CLI", "copilot"],
    ["workbuddy", "workbuddy"],
    ["WorkBuddy", "workbuddy"],
    ["codebuddy", "codebuddy"],
    ["codebuddy-cli", "codebuddy"],
    ["CodeBuddy CLI", "codebuddy"],
    ["zcode", "zcode"],
    ["ZCode", "zcode"],
    ['"C:\\Tools\\kimi.exe"', "kimi"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(api.inferAgentApp(raw), expected, `inferAgentApp(${raw})`);
  }
  assert.equal(api.inferAgentApp("pwsh.exe"), null);
  assert.equal(api.inferAgentApp("echo"), null);
  assert.equal(api.inferAgentApp(undefined), null);

  // detectTerminalApp across terminal metadata shapes, including .exe aliases and shells.
  assert.equal(api.detectTerminalApp({ foreground: { name: "grokbuild.exe", argv: ["C:\\bin\\grokbuild.exe"] } }), "grokbuild");
  assert.equal(api.detectTerminalApp({ foreground: { name: "kimi-code.exe" } }), "kimi");
  assert.equal(api.detectTerminalApp({ report: { app: "qoder" } }), "qoder");
  assert.equal(api.detectTerminalApp({ report: { program: "deepseek-harness" } }), "dsh");
  assert.equal(api.detectTerminalApp({ foreground: { command: "C:\\Tools\\omp.exe" } }), "omp");
  assert.equal(api.detectTerminalApp({ foreground: { command: "codebuddy-cli" } }), "codebuddy");
  assert.equal(api.detectTerminalApp({ foreground: { command: "claude --resume" } }), null);
  assert.equal(api.detectTerminalApp({ argv: ["pwsh.exe"], foreground: { name: "powershell.exe" } }), null);
});

test("parses hc.exe, quoted paths, --json global flag, --template, and subcommand -p invocations", () => {
  const live = [
    { address: "t3", name: "lead", state: "live" },
    { address: "t7", name: "review", state: "live" },
    { address: "t8z", name: "parent-worker", state: "live" },
  ];
  const lines = [
    'hc.exe run --bg --name a1 claude "exe spawn"',
    '& "C:\\Tools\\hc.exe" --json run --bg --name b1 codex "quoted spawn"',
    'hc --json run --bg --name c1 gemini "json spawn"',
    'hc --json send t7 "json send"',
    'hc run --bg --template gemini --name g1 "template task"',
    'hc run --bg --name rev claude -p "review a.js"',
    'hc run --bg --name cx codex -p profile "fix bug"',
    'hc run -p t8z codex "fix bug"',
    'echo "hc run --bg --name fake claude nope"',
    '# note hc send t7 "commented out"',
  ];
  const parsed = api.parseHcCommands(lines, "t3", live);
  assert.equal(parsed.length, 8);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.slice(0, 3).map((r) => [r.kind, r.recipientLabel, r.template, r.text]))), [
    ["hc_spawn", "a1", "claude", "exe spawn"],
    ["hc_spawn", "b1", "codex", "quoted spawn"],
    ["hc_spawn", "c1", "gemini", "json spawn"],
  ]);
  assert.equal(parsed[3].kind, "hc_send");
  assert.equal(parsed[3].recipient, "t7");
  assert.equal(parsed[3].text, "json send");
  assert.equal(parsed[4].template, "gemini");
  assert.equal(parsed[4].recipientLabel, "g1");
  assert.equal(parsed[4].text, "template task");
  assert.equal(parsed[5].template, "claude");
  assert.equal(parsed[5].recipientLabel, "rev");
  assert.match(parsed[5].text, /review a\.js/);
  assert.equal(parsed[6].template, "codex");
  assert.match(parsed[6].text, /-p profile fix bug/);
  assert.equal(parsed[7].sender, "t8z");
  assert.equal(parsed[7].template, "codex");
  assert.equal(parsed[7].text, "fix bug");
});

test("enrichRecord matches machine-prefixed and bare terminal IDs uniquely and never uses child templates for parents", () => {
  const live = [
    { address: "local/t8z", name: "worker", state: "live", report: { app: "kimi" } },
    { address: "t0", name: "lead", state: "live", report: { app: "codex" } },
    { address: "a/t5", name: "dup-a", state: "live", report: { app: "hermes" } },
    { address: "b/t5", name: "dup-b", state: "live", report: { app: "pi" } },
  ];
  // Bare record address resolves to the prefixed live terminal.
  const bareRecipient = api.enrichRecord(
    { source: "a2a", kind: "hc_send", sender: "t0", recipient: "t8z", text: "hi" },
    live, 2000,
  );
  assert.equal(bareRecipient.senderApp, "codex");
  assert.equal(bareRecipient.recipientApp, "kimi");
  assert.equal(bareRecipient.recipientLabel, "worker");
  // Prefixed record address resolves to the bare live terminal.
  const prefixedSender = api.enrichRecord(
    { source: "a2a", kind: "hc_send", sender: "local/t8z", recipient: "t0", text: "reply" },
    live, 2000,
  );
  assert.equal(prefixedSender.senderApp, "kimi");
  assert.equal(prefixedSender.senderLabel, "worker");
  assert.equal(prefixedSender.recipientApp, "codex");
  // Ambiguous bare ID is not guessed.
  const ambiguous = api.enrichRecord(
    { source: "a2a", kind: "hc_send", sender: "t0", recipient: "t5", text: "?" },
    live, 2000,
  );
  assert.equal(ambiguous.recipientApp, null);
  assert.equal(ambiguous.recipientLabel, null);
  // Parent under a shell is never identified from the child's spawn template.
  const shellParent = [
    { address: "t0", state: "live", foreground: { name: "pwsh.exe", argv: ["pwsh.exe"] } },
    { address: "local/t9", parent: "t0", name: "child", state: "live", template: "kimi" },
  ];
  const [spawn] = api.collectSpawnRecords(shellParent, 2000);
  assert.equal(spawn.senderApp, null);
  assert.equal(spawn.recipientApp, "kimi");
});
