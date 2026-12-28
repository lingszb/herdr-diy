const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const mod = path.join(root, 'mods/files-icons-markdown');
let reads = [];
const tasks = [];
const cwd = path.join(root, '.tmp/verification/中文 (Files) O’Neil');
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(cwd, '中文说明.md'), '# 中文');
const context = vm.createContext({
  View: class {}, checking: () => false,
  spaces: () => [{ active: true, id: 'test', folder: cwd }],
  panes: () => [], focused: () => ({}), window: () => ({ platform: 'windows' }),
  settings: () => ({ dark: true, font_family: 'Consolas' }), theme: () => ({}),
  readTextFile: () => new Promise(resolve => reads.push(resolve)),
  appHome: () => 'C:/herdr-app',
  run: () => {},
  shared: () => null,
  setShared: () => {},
  EditorState: { new: options => ({ ...options, release() { this.released = true; } }) },
  exec: async (command, args) => {
    try { return { code: 0, stdout: execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe' }) }; }
    catch (error) {
      if (typeof error.status !== 'number') throw error;
      return { code: error.status, stdout: error.stdout, stderr: error.stderr };
    }
  },
});
let source = fs.readFileSync(path.join(mod, 'main.js'), 'utf8').replace(/^import .*;\r?\n/gm, '');
const icons = fs.readFileSync(path.join(mod, 'icons.js'), 'utf8').replace('export default', 'globalThis.ICONS =');
vm.runInContext(icons, context);
const scan = fs.readFileSync(path.join(mod, 'repo-status.js'), 'utf8').replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
vm.runInContext(scan, context);
vm.runInContext(source.replace('export default class Files', 'class Files') + '\nglobalThis.api = { Files, icon, prose, directory, watchPath, absolutePath, markdownTarget, isRichPreview, stripVerbatim, previewKey, WINDOWS_DIRECTORY };', context);
const { Files, icon, prose, directory, watchPath, absolutePath, markdownTarget, isRichPreview, stripVerbatim, previewKey, WINDOWS_DIRECTORY } = context.api;
const cx = { spawn(fn) { tasks.push(fn(cx)); }, notify() {} };
async function flush() { await Promise.all(tasks.splice(0)); }
function view() {
  const value = new Files();
  value.root = cwd;
  value.lastPaneByTab = new Map();
  value.lastCwdByTab = new Map();
  value.lastCwdBySpace = new Map();
  value.context = { key: value.key(), cwd, on: null };
  return value;
}
(async () => {
  assert.equal(prose('---\r\ntitle: test\r\n---\r\n# Heading'), '# Heading');
  assert.equal(watchPath('\\\\?\\D:\\中文\\README.md', null), 'd:/中文/readme.md');
  assert.equal(watchPath('\\\\?\\UNC\\server\\Share\\说明.md', null), '//server/share/说明.md');
  assert.equal(watchPath('/repo/README.md', 'linux'), '/repo/README.md');
  assert.equal(absolutePath('C:\\', '中文 File.md', true), 'C:\\中文 File.md');
  assert.equal(absolutePath('\\\\server\\share\\', 'docs/File.md', true), '\\\\server\\share\\docs\\File.md');
  assert.equal(absolutePath('/repo/', 'Docs/ReadMe.md', false), '/repo/Docs/ReadMe.md');
  assert.equal(markdownTarget('docs/intro.md', '../%E4%B8%AD%E6%96%87.md#heading'), '中文.md');
  for (const path of ['../../outside.md', '%2Fetc/passwd', 'file:///outside.md', '#heading', '%ZZ']) {
    assert.equal(markdownTarget('docs/intro.md', path), null, path);
  }
  const folders = view();
  const { focused, panes, spaces } = context;
  context.panes = () => [
    { pane: 'shell', tab: 'tab', terminal: 't1', cwd: 'D:/project/sub' },
    { pane: 'mod', tab: 'tab' },
  ];
  context.focused = () => ({ pane: 'shell', tab: 'tab' });
  const terminalKey = folders.key();
  context.focused = () => ({ pane: 'mod', tab: 'tab' });
  assert.equal(folders.key(), terminalKey);
  context.spaces = () => [{ active: true, id: 'other', folder: 'D:/other' }];
  context.focused = () => ({ pane: 'mod', tab: 'otherTab' });
  assert.equal(folders.location().cwd, 'D:/other');
  Object.assign(context, { focused, panes, spaces });
  // Folder switches must allocate GPUI scroll handles outside render.
  const switching = view();
  switching.context.key = 'previous';
  const callbacks = [];
  const renderCx = { timer: { after(_ms, fn) { callbacks.push(fn); return {}; } } };
  context.props = () => null;
  context.div = () => ({ size_full() {} });
  let refreshes = 0;
  switching.refresh = () => { refreshes++; };
  switching.render(renderCx);
  switching.render(renderCx);
  assert.equal(refreshes, 0);
  assert.equal(callbacks.length, 1);
  callbacks[0](cx);
  assert.equal(refreshes, 1);
  const keyboard = view();
  const visible = [
    { path: 'docs', entry: { dir: true }, depth: 0, open: true },
    { path: 'docs/intro.md', entry: { dir: false }, depth: 1, open: false },
  ];
  let scrollIndex;
  keyboard.scroll = { scroll_to_item: index => { scrollIndex = index; } };
  const keyboardContext = { ...cx, stop_propagation() {} };
  keyboard.treeKey({ key: 'down' }, visible, keyboardContext);
  assert.equal(keyboard.selected, 'docs');
  keyboard.treeKey({ key: 'right' }, visible, keyboardContext);
  assert.equal(keyboard.selected, 'docs/intro.md');
  assert.equal(scrollIndex, 1);
  keyboard.treeKey({ key: 'left' }, visible, keyboardContext);
  assert.equal(keyboard.selected, 'docs');
  for (const dark of [true, false]) {
    for (const [name, dir] of [['app.ts', false], ['package.json', false], ['README.md', false], ['src', true], ['.github/workflows', true], ['unknown', false]]) {
      for (const open of [false, true]) {
        const asset = icon(name, dir, open, dark);
        assert(asset.startsWith('mods/files-icons-markdown/'));
        assert(fs.existsSync(path.join(root, asset)), asset);
      }
    }
  }
  const entries = await directory(cwd, null);
  assert(entries.some(e => e.name === '中文说明.md' && !e.dir), 'Unicode, spaces and apostrophes must survive Windows listing');
  if (process.platform === 'win32') assert.deepEqual(await directory(path.toNamespacedPath(cwd), null), entries);
  const capped = fs.mkdtempSync(path.join(cwd, 'cap-'));
  try {
    for (let i = 0; i < 510; i++) fs.writeFileSync(path.join(capped, `a${i}.txt`), '');
    fs.mkdirSync(path.join(capped, 'z-folder'));
    const rows = await directory(capped, null);
    assert.equal(rows.length, 501);
    assert.equal(rows[0].name, 'z-folder', 'folders must take priority before the enumeration cap');
    assert.equal(rows[0].dir, true);
  } finally {
    fs.rmSync(capped, { recursive: true, force: true });
  }
  const directoryHelper = WINDOWS_DIRECTORY.slice(0, WINDOWS_DIRECTORY.indexOf('\ntry:'));
  execFileSync('python', ['-I', '-S', '-X', 'utf8', '-c', directoryHelper + `
from types import SimpleNamespace
def junction(path):
    return SimpleNamespace(path=path, is_dir=lambda: True,
        stat=lambda **kw: SimpleNamespace(st_reparse_tag=stat.IO_REPARSE_TAG_MOUNT_POINT))
assert is_directory(junction(sys.argv[1]))
assert not is_directory(junction(os.path.join(sys.argv[1], "no-such-directory")))
`, cwd]);
  const runShell = context.exec;
  const shellCalls = [];
  context.exec = async (command, args) => {
    shellCalls.push(command);
    if (command === 'python' || command === 'pwsh') throw new Error(`cannot start ${command}: program not found`);
    return runShell(command, args);
  };
  try {
    assert.deepEqual(await directory(cwd, null), entries);
    assert.deepEqual(shellCalls, ['python', 'pwsh', 'powershell']);
  } finally {
    context.exec = runShell;
  }
  context.exec = async command => {
    assert.equal(command, 'python', 'a filesystem failure must not retry with a different shell');
    return { code: 1, stdout: '', stderr: 'Permission denied' };
  };
  try { await assert.rejects(directory(cwd, null), /Permission denied/); }
  finally { context.exec = runShell; }
  const unc = '\\\\server\\Share\\中文 file';
  context.exec = async (command, args) => {
    assert.equal(command, 'python');
    assert.equal(args.at(-2), unc);
    return { code: 0, stdout: '[]' };
  };
  try { assert.equal((await directory(unc, null)).length, 0); }
  finally { context.exec = runShell; }
  assert.equal(await directory(path.join(cwd, 'no-such-directory'), null), null);
  const removed = view();
  removed.folders = new Set(['shaders', 'shaders/nested', 'docs']);
  removed.entries = new Map([['shaders', []], ['shaders/nested', []]]);
  removed.applyFolder('', removed.context, [{ name: 'docs', dir: true }]);
  assert.deepEqual([...removed.folders], ['docs']);
  assert.equal(removed.entries.has('shaders/nested'), false);
  await removed.loadFolder('docs', removed.context);
  assert.equal(removed.folders.has('docs'), false);
  assert.equal(removed.entries.get('').length, 0);
  const v = view();
  v.show('a.md', cx); v.show('b.ts', cx); v.show('a.md', cx);
  const [oldA, b, newA] = reads.splice(0);
  newA('# Current'); oldA('# Stale'); b('stale code');
  await flush();
  assert.equal(v.text, '# Current', 'A → B → A must not display the first A read');
  assert.equal(v.code, null);
  v.toggleSource(cx);
  assert.equal(v.code.value, '# Current'); assert.equal(v.code.readonly, true);
  const editor = v.code;
  v.toggleSource(cx);
  assert(editor.released); assert.equal(v.markdownSource, false);
  v.show('a.md', cx); reads.shift()(null); await flush();
  assert.equal(v.text, null); assert.match(v.fileError, /no longer/);
  v.show('binary.md', cx); reads.shift()('a\0b'); await flush();
  assert.match(v.fileError, /Binary/);
  v.show('APP.TS', cx); reads.shift()('const answer = 42'); await flush();
  assert.equal(v.code.language, 'js'); assert.equal(v.code.readonly, true);
  v.show('late.md', cx); v.show(null); reads.shift()('# Late'); await flush();
  assert.equal(v.file, null); assert.equal(v.text, null);
  v.show('remote.md', cx); v.context = { key: 'another space' }; reads.shift()('# Wrong space'); await flush();
  assert.equal(v.text, null);
  // Preview bridge: rich formats open in cria-file-preview when installed, fall back inline otherwise.
  for (const name of ['doc.pdf', 'data.csv', 'a.tsv', 'cfg.json', 'pic.png', 'pic.svg', 'd.mmd', 'g.mermaid', 'a.sqlite', 'a.sqlite3', 'a.db', 'a.duckdb']) {
    assert.equal(isRichPreview(name), true, name);
  }
  for (const name of ['README.md', 'index.ts', 'notes.txt']) {
    assert.equal(isRichPreview(name), false, name);
  }
  assert.equal(stripVerbatim('\\\\?\\D:\\code\\a.pdf'), 'D:\\code\\a.pdf');
  assert.equal(stripVerbatim('\\\\?\\UNC\\srv\\share\\a.pdf'), '\\\\srv\\share\\a.pdf');
  assert.equal(previewKey('D:\\a.pdf', null), ':D:\\a.pdf');
  const calls = [];
  const origRun = context.run, origShared = context.shared, origPanes = context.panes;
  context.run = (cmd, args) => calls.push([cmd, args]);
  context.shared = () => null;
  context.panes = () => [];
  const bridge = view();
  bridge.hasPreviewMod = true;
  bridge.openEntry('report.pdf', cx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'tab.new');
  assert.equal(calls[0][1].mod, 'cria-file-preview');
  assert.equal(calls[0][1].props.file, path.join(cwd, 'report.pdf'));
  // Reuse existing live preview pane instead of duplicating a tab.
  context.shared = key => key === 'cria-file-preview.open' ? { [previewKey(path.join(cwd, 'report.pdf'), null)]: 'pane-9' } : null;
  context.panes = () => [{ pane: 'pane-9', mod: 'cria-file-preview' }];
  bridge.openEntry('report.pdf', cx);
  assert.equal(calls[1][0], 'pane.focus');
  assert.equal(calls[1][1].pane, 'pane-9');
  // Markdown stays inline even when cria-file-preview is installed.
  bridge.openEntry('notes.md', cx);
  assert.equal(bridge.file, 'notes.md');
  reads.shift()('# Inline'); await flush();
  assert.equal(bridge.text, '# Inline');
  // Without cria-file-preview, rich formats fall back cleanly to inline read.
  bridge.hasPreviewMod = false;
  bridge.openEntry('data.json', cx);
  assert.equal(bridge.file, 'data.json');
  reads.shift()('{"ok":true}'); await flush();
  assert.equal(bridge.code.value, '{"ok":true}');
  Object.assign(context, { run: origRun, shared: origShared, panes: origPanes });
  console.log('PASS: icon assets, Windows Unicode paths, Markdown/source, preview bridge, read races, binary/missing files, context isolation, code preview');
})().catch(error => { console.error(error); process.exitCode = 1; });
