// Uses the current repository read-only. Never logs git configuration values.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const baseline = process.argv[2] || '8a4199c';
const readOnly = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false'];
const safe = ['-c', `safe.directory=${root.replaceAll('\\', '/')}`];

function load(before, file, exports, dependencies = {}) {
  const rel = `mods/git-panel/${file}`;
  const source = before
    ? execFileSync('git', [...safe, 'show', `${baseline}:${rel}`], { cwd: root, encoding: 'utf8' })
    : fs.readFileSync(path.join(root, rel), 'utf8');
  return new Function(...Object.keys(dependencies),
    source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export (?:default )?/gm, '') +
    `\nreturn { ${exports} };`)(...Object.values(dependencies));
}

function harness(before, tab, knownRoot) {
  let calls = 0;
  const exec = (command, args) => new Promise((resolve, reject) => {
    assert.equal(command, 'git');
    calls++;
    const child = spawn(command, [...safe, ...args], { cwd: root, windowsHide: true });
    const stdout = [], stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
  });
  const status = load(before, 'status.js', 'parseStatus, parseBranchStatus, inProgress', {
    readTextFile: p => fs.promises.readFile(p, 'utf8').catch(() => null),
  });
  const refs = load(before, 'refs.js', 'loadRefs, resetRefs, setRefsSection', { exec, READ: readOnly, ...status });
  const config = load(before, 'config.js', 'loadConfig, resetConfig', { exec });
  const log = load(before, 'log.js', 'FORMAT, parseLog, layout', { MAX_LANES: 10 });
  const { GitPanel } = load(before, 'main.js', 'GitPanel', {
    View: class {}, checking: () => false, window: () => null, exec, READ: readOnly, PAGE: 400, ...status, ...refs, ...config, ...log,
    loadCurrentPr() {}, loadPrs() {}, resetPrs() {}, clearSel() {},
  });
  const panel = Object.assign(new GitPanel(), {
    root: knownRoot ? root : null, context: 'fixture', limit: 400, tab,
    refsSection: 'branches', cfgScope: 'all', cfgFind: '', rows: [],
    where: () => ({ cwd: root, on: null }), ctx: () => 'fixture', watch() {},
  });
  refs.resetRefs(panel);
  config.resetConfig(panel);
  const pending = [];
  const cx = { notify() {}, spawn(fn) { pending.push(fn(cx)); } };
  const run = async action => {
    const previous = calls, start = performance.now();
    action(cx);
    while (pending.length) await Promise.all(pending.splice(0));
    assert.equal(panel.error ?? null, null);
    return { ms: performance.now() - start, gitCalls: calls - previous };
  };
  return { panel, run, refs };
}

async function measured(before, operation) {
  if (operation === 'configCold') {
    const { panel, run } = harness(before, 'config', false);
    const result = await run(cx => panel.refresh(cx));
    assert.ok(panel.cfg.length);
    return result;
  }
  const { panel, run, refs } = harness(before, 'graph', true);
  const result = await run(cx => panel.setTab('refs', cx));
  assert.ok(panel.refs.branches.length);
  if (operation === 'refsTags') return run(cx => refs.setRefsSection(panel, 'tags', cx));
  return result;
}

(async () => {
  const summary = {};
  for (const operation of ['configCold', 'refsBranches', 'refsTags']) {
    const results = { baseline: [], optimized: [] };
    for (let i = 0; i < 5; i++) {
      for (const before of (i % 2 ? [false, true] : [true, false])) {
        results[before ? 'baseline' : 'optimized'].push(await measured(before, operation));
      }
    }
    const median = (rows, key) => Number(rows.map(row => row[key]).sort((a, b) => a - b)[2].toFixed(2));
    summary[operation] = Object.fromEntries(Object.entries(results).map(([key, rows]) =>
      [key, { ms: median(rows, 'ms'), gitCalls: median(rows, 'gitCalls') }]));
  }
  const variants = [true, false].map(before => ({ ...harness(before, 'config', true), calls: 0 }));
  await Promise.all(variants.map(v => v.run(cx => v.panel.refresh(cx))));
  const start = performance.now();
  for (let tick = 1; tick <= 12; tick++) {
    await delay(Math.max(0, start + tick * 5000 - performance.now()));
    await Promise.all(variants.map(async v => {
      const result = await v.run(cx => v.panel.refresh(cx, false, 'poll'));
      v.calls += result.gitCalls;
    }));
  }
  summary.configIdle = { seconds: Number(((performance.now() - start) / 1000).toFixed(2)),
    baseline: variants[0].calls, optimized: variants[1].calls };
  console.log(JSON.stringify({ baseline, summary }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
