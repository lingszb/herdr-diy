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

test('Config masks nested secrets and proxy credentials without hiding ordinary values', () => {
  const { maskValue } = load('config.js', 'maskValue');
  assert.doesNotMatch(maskValue('credential.token.helper', 'private-value'), /private-value/);
  assert.doesNotMatch(maskValue('http.proxy', 'user:private-value@host:8080'), /private-value/);
  assert.equal(maskValue('core.editor', 'vim'), 'vim');
});

test('Merged branches ahead of upstream still require force confirmation', () => {
  const { needsForce } = load('refs.js', 'needsForce');
  assert.equal(needsForce({ merged: true, ahead: 1 }), true);
  assert.equal(needsForce({ merged: true, ahead: 0 }), false);
  assert.equal(needsForce({ merged: false, ahead: 0 }), true);
});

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
    View: class {}, checking: () => false, window: () => null, Date: { now: () => now }, watchFolder: async () => paths.shift(),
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
  assert.deepEqual(calls[0].slice(-2), ['refs/heads', 'refs/remotes']);
  assert.equal(calls[1].at(-1), 'refs/heads');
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
  const [branch] = parseBranches('*\x1frefs/heads/feat/test\x1frefs/remotes/origin/feat/test\x1f[ahead 2, behind 1]\x1fnow\x1fabc\x1f\x1fsubject', new Set());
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
    View: class {}, checking: () => false, window: () => null, READ: [], exec, ...logHelpers,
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

test('Fetch, track and switch use real remote refs and never repoint a same-name local', async t => {
  const { spawnSync } = require('node:child_process');
  const temp = path.resolve(folder, '../../.tmp/verification');
  fs.mkdirSync(temp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(temp, 'branch-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), origin = path.join(dir, 'origin');
  for (const cwd of [repo, origin]) fs.mkdirSync(cwd);
  const run = (args, cwd = repo) => {
    const r = spawnSync('git', ['-c', 'safe.directory=' + cwd.replaceAll('\\', '/'),
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      ...args], { cwd, encoding: 'utf8' });
    return { ...r, code: r.status };
  };
  const git = (args, cwd) => {
    const r = run(args, cwd);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  for (const cwd of [repo, origin]) {
    git(['init', '-q', '-b', 'main'], cwd);
    git(['commit', '--allow-empty', '-qm', 'base'], cwd);
  }
  git(['branch', 'feat/中文'], origin);
  git(['remote', 'add', 'origin', origin]);
  git(['remote', 'add', 'upstream', origin]);
  const { readRefsSection, checkoutRemote } = load('refs.js', 'readRefsSection, checkoutRemote');
  const { op, fetchAll } = load('ops.js', 'op, fetchAll', { READ: [], exec: (_cmd, args) => run(args) });
  const v = { root: repo, context: repo, refresh() {}, writeBlock: () => null,
    refuse(text) { this.note = { ok: false, text }; }, op(...args) { op(this, ...args); } };
  let pending;
  const cx = { spawn(fn) { pending = fn(cx); }, timer: { after() {} }, notify() {} };
  const read = () => readRefsSection('branches', args => run(args));
  assert.equal((await read()).length, 1);
  fetchAll(v, cx);
  await pending;
  assert.equal(v.note.ok, true, v.note.text);
  git(['remote', 'set-head', 'origin', 'main']);
  const rows = await read();
  assert.equal(rows.filter(b => b.remote).length, 4);
  assert.ok(!rows.some(b => b.name.endsWith('/HEAD')));
  const feature = rows.find(b => b.name === 'origin/feat/中文');
  checkoutRemote(v, feature, cx);
  await pending;
  assert.equal(v.note.ok, true, v.note.text);
  assert.equal(git(['rev-parse', '--symbolic-full-name', '@{upstream}']), feature.ref);
  git(['branch', '-m', 'review']);
  git(['switch', 'main']);
  const tracked = (await read()).find(b => b.ref === feature.ref);
  assert.deepEqual(tracked.locals, ['review']);
  checkoutRemote(v, tracked, cx);
  await pending;
  assert.equal(git(['branch', '--show-current']), 'review');
  checkoutRemote(v, rows.find(b => b.name === 'upstream/main'), cx);
  await pending;
  assert.match(v.note.text, /already exists/);
  assert.equal(git(['branch', '--show-current']), 'review');
  git(['branch', '--unset-upstream']);
  checkoutRemote(v, tracked, cx);
  await pending;
  assert.match(v.note.text, /Tracking changed/);
  git(['branch', '-D', 'feat/中文'], origin);
  fetchAll(v, cx);
  await pending;
  checkoutRemote(v, feature, cx);
  await pending;
  assert.match(v.note.text, /Remote branch changed/);
  assert.ok(!(await read()).some(b => b.ref === feature.ref));
});

test('Graph includes same-name remotes and exact search does not offer an accidental local creation', async () => {
  const { parseBranches, BRANCH_FORMAT, validRefName } = load('refs.js', 'parseBranches, BRANCH_FORMAT, validRefName');
  const stdout = ['heads/main', 'remotes/origin/main', 'remotes/upstream/main']
    .map(ref => [' ', 'refs/' + ref, '', '', 'now', 'abc', '', 'subject'].join('\x1f')).join('\n');
  let task, chosen;
  const { loadBranches, menuItems, checkout } = load('menu.js', 'loadBranches, menuItems, checkout', {
    READ: [], parseBranches, BRANCH_FORMAT, validRefName,
    exec: async () => ({ code: 0, stdout }), checkoutRemote: (_v, branch) => { chosen = branch.ref; },
  });
  const cx = { spawn(fn) { task = fn(cx); }, notify() {}, stop_propagation() {} };
  const panel = { menu: true, filter: 'origin/main' };
  loadBranches(panel, cx);
  await task;
  assert.equal(panel.branches.length, 3);
  assert.deepEqual(menuItems(panel).map(b => b.key), ['r:origin/main']);
  checkout(panel, 'r:origin/main', cx);
  assert.equal(chosen, 'refs/remotes/origin/main');
});
