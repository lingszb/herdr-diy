// Run on Windows with Node.js. Compares the branch with its original Files implementation.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const mod = 'mods/files-icons-markdown';
const baseline = process.argv[2] || '4b0edeb';
const original = execFileSync('git', [
  '-c', `safe.directory=${root.replaceAll('\\', '/')}`, 'show', `${baseline}:${mod}/main.js`,
], { cwd: root, encoding: 'utf8' });
const current = fs.readFileSync(path.join(root, mod, 'main.js'), 'utf8');
const icons = fs.readFileSync(path.join(root, mod, 'icons.js'), 'utf8').replace('export default', 'globalThis.ICONS =');
const fixtureParent = path.join(root, '.tmp/verification');
fs.mkdirSync(fixtureParent, { recursive: true });
const fixture = fs.mkdtempSync(path.join(fixtureParent, 'files-performance-'));
const folders = Array.from({ length: 10 }, (_, i) => `folder-${i}`);

function exec(command, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: fixtureParent },
    });
    const stdout = [], stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({
      code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
    }));
  });
}

function load(source) {
  let rowsBuilt = 0;
  const element = new Proxy({}, {
    get: (_, key) => key === 'when' ? (condition, fn) => condition ? fn(element) : element : () => element,
  });
  const context = vm.createContext({
    View: class {}, hostPlatform: () => 'windows', window: () => ({ platform: 'windows' }),
    spaces: () => [{ active: true, folder: fixture }], panes: () => [], focused: () => ({}),
    VirtualListScrollHandle: { new: () => ({}) }, Scrollbar: { vertical: () => element },
    h_flex: () => { rowsBuilt++; return element; },
    div: () => element, v_flex: () => element, svg: () => element, image: () => element,
    v_virtual_list: (_id, count, _height, _key, render) => {
      render({ start: 0, end: Math.min(count, 24) });
      return element;
    },
    watchFolder: () => new Promise(() => {}),
    exec,
  });
  vm.runInContext(icons, context);
  vm.runInContext(source.replace(/^import .*;\r?\n/gm, '')
    .replace('export default class Files', 'class Files') + '\nglobalThis.Files = Files;', context);
  return { Files: context.Files, getRowsBuilt: () => rowsBuilt };
}

async function measure(source) {
  const { Files, getRowsBuilt } = load(source);
  const panel = new Files(), pending = [];
  panel.saved = new Map([[JSON.stringify({ cwd: fixture, on: null }), { folders }]]);
  let first;
  const start = performance.now();
  const cx = {
    spawn(fn) { pending.push(fn(cx)); },
    notify() { if (panel.entries.get('')?.length) first ??= performance.now() - start; },
  };
  panel.refresh(cx);
  await pending[0];
  assert.equal(panel.error, null);
  assert.equal(panel.entries.size, folders.length + 1);
  assert.ok(first > 0);
  const complete = performance.now() - start;
  const sample = () => panel.tree ? panel.tree({}, true) : panel.rows('', 0, [], {}, true);
  sample();
  const beforeRows = getRowsBuilt(), renderStart = performance.now();
  for (let i = 0; i < 50; i++) sample();
  return {
    firstMs: first, completeMs: complete,
    renderMs: (performance.now() - renderStart) / 50,
    rowsPerRender: (getRowsBuilt() - beforeRows) / 50,
  };
}

(async () => {
  try {
    for (const name of ['', ...folders]) {
      const dir = path.join(fixture, name);
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 449; i++) fs.writeFileSync(path.join(dir, `file-${i}.md`), '# Fixture\n');
    }
    const samples = { baseline: [], optimized: [] };
    for (let i = 0; i < 5; i++) {
      const order = i % 2 ? ['optimized', 'baseline'] : ['baseline', 'optimized'];
      for (const label of order) samples[label].push(await measure(label === 'baseline' ? original : current));
      console.error(`Completed ${i + 1}/5 baseline/optimized pairs`);
    }
    const median = (values, key) => Number(values.map(sample => sample[key]).sort((a, b) => a - b)[2].toFixed(2));
    const summary = Object.fromEntries(Object.entries(samples).map(([label, values]) =>
      [label, Object.fromEntries(Object.keys(values[0]).map(key => [key, median(values, key)]))]));
    console.log(JSON.stringify({ baseline, fixtureFiles: 449 * 11, virtualViewportRows: 24, summary, samples }, null, 2));
    assert.ok(summary.optimized.firstMs < summary.baseline.firstMs);
    assert.equal(summary.optimized.rowsPerRender, 24);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
