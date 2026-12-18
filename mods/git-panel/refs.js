// The Refs tab of the Git Panel mod: local and remote-tracking branches, tags, stashes
// and the reflog. The lists are read-only; the only writes here are the branch and stash actions of
// ADR-007 (rename and delete a branch, stash push, apply, pop and drop) and the branch Switch of the
// branch menu, all run through the view's op(). A tag, a reflog entry or a branch can be shown in the
// Graph tab (read-only). A stash can be opened to see its files and
// diff in the commit detail panel (detail.js). Functions take the GitPanel view as `v` and keep their state on it under
// the `refs*` names.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Scrollbar, v_virtual_list } from "gpui-base";
import { exec } from "herdr";
import { READ, ROW, alpha, guarded } from "./shared.js";
import { switchBranch, fetchAll } from "./ops.js";
import { inProgress, parseStatus } from "./status.js";

export const SECTIONS = [
  ["branches", "Branches"],
  ["tags", "Tags"],
  ["stashes", "Stashes"],
  ["reflog", "Reflog"],
];
const SECTION_ICON = { branches: "branch", tags: "tag", stashes: "archive", reflog: "history" };
const NOUN = {
  branches: ["branch", "branches"],
  tags: ["tag", "tags"],
  stashes: ["stash", "stashes"],
  reflog: ["entry", "entries"],
};
const EMPTY = {
  branches: "No branches",
  tags: "No tags",
  stashes: "No stashes",
  reflog: "No reflog entries",
};
// for-each-ref understands `%1f` (not `%x1f`, which is for `log`-style formats) as a unit separator.
export const BRANCH_FORMAT =
  "%(HEAD)%1f%(refname)%1f%(upstream)%1f%(upstream:track)%1f%(committerdate:relative)%1f%(objectname)%1f%(symref)%1f%(contents:subject)";
// %(*objectname) is the commit an annotated tag points at (empty for a lightweight tag, whose %(objectname) is the commit).
const TAG_FORMAT =
  "%(refname:short)%1f%(objecttype)%1f%(creatordate:relative)%1f%(contents:subject)%1f%(objectname)%1f%(*objectname)";

const lines = (text) => text.split("\n").filter(Boolean);

// A branch or tag name the mod is willing to hand to git: no leading `-` or `.` (it would read as an
// option or a hidden ref) and none of the shapes git rejects outright. `git check-ref-format` still
// has the last word before any write.
export function validRefName(name) {
  return (
    /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(name) &&
    !name.includes("..") &&
    !name.endsWith("/") &&
    !name.endsWith(".") &&
    !name.endsWith(".lock")
  );
}
export const NAME_HELP =
  "Type a valid name first: letters, digits, . _ / - (not starting with - or ., not ending with . / or .lock)";

/**
 * Parses local and remote `for-each-ref` output in BRANCH_FORMAT. `merged` holds the names that are
 * reachable from HEAD. `upstream:track` is `[ahead 2, behind 1]`, `[gone]`, or empty.
 * @param {string} text
 * @param {Set<string>} merged
 */
export function parseBranches(text, merged = new Set()) {
  const branches = [];
  const tracking = new Map();
  for (const line of lines(text)) {
    const [head, ref, upstream, track, when, hash, symref, subject] = line.split("\x1f");
    const remote = ref?.startsWith("refs/remotes/");
    if (!ref || (!remote && !ref.startsWith("refs/heads/"))) continue;
    const name = ref.slice(remote ? "refs/remotes/".length : "refs/heads/".length);
    if (remote && (symref || !name.includes("/") || name.endsWith("/HEAD"))) continue;
    if (!remote && upstream) {
      if (!tracking.has(upstream)) tracking.set(upstream, []);
      tracking.get(upstream).push(name);
    }
    const ahead = /ahead (\d+)/.exec(track ?? ""),
      behind = /behind (\d+)/.exec(track ?? "");
    branches.push({
      name, ref, remote,
      current: !remote && head === "*",
      upstream: upstream?.replace(/^refs\/(remotes|heads)\//, "") ?? "",
      gone: track === "[gone]",
      ahead: ahead ? Number(ahead[1]) : 0,
      behind: behind ? Number(behind[1]) : 0,
      when: when ?? "",
      hash: hash ?? "",
      short: (hash ?? "").slice(0, 7),
      subject: subject ?? "",
      merged: !remote && merged.has(name),
    });
  }
  for (const b of branches) {
    if (b.remote) b.locals = tracking.get(b.ref) ?? [];
  }
  return branches;
}

// A remote row can only switch to its actual tracking branch or create a new one.
// Never repoint an unrelated local branch, even if the short names match.
export function checkoutRemote(v, b, cx) {
  const block = v.writeBlock();
  if (block) return v.refuse(block, cx);
  if (b.locals.length > 1) return v.refuse("Multiple tracking branches. Choose one under Local.", cx);
  const local = b.locals[0] ?? b.name.slice(b.name.indexOf("/") + 1);
  if (!local || local.startsWith("-")) return v.refuse("Invalid local branch name", cx);
  const existing = b.locals.length === 1;
  const args = existing ? ["switch", "--no-guess", local] : ["switch", "-c", local, "--track", b.ref];
  v.op(existing ? "Switch to " + local : "Track " + b.name, args, cx, "git", {
    check: async run => {
      const current = await run(["rev-parse", "--verify", "--quiet", b.ref]);
      if (current.code !== 0 || current.stdout.trim() !== b.hash) return "Remote branch changed. Reload and try again.";
      const ref = "refs/heads/" + local;
      const result = await run(["for-each-ref", "--format=%(refname)%1f%(upstream)", ref]);
      if (result.code !== 0) return "Could not verify local branches.";
      const row = lines(result.stdout).find(line => line.startsWith(ref + "\x1f"));
      if (existing) return row === ref + "\x1f" + b.ref ? null : "Tracking changed. Reload and try again.";
      return row ? local + " already exists. Choose it under Local or rename it first." : null;
    },
  });
}

/** Parses `for-each-ref refs/tags` output in TAG_FORMAT; an annotated tag has object type `tag`. */
export function parseTags(text) {
  return lines(text).map((line) => {
    const [name, type, when, subject, hash, peeled] = line.split("\x1f");
    return {
      name,
      annotated: type === "tag",
      when: when ?? "",
      subject: subject ?? "",
      hash: peeled || hash || "",
      short: (peeled || hash || "").slice(0, 7),
    };
  });
}

/** Parses `stash list --format=%gd%x1f%H%x1f%cr%x1f%gs`. */
export function parseStashes(text) {
  return lines(text).map((line) => {
    const [ref, hash, when, message] = line.split("\x1f");
    return { ref, hash, short: (hash ?? "").slice(0, 7), when: when ?? "", message: message ?? "" };
  });
}

/** Parses `reflog --format=%H%x1f%gd%x1f%gs%x1f%cr`. */
export function parseReflog(text) {
  return lines(text).map((line) => {
    const [hash, ref, message, when] = line.split("\x1f");
    return { ref, hash: hash ?? "", short: (hash ?? "").slice(0, 7), message: message ?? "", when: when ?? "" };
  });
}

// The two-click key of a branch delete names the branch and its commit: two branches can point at one
// commit, and arming one must never let a single click delete the other.
// `git branch -d` refuses a branch that is not merged into its upstream (or HEAD when it has none), so a
// branch that is unmerged, or merged into HEAD but ahead of its upstream, needs `-D` (ADR-010).
const needsForce = (b) => !b.merged || b.ahead > 0;
// A `-D` delete has its own key, so a `-d` arm can never carry over to it.
const delKey = (b) => `del:${b.hash}:${b.name}${needsForce(b) ? ":force" : ""}`;

// Opens (or closes) a branch's bar. A pending delete and a typed new name belong to the branch that was open.
function toggleBranch(v, name, cx) {
  if (v.refsBranch === name) name = null;
  v.refsBranch = name;
  if (v.armed?.startsWith("del:")) v.armed = null;
  loadRefs(v, cx);
  v.branchName.set_value("");
  cx.notify();
}

export function resetRefs(v) {
  v.remoteBranches = false;
  v.branchSearch?.set_value("");
  v.refs = { branches: [], tags: [], stashes: [], reflog: [] };
  v.refsReads = Object.create(null);
  /** @type {string | null} the branch open under Branches (its rename and delete bar) */
  v.refsBranch = null;
  /** @type {string | null} the stash entry (`stash@{n}`) open under Stashes; two entries can hold the same commit */
  v.refsStash = null;
}

export function initRefs(v) {
  v.refsSection = "branches";
  v.stashMsg = InputState.new({ placeholder: "Stash message (optional)" });
  v.branchSearch = InputState.new({ placeholder: "Search branches" });
  v.branchSearch.on("change", (_e, cx) => {
    v.refsBranch = null;
    if (v.armed?.startsWith("del:")) v.armed = null;
    cx.notify();
  });
  v.branchName = InputState.new({ placeholder: "New branch name" });
  resetRefs(v);
}

export function setRefsSection(v, section, cx) {
  if (v.refsSection === section) return;
  v.refsSection = section;
  if (v.refsReads[section]) v.refsReads[section].progressChecked = false;
  // A stash is the only commit that can be open here, and only under Stashes; a branch only under Branches.
  if (v.sel) v.clearSel();
  v.refsBranch = null;
  if (v.armed?.startsWith("del:")) v.armed = null;
  loadRefs(v, cx);
  cx.notify();
}

// Load only the visible section. Each section keeps its own result, error and in-flight read.
export function loadRefs(v, cx, force = false) {
  if (!v.root) return;
  const { context, root, on, refsSection: section, refsReads } = v;
  const state = refsReads[section] ??= {};
  if (state.loading) {
    state.pending ||= force;
    return;
  }
  state.loading = true;
  cx.spawn(async (cx) => {
    let changed = false;
    try {
      const git = (args) => exec("git", [...READ, ...args], { cwd: root, on, timeout: 30000 });
      const [results, progress, work] = await Promise.all([
        readRefsSection(section, git),
        inProgress(git, root, on).catch(() => null),
        section === "stashes"
          ? git(["status", "--porcelain=v2", "-z", "--no-renames"]).catch(() => null)
          : null,
      ]);
      if (v.context !== context || v.refsReads !== refsReads) return;
      if (v.tab === "refs" && v.refsSection === section) {
        state.progressChecked = true;
        const label = progress?.label ?? null;
        const id = progress?.id ?? "";
        if (v.inprog !== label || v.inprogId !== id) {
          v.inprog = label;
          v.inprogId = id;
          if (v.armed?.startsWith("abort:")) v.armed = null;
          changed = true;
        }
        if (section === "stashes") {
          const next = work?.code === 0 ? parseStatus(work.stdout) : null;
          changed ||= v.work?.changed !== next?.changed || v.work?.conflicts !== next?.conflicts;
          v.work = next;
        }
      }
      const sig = JSON.stringify(results);
      if (sig === state.sig && !state.error) return;
      v.refs[section] = results;
      state.sig = sig;
      state.error = null;
      changed = true;
      if (section === "branches" && v.refsBranch && !results.some(b => b.remote === v.remoteBranches && b.name === v.refsBranch)) v.refsBranch = null;
      if (section === "stashes" && v.sel && v.tab === "refs" && v.refsSection === section) {
        const moved = results.find(s => s.ref === v.refsStash && s.hash === v.sel) ?? results.find(s => s.hash === v.sel);
        if (moved) v.refsStash = moved.ref;
        else v.clearSel();
      }
    } catch (error) {
      if (v.context !== context || v.refsReads !== refsReads) return;
      v.refs[section] = [];
      state.error = String(error?.message ?? error);
      changed = true;
      if (v.tab === "refs" && v.refsSection === section) {
        if (section === "branches") v.refsBranch = null;
        if (section === "stashes" && v.sel) v.clearSel();
      }
    } finally {
      state.loading = false;
      if (state.pending && v.refsReads === refsReads && v.tab === "refs" && v.refsSection === section) {
        state.pending = false;
        loadRefs(v, cx, true);
      }
      if (changed) cx.notify();
    }
  });
}

async function readRefsSection(section, git) {
  if (section === "branches") {
    const [branches, merged] = await Promise.all([
      git(["for-each-ref", "--sort=-committerdate", `--format=${BRANCH_FORMAT}`, "refs/heads", "refs/remotes"]),
      git(["for-each-ref", "--merged", "HEAD", "--format=%(refname:lstrip=2)", "refs/heads"]),
    ]);
    if (branches.code !== 0) throw new Error(branches.stderr.trim() || `git exited with ${branches.code}`);
    return parseBranches(branches.stdout, new Set(lines(merged.code === 0 ? merged.stdout : "")));
  }
  if (section === "tags") {
    const tags = await git(["for-each-ref", "--sort=-creatordate", `--format=${TAG_FORMAT}`, "refs/tags"]);
    if (tags.code !== 0) throw new Error(tags.stderr.trim() || `git exited with ${tags.code}`);
    return parseTags(tags.stdout);
  }
  if (section === "stashes") {
    const stashes = await git(["stash", "list", "-n", "100", "--format=%gd%x1f%H%x1f%cr%x1f%gs"]);
    return stashes.code === 0 ? parseStashes(stashes.stdout) : [];
  }
  const reflog = await git(["reflog", "-n", "100", "--format=%H%x1f%gd%x1f%gs%x1f%cr"]);
  return reflog.code === 0 ? parseReflog(reflog.stdout) : [];
}

const HASH = /^[0-9a-f]{40,64}$/,
  STASH_REF = /^stash@\{\d+\}$/;

// `git stash push --include-untracked [-m <msg>]`: moves the changes (untracked files too) into a
// new stash entry. Nothing is lost: Apply or Pop brings them back.
function stashChanges(v, cx) {
  const block = v.writeBlock();
  if (block) return v.refuse(block, cx);
  if (v.work?.changed === 0) return v.refuse("Nothing to stash: the working tree is clean", cx);
  const msg = v.stashMsg.value().trim();
  v.op("Stash changes", ["stash", "push", "--include-untracked", ...(msg ? ["-m", msg] : [])], cx, "git", {
    done: (r) => {
      // Git exits 0 when it found nothing it can stash (e.g. only an unstashable submodule change).
      if (/No local changes to save/.test(`${r.stdout}\n${r.stderr}`))
        v.note = { ok: false, text: "Nothing was stashed: git found no local changes to save" };
      else v.stashMsg.set_value("");
    },
  });
}

// `git stash apply <hash>`: the stash is named by its commit, so a list that shifted since it was
// read cannot make this apply another one. The stash entry stays; git refuses to overwrite local changes.
function applyStash(v, s, cx) {
  const block = v.writeBlock();
  if (block) return v.refuse(block, cx);
  if (!HASH.test(s.hash)) return;
  v.op(`Apply ${s.ref}`, ["stash", "apply", s.hash], cx);
}

// The two-click key of Pop and Drop names the entry and its commit, so arming one never arms another
// (two entries can hold the same commit).
const stashKey = (verb, s) => `${verb}:${s.ref}:${s.hash}`;

// Pop and Drop remove a stash entry: two clicks, and only while that entry is still the stash that was
// clicked (its index can shift when another stash is pushed or dropped). The success note stays until
// dismissed and carries `git stash store <hash>`, which puts the entry back.
function removeStash(v, s, cx, verb) {
  const block = v.writeBlock();
  if (block) return v.refuse(block, cx);
  if (!HASH.test(s.hash) || !STASH_REF.test(s.ref)) return;
  if (!v.confirm(stashKey(verb, s), cx)) return;
  v.op(`${verb === "pop" ? "Pop" : "Drop"} ${s.ref}`, ["stash", verb, s.ref], cx, "git", {
    check: async (run) => {
      const r = await run(["rev-parse", "--verify", "--quiet", s.ref]);
      return r.code === 0 && r.stdout.trim() === s.hash
        ? null
        : `${s.ref} is no longer the stash you picked: reload and pick it again`;
    },
    ok: `${verb === "pop" ? "Popped" : "Dropped"} ${s.ref}. To bring the entry back: git stash store ${s.hash}`,
    keep: true,
  });
}

// `git branch -m -- <old> <new>`: lowercase -m refuses to overwrite an existing branch. The new name
// is checked like any other (validRefName, then `git check-ref-format`).
function renameBranch(v, b, cx) {
  const block = v.writeBlock();
  if (block) return v.refuse(block, cx);
  const name = v.branchName.value().trim();
  if (!validRefName(name)) return v.refuse(NAME_HELP, cx);
  if (name === b.name) return v.refuse(`${b.name} already has that name`, cx);
  v.op(`Rename ${b.name}`, ["branch", "-m", "--", b.name, name], cx, "git", {
    check: async (run) =>
      (await run(["check-ref-format", `refs/heads/${name}`])).code === 0
        ? null
        : `"${name}" is not a valid branch name`,
    ok: `Renamed ${b.name} to ${name}`,
    done: () => {
      v.branchName.set_value("");
      v.refsBranch = name;
    },
  });
}

// `git branch -d -- <name>` for a branch merged into HEAD and not ahead of its upstream, `-D` for one
// that is unmerged (its commits then stay only in the reflog) or merged into HEAD but ahead of its
// upstream (where `-d` always refuses). Never the current one, two clicks, and only while it still
// points where the list said; a merged one deleted with `-D` must also still be in HEAD. The success
// note keeps the hash and the command that recreates the branch.
function deleteBranch(v, b, cx) {
  const block = v.writeBlock();
  if (block) return v.refuse(block, cx);
  if (b.current || !HASH.test(b.hash)) return;
  if (!v.confirm(delKey(b), cx)) return;
  const force = needsForce(b);
  v.op(`Delete ${b.name}`, ["branch", force ? "-D" : "-d", "--", b.name], cx, "git", {
    check: async (run) => {
      const r = await run(["rev-parse", "--verify", "--quiet", `refs/heads/${b.name}`]);
      if (!(r.code === 0 && r.stdout.trim() === b.hash))
        return `${b.name} has moved since the list was read: reload and pick it again`;
      if (b.merged && force) {
        const m = await run(["merge-base", "--is-ancestor", b.hash, "HEAD"]);
        if (m.code !== 0) return `${b.name} is no longer merged into HEAD: reload and pick it again`;
      }
      return null;
    },
    ok: `Deleted ${b.merged ? "" : "unmerged "}branch ${b.name} (was ${b.hash}). To restore it: git branch ${b.name} ${b.hash}`,
    keep: true,
    done: () => {
      v.refsBranch = null;
    },
  });
}

// Read-only: opens the Graph tab with the commit selected and centered (or the not-in-loaded-graph note).
function showInGraph(v, hash, cx) {
  if (!HASH.test(hash)) return;
  v.setTab("graph", cx);
  v.jumpTo(hash, cx);
}

// Header controls while this tab shows: the four lists with their counts, the stash controls under
// Stashes, and a reload.
export function refsToolbar(v, t) {
  return [
    ...SECTIONS.map(([id, label]) =>
      v.button(
        `gg-refs-${id}`,
        v.refs[id].length ? `${label} ${v.refs[id].length}` : label,
        (cx) => setRefsSection(v, id, cx),
        t,
        { tone: v.refsSection === id ? t.accent : null, icon: SECTION_ICON[id] },
      ),
    ),
    div().flex_1(),
    ...(v.refsSection === "stashes"
      ? [
          v.field("gg-stash-msg", v.stashMsg, t).w(220),
          v.button("gg-stash-push", "Stash changes", (cx) => stashChanges(v, cx), t, {
            disabled: !v.root || Boolean(v.busy) || v.work?.changed === 0,
            icon: "archive",
          }),
        ]
      : []),
    v.button(
      "gg-refs-reload",
      "Reload",
      (cx) => loadRefs(v, cx, true),
      t,
      { disabled: Boolean(v.refsReads[v.refsSection]?.loading) || !v.root, icon: "reload" },
    ),
  ];
}

const cell = (width, t, text, color, mono) =>
  div()
    .w(width)
    .flex_none()
    .truncate()
    .text_size(12)
    .when(Boolean(mono), (e) => e.font_family(mono))
    .text_color(color ?? t.dim)
    .child(text);

const rowBase = () => h_flex().w_full().h(ROW).flex_none().px(14).gap(10).items_center();

function branchRow(v, b, t, mono) {
  const picked = v.refsBranch === b.name;
  return rowBase()
    .id(`gg-ref-branch-${b.name}`)
    .cursor_pointer()
    .border_l(2)
    .border_color(picked ? t.accent : alpha(t.accent, "00"))
    .when(b.current, (e) => e.bg(alpha(t.accent, "18")))
    .when(picked, (e) => e.bg(t.selected))
    .hover((s) => s.bg(t.hover))
    .child(
      div()
        .w(14)
        .flex_none()
        .text_color(t.accent)
        .child(b.current ? "●" : ""),
    )
    .child(
      div()
        .w(v.wide ? 220 : 150)
        .flex_none()
        .truncate()
        .font_family(mono)
        .text_size(13)
        .text_color(t.foreground)
        .when(b.current, (e) => e.font_semibold())
        .child(b.name),
    )
    .child(
      h_flex()
        .w(v.wide ? 250 : 140)
        .flex_none()
        .gap(6)
        .items_center()
        .child(
          div()
            .min_w(0)
            .truncate()
            .text_size(12)
            .text_color(b.upstream ? t.muted : t.dim)
            .child(b.remote ? (b.locals.join(", ") || "not tracked") : (b.upstream || "no upstream")),
        )
        .when(b.gone, (e) => e.child(v.pill("gone", t.ansi1).h(18).px(5).text_size(11)))
        .when(b.ahead > 0, (e) => e.child(v.pill(`↑${b.ahead}`, t.ansi2).h(18).px(5).text_size(11)))
        .when(b.behind > 0, (e) => e.child(v.pill(`↓${b.behind}`, t.ansi3).h(18).px(5).text_size(11))),
    )
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(b.subject))
    .when(b.merged && !b.current, (e) => e.child(v.pill("merged", t.ansi5).h(18).px(5).text_size(11)))
    .when(v.wide, (e) => e.child(cell(60, t, b.short, null, mono)).child(cell(105, t, b.when)));
}

function tagRow(v, g, t, mono) {
  return rowBase()
    .id(`gg-ref-tag-${g.name}`)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .child(
      div()
        .w(v.wide ? 220 : 150)
        .flex_none()
        .truncate()
        .font_family(mono)
        .text_size(13)
        .text_color(t.ansi3)
        .child(g.name),
    )
    .child(
      div()
        .w(78)
        .flex_none()
        .child(g.annotated ? v.pill("annotated", t.ansi5).h(18).px(5).text_size(11) : div()),
    )
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(g.subject))
    .when(v.wide, (e) => e.child(cell(60, t, g.short, null, mono)).child(cell(105, t, g.when)));
}

function stashRow(v, s, t, mono) {
  const picked = v.sel === s.hash && v.refsStash === s.ref;
  return rowBase()
    .id(`gg-ref-stash-${s.ref}-${s.hash}`)
    .cursor_pointer()
    .border_l(2)
    .border_color(picked ? t.accent : alpha(t.accent, "00"))
    .when(picked, (e) => e.bg(t.selected))
    .hover((s2) => s2.bg(t.hover))
    .child(cell(90, t, s.ref, t.accent, mono))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(s.message))
    .when(v.wide, (e) => e.child(cell(60, t, s.short, null, mono)))
    .child(cell(105, t, s.when));
}

function reflogRow(v, r, t, mono) {
  return rowBase()
    .id(`gg-reflog-${r.ref}-${r.hash}`)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .child(cell(90, t, r.ref, t.dim, mono))
    .child(cell(60, t, r.short, t.dim, mono))
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(r.message))
    .child(cell(105, t, r.when));
}

const RENDER = { branches: branchRow, tags: tagRow, stashes: stashRow, reflog: reflogRow };

// Actions on the open stash, between the list and its diff.
function stashBar(v, t, mono, s) {
  const pop = v.armed === stashKey("pop", s),
    drop = v.armed === stashKey("drop", s);
  return h_flex()
    .h(44)
    .flex_none()
    .px(14)
    .gap(8)
    .items_center()
    .border_t(1)
    .border_color(t.border)
    .child(div().flex_none().font_family(mono).text_size(12).text_color(t.accent).child(s.ref))
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_size(12)
        .text_color(t.dim)
        .child("Apply keeps it · Pop applies and removes it · Drop removes it"),
    )
    .child(
      v.small(
        "gg-stash-apply",
        "Apply",
        guarded(v, (cx) => applyStash(v, s, cx)),
        t,
        null,
        { icon: "check" },
      ),
    )
    .child(
      v.small(
        "gg-stash-pop",
        pop ? "Click again to pop" : "Pop",
        guarded(v, (cx) => removeStash(v, s, cx, "pop")),
        t,
        pop ? t.ansi1 : null,
        { icon: "restore" },
      ),
    )
    .child(
      v.small(
        "gg-stash-drop",
        drop ? "Click again to drop" : "Drop",
        guarded(v, (cx) => removeStash(v, s, cx, "drop")),
        t,
        drop ? t.ansi1 : null,
        { icon: "trash" },
      ),
    );
}

// Actions on the open branch, under the list: show it in the graph, switch to it, rename it, or delete it.
function branchBar(v, t, mono, b) {
  const del = v.armed === delKey(b);
  return h_flex()
    .h(44)
    .flex_none()
    .px(14)
    .gap(8)
    .items_center()
    .border_t(1)
    .border_color(t.border)
    .child(div().flex_none().max_w(260).truncate().font_family(mono).text_size(12).text_color(t.accent).child(b.name))
    .child(v.field("gg-branch-new", v.branchName, t).w(200))
    .child(
      v.small(
        "gg-branch-rename",
        "Rename",
        guarded(v, (cx) => renameBranch(v, b, cx)),
        t,
        null,
        { icon: "rename" },
      ),
    )
    .child(div().flex_1())
    .child(
      v.small(
        "gg-branch-graph",
        "Show in graph",
        guarded(v, (cx) => showInGraph(v, b.hash, cx)),
        t,
        null,
        { icon: "graph" },
      ),
    )
    .when(!b.current, (e) =>
      e.child(
        v.small(
          "gg-branch-switch",
          "Switch",
          guarded(v, (cx) => switchBranch(v, b.name, cx)),
          t,
          null,
          { icon: "checkout" },
        ),
      ),
    )
    .when(!b.current, (e) =>
      e.child(
        v.small(
          "gg-branch-delete",
          del
            ? b.merged
              ? "Click again to delete"
              : "Click again to delete unmerged"
            : b.merged
              ? "Delete (merged)"
              : "Delete (unmerged)",
          guarded(v, (cx) => deleteBranch(v, b, cx)),
          t,
          del ? t.ansi1 : null,
          { icon: "trash" },
        ),
      ),
    );
}

function branchFilters(v, t) {
  const branches = v.refs.branches;
  const count = branches.filter(b => b.remote).length;
  const group = (remote, label) => v.small(remote ? "gg-group-remotes" : "gg-group-local", label, cx => {
    v.remoteBranches = remote;
    v.refsBranch = null;
    v.armed = null;
    cx.notify();
  }, t, v.remoteBranches === remote ? t.accent : null);
  return h_flex().h(40).flex_none().px(14).gap(8).items_center()
    .child(group(false, "Local " + (branches.length - count)))
    .child(group(true, "Remotes " + count))
    .child(div().flex_1())
    .child(v.field("gg-branch-search", v.branchSearch, t).w(180))
    .child(v.small("gg-refs-fetch", "Fetch all", cx => fetchAll(v, cx), t, null,
      { icon: "fetch", disabled: !v.root || Boolean(v.busy), tip: "Fetch all remotes and prune stale tracking refs" }));
}

function remoteBar(v, t, b) {
  const target = b.locals[0];
  const name = target ?? b.name.slice(b.name.indexOf("/") + 1);
  const conflict = !target && v.refs.branches.some(row => !row.remote && row.name === name);
  const ambiguous = b.locals.length > 1;
  const label = conflict ? "Local name in use" : ambiguous ? "Choose under Local" : target ? "Switch" : "Create & track";
  const tip = conflict ? name + " exists and does not track this branch" :
    ambiguous ? b.locals.join(", ") : (target ? "Switch to " : "Create local branch ") + name;
  return h_flex().h(44).flex_none().px(14).gap(8).items_center().border_t(1).border_color(t.border)
    .child(div().flex_1().truncate().text_color(t.accent).child(b.name))
    .child(v.small("gg-copy-remote", "Copy", cx => cx.write_to_clipboard(b.name), t, null, { icon: "copy" }))
    .child(v.small("gg-remote-graph", "Show in graph", cx => showInGraph(v, b.hash, cx), t, null, { icon: "graph" }))
    .child(v.small("gg-track", label, cx => checkoutRemote(v, b, cx), t, t.accent,
      { icon: "checkout", tip, disabled: Boolean(v.busy) || ambiguous || conflict }));
}

export function refsPanel(v, t, mono) {
  const section = v.refsSection,
    state = v.refsReads[section];
  const query = section === "branches" ? v.branchSearch.value().trim().toLowerCase() : "";
  const items = section === "branches"
    ? v.refs.branches.filter(b => b.remote === v.remoteBranches && b.name.toLowerCase().includes(query))
    : v.refs[section];
  const noRows = section === "branches" && v.remoteBranches ? "No remote branches. Try Fetch all." : EMPTY[section];
  const empty = state?.error ?? (!v.root ? "Not a git repository" : state?.loading ? "Loading…" :
    query ? "No matching branches" : noRows);
  const open = section === "stashes" && v.sel ? items.find((s) => s.ref === v.refsStash && s.hash === v.sel) : null;
  const openBranch = section === "branches" && v.refsBranch ? items.find((b) => b.name === v.refsBranch) : null;
  // Two stash entries can hold the same commit (`git stash store`), so a stash is keyed by its entry, `stash@{n}`.
  // A branch is keyed by its (unique) name.
  const key =
    section === "stashes" ? (i) => items[i].ref : section === "branches" ? (i) => items[i].name : (i) => String(i);
  const listId = section === "branches" && v.remoteBranches ? "gg-refs-list-remotes" : `gg-refs-list-${section}`;
  const list = v_virtual_list(listId, items.length, ROW, key, (range) =>
    items.slice(range.start, range.end).map((x) => RENDER[section](v, x, t, mono)),
  ).size_full();
  return v_flex()
    .flex_1()
    .min_h(0)
    .when(section === "branches", e => e.child(branchFilters(v, t)))
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        // No handlers inside the renderer: a stash or a branch opens through the list's on_item_click.
        .child(
          section === "stashes"
            ? list.on_item_click((ref, cx) => {
                const hash = items.find((s) => s.ref === ref)?.hash;
                if (!hash || v.blocked()) return;
                // Another entry that holds the open commit: move to it instead of closing the panel.
                if (v.sel === hash && v.refsStash !== ref) {
                  v.refsStash = ref;
                  if (v.armed && /^(pop|drop):/.test(v.armed)) v.armed = null;
                  cx.notify();
                  return;
                }
                v.select(hash, cx);
                v.refsStash = v.sel === hash ? ref : null;
              })
            : section === "branches"
              ? list.on_item_click((name, cx) => {
                  if (!v.blocked()) toggleBranch(v, name, cx);
                })
              : section === "tags" || section === "reflog"
                ? list.on_item_click((i, cx) => {
                    const hash = items[Number(i)]?.hash;
                    if (hash && !v.blocked()) showInGraph(v, hash, cx);
                  })
                : list,
        )
        .child(Scrollbar.vertical(listId).viewport_from_layout().absolute().inset_0())
        .when(!items.length, (e) => e.child(v.emptyState(empty, state?.error ? t.ansi1 : t.dim, t))),
    )
    .child(
      h_flex()
        .h(34)
        .flex_none()
        .px(14)
        .items_center()
        .border_t(1)
        .border_color(t.border)
        .text_size(12)
        .text_color(t.dim)
        .child(
          `${items.length} ${NOUN[section][items.length === 1 ? 0 : 1]}${
            section === "stashes"
              ? " · click one to see its changes"
              : section === "branches"
                ? v.remoteBranches ? " · cached remote refs · Fetch all to update" : " · click one to switch, rename or delete it"
                : section === "reflog"
                  ? " · most recent 100 · click one to show it in the graph"
                  : " · click one to show it in the graph"
          }`,
        ),
    )
    .when(Boolean(openBranch), (e) => e.child(openBranch.remote ? remoteBar(v, t, openBranch) : branchBar(v, t, mono, openBranch)))
    .when(Boolean(open), (e) => e.child(stashBar(v, t, mono, open)))
    .when(Boolean(open), (e) =>
      e.child(v.detailPanel(t, mono, { hash: open.hash, short: open.short, parents: [], refs: [] })),
    );
}
