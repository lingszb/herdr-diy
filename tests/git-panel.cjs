const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const folder = path.resolve(__dirname, '../mods/git-panel');
function load(file, names, dependencies = {}) {
  const source = fs.readFileSync(path.join(folder, file), 'utf8')
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export (?:default )?/gm, '');
  return new Function(...Object.keys(dependencies), source + `\nreturn { ${names} };`)(...Object.values(dependencies));
}
const { splitDiff, ciState } = load('prs.js', 'splitDiff, ciState');
const { parseBranches } = load('refs.js', 'parseBranches');
const logHelpers = load('log.js', 'FORMAT, parseLog, layout, commitRefs, matches', { MAX_LANES: 10 });
const { parseLog, layout, commitRefs, matches } = logHelpers;
const quoted = value => '"' + [...Buffer.from(value)].map(byte => byte >= 128 ? '\\' + byte.toString(8) : String.fromCharCode(byte)).join('') + '"';

test('Config reuses rows while scrolling and preserves identity when filtering duplicates', () => {
  const { displayRows } = load('config.js', 'displayRows');
  const cfg = [
    { section: 'remote', scope: 'local', key: 'remote.origin.url', value: 'a', origin: 'repo' },
    { section: 'core', scope: 'system', key: 'core.editor', value: 'one', origin: 'system' },
    { section: 'core', scope: 'local', key: 'core.editor', value: 'two', origin: 'repo' },
  ];
  const v = { cfg, cfgScope: 'all', cfgFind: '' };
  const all = displayRows(v);
  assert.equal(displayRows(v), all);
  assert.deepEqual(all.rows.map(r => r.head ?? r.value), ['core', 'one', 'two', 'remote', 'a']);
  assert.equal(new Set(all.rows.map(r => r.id)).size, all.rows.length);
  v.cfgFind = 'two';
  assert.deepEqual(displayRows(v).rows.map(r => r.id), [all.rows[0].id, all.rows[2].id]);
  v.cfgScope = 'global';
  assert.equal(displayRows(v).count, 0);
  v.cfg = [{ ...cfg[2], scope: 'global' }];
  assert.equal(displayRows(v).count, 1);
});

test('Config polls only after a minute and refreshes immediately for a local config event', async () => {
  const calls = [];
  let now = 80000;
  const paths = [['C:\\repo\\README.md'], ['\\\\?\\C:\\repo\\.git\\config'], []];
  const { GitPanel } = load('main.js', 'GitPanel', {
    View: class {}, Date: { now: () => now }, watchFolder: async () => paths.shift(),
    loadConfig: (_v, _cx, followUp) => calls.push(followUp),
  });
  const panel = Object.assign(new GitPanel(), { tab: 'config', cfgReadAt: 30000 });
  panel.refreshTab({}, false, 'poll');
  assert.deepEqual(calls, []);
  now = 90000;
  panel.refreshTab({}, false, 'poll');
  panel.refresh = (_cx, force, source) => panel.refreshTab({}, force, source);
  let task;
  panel.watch('C:/repo', { spawn(fn) { task = fn({}); } });
  await task;
  assert.deepEqual(calls, [false, true]);
});

test('Refs loads only the active section and keeps pending reads isolated', async () => {
  const calls = [], tasks = [], replies = [];
  const { loadRefs, resetRefs, setRefsSection } = load('refs.js', 'loadRefs, resetRefs, setRefsSection', {
    READ: [], exec: (_command, args) => {
      calls.push(args);
      return new Promise(resolve => replies.push(resolve));
    },
    inProgress: async () => null,
  });
  const panel = { root: 'repo', context: 'test', tab: 'refs', refsSection: 'branches' };
  resetRefs(panel);
  const cx = { spawn(fn) { tasks.push(fn(cx)); }, notify() {} };
  const result = stdout => ({ code: 0, stdout, stderr: '' });
  loadRefs(panel, cx);
  setRefsSection(panel, 'tags', cx);
  assert.equal(calls.length, 3);
  assert.ok(calls.slice(0, 2).every(args => args.at(-1) === 'refs/heads'));
  assert.equal(calls[2].at(-1), 'refs/tags');
  replies[2](result('release\x1fabc\x1fcommit\x1fnow\x1fRelease'));
  await tasks[1];
  assert.equal(panel.refsReads.tags.progressChecked, true);
  assert.equal(panel.refsReads.branches.progressChecked, undefined);
  replies[0](result(''));
  replies[1](result(''));
  await tasks[0];
  assert.equal(panel.refs.tags[0].name, 'release');
  assert.equal(panel.refsSection, 'tags');
});

test('GitHub UTF-8 octal paths map to the real Unicode PR filename', () => {
  const name = '中文 [测试].md';
  const diff = `diff --git ${quoted('a/' + name)} ${quoted('b/' + name)}\n--- /dev/null\n+++ ${quoted('b/' + name)}\t\n@@ -0,0 +1 @@\n+你好`;
  assert.deepEqual(splitDiff(diff).get(name), ['@@ -0,0 +1 @@', '+你好']);
});

test('PR diffs preserve spaces, deleted files and adjacent file boundaries', () => {
  const diff = 'diff --git a/has spaces.txt b/has spaces.txt\n--- a/has spaces.txt\n+++ b/has spaces.txt\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/deleted.txt b/deleted.txt\n--- a/deleted.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone';
  const files = splitDiff(diff);
  assert.equal(files.size, 2);
  assert.deepEqual(files.get('has spaces.txt'), ['@@ -1 +1 @@', '-old', '+new']);
  assert.deepEqual(files.get('deleted.txt'), ['@@ -1 +0,0 @@', '-gone']);
});

test('CI states distinguish absent, running, failed and successful checks', () => {
  assert.equal(ciState([]), null);
  assert.equal(ciState([{ status: 'IN_PROGRESS' }]), 'pending');
  assert.equal(ciState([{ status: 'COMPLETED', conclusion: 'FAILURE' }]), 'fail');
  assert.equal(ciState([{ status: 'COMPLETED', conclusion: 'SUCCESS' }]), 'pass');
});

test('branch tracking and graph lanes retain diverging branch information', () => {
  const [branch] = parseBranches('*\x1ffeat/test\x1forigin/feat/test\x1f[ahead 2, behind 1]\x1fnow\x1fabc\x1fsubject', new Set());
  assert.equal(branch.ahead, 2); assert.equal(branch.behind, 1); assert.equal(branch.current, true);
  const commits = parseLog('aaa\x1fbbb\x1fTest\x1fnow\x1fHEAD -> feat/test\x1fFeature\x1ebbb\x1f\x1fTest\x1fnow\x1fmain\x1fBase\x1e');
  assert.equal(layout(commits).rows.length, 2);
});

test('Graph switches existing branches without reloading history, even during a refresh', async () => {
  let head = 'aaa', branch = 'main', logReads = 0, release;
  const { parseBranchStatus } = load('status.js', 'parseBranchStatus');
  const branchStatus = () => `# branch.oid ${head}\0# branch.head ${branch ?? '(detached)'}\0# branch.ab +2 -1\0`;
  const pending = [];
  const result = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });
  const exec = async (_cmd, [command, ...args]) => {
    if (command === 'for-each-ref') return result('aaa refs/heads/main\nbbb refs/heads/feat/test\n');
    if (command === 'rev-parse') return result(head);
    if (command === 'symbolic-ref') return branch ? result('refs/heads/' + branch) : result('', 1);
    if (command === 'status' && release === undefined && logReads === 1) {
      const status = branchStatus();
      return new Promise(resolve => { release = () => resolve(result(status)); });
    }
    if (command === 'status') return result(branchStatus());
    if (command === 'switch') {
      branch = args[0];
      head = 'bbb';
      return result();
    }
    if (command === 'log') {
      logReads++;
      if (branch === null) assert.ok(args.includes(head), 'detached tip is included in Git history');
      return result('aaa\x1fbbb\x1fTest\x1fnow\x1frefs/heads/main\x1fMain\x1ebbb\x1f\x1fTest\x1fnow\x1frefs/heads/feat/test\x1fFeature\x1e');
    }
    return result('', 1);
  };
  const { GitPanel } = load('main.js', 'GitPanel', {
    View: class {}, READ: [], exec, ...logHelpers,
    parseStatus: () => ({ changed: 0, conflicts: 0 }), parseBranchStatus, inProgress: async () => null, loadCurrentPr() {},
  });
  const { switchBranch } = load('ops.js', 'switchBranch', { exec, READ: [] });
  const v = Object.assign(new GitPanel(), {
    context: 'fixture', root: 'fixture', limit: 100, tab: 'graph',
    where: () => ({ cwd: 'fixture', on: null }), ctx: () => 'fixture', watch() {},
  });
  const cx = { notify() {}, timer: { after() {} }, spawn(fn) { pending.push(fn(cx)); } };
  v.refresh(cx);
  await pending.shift();
  const rows = v.rows;
  v.refresh(cx);
  const stale = pending.shift();
  switchBranch(v, 'feat/test', cx);
  await pending.shift();
  release();
  await stale;
  await pending.shift();

  assert.equal(logReads, 1);
  assert.equal(v.rows, rows);
  assert.equal(v.branch, 'feat/test');
  assert.deepEqual(commitRefs(rows[0].c, v.head, v.branch), [{ name: 'main', kind: 'local' }]);
  assert.deepEqual(commitRefs(rows[1].c, v.head, v.branch), [{ name: 'feat/test', kind: 'head' }]);

  head = 'ccc';
  branch = null;
  v.refresh(cx);
  await pending.shift();
  assert.equal(logReads, 2);
  assert.equal(matches({ ...rows[1].c, hash: 'ccc' }, 'head', v.head, v.branch), true);
});

test('The open branch menu owns the click over the commit list', () => {
  let commitClick, stopped = 0, switched = 0;
  const element = {
    flex_1() { return this; }, min_h() { return this; }, relative() { return this; },
    child() { return this; }, track_scroll() { return this; }, size_full() { return this; },
    viewport_from_layout() { return this; }, absolute() { return this; }, inset_0() { return this; },
    when(condition, build) { return condition ? build(this) : this; },
    on_item_click(handler) { commitClick = handler; return this; },
  };
  const { commitList } = load('render.js', 'commitList', {
    div: () => element, v_virtual_list: () => element, Scrollbar: { vertical: () => element }, ROW: 34,
  });
  const { checkout } = load('menu.js', 'checkout', { switchBranch: () => switched++ });
  const v = { menu: true, rows: [{}] };
  const cx = { notify() {}, stop_propagation() { stopped++; } };
  commitList(v, {});
  assert.equal(commitClick, undefined);
  checkout(v, 'l:graph-test', cx);
  checkout(v, 'l:graph-test', cx);
  assert.equal(stopped, 2);
  assert.equal(switched, 1);
  commitList(v, {});
  assert.equal(typeof commitClick, 'function');
});

test('Graph keeps selection styling and suppresses row hover while the branch menu is open', () => {
  const calls = [];
  const element = new Proxy({}, {
    get: (_target, key) => key === 'when'
      ? (condition, build) => condition ? build(element) : element
      : (...args) => { calls.push([key, ...args]); return element; },
  });
  const { commitRow } = load('graph.js', 'commitRow', {
    div: () => element, h_flex: () => element, commitRefs: () => [],
    ROW: 28, LANE: 16, MAX_LANES: 0, alpha: () => 'border',
  });
  const row = { c: { hash: 'abc', parents: [] }, lane: 0, before: [], after: [], joins: [], links: [] };
  const view = { sel: 'abc', menu: true };
  commitRow(view, row, { selected: 'selected' });
  assert.ok(calls.some(([key, value]) => key === 'bg' && value === 'selected'));
  assert.ok(!calls.some(([key]) => key === 'hover' || key === 'cursor_pointer'));
  calls.length = 0;
  view.menu = false;
  commitRow(view, row, {});
  assert.ok(calls.some(([key]) => key === 'hover'));
  assert.ok(calls.some(([key]) => key === 'cursor_pointer'));
});

test('The branch overlay consumes wheel events after its native list can scroll', () => {
  let wheel;
  const element = new Proxy({}, {
    get: (_target, key) => key === 'on_scroll_wheel'
      ? handler => { wheel = handler; return element; }
      : () => element,
  });
  const { menuPanel } = load('menu.js', 'menuPanel', {
    div: () => element, v_flex: () => element, Input: { new: () => element },
    Scrollbar: { vertical: () => element }, v_virtual_list: () => element, ROW: 28,
    validRefName: () => false,
  });
  menuPanel({ branches: [], filter: '' }, {});
  let stopped = 0;
  wheel({}, { stop_propagation() { stopped++; } });
  assert.equal(stopped, 1);
});

test('merge refuses a new remote head after confirmation instead of merging unseen code', async () => {
  const commands = [], pending = [];
  const exec = async (cmd, args) => {
    commands.push([cmd, args]);
    return { code: 0, stderr: '', stdout: JSON.stringify({ headRefOid: 'b'.repeat(40), state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', baseRefName: 'main' }) };
  };
  const ops = load('ops.js', 'op, confirmAction, refuse', { exec, READ: [], ABORT: {} });
  const { mergePr } = load('prwrites.js', 'mergePr', { ...ops, validRefName: () => true });
  const v = { root: 'test', context: 'test', blocked: () => false, refresh() {}, prSel: 1, armSeq: 0,
    prDetail: { number: 1, url: 'https://github.com/test/fixture/pull/1', headRefOid: 'a'.repeat(40), baseRefName: 'main', state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' } };
  const cx = { notify() {}, timer: { after() {} }, spawn(fn) { pending.push(fn(cx)); } };
  mergePr(v, cx, () => {}); assert.equal(commands.length, 0, 'first click only arms');
  mergePr(v, cx, () => {}); await Promise.all(pending);
  assert.equal(commands.length, 1); assert.equal(commands[0][1][1], 'view');
  assert.match(v.note.text, /new commit/); assert.equal(v.note.ok, false);
});
