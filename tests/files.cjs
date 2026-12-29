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
// Exercise Files and its real preview lifecycle with only host services stubbed.
function loadPreview(name, names) {
  const src = fs.readFileSync(path.join(mod, 'preview', name + '.js'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace('export default {', 'const viewer = {').replace(/^export /gm, '');
  return vm.runInContext('(() => {\n' + src + '\nreturn { ' + names + ' }; })()', context, { filename: name });
}
Object.assign(context, {
  localStorage: { getItem: () => null }, watchFolder: async () => [],
  programs: () => ({ bytes: () => ['size', []] }), MermaidDiagrams: class { close() {} },
});
for (const [file, names] of Object.entries({
  paths: 'normalize, dirname, native, localPath, changedFile, samePath, isWindows',
  host: 'hostPlatform', system: 'systemOf', kinds: 'basename, viewerFor, languageOf, extension',
  'text-file': 'GONE, withoutBom, readFailure, tooLong, wholeLines',
  'viewers/text': 'codeState, readLongText, readText', 'markdown-blocks': 'splitBlocks',
  'viewers/controls': 'rawToggle', links: 'resolveLink',
  'open-file': 'OPEN, MOVED, openCommand, shownIn, previewId',
})) Object.assign(context, loadPreview(file, names));
context.VIEWERS = Object.fromEntries(['code', 'markdown'].map(id => [id, loadPreview('viewers/' + id, 'viewer').viewer]));
context.loadViewer = async id => context.VIEWERS[id];
Object.assign(context, loadPreview('preview', 'Preview'));
let source = fs.readFileSync(path.join(mod, 'main.js'), 'utf8').replace(/^import .*;\r?\n/gm, '');
const icons = fs.readFileSync(path.join(mod, 'icons.js'), 'utf8').replace('export default', 'globalThis.ICONS =');
vm.runInContext(icons, context);
const scan = fs.readFileSync(path.join(mod, 'repo-status.js'), 'utf8').replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
vm.runInContext(scan, context);
vm.runInContext(source.replace('export default class Files', 'class Files') + '\nglobalThis.api = { Files, icon, directory, watchPath, absolutePath, stripVerbatim, WINDOWS_DIRECTORY };', context);
const { Files, icon, directory, watchPath, absolutePath, stripVerbatim, WINDOWS_DIRECTORY } = context.api;
const cx = { timer: { after() {} }, spawn(fn) { tasks.push(fn(cx)); }, notify() {} };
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
  const currentWindow = context.window;
  context.window = () => null;
  assert.equal(context.hostPlatform(), 'windows', 'restored previews use Windows commands before the first frame');
  context.window = currentWindow;
  assert.equal(context.splitBlocks('---\r\ntitle: test\r\n---\r\n# Heading')[0].heading.title, 'Heading');
  assert.equal(watchPath('\\\\?\\D:\\中文\\README.md', null), 'd:/中文/readme.md');
  assert.equal(watchPath('\\\\?\\UNC\\server\\Share\\说明.md', null), '//server/share/说明.md');
  assert.equal(watchPath('/repo/README.md', 'linux'), '/repo/README.md');
  assert.equal(absolutePath('C:\\', '中文 File.md', true), 'C:\\中文 File.md');
  assert.equal(absolutePath('\\\\server\\share\\', 'docs/File.md', true), '\\\\server\\share\\docs\\File.md');
  assert.equal(absolutePath('/repo/', 'Docs/ReadMe.md', false), '/repo/Docs/ReadMe.md');
  const link = href => context.resolveLink('/root/docs/intro.md', href, '/root').file;
  assert.equal(link('../%E4%B8%AD%E6%96%87.md#heading'), '/root/中文.md');
  for (const path of ['../../outside.md', '%2Fetc/passwd', 'file:///outside.md', '#heading', '%ZZ']) {
    assert.equal(link(path), undefined, path);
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
  // An inactive stack stays alive. A save burst should cause one refresh on return.
  const stack = { type: 'stack', active: 'changes', children: [
    { id: 'files', content: { mod: 'files-icons-markdown' } }, { id: 'changes' },
  ] };
  context.layout = () => stack;
  const watched = view();
  watched.folders = new Set();
  watched.dirtyFolders = new Set();
  let saves = 20, scans = 0;
  context.watchFolder = async () => saves-- > 0 ? [cwd + '/a.md'] : [];
  watched.refresh = () => { watched.deferred = false; scans++; };
  watched.watch(cwd, cx);
  await flush();
  assert.equal(scans, 0);
  assert.equal(watched.deferred, true);
  assert.equal(watched.watched, null);
  stack.active = 'files';
  stack.hidden = true;
  assert.equal(watched.treeVisible(), false);
  stack.hidden = false;
  const el = new Proxy({}, { get: () => () => el });
  Object.assign(context, { div: () => el, v_flex: () => el, h_flex: () => el });
  watched.tree = () => el;
  watched.render(renderCx);
  watched.render(renderCx);
  assert.equal(callbacks.length, 2);
  callbacks[1](cx);
  assert.equal(scans, 1);
  context.watchFolder = async () => [];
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
  context.exec = async () => ({ code: 0, stdout: '12' });
  const v = view();
  const show = async name => { v.show(name, cx); await new Promise(setImmediate); };
  v.show('skip.md', cx); v.show(null);
  await flush();
  assert.equal(reads.length, 0, 'closed before import completed');
  await show('a.md'); await show('b.ts'); await show('a.md');
  const [oldA, b, newA] = reads.splice(0);
  newA('# Current'); oldA('# Stale'); b('stale code');
  await flush();
  assert.equal(v.preview.state.text, '# Current', 'late reads cannot replace the active preview');
  v.preview.state.raw = true;
  v.preview.show(v.preview.file, cx, true);
  reads.shift()('# Updated'); await flush();
  const editor = v.preview.state.editor;
  assert.equal(editor.value, '# Updated'); assert.equal(editor.readonly, true);
  await show('a.md'); reads.shift()(null); await flush();
  assert(editor.released); assert.match(v.preview.error, /no longer/);
  await show('binary.md'); reads.shift()('a\0b'); await flush();
  assert.match(v.preview.error, /Binary/);
  await show('APP.TS'); reads.shift()('const answer = 42'); await flush();
  assert.equal(v.preview.state.editor.language, 'js'); assert.equal(v.preview.state.editor.readonly, true);
  await show('late.md');
  const closed = v.preview;
  v.show(null); reads.shift()('# Late'); await flush();
  assert.equal(v.file, null); assert.equal(closed.state, null);
  assert.equal(stripVerbatim('\\\\?\\D:\\code\\a.pdf'), 'D:\\code\\a.pdf');
  assert.equal(stripVerbatim('\\\\?\\UNC\\srv\\share\\a.pdf'), '\\\\srv\\share\\a.pdf');
  const calls = [];
  context.run = (cmd, args) => calls.push([cmd, args]);
  context.shared = () => null;
  context.panes = () => [];
  for (const id of ['pdf', 'table', 'json', 'image', 'mermaid', 'database']) {
    context.VIEWERS[id] = { id, load: async file => ({ file }) };
  }
  for (const name of ['doc.pdf', 'data.csv', 'a.tsv', 'cfg.json', 'pic.png', 'pic.svg', 'd.mmd', 'g.mermaid', 'a.sqlite', 'a.sqlite3', 'a.db', 'a.duckdb']) {
    v.show(name, cx); await flush();
    assert.equal(v.preview.state.file, path.join(cwd, name));
    assert.equal(calls.length, 0, name + ' opens inline');
  }
  await show('notes.md'); reads.shift()('# Inline'); await flush();
  assert.equal(v.preview.state.text, '# Inline');
  assert.equal(calls.length, 0);
  const file = path.join(cwd, 'report.pdf');
  v.preview.navigate(file, cx); await flush();
  v.preview.inline.expand(cx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'tab.new');
  assert.equal(calls[0][1].mod, 'files-icons-markdown');
  assert.equal(calls[0][1].props.part, 'preview');
  assert.equal(calls[0][1].props.file, file);
  context.shared = key => key === context.OPEN ? { [context.previewId(file, null)]: 'pane-9' } : null;
  context.panes = () => [{ pane: 'pane-9', mod: 'files-icons-markdown' }];
  v.preview.inline.expand(cx);
  assert.equal(calls[1][0], 'pane.focus');
  assert.equal(calls[1][1].pane, 'pane-9');
  v.preview.back(cx); await new Promise(setImmediate); reads.shift()('# Back'); await flush();
  assert.equal(v.preview.state.text, '# Back');
  let focusedTree = false;
  v.treeFocus = { focus: () => { focusedTree = true; } };
  v.preview.inline.back(cx);
  assert.equal(v.preview, null);
  assert.equal(focusedTree, true);
  console.log('PASS: Files icons, paths, inline viewers, navigation, tab reuse, reload, read races, binary/missing files');
})().catch(error => { console.error(error); process.exitCode = 1; });
