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
      "\nglobalThis.api = { parseHcCommands, parseHcMarkers, collectSpawnRecords, extractFileRefs, resolveFilePath, detectReview, buildThreads, scanLiveA2A, mergeA2ARecords, loadA2ALog, scanAndPersistA2A, clearA2ALog, splitShellSegments };",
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
