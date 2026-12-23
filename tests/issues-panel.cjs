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
const { ago } = load('prs.js', 'ago');
const {
  ISSUE_STATES, parseTaskProgress, filterIssues, collectFacets, splitQuotedBlocks,
  issueRepoFromUrl, describeGhError,
} = load('issues.js', 'ISSUE_STATES, parseTaskProgress, filterIssues, collectFacets, splitQuotedBlocks, issueRepoFromUrl, describeGhError', { ago });

const LIST_FIELDS = 'number,title,state,author,labels,assignees,updatedAt,comments,url';
const VIEW_FIELDS = 'number,title,state,body,author,labels,assignees,createdAt,updatedAt,url,comments';

test('Issue states are Open, Closed and All in that order', () => {
  assert.deepEqual(ISSUE_STATES, [['open', 'Open'], ['closed', 'Closed'], ['all', 'All']]);
});

test('Task progress counts checkboxes outside fenced code blocks', () => {
  const body = [
    '- [x] first',
    '- [X] second',
    '- [ ] third',
    '  - [x] nested',
    'Normal text - [x] not a list item',
    '```md',
    '- [x] inside a backtick fence',
    '- [ ] also ignored',
    '```',
    '~~~',
    '- [x] inside a tilde fence',
    '~~~',
    '- [ ] fourth',
    '```',
    '- [ ] unclosed fence should be ignored',
  ].join('\n');
  assert.deepEqual(parseTaskProgress(body), { done: 3, total: 5 });
  assert.deepEqual(parseTaskProgress(''), { done: 0, total: 0 });
  assert.deepEqual(parseTaskProgress(null), { done: 0, total: 0 });
  assert.deepEqual(parseTaskProgress('- [x] crlf\r\n- [ ] c'), { done: 1, total: 2 });
  assert.deepEqual(parseTaskProgress('* [x] star\n+ [ ] plus\n1. [X] numbered'), { done: 2, total: 3 });
  assert.deepEqual(parseTaskProgress('- [x]tight'), { done: 0, total: 0 });
});

test('Issue filtering matches title, number, author, labels and assignees, then narrows by facets', () => {
  const items = [
    { number: 12, title: 'Login crash', author: { login: 'alice' }, labels: [{ name: 'bug' }, { name: 'urgent' }], assignees: [{ login: 'bob' }] },
    { number: 7, title: 'Docs typo', author: { login: 'Carol' }, labels: ['docs'], assignees: [] },
    { number: 3, title: 'No metadata' },
  ];
  assert.deepEqual(filterIssues(items, {}).map(i => i.number), [12, 7, 3]);
  assert.deepEqual(filterIssues(items, { query: 'CRASH' }).map(i => i.number), [12]);
  assert.deepEqual(filterIssues(items, { query: '#7' }).map(i => i.number), [7]);
  assert.deepEqual(filterIssues(items, { query: '7' }).map(i => i.number), [7]);
  assert.deepEqual(filterIssues(items, { query: 'carol' }).map(i => i.number), [7]);
  assert.deepEqual(filterIssues(items, { query: 'urgent' }).map(i => i.number), [12]);
  assert.deepEqual(filterIssues(items, { query: '@bob' }).map(i => i.number), []);
  assert.deepEqual(filterIssues(items, { query: 'bob' }).map(i => i.number), [12]);
  assert.deepEqual(filterIssues(items, { label: 'bug' }).map(i => i.number), [12]);
  assert.deepEqual(filterIssues(items, { assignee: 'bob', query: 'login' }).map(i => i.number), [12]);
  assert.deepEqual(filterIssues(items, { assignee: 'bob', label: 'docs' }), []);
  assert.deepEqual(filterIssues(null), []);
});

test('Facets collect sorted unique labels and assignees from loaded issues', () => {
  const facets = collectFacets([
    { labels: [{ name: 'zeta' }, { name: 'Alpha' }], assignees: [{ login: 'bob' }] },
    { labels: [{ name: 'Alpha' }, 'docs'], assignees: [{ login: 'alice' }, { login: 'bob' }] },
    { labels: [], assignees: [] },
    {},
  ]);
  assert.deepEqual(facets, {
    labels: ['Alpha', 'docs', 'zeta'],
    assignees: ['alice', 'bob'],
  });
});

test('Quoted blocks split cleanly around top-level > lines and ignore code fences', () => {
  assert.deepEqual(splitQuotedBlocks('Plain text\n\nSecond line'), [
    { type: 'text', text: 'Plain text\n\nSecond line' },
  ]);
  assert.deepEqual(splitQuotedBlocks('Thanks!\n\n> quoted reply\n> second line\n\nDone.'), [
    { type: 'text', text: 'Thanks!' },
    { type: 'quote', text: '> quoted reply\n> second line' },
    { type: 'text', text: 'Done.' },
  ]);
  assert.deepEqual(splitQuotedBlocks('> only a quote'), [{ type: 'quote', text: '> only a quote' }]);
  assert.deepEqual(splitQuotedBlocks('Before\n```\n> code line\n```\n> real quote\nAfter'), [
    { type: 'text', text: 'Before\n```\n> code line\n```' },
    { type: 'quote', text: '> real quote' },
    { type: 'text', text: 'After' },
  ]);
  assert.deepEqual(splitQuotedBlocks('>> nested\n> parent'), [{ type: 'quote', text: '>> nested\n> parent' }]);
  assert.deepEqual(splitQuotedBlocks(''), []);
  assert.deepEqual(splitQuotedBlocks(null), []);
});

test('Issue URLs yield host/owner/repo without the URL global', () => {
  assert.deepEqual(issueRepoFromUrl('https://github.com/acme/app/issues/12'), {
    host: 'github.com', owner: 'acme', repo: 'app',
  });
  assert.deepEqual(issueRepoFromUrl('https://ghe.example.com/org/repo.js/issues/7#issuecomment-1'), {
    host: 'ghe.example.com', owner: 'org', repo: 'repo.js',
  });
  assert.equal(issueRepoFromUrl('https://github.com/acme/app/pull/12'), null);
  assert.equal(issueRepoFromUrl('http://github.com/acme/app/issues/12'), null);
  assert.equal(issueRepoFromUrl('https://github.com/acme/app/issues/abc'), null);
  assert.equal(issueRepoFromUrl(''), null);
  assert.equal(issueRepoFromUrl(null), null);
});

test('gh errors explain missing CLI, signed-out and non-GitHub states', () => {
  assert.match(describeGhError(new Error('spawn gh ENOENT')), /not installed|not on PATH/i);
  assert.match(describeGhError(new Error('To get started with GitHub CLI, please run: gh auth login')), /signed in/i);
  assert.match(describeGhError(new Error('HTTP 401: Bad credentials')), /signed in/i);
  assert.match(describeGhError(new Error('fatal: not a git repository')), /GitHub repository/i);
  assert.match(describeGhError(new Error('none of the git remotes configured for this repository point to a known GitHub host')), /GitHub repository/i);
  assert.equal(describeGhError(new Error('something else')), 'something else');
});

test('Issue list uses gh, caches for a minute and ignores stale state responses', async () => {
  let now = 100000;
  const calls = [], replies = [], tasks = [], notices = [];
  const exec = (cmd, args, opts) => {
    calls.push([cmd, args, opts]);
    return new Promise(resolve => replies.push(resolve));
  };
  const I = load('issues.js', 'resetIssues, loadIssues, setIssueState', {
    exec, ago, Date: { now: () => now }, clearIssueWrites: () => {},
  });
  const cx = { spawn(fn) { tasks.push(fn(cx)); }, notify() { notices.push(1); } };
  const v = { root: '/repo', context: 'ctx', on: null, tab: 'issues', issueState: 'open' };
  I.resetIssues(v);
  I.loadIssues(v, cx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'gh');
  assert.deepEqual(calls[0][1], ['issue', 'list', '--state', 'open', '--limit', '100', '--json', LIST_FIELDS]);
  assert.deepEqual(calls[0][2], { cwd: '/repo', on: null, timeout: 60000 });
  assert.equal(v.issueLoading, true);

  // Switching state while the open request is in flight must not paint the old result.
  I.setIssueState(v, 'closed', cx);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1][3], 'closed');
  replies[0]({
    code: 0,
    stdout: JSON.stringify([{ number: 1, title: 'Old', state: 'OPEN', comments: [] }]),
    stderr: '',
  });
  await tasks[0];
  assert.equal(v.issues.length, 0);
  assert.equal(v.issueState, 'closed');

  replies[1]({
    code: 0,
    stdout: JSON.stringify([
      { number: 2, title: 'Crash', state: 'closed', author: { login: 'a' }, labels: [{ name: 'bug' }], assignees: [], updatedAt: '2026-01-01T00:00:00Z', comments: [{}, {}], url: 'https://github.com/acme/app/issues/2' },
    ]),
    stderr: '',
  });
  await tasks[1];
  assert.equal(v.issues.length, 1);
  assert.equal(v.issues[0].number, 2);
  assert.equal(v.issues[0].state, 'CLOSED');
  assert.equal(v.issues[0].commentCount, 2);
  assert.equal(v.issueKey, 'ctx|closed');
  assert.equal(v.issueAt, 100000);
  assert.equal(v.issueLoading, false);
  assert.equal(v.issueError, null);

  now = 130000;
  I.loadIssues(v, cx);
  assert.equal(calls.length, 2, 'fresh cache is reused within FRESH_MS');
  now = 200000;
  I.loadIssues(v, cx);
  assert.equal(calls.length, 3, 'cache expires after FRESH_MS');
  I.loadIssues(v, cx, true);
  assert.equal(calls.length, 3, 'a loading list is not started twice');
  replies[2]({ code: 0, stdout: JSON.stringify([]), stderr: '' });
  await tasks[2];
  assert.equal(v.issues.length, 0);
  assert.equal(v.issueKey, 'ctx|closed');
});

test('Issue list reports gh failures and drops filters that vanished', async () => {
  let reply;
  const exec = async () => reply;
  const I = load('issues.js', 'resetIssues, loadIssues', { exec, ago, clearIssueWrites: () => {} });
  const cx = { spawn(fn) { return fn(cx); }, notify() {} };
  const v = { root: '/repo', context: 'ctx', on: null, tab: 'issues', issueState: 'open' };
  I.resetIssues(v);
  reply = { code: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login', };
  I.loadIssues(v, cx);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.match(v.issueError, /signed in/i);
  assert.equal(v.issues.length, 0);
  assert.equal(v.issueLoading, false);

  reply = {
    code: 0,
    stdout: JSON.stringify([{ number: 4, title: 'Now docs', state: 'OPEN', labels: [{ name: 'docs' }], assignees: [{ login: 'alice' }], comments: 0 }]),
    stderr: '',
  };
  v.issueLabel = 'bug';
  v.issueAssignee = 'alice';
  I.loadIssues(v, cx, true);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(v.issueLabel, null);
  assert.equal(v.issueAssignee, 'alice');
  assert.equal(v.issues[0].commentCount, 0);

  const failing = load('issues.js', 'resetIssues, loadIssues', {
    exec: async () => { throw new Error('spawn gh ENOENT'); }, ago, clearIssueWrites: () => {},
  });
  const missing = { root: '/repo', context: 'ctx', on: null, tab: 'issues', issueState: 'open' };
  failing.resetIssues(missing);
  failing.loadIssues(missing, cx);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.match(missing.issueError, /not installed|not on PATH/i);
});

test('Issue detail is read lazily with its repository and stale replies are ignored', async () => {
  const calls = [], replies = [], tasks = [];
  const exec = (cmd, args, opts) => {
    calls.push([cmd, args, opts]);
    return new Promise(resolve => replies.push(resolve));
  };
  const I = load('issues.js', 'resetIssues, selectIssue', {
    exec, ago, clearIssueWrites: () => {},
  });
  const cx = { spawn(fn) { tasks.push(fn(cx)); }, notify() {} };
  const v = { root: '/repo', context: 'ctx', on: null, tab: 'issues', issueState: 'open' };
  I.resetIssues(v);
  v.issues = [
    { number: 12, title: 'Bug', state: 'OPEN', url: 'https://github.com/acme/app/issues/12' },
    { number: 13, title: 'Other', state: 'OPEN', url: 'https://github.com/acme/app/issues/13' },
  ];
  I.selectIssue(v, 12, cx);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ['issue', 'view', '12', '--repo', 'github.com/acme/app', '--json', VIEW_FIELDS]);
  assert.deepEqual(calls[0][2], { cwd: '/repo', on: null, timeout: 60000 });
  assert.equal(v.issueSel, 12);
  assert.equal(v.issueDetailLoading, true);

  I.selectIssue(v, 13, cx);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1][1].slice(0, 3), ['issue', 'view', '13']);
  replies[0]({ code: 0, stdout: JSON.stringify({ number: 12, title: 'Stale', body: '', comments: [] }), stderr: '' });
  await tasks[0];
  assert.equal(v.issueDetail, null, 'detail for the previous selection must not paint');

  replies[1]({
    code: 0,
    stdout: JSON.stringify({
      number: 13, title: 'Other', state: 'OPEN', body: '- [x] one\n- [ ] two',
      author: { login: 'alice' }, labels: [{ name: 'bug' }], assignees: [{ login: 'bob' }],
      comments: [{ body: 'hello', author: { login: 'carol' }, createdAt: '2026-01-01T00:00:00Z' }],
      updatedAt: '2026-01-02T00:00:00Z', url: 'https://github.com/acme/app/issues/13',
    }),
    stderr: '',
  });
  await tasks[1];
  assert.equal(v.issueDetail.number, 13);
  assert.equal(v.issueDetail.comments.length, 1);
  assert.equal(v.issueDetailLoading, false);

  v.issues.push({ number: 14, title: 'No URL', state: 'OPEN', url: '' });
  I.selectIssue(v, 14, cx);
  assert.deepEqual(calls[2][1].slice(0, 4), ['issue', 'view', '14', '--json']);
  assert.equal(calls[2][1].includes('--repo'), false);
  replies[2]({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' });
  await tasks[2];
  assert.match(v.issueDetail.error, /signed in/i);

  // Clicking the open issue again closes its detail and clears folds.
  const before = calls.length;
  I.selectIssue(v, 14, cx);
  assert.equal(v.issueSel, null);
  assert.equal(v.issueDetail, null);
  assert.deepEqual(v.issueExpandedQuotes, {});
  assert.equal(calls.length, before);
});

test('Issues toolbar shows filters from loaded issues and cycles them', () => {
  const buttons = [];
  const element = new Proxy({}, {
    get: (_t, key) => key === 'w' ? () => element : (...args) => { buttons.push([key, ...args]); return element; },
  });
  const I = load('issues.js', 'issuesToolbar, cycleIssueFilter', {
    ago,
    div: () => ({ flex_1: () => ({}) }),
  });
  const v = {
    issues: [
      { number: 1, labels: [{ name: 'bug' }, { name: 'docs' }], assignees: [{ login: 'alice' }] },
    ],
    issueState: 'open', issueLabel: null, issueAssignee: null, issueLoading: false, root: '/repo',
    button(id, label, fn, t, opts) { return { id, label, fn, opts }; },
    field(id, state, t) { return { id, field: true, w: () => ({ id }) }; },
    issueSearch: {},
  };
  const toolbar = I.issuesToolbar(v, {});
  const ids = toolbar.map(x => x.id).filter(Boolean);
  assert.deepEqual(ids, ['gg-issue-state-open', 'gg-issue-state-closed', 'gg-issue-state-all', 'gg-issue-label', 'gg-issue-assignee', 'gg-issue-search', 'gg-issue-reload']);
  const label = toolbar.find(x => x.id === 'gg-issue-label');
  const cx = { notify() {} };
  label.fn(cx);
  assert.equal(v.issueLabel, 'bug');
  I.cycleIssueFilter(v, 'issueLabel', ['bug', 'docs'], cx);
  assert.equal(v.issueLabel, 'docs');
  I.cycleIssueFilter(v, 'issueLabel', ['bug', 'docs'], cx);
  assert.equal(v.issueLabel, null);
  assert.equal(toolbar.some(x => x.id === 'gg-issue-reload'), true);
});

test('Issues panel renders list rows and detail without DOM errors', () => {
  const element = new Proxy({}, {
    get: (_t, key) => key === 'when'
      ? (condition, build) => condition ? build(element) : element
      : (...args) => element,
  });
  const IW = load('issuewrites.js', 'BAR_H, hasIssueActions, issueSlug, issueActionBar, issueCommentComposer', {
    div: () => element, h_flex: () => element, v_flex: () => element, issueRepoFromUrl,
  });
  const I = load('issues.js', 'issuesPanel', {
    ago,
    div: () => element, v_flex: () => element, h_flex: () => element,
    v_virtual_list: (_id, len, _row, key, render) => { for (let i = 0; i < len; i++) render({ start: i, end: i + 1 }); return element; },
    Scrollbar: { vertical: () => element },
    TextView: { markdown: () => element },
    ...IW, clearIssueWrites: () => {},
  });
  const v = {
    root: '/repo', issueState: 'open', issueQuery: '', issueLabel: null, issueAssignee: null,
    issues: [{
      number: 5, title: 'Question', state: 'OPEN', author: { login: 'alice' },
      labels: [{ name: 'bug' }], assignees: [], updatedAt: '2026-01-01T00:00:00Z', commentCount: 2,
    }],
    issueSel: 5,
    issueDetail: {
      number: 5, title: 'Question', state: 'OPEN', body: '- [x] one\n\n> quoted\n\n- [ ] two',
      author: { login: 'alice' }, labels: [{ name: 'bug' }], assignees: [{ login: 'bob' }],
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
      url: 'https://github.com/acme/app/issues/5',
      comments: [{ body: 'Hi\n\n> reply\n\nBye', author: { login: 'carol' }, createdAt: '2026-01-01T01:00:00Z' }],
    },
    issueExpandedQuotes: {}, wide: true, blocked: () => false,
    small: () => element, emptyState: () => element,
  };
  const t = { accent: '#1', border: '#2', muted: '#3', dim: '#4', hover: '#5', selected: '#6', ansi1: '#7', ansi2: '#8', ansi4: '#9', ansi6: '#a', foreground: '#b' };
  assert.doesNotThrow(() => I.issuesPanel(v, t, 'Mono'));
  v.issueDetail = { error: 'boom' };
  assert.doesNotThrow(() => I.issuesPanel(v, t, 'Mono'));
  v.issueDetail = null;
  assert.doesNotThrow(() => I.issuesPanel(v, t, 'Mono'));
});

test('Render adds the Issues tab between Pull requests and Config and wires its toolbar and panel', () => {
  const calls = [];
  const element = new Proxy({}, {
    get: (_t, key) => key === 'when'
      ? (condition, build) => condition ? build(element) : element
      : (...args) => { calls.push([key, ...args]); return element; },
  });
  const tabs = [], toolbars = [], panels = [];
  const hook = name => (...args) => { (name.endsWith('Toolbar') ? toolbars : panels).push(name); return element; };
  const { renderPanel } = load('render.js', 'renderPanel', {
    div: () => element, svg: () => element, v_flex: () => element, h_flex: () => element,
    theme: () => ({ accent: '#1', border: '#2', background: '#3', foreground: '#4' }),
    settings: () => ({ font_family: 'Mono' }),
    Scrollbar: { vertical: () => element }, v_virtual_list: () => element,
    prChip: () => element, prPanel: hook('prPanel'), prToolbar: hook('prToolbar'),
    configPanel: hook('configPanel'), configToolbar: hook('configToolbar'),
    refsPanel: hook('refsPanel'), refsToolbar: hook('refsToolbar'),
    issuesPanel: hook('issuesPanel'), issuesToolbar: hook('issuesToolbar'),
    ROW: 1, ABORT: {}, alpha: c => c,
    button: () => element, emptyState: () => element, pill: () => element, small: () => element,
    tabButton: (v, id, label, name, t, icon) => { tabs.push([id, label, name, icon]); return element; },
    searchBox: () => element, hits: () => {}, fetchAll() {}, pull() {}, push() {},
    abortOp() {}, abortKey() {}, openMenu() {}, menuPanel: () => element,
    selectCommit() {}, detailPanel: () => element, commitRow: () => element,
  });
  const cx = { notify() {} };
  const v = { tab: 'issues', ctx: () => 'ctx', context: 'ctx', wide: true, roomy: true, busy: null, note: null, inprog: null, refsReads: {} };
  renderPanel(v, cx);
  assert.deepEqual(tabs, [
    ['gg-tab-graph', 'Graph', 'graph', 'graph'],
    ['gg-tab-refs', 'Refs', 'refs', 'branch'],
    ['gg-tab-prs', 'Pull requests', 'prs', 'pr'],
    ['gg-tab-issues', 'Issues', 'issues', 'issue'],
    ['gg-tab-config', 'Config', 'config', 'settings'],
  ]);
  assert.deepEqual(toolbars, ['issuesToolbar']);
  assert.deepEqual(panels, ['issuesPanel']);

  tabs.length = toolbars.length = panels.length = 0;
  v.tab = 'prs';
  renderPanel(v, cx);
  assert.deepEqual(toolbars, ['prToolbar']);
  assert.deepEqual(panels, ['prPanel']);
});

test('GitPanel initializes Issues state and loads it only on the Issues tab', () => {
  const noop = () => {};
  const calls = { initIssues: 0, resetIssues: 0, loadIssues: [], loadPrs: [], refreshes: [], resetPrs: 0, resetConfig: 0, resetRefs: 0 };
  let currentProps = { tab: 'issues', state: 'all' };
  let checkingNow = true;
  const InputState = { new: () => ({ on() {}, value() { return ''; }, set_value() {} }) };
  const deps = {
    View: class {}, InputState, VirtualListScrollHandle: { new: () => ({}) },
    spaces: () => [], panes: () => [], focused: () => null, exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    watchFolder: async () => [], props: () => currentProps, checking: () => checkingNow, window: () => null,
    loadPrs: (...a) => calls.loadPrs.push(a), loadCurrentPr: noop, resetPrs: () => calls.resetPrs++,
    initConfig: noop, loadConfig: noop, resetConfig: () => calls.resetConfig++,
    initRefs: noop, loadRefs: noop, resetRefs: () => calls.resetRefs++,
    initIssues: v => { calls.initIssues++; calls.initIssueState = v.issueState; },
    loadIssues: (...a) => calls.loadIssues.push(a),
    resetIssues: () => calls.resetIssues++,
    parseStatus: () => ({}), parseBranchStatus: () => ({}), inProgress: async () => null,
    READ: [], PAGE: 400, FORMAT: '', parseLog: () => [], layout: () => ({ rows: [], lanes: 1 }),
    button: noop, small: noop, field: noop, pill: noop, emptyState: noop,
    op: noop, confirmAction: noop, writeBlock: noop, refuse: noop,
    hits: noop, goHit: noop, nextHit: noop,
    clearSel: noop, selectCommit: noop, jumpTo: noop, detailPanel: noop,
    setDiff: noop, diffView: noop, renderPanel: noop,
  };
  const { GitPanel } = load('main.js', 'GitPanel', deps);
  const cx = { spawn() {}, notify() {}, timer: { every() {}, after() {} } };

  const panel = new GitPanel();
  panel.init({}, cx);
  assert.equal(panel.tab, 'issues', 'issues is a registered tab');
  assert.equal(panel.issueState, 'all');
  assert.equal(calls.initIssues, 1);
  assert.equal(calls.initIssueState, 'all');

  // refreshTab routes to loadIssues only while the Issues tab is showing.
  panel.refreshTab(cx, true, 'manual');
  assert.equal(calls.loadIssues.length, 1);
  assert.deepEqual(calls.loadIssues[0].slice(1), [cx, true]);
  panel.tab = 'prs';
  panel.refreshTab(cx, true, 'manual');
  assert.equal(calls.loadIssues.length, 1);
  assert.equal(calls.loadPrs.length, 1);
  panel.tab = 'config';
  panel.refreshTab(cx, true, 'manual');
  assert.equal(calls.loadIssues.length, 1);

  // setTab loads issues on entering the tab, not on leaving it.
  const other = new GitPanel();
  Object.assign(other, { tab: 'graph', menu: false, sel: null });
  other.refresh = (cx, force, source) => calls.refreshes.push([force, source]);
  other.setTab('issues', cx);
  assert.equal(other.tab, 'issues');
  assert.equal(calls.loadIssues.length, 2);
  assert.equal(calls.loadIssues[1][1], cx);
  assert.equal(calls.loadPrs.length, 1);
  other.setTab('config', cx);
  assert.equal(calls.loadIssues.length, 2);
  assert.equal(calls.refreshes.length, 2);

  // A context (repo) switch resets the Issues state along with the other tabs.
  checkingNow = false;
  calls.resetPrs = calls.resetConfig = calls.resetRefs = calls.resetIssues = 0;
  const switching = new GitPanel();
  Object.assign(switching, { tab: 'issues', loading: false, busy: null, root: 'old', context: 'oldctx' });
  switching.where = () => ({ cwd: 'C:/repo', on: null });
  switching.ctx = () => 'newctx';
  switching.refresh(cx);
  assert.equal(calls.resetIssues, 1);
  assert.equal(calls.resetPrs, 1);
  assert.equal(calls.resetConfig, 1);
  assert.equal(calls.resetRefs, 1);
});

test('Issue write helpers build repo-scoped keys and validate user input', () => {
  const IW = load('issuewrites.js',
    'issueSlug, closeIssueKey, reopenIssueKey, hasIssueActions, validateCommentBody, parseCsvNames, buildEditArgs',
    { issueRepoFromUrl });
  const open = { number: 12, state: 'OPEN', url: 'https://github.com/acme/app/issues/12' };
  const closed = { number: 12, state: 'CLOSED', url: 'https://github.com/acme/app/issues/12' };
  assert.equal(IW.issueSlug(open), 'github.com/acme/app');
  assert.equal(IW.issueSlug({ number: 1, state: 'OPEN', url: 'https://github.com/acme/app/pull/1' }), '');
  assert.equal(IW.closeIssueKey(open), 'issue-close:github.com/acme/app#12:OPEN');
  assert.equal(IW.reopenIssueKey(closed), 'issue-reopen:github.com/acme/app#12:CLOSED');
  assert.equal(IW.hasIssueActions(open), true);
  assert.equal(IW.hasIssueActions(closed), true);
  assert.equal(IW.hasIssueActions({ ...open, url: '' }), false);
  assert.equal(IW.hasIssueActions({ error: 'boom' }), false);
  assert.equal(IW.hasIssueActions(null), false);

  assert.equal(IW.validateCommentBody('  hello  '), 'hello');
  assert.equal(IW.validateCommentBody('   \n\t'), null);
  assert.equal(IW.validateCommentBody(null), null);

  assert.deepEqual(IW.parseCsvNames(' bug, docs , bug ,, '), ['bug', 'docs']);
  assert.deepEqual(IW.parseCsvNames('-x, bug, --repo=evil, -'), ['bug']);
  assert.deepEqual(IW.parseCsvNames(''), []);
  assert.deepEqual(IW.parseCsvNames(null), []);

  assert.deepEqual(IW.buildEditArgs({
    number: 12,
    slug: 'github.com/acme/app',
    addLabels: ['bug'],
    removeLabels: ['docs'],
    addAssignees: ['@me', 'bob'],
    removeAssignees: ['alice'],
  }), [
    'issue', 'edit', '12', '--repo', 'github.com/acme/app',
    '--add-label', 'bug', '--remove-label', 'docs',
    '--add-assignee', '@me', '--add-assignee', 'bob', '--remove-assignee', 'alice',
  ]);
  assert.deepEqual(IW.buildEditArgs({ number: 1, slug: 'github.com/acme/app', addLabels: ['-x', 'ok'] }),
    ['issue', 'edit', '1', '--repo', 'github.com/acme/app', '--add-label', 'ok']);
});

test('Issue close/reopen arms, re-reads state and refreshes after a write', async () => {
  const commands = [], pending = [], detailRefreshes = [], listRefreshes = [];
  let rereadState = 'OPEN';
  const exec = async (cmd, args) => {
    commands.push([cmd, args]);
    if (args[1] === 'view') {
      return { code: 0, stdout: JSON.stringify({ state: rereadState, labels: [], assignees: [] }), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const ops = load('ops.js', 'op, confirmAction, refuse', { exec, READ: [], ABORT: {} });
  const IW = load('issuewrites.js',
    'toggleIssueState, closeIssueKey, reopenIssueKey, clearIssueWrites',
    {
      ...ops, issueRepoFromUrl,
      loadIssueDetail: (_v, n, _cx, force) => detailRefreshes.push([n, force]),
      loadIssues: (_v, _cx, force) => listRefreshes.push(force),
    });
  const cx = { notify() {}, timer: { after() {} }, spawn(fn) { pending.push(fn(cx)); } };
  const d = { number: 7, state: 'OPEN', url: 'https://github.com/acme/app/issues/7' };
  let cleared = 0;
  const v = {
    root: '/repo', context: 'ctx', blocked: () => false, refresh() {}, issueSel: 7, issueDetail: d,
    armSeq: 0, issueAt: 123,
    issueCommentInput: { set_value() { cleared++; } },
    issueLabelInput: { set_value() { cleared++; } },
    issueAssigneeInput: { set_value() { cleared++; } },
  };

  IW.toggleIssueState(v, d, 'CLOSED', cx);
  assert.equal(commands.length, 0, 'first click only arms');
  assert.equal(v.armed, IW.closeIssueKey(d));
  rereadState = 'CLOSED';
  IW.toggleIssueState(v, d, 'CLOSED', cx);
  await Promise.all(pending);
  assert.deepEqual(commands[0], ['gh', ['issue', 'view', '7', '--repo', 'github.com/acme/app', '--json', 'state,labels,assignees']]);
  assert.equal(commands.length, 1, 'a changed state refuses before the write');
  assert.equal(v.note.ok, false);
  assert.match(v.note.text, /no longer open/);
  assert.equal(detailRefreshes.length, 0);
  assert.equal(listRefreshes.length, 0);

  commands.length = pending.length = 0;
  rereadState = 'OPEN';
  IW.toggleIssueState(v, d, 'CLOSED', cx);
  IW.toggleIssueState(v, d, 'CLOSED', cx);
  await Promise.all(pending);
  assert.deepEqual(commands[1][1], ['issue', 'close', '7', '--repo', 'github.com/acme/app']);
  assert.equal(v.note.ok, true);
  assert.equal(v.issueAt, 0);
  assert.deepEqual(detailRefreshes, [[7, true]]);
  assert.deepEqual(listRefreshes, [true]);

  commands.length = pending.length = 0;
  const closed = { ...d, state: 'CLOSED' };
  v.issueDetail = closed;
  rereadState = 'CLOSED';
  IW.toggleIssueState(v, closed, 'OPEN', cx);
  assert.equal(v.armed, IW.reopenIssueKey(closed));
  IW.toggleIssueState(v, closed, 'OPEN', cx);
  await Promise.all(pending);
  assert.deepEqual(commands[1][1], ['issue', 'reopen', '7', '--repo', 'github.com/acme/app']);
  assert.equal(v.note.ok, true);

  // Switching issues drops an armed issue action and clears the drafts.
  v.armed = IW.closeIssueKey(d);
  IW.clearIssueWrites(v);
  assert.equal(v.armed, null);
  assert.equal(cleared, 3);
});

test('postIssueComment refuses bad input, uses --repo and clears the input after success', async () => {
  const commands = [], pending = [], detailRefreshes = [], listRefreshes = [];
  const exec = async (cmd, args) => {
    commands.push([cmd, args]);
    return { code: 0, stdout: '', stderr: '' };
  };
  const ops = load('ops.js', 'op, confirmAction, refuse', { exec, READ: [], ABORT: {} });
  const IW = load('issuewrites.js', 'postIssueComment', {
    ...ops, issueRepoFromUrl,
    loadIssueDetail: (_v, n, _cx, force) => detailRefreshes.push([n, force]),
    loadIssues: (_v, _cx, force) => listRefreshes.push(force),
  });
  const cx = { notify() {}, timer: { after() {} }, spawn(fn) { pending.push(fn(cx)); } };
  let value = 'hello', clears = 0;
  const d = { number: 9, state: 'OPEN', url: 'https://github.com/acme/app/issues/9' };
  const v = {
    root: '/repo', context: 'ctx', blocked: () => false, refresh() {}, issueSel: 9, issueDetail: d,
    issueCommentInput: { value: () => value, set_value(x) { if (x === '') clears++; } },
  };

  IW.postIssueComment(v, d, '   ', cx);
  assert.equal(commands.length, 0);
  assert.equal(v.note.ok, false);
  IW.postIssueComment(v, { ...d, url: '' }, 'hello', cx);
  assert.equal(commands.length, 0);
  assert.match(v.note.text, /repository/);

  IW.postIssueComment(v, d, '  hello  ', cx);
  await Promise.all(pending);
  assert.deepEqual(commands[0], ['gh', ['issue', 'comment', '9', '--repo', 'github.com/acme/app', '--body', 'hello']]);
  assert.equal(clears, 1);
  assert.equal(v.note.ok, true);
  assert.deepEqual(detailRefreshes, [[9, true]]);
  assert.deepEqual(listRefreshes, [true]);
});

test('editIssueLabels and editIssueAssignees pass --repo and handle gh failures', async () => {
  const commands = [], pending = [], detailRefreshes = [];
  let reply = { code: 0, stdout: '', stderr: '' };
  const exec = async (cmd, args) => {
    commands.push([cmd, args]);
    return reply;
  };
  const ops = load('ops.js', 'op, confirmAction, refuse', { exec, READ: [], ABORT: {} });
  const IW = load('issuewrites.js', 'editIssueLabels, editIssueAssignees', {
    ...ops, issueRepoFromUrl,
    loadIssueDetail: (_v, n) => detailRefreshes.push(n),
    loadIssues: () => {},
  });
  const cx = { notify() {}, timer: { after() {} }, spawn(fn) { pending.push(fn(cx)); } };
  let labelClears = 0, assigneeClears = 0;
  const d = { number: 9, state: 'OPEN', url: 'https://github.com/acme/app/issues/9' };
  const v = {
    root: '/repo', context: 'ctx', blocked: () => false, refresh() {}, issueSel: 9, issueDetail: d,
    issueLabelInput: { set_value(x) { if (x === '') labelClears++; } },
    issueAssigneeInput: { set_value(x) { if (x === '') assigneeClears++; } },
  };

  IW.editIssueLabels(v, d, { add: 'bug, docs, bug, -evil', remove: [] }, cx);
  await Promise.all(pending);
  assert.deepEqual(commands[0][1], [
    'issue', 'edit', '9', '--repo', 'github.com/acme/app', '--add-label', 'bug', '--add-label', 'docs',
  ]);
  assert.equal(labelClears, 1);
  assert.equal(v.note.ok, true);

  commands.length = pending.length = 0;
  IW.editIssueAssignees(v, d, { add: 'me, bob', remove: ['alice'] }, cx);
  await Promise.all(pending);
  assert.deepEqual(commands[0][1], [
    'issue', 'edit', '9', '--repo', 'github.com/acme/app',
    '--add-assignee', '@me', '--add-assignee', 'bob', '--remove-assignee', 'alice',
  ]);
  assert.equal(assigneeClears, 1);
  assert.equal(v.note.ok, true);

  const refreshesBefore = detailRefreshes.length;
  reply = { code: 1, stdout: '', stderr: 'HTTP 403 Forbidden' };
  commands.length = pending.length = 0;
  IW.editIssueLabels(v, d, { add: ['x'], remove: [] }, cx);
  await Promise.all(pending);
  assert.equal(v.note.ok, false);
  assert.match(v.note.text, /403/);
  assert.equal(detailRefreshes.length, refreshesBefore, 'a failed write does not refresh');
});

test('Issue action bar and composer render cleanly under the DOM mock', () => {
  const element = new Proxy({}, {
    get: (_t, key) => key === 'when'
      ? (condition, build) => condition ? build(element) : element
      : (..._args) => element,
  });
  const states = [];
  const InputState = { new(opts) { const s = { opts, text: '', value() { return this.text; }, set_value(x) { this.text = x; } }; states.push(s); return s; } };
  const { issueActionBar, issueCommentComposer, initIssueWrites, clearIssueWrites } = load('issuewrites.js',
    'issueActionBar, issueCommentComposer, initIssueWrites, clearIssueWrites', {
      div: () => element, h_flex: () => element, v_flex: () => element, InputState,
      issueRepoFromUrl, op() {}, confirmAction: () => false, refuse() {}, loadIssueDetail() {}, loadIssues() {},
    });
  const smalls = [], fields = [];
  const v = {
    blocked: () => false, busy: null, armed: null,
    small(id, label, fn, _t, tone, opts) { smalls.push({ id, label, fn, tone, opts }); return element; },
    field(id, state, _t) { fields.push([id, state]); return element; },
  };
  initIssueWrites(v);
  assert.equal(states.length, 3);
  assert.equal(fields.length, 0);
  const t = { accent: '#1', border: '#2', muted: '#3', dim: '#4', hover: '#5', selected: '#6', ansi1: '#7', ansi2: '#8', ansi4: '#9', ansi6: '#a', foreground: '#b' };
  const d = {
    number: 5, state: 'OPEN', url: 'https://github.com/acme/app/issues/5',
    labels: [{ name: 'bug' }], assignees: [{ login: 'bob' }],
  };
  assert.doesNotThrow(() => issueActionBar(v, d, t));
  const toggle = smalls.find(x => x.id === 'gg-issue-toggle');
  assert.equal(toggle.label, 'Close issue');
  assert.equal(toggle.opts.icon, 'pr-closed');
  smalls.length = 0;
  issueActionBar(v, { ...d, state: 'CLOSED' }, t);
  assert.equal(smalls.find(x => x.id === 'gg-issue-toggle').label, 'Reopen issue');

  smalls.length = fields.length = 0;
  assert.doesNotThrow(() => issueCommentComposer(v, d, t));
  assert.deepEqual(fields.map(([id]) => id), ['gg-issue-comment-input', 'gg-issue-label-input', 'gg-issue-assignee-input']);
  const ids = smalls.map(x => x.id);
  for (const id of ['gg-issue-comment-send', 'gg-issue-label-add', 'gg-issue-label-del-0', 'gg-issue-assignee-add', 'gg-issue-assignee-me', 'gg-issue-assignee-del-0'])
    assert.equal(ids.includes(id), true, id);

  v.armed = 'issue-close:github.com/acme/app#5:OPEN';
  v.issueCommentInput.set_value('draft');
  clearIssueWrites(v);
  assert.equal(v.armed, null);
  assert.equal(v.issueCommentInput.value(), '');
});