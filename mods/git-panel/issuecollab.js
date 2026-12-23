// The collaboration layer of the Issues tab (Issue #3, Phase 3): dependency links parsed from an
// issue body, one-click dispatch of an issue as a task message to a live agent pane (with a
// two-click confirmation and a JSONL ledger), and the cross-repository "Mine" inbox backed by
// `gh search issues`. Self-contained: no other DIY mod is imported.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, appHome, exec, hc, readTextFile, writeTextFile } from "herdr";
import { confirmAction, refuse } from "./ops.js";
import {
  describeGhError,
  ghFailure,
  issueRepoFromUrl,
  normalizeIssue,
  parseTaskProgress,
  selectIssue,
} from "./issues.js";

const MINE_FIELDS = "number,title,state,author,labels,assignees,updatedAt,url,repository";
const FRESH_MS = 60000;
const BODY_LIMIT = 1200;
const LEDGER_FILE = "data/issue-dispatch.jsonl";

const str = (x) => (typeof x === "string" ? x : "");

const repoSlugOf = (d) => {
  const repo = issueRepoFromUrl(d?.url);
  return repo ? `${repo.host}/${repo.owner}/${repo.repo}` : "";
};

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit-tested in tests/issues-panel.cjs)

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const TASK_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\](?:\s|$)/;

function fenceStart(line) {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  // A backtick fence's info string cannot contain a backtick (CommonMark).
  if (m[1][0] === "`" && m[2].includes("`")) return null;
  return { char: m[1][0], len: m[1].length };
}

function fenceEnd(line, fence) {
  const m = FENCE_CLOSE.exec(line);
  return Boolean(m && m[1][0] === fence.char && m[1].length >= fence.len);
}

const PARENT_RE = [/parent:\s*#(\d+)/gi, /part\s+of\s+#(\d+)/gi, /父任务[:：\s]*#(\d+)/g];
const BLOCKED_RE = [
  /(?:blocked\s+by|depends\s+on|waits?\s+(?:for|on))\s+#(\d+)/gi,
  /(?:阻塞于|依赖|等待)[:：\s]*#(\d+)/g,
];

// Dependency links named in an issue body. Fenced code blocks are ignored and self-references
// (the issue's own number) are dropped. `parent` and `blockedBy` are deduped numbers; `subtasks`
// keeps the first checklist mention of each number with its checkbox state.
export function parseIssueLinks(body, selfNumber = null) {
  const self = selfNumber === null || selfNumber === undefined ? null : Number(selfNumber);
  const parent = [],
    blockedBy = [],
    subtasks = [];
  const parentSeen = new Set(),
    blockedSeen = new Set(),
    taskSeen = new Set();
  let fence = null;
  const lines = String(body ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const pushUnique = (list, seen, raw) => {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0 || n === self || seen.has(n)) return;
    seen.add(n);
    list.push(n);
  };
  for (const line of lines) {
    if (fence) {
      if (fenceEnd(line, fence)) fence = null;
      continue;
    }
    const open = fenceStart(line);
    if (open) {
      fence = open;
      continue;
    }
    for (const re of PARENT_RE) for (const m of line.matchAll(re)) pushUnique(parent, parentSeen, m[1]);
    for (const re of BLOCKED_RE) for (const m of line.matchAll(re)) pushUnique(blockedBy, blockedSeen, m[1]);
    const task = TASK_ITEM.exec(line);
    if (!task) continue;
    const ref = /#(\d+)/.exec(line.slice(task[0].length));
    if (!ref) continue;
    const n = Number(ref[1]);
    if (!Number.isSafeInteger(n) || n <= 0 || n === self || taskSeen.has(n)) continue;
    taskSeen.add(n);
    subtasks.push({ number: n, done: task[1].toLowerCase() === "x" });
  }
  return { parent, blockedBy, subtasks };
}

// A compact plain-text task prompt for an agent pane: header with repo slug and number, URL,
// checklist progress when the body has tasks, and the body trimmed and clipped.
export function formatDispatchMessage(d, slug) {
  const repo = slug || repoSlugOf(d);
  const n = d?.number;
  const title = str(d?.title).trim() || "(untitled)";
  const url = str(d?.url).trim();
  const raw = String(d?.body ?? "").replace(/\r\n?/g, "\n");
  const progress = parseTaskProgress(raw);
  const trimmed = raw.trim();
  const excerpt = trimmed.length > BODY_LIMIT ? `${trimmed.slice(0, BODY_LIMIT).trimEnd()}…` : trimmed;
  const lines = [`[${repo}#${n}] ${title}`, `URL: ${url}`];
  if (progress.total > 0) lines.push(`Tasks: ${progress.done}/${progress.total} done`);
  if (excerpt) lines.push("", excerpt);
  return lines.join("\n");
}

// Live agent panes that can receive a dispatch. Tolerates missing or malformed entries.
export function dispatchTargets(agentList) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(agentList) ? agentList : []) {
    if (!raw || typeof raw !== "object") continue;
    const address = str(raw.address).trim();
    if (!address || seen.has(address)) continue;
    seen.add(address);
    const title = str(raw.title);
    const name = str(raw.name) || str(raw.tab_name) || str(raw.pane_name) || title;
    out.push({ address, name, status: str(raw.status), title, cwd: str(raw.cwd) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Dispatch state and ledger

function liveAgents() {
  try {
    return typeof agents === "function" ? agents() : [];
  } catch {
    return [];
  }
}

// Best-effort JSONL append. `opts.append(line, record)` may supply a custom sink; otherwise the
// app home's file APIs are used (read-modify-write, atomic and free of shell quoting issues). Any
// failure returns `{ ok: false, text }` and never throws, so the dispatch still stands.
export async function appendDispatchLedger(record, opts = {}) {
  try {
    const home =
      typeof opts.appHome === "function"
        ? opts.appHome()
        : typeof appHome === "function"
          ? appHome()
          : "";
    const line = `${JSON.stringify(record)}\n`;
    const path = home ? `${String(home).replace(/[\\/]+$/, "")}/${LEDGER_FILE}` : null;
    if (typeof opts.append === "function") {
      await opts.append(line, record);
      return { ok: true, path };
    }
    if (!path) return { ok: false, text: "app home unavailable" };
    const write =
      typeof opts.writeTextFile === "function"
        ? opts.writeTextFile
        : typeof writeTextFile === "function"
          ? writeTextFile
          : null;
    const read =
      typeof opts.readTextFile === "function"
        ? opts.readTextFile
        : typeof readTextFile === "function"
          ? readTextFile
          : null;
    if (!write || !read) return { ok: false, text: "ledger file access unavailable" };
    const existing = await read(path);
    await write(path, (existing ?? "") + line, existing ?? null);
    return { ok: true, path };
  } catch (e) {
    return { ok: false, text: String(e?.message ?? e) };
  }
}

// Sends the issue as a task message to one agent pane after the shared two-click confirmation.
// The first click arms `issue-dispatch:<slug>#<n>:<address>`; only a second click on the same
// issue and target sends. Refuses without a target or a repository, and never fails the dispatch
// when the ledger append fails.
export function dispatchIssue(v, d, targetAddress, cx, opts = {}) {
  const address = str(targetAddress).trim();
  if (!address) {
    refuse(v, "Select an agent pane to dispatch this issue", cx);
    return;
  }
  if (!issueRepoFromUrl(d?.url)) {
    refuse(v, "Cannot read this issue's repository: reload it first", cx);
    return;
  }
  const slug = repoSlugOf(d);
  const n = d?.number;
  const key = `issue-dispatch:${slug}#${n}:${address}`;
  if (!confirmAction(v, key, cx)) return;
  const send =
    typeof opts.send === "function"
      ? opts.send
      : typeof hc === "function"
        ? (to, text) => hc(["send", to, text])
        : null;
  if (!send) {
    refuse(v, "Herdr messaging (hc) is unavailable", cx);
    return;
  }
  const message = formatDispatchMessage(d, slug);
  cx.spawn(async (cx2) => {
    const time = Date.now();
    try {
      const result = await send(address, message);
      if (result && typeof result.code === "number" && result.code !== 0) {
        const why = String(result.stderr || result.stdout || `hc send exited with ${result.code}`)
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .pop();
        throw new Error(why || `hc send exited with ${result.code}`);
      }
      const messageId =
        result?.messageId ??
        result?.id ??
        `${time}-${Math.random().toString(36).slice(2, 10)}`;
      const ledger = await appendDispatchLedger(
        {
          time,
          type: "dispatch",
          issue: n,
          repo: slug,
          url: d?.url ?? "",
          recipient: address,
          title: d?.title ?? "",
          messageId,
        },
        opts,
      );
      const base = `Dispatched #${n} to ${address}`;
      const mine = (v.note = {
        ok: true,
        text: ledger.ok ? base : `${base} · ledger not saved${ledger.text ? `: ${ledger.text}` : ""}`,
      });
      const timer = cx2?.timer ?? cx?.timer;
      timer?.after?.(5000, (cx3) => {
        if (v.note === mine) {
          v.note = null;
          cx3?.notify?.();
        }
      });
    } catch (e) {
      v.note = { ok: false, text: `Dispatch failed: ${e?.message ?? e}` };
    } finally {
      cx2?.notify?.();
    }
  });
  cx?.notify?.();
}

// ---------------------------------------------------------------------------------------------
// Cross-repository "Mine" inbox

// `gh search issues` for the user's assigned issues or mentions across repositories. Cached for
// FRESH_MS; a reply that arrives after the scope/context changed or a newer request started is
// dropped, and errors use the same explanations as the repository issue list.
export function loadMineIssues(v, cx, force = false) {
  if (v.issueMineLoading) return;
  if (!force && v.issueMineAt && Date.now() - v.issueMineAt < FRESH_MS) return;
  const scope = v.issueMineScope === "mentions" ? "mentions" : "assigned";
  const currentScope = () => (v.issueMineScope === "mentions" ? "mentions" : "assigned");
  const flag = scope === "mentions" ? "--mentions" : "--assignee";
  const args = ["search", "issues", flag, "@me", "--state", "open", "--limit", "50", "--json", MINE_FIELDS];
  const context = v.context,
    on = v.on;
  v.issueMineSeq = (v.issueMineSeq ?? 0) + 1;
  const seq = v.issueMineSeq;
  v.issueMineLoading = true;
  v.issueMineError = null;
  cx.spawn(async (cx) => {
    try {
      const r = await exec("gh", args, { on, timeout: 60000 });
      if (v.issueMineSeq !== seq || v.context !== context || currentScope() !== scope) return;
      if (r.code !== 0) throw new Error(ghFailure(r));
      const parsed = JSON.parse(r.stdout);
      if (!Array.isArray(parsed)) throw new Error("gh returned an unexpected issue list");
      v.issueMine = parsed.map(normalizeIssue);
      v.issueMineAt = Date.now();
    } catch (e) {
      if (v.issueMineSeq === seq && v.context === context && currentScope() === scope) {
        v.issueMine = [];
        v.issueMineAt = 0;
        v.issueMineError = describeGhError(e);
      }
    } finally {
      if (v.issueMineSeq === seq) {
        v.issueMineLoading = false;
        cx.notify();
      }
    }
  });
  cx.notify();
}

// ---------------------------------------------------------------------------------------------
// Collaboration state

export function initIssueCollab(v) {
  if (v.issueScope !== "mine") v.issueScope = "repo";
  if (v.issueMineScope !== "mentions") v.issueMineScope = "assigned";
  v.issueMine = [];
  v.issueMineLoading = false;
  v.issueMineError = null;
  v.issueMineAt = 0;
  v.issueMineSeq = 0;
  v.issueDispatchTarget = null;
}

export function resetIssueCollab(v) {
  if (v.issueScope !== "mine") v.issueScope = "repo";
  if (v.issueMineScope !== "mentions") v.issueMineScope = "assigned";
  v.issueMine = [];
  v.issueMineLoading = false;
  v.issueMineError = null;
  v.issueMineAt = 0;
  // Invalidate a Mine read still in flight so it cannot paint the previous context.
  v.issueMineSeq = (v.issueMineSeq ?? 0) + 1;
  v.issueDispatchTarget = null;
}

export function clearIssueCollab(v) {
  v.issueDispatchTarget = null;
  if (String(v.armed ?? "").startsWith("issue-dispatch:")) v.armed = null;
}

// ---------------------------------------------------------------------------------------------
// UI builders

function linkLabel(text, t) {
  return div().flex_none().text_size(12).text_color(t.dim).font_semibold().child(text);
}

function linkChip(v, id, text, color, t, number) {
  return div()
    .id(id)
    .flex_none()
    .h(20)
    .px(6)
    .flex()
    .items_center()
    .rounded(4)
    .border_1()
    .border_color(t.border)
    .text_size(12)
    .text_color(color)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => {
      if (v.blocked?.() ?? false) return;
      cx?.stop_propagation?.();
      selectIssue(v, number, cx);
    })
    .child(text);
}

// Compact dependency chips under the issue detail: Parent, Blocked by and Subtasks (done/total).
// Each `#N` chip opens that issue in the current repository. Returns null when the body has none.
export function issueLinksBar(v, d, t) {
  const links = parseIssueLinks(d?.body, d?.number);
  const { parent, blockedBy, subtasks } = links;
  if (!parent.length && !blockedBy.length && !subtasks.length) return null;
  const children = [];
  if (parent.length) {
    children.push(linkLabel("Parent", t));
    for (const n of parent)
      children.push(linkChip(v, `gg-issue-link-parent-${n}`, `#${n}`, t.accent, t, n));
  }
  if (blockedBy.length) {
    children.push(linkLabel("Blocked by", t));
    for (const n of blockedBy)
      children.push(linkChip(v, `gg-issue-link-blocked-${n}`, `#${n}`, t.ansi1, t, n));
  }
  if (subtasks.length) {
    const done = subtasks.filter((s) => s.done).length;
    children.push(linkLabel(`Subtasks (${done}/${subtasks.length})`, t));
    for (const s of subtasks)
      children.push(
        linkChip(
          v,
          `gg-issue-link-sub-${s.number}`,
          s.done ? `✓ #${s.number}` : `#${s.number}`,
          s.done ? t.ansi2 : t.muted,
          t,
          s.number,
        ),
      );
  }
  return h_flex()
    .id("gg-issue-links")
    .flex_none()
    .w_full()
    .gap(6)
    .items_center()
    .flex_wrap()
    .children(children);
}

const targetLabel = (a) => {
  const name = a.name || a.title || "";
  return name && name !== a.address ? `${name} · ${a.address}` : a.address;
};

// Dispatch row of the issue detail: cycle a live agent pane, Dispatch (two clicks, the armed
// button names the address), or copy the task prompt. Shows "No live agents" when none are live.
export function issueDispatchBar(v, d, t) {
  if (!d || d.error) return null;
  const targets = dispatchTargets(liveAgents());
  const copyPrompt = (cx) => {
    if (v.blocked?.() ?? false) return;
    const message = formatDispatchMessage(d, repoSlugOf(d));
    try {
      cx?.write_to_clipboard?.(message);
    } catch {
      // Clipboard failures must not break the detail panel.
    }
    const mine = (v.note = { ok: true, text: "Copied dispatch prompt" });
    cx?.timer?.after?.(3000, (cx2) => {
      if (v.note === mine) {
        v.note = null;
        cx2?.notify?.();
      }
    });
    cx?.notify?.();
  };
  const copyButton = () =>
    v.small(
      "gg-issue-dispatch-copy",
      "Copy prompt",
      copyPrompt,
      t,
      null,
      { icon: "copy", tip: "Copy the task prompt to the clipboard" },
    );
  if (!targets.length) {
    return h_flex()
      .id("gg-issue-dispatch")
      .flex_none()
      .w_full()
      .gap(8)
      .items_center()
      .flex_wrap()
      .child(linkLabel("Dispatch", t))
      .child(div().flex_none().text_size(12).text_color(t.dim).child("No live agents"))
      .child(copyButton());
  }
  const current = targets.find((a) => a.address === v.issueDispatchTarget) ?? null;
  const slug = repoSlugOf(d);
  const key = current ? `issue-dispatch:${slug}#${d?.number}:${current.address}` : "";
  const armed = Boolean(current) && v.armed === key;
  const targetButton = v.small(
    "gg-issue-dispatch-target",
    current ? `Target: ${targetLabel(current)}` : "Choose agent",
    (cx) => {
      const at = targets.findIndex((a) => a.address === v.issueDispatchTarget);
      const next = targets[at < 0 ? 0 : (at + 1) % targets.length];
      v.issueDispatchTarget = next.address;
      if (String(v.armed ?? "").startsWith("issue-dispatch:")) v.armed = null;
      cx?.notify?.();
    },
    t,
    current ? t.accent : null,
    { icon: "down", tip: "Cycle the live agent pane to dispatch to" },
  );
  const sendButton = v.small(
    "gg-issue-dispatch-send",
    armed ? `Click again to send to ${current.address}` : "Dispatch",
    (cx) => {
      if (!current || (v.blocked?.() ?? false)) return;
      dispatchIssue(v, d, current.address, cx);
    },
    t,
    armed ? t.ansi1 : null,
    {
      disabled: !current || Boolean(v.busy),
      tip: current ? `Send this issue to ${current.address}` : "Choose an agent pane first",
    },
  );
  return h_flex()
    .id("gg-issue-dispatch")
    .flex_none()
    .w_full()
    .gap(8)
    .items_center()
    .flex_wrap()
    .child(linkLabel("Dispatch", t))
    .child(targetButton)
    .child(sendButton)
    .child(copyButton())
    .when(armed, (e) =>
      e.child(div().flex_none().text_size(12).text_color(t.ansi1).child(`Sends to ${current.address}`)),
    );
}
