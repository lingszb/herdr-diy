const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const folder = path.resolve(__dirname, '../mods/git-panel');
function load(file, names, dependencies = {}) {
  const source = fs.readFileSync(path.join(folder, file), 'utf8')
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
  return new Function(...Object.keys(dependencies), source + `\nreturn { ${names} };`)(...Object.values(dependencies));
}
const { splitDiff, ciState } = load('prs.js', 'splitDiff, ciState');
const { parseBranches } = load('refs.js', 'parseBranches');
const { parseLog, layout } = load('log.js', 'parseLog, layout', { MAX_LANES: 10 });
const quoted = value => '"' + [...Buffer.from(value)].map(byte => byte >= 128 ? '\\' + byte.toString(8) : String.fromCharCode(byte)).join('') + '"';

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
