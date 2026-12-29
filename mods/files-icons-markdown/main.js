import { repoStatus } from "./repo-status.js";
// Combined from cybertron288/herdr-mods file-icons and regally7011/herdr-files-markdown.
import { hostPlatform } from "./preview/host.js";
import { Preview } from "./preview/preview.js";
import { FileMenu } from "./preview/menu.js";
import { OPEN, MOVED, previewId, shownIn, openCommand } from "./preview/open-file.js";
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, VirtualListScrollHandle, Scrollbar } from "gpui-base";
import { spaces, panes, focused, exec, watchFolder, theme, settings, window, layout, checking, props, openOverlay, closeOverlay, notify, run, shared, setShared } from "herdr";

import ICONS from "./icons.js";

const stripVerbatim = (path) => path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
// Windows watchFolder returns extended paths (\\?\C:\... or \\?\UNC\server\...).
function watchPath(path, on) {
  if (on || hostPlatform() !== "windows") return path;
  return path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "").toLowerCase();
}
const PER_FOLDER = 500, TOTAL = 5000;

// A stack keeps previously opened blocks alive. Only follow its selected child.
function showsFiles(node) {
  if (!node || node.hidden) return false;
  if (node.content?.mod === "files-icons-markdown") return true;
  const children = node.children ?? [];
  if (node.type === "stack") return showsFiles(children.find(c => c.id === node.active) ?? children[0]);
  return children.some(showsFiles);
}
const WINDOWS_DIRECTORY = `
import json, os, stat, sys

def is_directory(entry):
    if not entry.is_dir():
        return False
    # Windows scandir can classify even a dangling junction as a directory
    # from its cached attributes. Resolve the target for directory junctions.
    if entry.stat(follow_symlinks=False).st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT:
        return os.path.isdir(entry.path)
    return True

try:
    limit = int(sys.argv[2])
    folders, files = [], []
    with os.scandir(sys.argv[1]) as directory:
        for entry in directory:
            if entry.name.casefold() == ".git":
                continue
            if is_directory(entry):
                folders.append({"name": entry.name, "dir": True})
                if len(folders) == limit:
                    break
            elif len(files) < limit:
                files.append({"name": entry.name, "dir": False})
except (FileNotFoundError, NotADirectoryError):
    sys.exit(3)
except OSError as error:
    print(error, file=sys.stderr)
    sys.exit(1)

print(json.dumps(folders + files[:limit - len(folders)], separators=(",", ":")))
`;

function absolutePath(root, path, windows) {
  const full = `${root.replace(windows ? /[\\/]+$/ : /\/+$/, "")}/${path}`;
  return windows ? full.replace(/\//g, "\\") : full;
}

const DIR = "mods/files-icons-markdown";

// Material Icon Theme's rules, as VS Code applies them: names match case-insensitively; a
// path rule (".github/workflows") beats a name, a name beats an extension, and the longest
// extension wins ("spec.ts" over "ts"). Light themes check the theme's light table first.
const bare = name => name.replace(/^__(.+)__$/, "$1").replace(/^[._-]/, "");
const opened = id => id.endsWith("_light") ? `${id.slice(0, -6)}-open_light` : `${id}-open`;
function lookup(table, key, dark) { return (dark ? undefined : ICONS.light[table][key]) ?? ICONS[table][key]; }
function icon(path, dir, open, dark) {
  const parts = path.toLowerCase().split("/"), name = parts[parts.length - 1];
  const table = dir ? "folderNames" : "fileNames", find = key => lookup(table, key, dark) ?? (dir ? lookup(table, bare(key), dark) : undefined);
  let id;
  for (let i = 0; !id && i < parts.length - 1; i++) id = find(parts.slice(i).join("/"));
  if (dir) {
    id ??= find(name) ?? ICONS.folder;
    return `${DIR}/icons/${open ? opened(id) : id}.svg`;
  }
  id ??= lookup(table, name, dark);
  for (let dot = name.indexOf("."); !id && dot !== -1; dot = name.indexOf(".", dot + 1)) id = lookup("fileExtensions", name.slice(dot + 1), dark);
  return `${DIR}/icons/${id ?? ICONS.file}.svg`;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const args = ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) try { @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), @($_.Target)[0])))))) } }) | ConvertTo-Json -Compress } catch [System.Management.Automation.ItemNotFoundException] { exit 3 } } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"];
    let r;
    try {
      r = await exec(on ? "powershell" : "pwsh", args, { on });
    } catch (error) {
      if (on || !String(error).includes("cannot start pwsh: program not found")) throw error;
      r = await exec("powershell", args, { on });
    }
    if (r.code === 3) return null;
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && hostPlatform() === "windows") {
    let result;
    try {
      result = await exec("python", ["-I", "-S", "-X", "utf8", "-c", WINDOWS_DIRECTORY, path, String(PER_FOLDER + 1)], { on });
    } catch (error) {
      if (!String(error).includes("cannot start python: program not found")) throw error;
      return windowsDirectory();
    }
    if (result.code === 9009) return windowsDirectory(); // Windows App Installer alias.
    if (result.code === 3) return null;
    if (result.code !== 0) throw new Error(result.stderr || "Cannot list this folder");
    return JSON.parse(result.stdout);
  }
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    const part = props()?.part;
    if (part === "preview" || part === "menu") {
      this.part = part === "menu" ? new FileMenu() : new Preview();
      this.part.init(props(), cx);
      return;
    }
    if (props()?.copyPath) {
      this.menuIndex = 0;
      this.menuFocus = cx.focus_handle();
      this.menuFocus.focus();
      return;
    }
    this.saved = new Map();
    this.lastPaneByTab = new Map();
    this.lastCwdByTab = new Map();
    this.lastCwdBySpace = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.treeFocus = cx.focus_handle();
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(10000, cx => {
      if (!this.treeVisible()) {
        if (!this.watched || Date.now() - this.lastFullRefresh >= 60000) this.deferred = true;
        return;
      }
      // A live watcher refreshes local directories as they change. Poll remote
      // and unsupported directories, and reconcile after a missed notification.
      if (this.key() !== this.context?.key || !this.watched || Date.now() - this.lastFullRefresh >= 60000) this.refresh(cx);
      else if (this.dirtyAfter) this.refresh(cx, this.dirtyAfter);
    });
  }

  treeVisible() {
    return !this.preview && window()?.active !== false && showsFiles(layout());
  }

  openInPreview(file, on, mode, cx) {
    const before = new Set(panes().map(p => p.pane));
    const existing = shownIn(shared(OPEN), shared(MOVED), file, on, before);
    if (existing) return run("pane.focus", { pane: existing });
    run(...openCommand({ file, on, mode }));
    cx.timer.after(250, () => {
      const added = panes().find(p => p.mod === "files-icons-markdown" && !before.has(p.pane));
      if (!added) return;
      const id = previewId(file, on);
      setShared(OPEN, { ...(shared(OPEN) ?? {}), [id]: added.pane });
      const moved = { ...(shared(MOVED) ?? {}) };
      delete moved[id];
      setShared(MOVED, moved);
    });
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try {
        while (this.context === context) {
          const watch = this.folderWatch = watchFolder(root);
          const changed = await watch;
          if (this.context !== context || !changed.length) break;
          // One full reconciliation on return replaces any number of hidden saves.
          if (!this.treeVisible()) { this.deferred = true; this.deferredSaveAt = Date.now(); continue; }
          if (!this.current(context)) break;
          if (this.deferred) { this.refresh(cx); continue; }
          // Windows watchers return backslashes; normalize only for local Windows files.
          const normalize = p => watchPath(p, this.on);
          const affected = new Set();
          const rootKey = normalize(root).replace(/\/$/, "");
          const folders = ["", ...this.folders].map(folder => [folder, folder ? rootKey + "/" + normalize(folder) : rootKey]);
          for (const entry of changed) {
            const path = normalize(entry);
            if (path === rootKey || !path.startsWith(rootKey + "/")) {
              for (const folder of ["", ...this.folders]) affected.add(folder);
              break;
            }
            const parent = path.slice(0, path.lastIndexOf("/"));
            for (const [folder, folderPath] of folders) {
              if (folderPath === parent || folderPath === path || folderPath.startsWith(path + "/")) affected.add(folder);
            }
          }
          for (const folder of affected) this.dirtyFolders.add(folder);
          this.dirtyAfter = Date.now();
          this.refresh(cx, this.dirtyAfter);
        }
      } catch {
        // The periodic refresh below also covers unsupported watches.
      } finally {
        if (this.context === context) this.watched = null;
      }
    });
  }

  location() {
    const space = spaces().find(s => s.active), f = focused();
    const allPanes = panes();
    const pane = f?.pane ? allPanes.find(p => p.pane === f.pane) : null;
    const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
    const spaceId = space?.id;
    const tabId = f?.tab ?? null;

    const liveCwd = pane?.cwd || f?.cwd;
    if (liveCwd) {
      if (tabId && pane?.pane) this.lastPaneByTab.set(tabId, pane.pane);
      if (tabId) this.lastCwdByTab.set(tabId, liveCwd);
      if (spaceId) this.lastCwdBySpace.set(spaceId, liveCwd);
      return { cwd: liveCwd, on, space: spaceId };
    }

    // A mod pane (e.g. jing-show, markdown-browser) has no terminal/cwd of its own:
    // keep the active tab/space's terminal folder instead of jumping to space.folder.
    if (pane && !pane.terminal) {
      const lastPaneId = tabId ? this.lastPaneByTab.get(tabId) : null;
      const lastPane = lastPaneId ? allPanes.find(p => p.pane === lastPaneId && p.tab === tabId && p.cwd) : null;
      const tabTerminal = lastPane ?? (tabId ? allPanes.find(p => p.tab === tabId && p.terminal && p.cwd) : null);
      const tabIds = space ? new Set((space.tabs ?? []).map(t => t.id)) : null;
      const spaceTerminal = tabIds ? allPanes.find(p => tabIds.has(p.tab) && p.terminal && p.cwd) : null;
      const cwd =
        tabTerminal?.cwd
        || (tabId ? this.lastCwdByTab.get(tabId) : null)
        || (spaceId && this.context?.space === spaceId ? this.context.cwd : null)
        || (spaceId ? this.lastCwdBySpace.get(spaceId) : null)
        || spaceTerminal?.cwd
        || space?.folder;
      return { cwd, on, space: spaceId };
    }

    return { cwd: space?.folder, on, space: spaceId };
  }

  key() {
    return JSON.stringify(this.location());
  }

  current(context) {
    return this.context === context && this.key() === context.key;
  }

  readFolder(path, context) {
    const { on, cwd: root } = context;
    return directory(path ? `${root}/${path}` : root, on);
  }

  applyFolder(path, context, entries) {
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    if (entries === null) {
      this.forgetFolder(path);
      if (!path) throw new Error("This folder is no longer available");
      const split = path.lastIndexOf("/");
      const parent = split < 0 ? "" : path.slice(0, split);
      const name = path.slice(split + 1);
      const siblings = this.entries.get(parent);
      if (siblings) this.entries.set(parent, siblings.filter(entry => entry.name !== name));
      return;
    }
    if (entries.length <= PER_FOLDER) {
      const children = new Set(entries.filter(entry => entry.dir).map(entry => entry.name));
      for (const folder of this.folders) {
        const split = folder.lastIndexOf("/");
        const parent = split < 0 ? "" : folder.slice(0, split);
        if (parent === path && !children.has(folder.slice(split + 1))) this.forgetFolder(folder);
      }
    }
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    this.treeSnapshot = null;
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  async loadFolder(path, context) {
    this.applyFolder(path, context, await this.readFolder(path, context));
  }

  refresh(cx, after = 0) {
    const loc = this.location(), { cwd, on, space } = loc, next = JSON.stringify(loc);
    const changed = next !== this.context?.key;
    if (changed) {
      this.folderWatch?.cancel?.();
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file, scroll: this.scroll, selected: this.selected });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, space }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.loading = false;
      this.dirtyFolders = new Set();
      this.dirtyAfter = 0;
      this.scroll = saved?.scroll ?? VirtualListScrollHandle.new();
      this.selected = saved?.selected;
      this.treeSnapshot = null;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading || (!changed && window()?.active === false)) return;
    const deferredSaveAt = changed ? 0 : this.deferredSaveAt;
    this.deferredSaveAt = 0;
    this.deferred = false;
    const context = this.context;
    const folders = after ? [...this.dirtyFolders] : ["", ...this.folders];
    this.dirtyFolders.clear();
    this.dirtyAfter = 0;
    this.loading = true;
    if (!after) {
      this.lastFullRefresh = Date.now();
      this.limited = false;
    }
    cx.spawn(async cx => {
      try {
        const rootIndex = folders.indexOf("");
        if (rootIndex !== -1) {
          await this.loadFolder("", context);
          if (!this.current(context)) return;
          this.error = null;
          this.watch(cwd, cx);
          cx.notify();
          folders.splice(rootIndex, 1);
        }
        for (let i = 0; i < folders.length; i += 3) {
          if (!this.current(context)) return;
          const batch = folders.slice(i, i + 3).filter(path => this.folders.has(path));
          const results = await Promise.allSettled(batch.map(path => this.readFolder(path, context)));
          for (const [index, result] of results.entries()) {
            if (result.status === "rejected") {
              if (this.current(context) && this.folders.has(batch[index])) this.error = String(result.reason);
            } else this.applyFolder(batch[index], context, result.value);
          }
          cx.notify();
        }
        if (!this.current(context)) return;
        this.watch(cwd, cx);
        cx.notify();
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on ?? null, { after: deferredSaveAt || after, urgent: Boolean(deferredSaveAt) }, cx, () => this.current(context));
          if (!scan) return;
          const { status } = scan;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean)) {
            const xy = entry.slice(0, 2);
            marks[watchPath(`${root}/${entry.slice(3)}`, on)] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) {
          this.loading = false;
          if (this.dirtyAfter && !this.deferred) this.refresh(cx, this.dirtyAfter);
        }
        cx.notify();
      }
    });
  }

  forgetFolder(path) {
    this.treeSnapshot = null;
    for (const folder of this.folders) {
      if (!path || folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    }
    if (!path) this.entries.delete("");
  }

  toggle(path, cx) {
    this.treeSnapshot = null;
    if (this.folders.has(path)) {
      this.forgetFolder(path);
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.preview?.close();
    this.preview = null;
    this.file = path;
    if (!path) return;
    const windows = !this.on ? hostPlatform() === "windows" : /^(?:[a-z]:[\\/]|\\\\)/i.test(this.root);
    const file = stripVerbatim(absolutePath(this.root, path, windows));
    const preview = this.preview = new Preview();
    preview.init({ file, on: this.on, inline: {
      root: this.root,
      icon: path => image(icon(path.replaceAll("\\", "/"), false, false, Boolean(settings().dark))).size(14).flex_none(),
      back: cx => { this.show(null); this.treeFocus.focus(); cx.notify(); },
      expand: cx => this.openInPreview(preview.file, preview.on, "tab", cx),
    } }, cx);
  }

  close(cx) {
    this.folderWatch?.cancel?.();
    this.preview?.close();
    this.part?.close?.(cx);
  }

  rows(prefix, depth, out) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const open = this.folders.has(path);
      out.push({ entry, path, depth, open });
      if (entry.dir && open) this.rows(path, depth + 1, out);
    }
    return out;
  }

  row({ entry, path, depth, open }, t, dark) {
    const mark = this.marks[watchPath(`${this.root}/${path}`, this.on)];
    // The list key identifies click targets. Give the styled element its own
    // stable identity so GPUI can update hover as the pointer enters or leaves.
    return h_flex().id(`file-row-${path}`).h(28).w_full().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7)
      .cursor_pointer().hover(s => s.bg(t.hover))
      .when(path === this.selected, el => el.bg(t.selected))
      .child(entry.dir ? svg(`${DIR}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
      .child(image(icon(path, entry.dir, open, dark)).size(16).flex_none())
      .child(div().flex_1().min_w(0).truncate().child(entry.name))
      .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
  }

  treeKey(event, rows, cx) {
    const index = rows.findIndex(row => row.path === this.selected);
    const current = rows[index];
    let next = index;
    switch (event.key) {
      case "down": next = Math.min(index + 1, rows.length - 1); break;
      case "up": next = Math.max(index - 1, 0); break;
      case "right":
        if (current?.entry.dir && !current.open) this.toggle(current.path, cx);
        else if (current?.open && rows[index + 1]?.depth > current.depth) next++;
        break;
      case "left":
        if (current?.open) this.toggle(current.path, cx);
        else if (current?.depth) next = rows.findIndex(row => row.path === current.path.slice(0, current.path.lastIndexOf("/")));
        break;
      case "enter":
        if (current?.entry.dir) this.toggle(current.path, cx);
        else if (current) this.show(current.path, cx);
        break;
      default: return;
    }
    if (next !== index && rows[next]) {
      this.selected = rows[next].path;
      this.scroll.scroll_to_item(next);
    }
    cx.stop_propagation();
    cx.notify();
  }

  tree(t, dark) {
    if (!this.treeSnapshot) {
      const rows = this.rows("", 0, []);
      this.treeSnapshot = { rows, entries: new Map(rows.map(({ path, entry }) => [path, entry])) };
    }
    const { rows, entries } = this.treeSnapshot;
    const context = this.context;
    const tree = v_flex().id("files-tree-container").flex_1().min_h(0).p(6).track_focus(this.treeFocus).tab_stop(true)
      .on_key_down((event, cx) => this.treeKey(event, rows, cx));
    if (rows.length) {
      tree.child(div().relative().flex_1().min_h(0)
        .child(v_virtual_list("files-tree", rows.length, 28,
          index => rows[index].path,
          range => rows.slice(range.start, range.end).map(row => this.row(row, t, dark)))
          .size_full().track_scroll(this.scroll)
          .on_item_click((path, cx) => {
            if (!this.current(context)) return;
            const entry = entries.get(path);
            if (!entry) return;
            this.selected = path;
            this.treeFocus.focus();
            if (entry.dir) this.toggle(path, cx);
            else this.show(path, cx);
            cx.notify();
          })
          .on_item_secondary_click((path, event) => {
            if (!this.current(context) || !entries.has(path)) return;
            const entry = entries.get(path);
            const windows = !this.on ? hostPlatform() === "windows" : /^(?:[a-z]:[\\/]|\\\\)/i.test(this.root);
            const canPreview = Boolean(!entry.dir);
            const file = stripVerbatim(absolutePath(this.root, path, windows));
            openOverlay({ mod: "files-icons-markdown", kind: "popup", at: event.position,
              width: 210, height: canPreview ? 140 : 72, props: { copyPath: {
                absolute: absolutePath(this.root, path, windows), relative: path,
                canPreview, previewFile: file, on: this.on ?? null,
              } } });
          }))
        .child(Scrollbar.vertical("files-tree").viewport_from_layout().absolute().inset_0()));
    }
    if (this.error || !rows.length) {
      tree.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder")));
    }
    if (this.limited) tree.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"));
    return tree;
  }

  render(cx) {
    if (this.part) return this.part.render(cx);
    const popup = props();
    if (popup?.copyPath) {
      const t = theme();
      const cp = popup.copyPath;
      const items = [
        { label: "Copy Path", action: (cx) => { cx.write_to_clipboard(cp.absolute); notify({ title: "Path copied", level: "success" }); } },
        { label: "Copy Relative Path", action: (cx) => { cx.write_to_clipboard(cp.relative); notify({ title: "Relative path copied", level: "success" }); } },
      ];
      if (cp.canPreview) {
        items.push({ label: "Open in Preview Tab", action: cx => this.openInPreview(cp.previewFile, cp.on, "tab", cx) });
        items.push({ label: "Open in Preview Split", action: cx => this.openInPreview(cp.previewFile, cp.on, "split-right", cx) });
      }
      const runItem = (index, cx) => {
        closeOverlay(popup.overlay);
        items[index].action(cx);
      };
      return v_flex().id("files-path-menu").track_focus(this.menuFocus).p(4).bg(t.popover).text_color(t.foreground)
        .on_key_down((event, cx) => {
          if (event.key === "enter") runItem(this.menuIndex, cx);
          else if (event.key === "escape") closeOverlay(popup.overlay);
          else if (event.key === "up") {
            this.menuIndex = (this.menuIndex - 1 + items.length) % items.length;
            cx.notify();
          } else if (event.key === "down") {
            this.menuIndex = (this.menuIndex + 1) % items.length;
            cx.notify();
          } else return;
          cx.stop_propagation();
        })
        .children(items.map((item, index) => div().id(item.label).p(6).rounded(5).cursor_pointer()
          .when(index === this.menuIndex, row => row.bg(t.selected)).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => runItem(index, cx)).child(item.label)));
    }
    if (checking()) return div();
    const changed = this.key() !== this.context?.key;
    if (changed || (this.deferred && !this.loading && this.treeVisible())) {
      // A new folder may need a scroll handle, which GPUI cannot create during render.
      if (!this.pendingRefresh) {
        this.pendingRefresh = cx.timer.after(0, cx => {
          this.pendingRefresh = null;
          this.refresh(cx);
          cx.notify();
        });
      }
      if (changed) return div().size_full();
    }
    if (this.preview) return this.preview.render(cx);
    const t = theme(), dark = Boolean(settings().dark);
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim)
          .child(this.root?.split(/[\\/]/).pop() ?? "")))
      .child(this.tree(t, dark));
  }
}
