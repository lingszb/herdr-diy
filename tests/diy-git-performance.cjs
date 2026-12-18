// Benchmarks actual mod read paths against the same temporary Git repository.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const baseline = process.argv[2] || '4584e98';
const verification = path.join(root, '.tmp/verification');
fs.mkdirSync(verification, { recursive: true });
const fixture = fs.mkdtempSync(path.join(verification, 'diy-git-performance-'));
const trackedFiles = 1201, untrackedFiles = 200;
const safe = cwd => ['-c', `safe.directory=${cwd.replaceAll('\\', '/')}`];
const readOnly = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false'];

function load(version, file, names, dependencies = {}) {
  const source = version === 'current'
    ? fs.readFileSync(path.join(root, file), 'utf8')
    : execFileSync('git', [...safe(root), 'show', `${baseline}:${file}`], { cwd: root, encoding: 'utf8' });
  const body = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export (?:default )?/gm, '');
  return new Function(...Object.keys(dependencies), `${body}\nreturn { ${names} };`)(...Object.values(dependencies));
}

function suite(version) {
  let calls = 0;
  const exec = (_command, args) => new Promise((resolve, reject) => {
    calls++;
    const child = spawn('git', [...safe(fixture), ...args], { cwd: fixture, windowsHide: true });
    const stdout = [], stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
  });
  const git = args => exec('git', [...readOnly, ...args]);
  const { readCheckout } = load(version, 'mods/better-sidebar/git/checkouts.js', 'readCheckout', { exec });
  const model = load(version, 'mods/better-changes/git/model.js', 'changedFiles, commitFiles, githubRepo');
  const reads = load(version, 'mods/better-changes/git/reads.js', 'readStatus, readCommitted, readBranchAndRepo', model);
  const { gitMethods } = load(version, 'mods/better-changes/git/repository.js', 'gitMethods', reads);
  const status = load(version, 'mods/git-panel/status.js',
    version === 'current' ? 'parseStatus, parseBranchStatus, inProgress' : 'parseStatus, inProgress',
    { readTextFile: p => fs.promises.readFile(p, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }) });
  const log = load(version, 'mods/git-panel/log.js', 'FORMAT, parseLog, layout', { MAX_LANES: 10 });
  const { GitPanel } = load(version, 'mods/git-panel/main.js', 'GitPanel', {
    View: class {}, checking: () => false, window: () => null, exec, READ: readOnly, ...status, ...log, loadCurrentPr() {},
  });
  const measure = async action => {
    calls = 0;
    const start = performance.now();
    await action();
    return { ms: performance.now() - start, gitCalls: calls };
  };
  return {
    sidebar: () => measure(async () => {
      const info = await readCheckout(fixture, null);
      assert.deepEqual([info.branch, info.ahead, info.behind], ['main', 1, 0]);
    }),
    changes: () => measure(async () => {
      const view = { settings: { limits: { files: 500 } }, isCurrent: () => true };
      const work = await reads.readStatus(git);
      await gitMethods.readSidebarState.call(view, git, fixture, {});
      assert.equal(view.committed.unpushed.size, 1);
      assert.equal(work.files.length, untrackedFiles + 1);
    }),
    graph: () => measure(async () => {
      const pending = [];
      const panel = Object.assign(new GitPanel(), {
        root: fixture, context: fixture, limit: 30, tab: 'graph',
        where: () => ({ cwd: fixture, on: null }), ctx: () => fixture, watch() {},
      });
      const cx = { notify() {}, timer: { after() {} }, spawn(fn) { pending.push(fn(cx)); } };
      panel.refresh(cx);
      await Promise.all(pending);
      assert.equal(panel.error, null);
      assert.equal(panel.rows.length, 2);
      assert.deepEqual(panel.sync, { ahead: 1, behind: 0 });
    }),
  };
}

(async () => {
  try {
    const git = (...args) => execFileSync('git', [...safe(fixture), '-c', 'user.name=Test', '-c',
      'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: fixture, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(fixture, 'tracked.txt'), 'base\n');
    fs.mkdirSync(path.join(fixture, 'tracked'));
    for (let i = 1; i < trackedFiles; i++) fs.writeFileSync(path.join(fixture, 'tracked', `file-${i}.txt`), 'fixture\n');
    git('add', 'tracked.txt', 'tracked');
    git('commit', '-qm', 'base');
    git('branch', 'base');
    git('branch', '--set-upstream-to=base');
    fs.writeFileSync(path.join(fixture, 'tracked.txt'), 'head\n');
    git('commit', '-qam', 'head');
    fs.appendFileSync(path.join(fixture, 'tracked.txt'), 'work\n');
    for (let i = 0; i < untrackedFiles; i++) fs.writeFileSync(path.join(fixture, `file-${i}.txt`), '');
    const variants = { baseline: suite('baseline'), current: suite('current') };
    const samples = {};
    for (const area of ['sidebar', 'changes', 'graph']) {
      const values = samples[area] = { baseline: [], current: [] };
      for (let i = 0; i < 5; i++) {
        const order = i % 2 ? ['current', 'baseline'] : ['baseline', 'current'];
        for (const variant of order) values[variant].push(await variants[variant][area]());
      }
    }
    const median = (runs, key) => Number(runs.map(run => run[key]).sort((a, b) => a - b)[2].toFixed(2));
    const summary = Object.fromEntries(Object.entries(samples).map(([area, results]) =>
      [area, Object.fromEntries(Object.entries(results).map(([variant, runs]) =>
        [variant, { ms: median(runs, 'ms'), gitCalls: median(runs, 'gitCalls') }]))]));
    console.log(JSON.stringify({ baseline, trackedFiles, untrackedFiles, summary, samples }, null, 2));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
