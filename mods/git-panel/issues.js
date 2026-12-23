// The Issues tab of the Git Panel mod (Issue #3, Phase 1): a read-only view of the repository's
// issues through the `gh` CLI. The list is filtered client-side by state, label, assignee and a text
// query; one issue opens lazily in the detail panel with its Markdown body and comments. Quoted `>`
// replies in comments can be folded per comment. Write operations live in issuewrites.js.
// Functions take the GitPanel view as `v` and keep their state on it under the `issue*` names.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Scrollbar, TextView, v_virtual_list } from "gpui-base";
import { exec } from "herdr";
import { ago } from "./prs.js";
import {
  BAR_H,
  initIssueWrites,
  clearIssueWrites,
  hasIssueActions,
  issueSlug,
  issueActionBar,
  issueCommentComposer,
} from "./issuewrites.js";
import {
  initIssueCollab,
  resetIssueCollab,
  clearIssueCollab,
  issueLinksBar,
  issueDispatchBar,
  loadMineIssues,
} from "./issuecollab.js";

const LIST_FIELDS = "number,title,state,author,labels,assignees,updatedAt,comments,url";
const VIEW_FIELDS = "number,title,state,body,author,labels,assignees,createdAt,updatedAt,url,comments";
const ROW = 32,
  FRESH_MS = 60000;
const PANEL_H = 440,
  HEAD_H = 40,
  BODY_H = PANEL_H - HEAD_H - 1;
const MAX_BODY = 16000;

export const ISSUE_STATES = [
  ["open", "Open"],
  ["closed", "Closed"],
  ["all", "All"],
];

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit-tested in tests/issues-panel.cjs)

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const QUOTE_LINE = /^ {0,3}>/;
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

// Counts Markdown task list items (`- [x]`, `- [X]`, `- [ ]`, also `*`/`+`/ordered) outside fenced
// code blocks.
export function parseTaskProgress(body) {
  let done = 0,
    total = 0,
    fence = null;
  for (const line of String(body ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    if (fence) {
      if (fenceEnd(line, fence)) fence = null;
      continue;
    }
    const open = fenceStart(line);
    if (open) {
      fence = open;
      continue;
    }
    const m = TASK_ITEM.exec(line);
    if (!m) continue;
    total++;
    if (m[1].toLowerCase() === "x") done++;
  }
  return { done, total };
}

const asLabelName = (l) => (typeof l === "string" ? l : typeof l?.name === "string" ? l.name : "");
const asLogin = (u) => (typeof u === "string" ? u : typeof u?.login === "string" ? u.login : "");
const labelNames = (issue) => (Array.isArray(issue?.labels) ? issue.labels : []).map(asLabelName).filter(Boolean);
const assigneeLogins = (issue) =>
  (Array.isArray(issue?.assignees) ? issue.assignees : []).map(asLogin).filter(Boolean);

// Client-side filtering on title, `#number`, author login, labels and assignees. Empty/null
// `query`, `label` and `assignee` mean no restriction.
export function filterIssues(items, { query = "", label = null, assignee = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim().toLowerCase();
  return list.filter((issue) => {
    if (!issue) return false;
    const labels = labelNames(issue),
      assignees = assigneeLogins(issue);
    if (label && !labels.includes(label)) return false;
    if (assignee && !assignees.includes(assignee)) return false;
    if (!q) return true;
    const haystack = [
      String(issue.title ?? "").toLowerCase(),
      issue.number === undefined || issue.number === null ? "" : `#${issue.number}`.toLowerCase(),
      asLogin(issue.author).toLowerCase(),
      ...labels.map((l) => l.toLowerCase()),
      ...assignees.map((a) => a.toLowerCase()),
    ];
    return haystack.some((text) => text.includes(q));
  });
}

const byText = (a, b) => {
  const al = a.toLowerCase(),
    bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

// Sorted unique labels and assignees of the loaded issues.
export function collectFacets(items) {
  const labels = new Set(),
    assignees = new Set();
  for (const issue of Array.isArray(items) ? items : []) {
    if (!issue) continue;
    for (const l of labelNames(issue)) labels.add(l);
    for (const a of assigneeLogins(issue)) assignees.add(a);
  }
  return { labels: [...labels].sort(byText), assignees: [...assignees].sort(byText) };
}

const trimBlankLines = (lines) => {
  let start = 0,
    end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  return lines.slice(start, end);
};

// Splits Markdown into top-level `>` quoted blocks and the text around them, so a comment can fold
// its quoted replies. Lines inside fenced code blocks are never treated as quotes. Quote segments
// keep their `>` markers so the Markdown renderer shows them as blockquotes.
export function splitQuotedBlocks(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const segments = [];
  let fence = null,
    text = [],
    quote = [];
  const flushText = () => {
    if (!text.length) return;
    const kept = trimBlankLines(text);
    text = [];
    if (kept.length) segments.push({ type: "text", text: kept.join("\n") });
  };
  const flushQuote = () => {
    if (!quote.length) return;
    segments.push({ type: "quote", text: quote.join("\n") });
    quote = [];
  };
  for (const line of lines) {
    if (fence) {
      flushQuote();
      text.push(line);
      if (fenceEnd(line, fence)) fence = null;
      continue;
    }
    const open = fenceStart(line);
    if (open) {
      flushQuote();
      text.push(line);
      fence = open;
      continue;
    }
    if (QUOTE_LINE.test(line)) {
      flushText();
      quote.push(line);
    } else {
      flushQuote();
      text.push(line);
    }
  }
  flushQuote();
  flushText();
  return segments;
}

// Same-repository issue URL: https://<host>/<owner>/<repo>/issues/<n> (no URL global in a mod,
// matching prwrites.js). Returns { host, owner, repo } or null.
const ISSUE_URL = /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#]|$)/;
export function issueRepoFromUrl(url) {
  const m = ISSUE_URL.exec(String(url ?? ""));
  return m ? { host: m[1], owner: m[2], repo: m[3] } : null;
}

// Turns `gh` errors into something actionable for the missing-CLI, signed-out and no-GitHub-remote
// cases; other failures keep gh's own last lines.
export function describeGhError(error) {
  const text = String(error?.message ?? error ?? "").trim();
  if (!text) return "gh failed";
  if (/ENOENT|not recognized|command not found|no such file|spawn\s+gh/i.test(text))
    return "GitHub CLI (gh) is not installed or not on PATH. Install gh and run `gh auth login`.";
  if (/not a git repository|none of the git remotes|no git remote|no remotes|Could not resolve to a Repository/i.test(text))
    return `No GitHub repository here. Open a repository with a GitHub remote. (${text})`;
  if (/gh auth login|not logged in|authentication|GH_TOKEN|To get started with GitHub|bad credentials|HTTP 401|requires authentication/i.test(text))
    return `Not signed in to GitHub. Run \`gh auth login\` in a terminal. (${text})`;
  return text;
}

const slugOf = (url) => {
  const repo = issueRepoFromUrl(url);
  return repo ? `${repo.host}/${repo.owner}/${repo.repo}` : "";
};

// The repository's short name (`owner/repo`) for the cross-repository Mine list, taken from the
// search result's `repository` field when present and from the issue URL otherwise.
function repoLabel(issue) {
  const r = issue?.repository;
  if (typeof r === "string" && r) return r;
  if (typeof r?.nameWithOwner === "string" && r.nameWithOwner) return r.nameWithOwner;
  const repo = issueRepoFromUrl(issue?.url);
  return repo ? `${repo.owner}/${repo.repo}` : "";
}

export function ghFailure(r) {
  const raw = String(r?.stderr || r?.stdout || "").trim();
  return raw.split(/\r?\n/).slice(-3).join("\n") || `gh exited with ${r?.code ?? "error"}`;
}

// ---------------------------------------------------------------------------------------------
// State and data loading

function clearIssue(v) {
  clearIssueWrites(v);
  clearIssueCollab(v);
  v.issueSel = null;
  v.issueSelSlug = null;
  v.issueSelItem = null;
  v.issueDetail = null;
  v.issueDetailLoading = false;
  v.issueExpandedQuotes = {};
  // Any detail read still in flight belongs to the issue that was open before.
  v.issueDetailSeq = (v.issueDetailSeq ?? 0) + 1;
}

export function resetIssues(v) {
  v.issues = [];
  v.issueError = null;
  v.issueKey = null;
  v.issueAt = 0;
  v.issueLoading = false;
  // Invalidate a list read still in flight so it cannot paint the previous repo or state.
  v.issueSeq = (v.issueSeq ?? 0) + 1;
  v.issueLabel = null;
  v.issueAssignee = null;
  v.issueQuery = "";
  v.issueSearch?.set_value?.("");
  resetIssueCollab(v);
  clearIssue(v);
}

export function initIssues(v) {
  if (!ISSUE_STATES.some(([id]) => id === v.issueState)) v.issueState = "open";
  v.issueSearch = InputState.new({ placeholder: "Search issues" });
  v.issueSearch.on("change", (_e, cx) => {
    v.issueQuery = v.issueSearch.value().trim().toLowerCase();
    cx.notify();
  });
  initIssueWrites(v);
  initIssueCollab(v);
  resetIssues(v);
}

export function normalizeIssue(raw) {
  const { comments: rawComments, ...rest } = raw ?? {};
  return {
    ...rest,
    number: Number(raw?.number),
    title: String(raw?.title ?? ""),
    state: String(raw?.state ?? "").toUpperCase(),
    author: raw?.author ?? null,
    labels: Array.isArray(raw?.labels) ? raw.labels : [],
    assignees: Array.isArray(raw?.assignees) ? raw.assignees : [],
    updatedAt: raw?.updatedAt ?? "",
    url: String(raw?.url ?? ""),
    commentCount: Array.isArray(rawComments)
      ? rawComments.length
      : Number.isFinite(rawComments)
        ? rawComments
        : 0,
  };
}

function normalizeDetail(raw) {
  return {
    ...raw,
    number: Number(raw?.number),
    title: String(raw?.title ?? ""),
    state: String(raw?.state ?? "").toUpperCase(),
    body: String(raw?.body ?? ""),
    author: raw?.author ?? null,
    labels: Array.isArray(raw?.labels) ? raw.labels : [],
    assignees: Array.isArray(raw?.assignees) ? raw.assignees : [],
    comments: (Array.isArray(raw?.comments) ? raw.comments : []).map((c) => ({
      ...c,
      body: String(c?.body ?? ""),
      author: c?.author ?? null,
    })),
  };
}

export function setIssueState(v, state, cx) {
  if (v.issueState === state) return;
  v.issueState = state;
  v.issues = [];
  v.issueKey = null;
  // The request for the previous state must not paint here, even if it is still in flight.
  v.issueSeq = (v.issueSeq ?? 0) + 1;
  v.issueLoading = false;
  clearIssue(v);
  loadIssues(v, cx, true);
  cx.notify();
}

export function cycleIssueFilter(v, field, values, cx) {
  const list = Array.isArray(values) ? values : [];
  const at = list.indexOf(v[field]);
  v[field] = at + 1 < list.length ? list[at + 1] : null;
  cx.notify();
}

export function loadIssues(v, cx, force = false) {
  // In the cross-repository Mine scope the Issues tab lists `gh search issues` instead.
  if (v.issueScope === "mine") return loadMineIssues(v, cx, force);
  if (v.issueLoading || !v.root) return;
  const state = v.issueState,
    context = v.context,
    root = v.root,
    on = v.on,
    key = `${context}|${state}`;
  if (!force && v.issueKey === key && Date.now() - v.issueAt < FRESH_MS) return;
  const seq = ++v.issueSeq;
  v.issueLoading = true;
  v.issueError = null;
  cx.spawn(async (cx) => {
    try {
      const r = await exec(
        "gh",
        ["issue", "list", "--state", state, "--limit", "100", "--json", LIST_FIELDS],
        { cwd: root, on, timeout: 60000 },
      );
      if (v.issueSeq !== seq || v.context !== context || v.issueState !== state) return;
      if (r.code !== 0) throw new Error(ghFailure(r));
      const parsed = JSON.parse(r.stdout);
      if (!Array.isArray(parsed)) throw new Error("gh returned an unexpected issue list");
      const next = parsed.map(normalizeIssue);
      v.issues = next;
      v.issueKey = key;
      v.issueAt = Date.now();
      // A selected filter that no longer exists (a removed label, another repo) falls back to All.
      const facets = collectFacets(next);
      if (v.issueLabel && !facets.labels.includes(v.issueLabel)) v.issueLabel = null;
      if (v.issueAssignee && !facets.assignees.includes(v.issueAssignee)) v.issueAssignee = null;
    } catch (e) {
      if (v.issueSeq === seq && v.context === context && v.issueState === state) {
        v.issues = [];
        v.issueKey = null;
        v.issueError = describeGhError(e);
      }
    } finally {
      if (v.issueSeq === seq) {
        v.issueLoading = false;
        cx.notify();
        if (v.tab === "issues" && (v.issueState !== state || v.context !== context)) loadIssues(v, cx);
      }
    }
  });
  cx.notify();
}

function findIssueItem(v, number) {
  const lists = v.issueScope === "mine" ? [v.issueMine, v.issues] : [v.issues, v.issueMine];
  for (const list of lists) {
    const hit = Array.isArray(list) ? list.find((x) => x?.number === number) : null;
    if (hit) return hit;
  }
  return null;
}

export function selectIssue(v, number, cx, item = null) {
  const known = item ?? findIssueItem(v, number);
  const slug = slugOf(known?.url);
  if (v.issueSel === number && (v.issueSelSlug ?? "") === slug) {
    clearIssue(v);
    cx.notify();
    return;
  }
  clearIssue(v);
  v.issueSel = number;
  v.issueSelSlug = slug;
  v.issueSelItem = known ?? null;
  readIssue(v, number, cx, false, known);
  cx.notify();
}

// Reads one issue's detail into `v.issueDetail` (only while it is still the selected one). The
// repository comes from the issue's URL when there is one, so a number from another repository
// cannot be read by mistake. With `keep` the detail already shown stays until the new one arrives.
function readIssue(v, number, cx, keep = false, item = null) {
  const context = v.context,
    root = v.root,
    on = v.on;
  const known = item ?? v.issueSelItem ?? findIssueItem(v, number);
  const repo = issueRepoFromUrl(known?.url);
  const slug = repo ? `${repo.host}/${repo.owner}/${repo.repo}` : "";
  const args = ["issue", "view", String(number)];
  if (repo) args.push("--repo", `${repo.host}/${repo.owner}/${repo.repo}`);
  args.push("--json", VIEW_FIELDS);
  const seq = ++v.issueDetailSeq;
  v.issueDetailLoading = true;
  if (!keep) v.issueDetail = null;
  const same = () =>
    v.issueDetailSeq === seq &&
    v.issueSel === number &&
    (v.issueSelSlug ?? "") === slug &&
    v.context === context;
  cx.spawn(async (cx) => {
    try {
      const r = await exec("gh", args, { cwd: root, on, timeout: 60000 });
      if (!same()) return;
      if (r.code !== 0) throw new Error(ghFailure(r));
      const parsed = JSON.parse(r.stdout);
      if (!parsed || typeof parsed !== "object") throw new Error("gh returned an unexpected issue");
      if (same()) v.issueDetail = normalizeDetail(parsed);
    } catch (e) {
      if (same()) v.issueDetail = { error: describeGhError(e) };
    } finally {
      if (same()) {
        v.issueDetailLoading = false;
        cx.notify();
      }
    }
  });
}

// Re-reads the selected issue's detail (issuewrites.js calls this after a successful write).
export function loadIssueDetail(v, number, cx, force = false) {
  if (v.issueSel !== number) return;
  readIssue(v, number, cx, Boolean(force), v.issueSelItem ?? null);
}

function toggleIssueQuotes(v, index, cx) {
  v.issueExpandedQuotes ??= {};
  v.issueExpandedQuotes[index] = !v.issueExpandedQuotes[index];
  cx.notify();
}

function copyIssueText(v, text, label, cx) {
  if (!text) return;
  cx.write_to_clipboard(text);
  const mine = (v.note = { ok: true, text: `Copied ${label}` });
  cx.timer.after(3000, (cx) => {
    if (v.note === mine) {
      v.note = null;
      cx.notify();
    }
  });
  cx.notify();
}

// ---------------------------------------------------------------------------------------------
// Toolbar and panels

function chip(text, color, t, max = 160) {
  return div()
    .flex_none()
    .max_w(max)
    .h(20)
    .px(6)
    .flex()
    .items_center()
    .rounded(4)
    .border_1()
    .border_color(color)
    .text_color(color)
    .text_size(12)
    .truncate()
    .child(text);
}

const shortText = (s, n = 18) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isClosed = (state) => String(state ?? "").toUpperCase() === "CLOSED";

function stateChip(state, t) {
  return chip(isClosed(state) ? "Closed" : "Open", isClosed(state) ? t.ansi1 : t.ansi2, t, 70);
}

function section(title, t) {
  return div().flex_none().pt(6).text_size(12).text_color(t.dim).font_semibold().child(title.toUpperCase());
}

function toggleIssueScope(v, scope, cx) {
  const next = scope === "mine" ? "mine" : "repo";
  if (v.issueScope === next) return;
  v.issueScope = next;
  v.issueLabel = null;
  v.issueAssignee = null;
  clearIssue(v);
  if (next === "mine") loadMineIssues(v, cx, false);
  else loadIssues(v, cx, false);
  cx.notify();
}

function toggleIssueMineScope(v, scope, cx) {
  const next = scope === "mentions" ? "mentions" : "assigned";
  if (v.issueMineScope === next) return;
  v.issueMineScope = next;
  v.issueMine = [];
  v.issueMineError = null;
  v.issueMineAt = 0;
  // Invalidate a Mine read still in flight for the previous scope.
  v.issueMineSeq = (v.issueMineSeq ?? 0) + 1;
  v.issueMineLoading = false;
  clearIssue(v);
  loadMineIssues(v, cx, true);
  cx.notify();
}

export function issuesToolbar(v, t) {
  const mineMode = v.issueScope === "mine";
  // The scope switch appears once the collaboration state is initialized (initIssueCollab).
  const hasCollab = v.issueScope === "repo" || v.issueScope === "mine";
  const source = mineMode ? (Array.isArray(v.issueMine) ? v.issueMine : []) : v.issues;
  const facets = collectFacets(source);
  const scopeButtons = hasCollab
    ? [
        v.button("gg-issue-scope-repo", "Repo", (cx) => toggleIssueScope(v, "repo", cx), t, {
          tone: mineMode ? null : t.accent,
          icon: "issue",
          tip: "Issues of this repository",
        }),
        v.button("gg-issue-scope-mine", "Mine", (cx) => toggleIssueScope(v, "mine", cx), t, {
          tone: mineMode ? t.accent : null,
          icon: "issue",
          tip: "Issues assigned to you or mentioning you, across repositories",
        }),
      ]
    : [];
  const mineButtons = mineMode
    ? [
        v.button(
          "gg-issue-mine-assigned",
          "Assigned",
          (cx) => toggleIssueMineScope(v, "assigned", cx),
          t,
          {
            tone: v.issueMineScope === "mentions" ? null : t.accent,
            tip: "Show issues assigned to you",
          },
        ),
        v.button(
          "gg-issue-mine-mentions",
          "Mentions",
          (cx) => toggleIssueMineScope(v, "mentions", cx),
          t,
          {
            tone: v.issueMineScope === "mentions" ? t.accent : null,
            tip: "Show issues mentioning you",
          },
        ),
      ]
    : [];
  const stateButtons = mineMode
    ? []
    : ISSUE_STATES.map(([state, label]) =>
        v.button(`gg-issue-state-${state}`, label, (cx) => setIssueState(v, state, cx), t, {
          tone: v.issueState === state ? t.accent : null,
          icon: "issue",
        }),
      );
  return [
    ...scopeButtons,
    ...stateButtons,
    ...mineButtons,
    ...(facets.labels.length
      ? [
          v.button(
            "gg-issue-label",
            v.issueLabel ? `Label: ${shortText(v.issueLabel)}` : "Label: All",
            (cx) => cycleIssueFilter(v, "issueLabel", facets.labels, cx),
            t,
            { tone: v.issueLabel ? t.accent : null, icon: "tag", tip: "Cycle the label filter" },
          ),
        ]
      : []),
    ...(facets.assignees.length
      ? [
          v.button(
            "gg-issue-assignee",
            v.issueAssignee ? `Assignee: ${shortText(v.issueAssignee)}` : "Assignee: All",
            (cx) => cycleIssueFilter(v, "issueAssignee", facets.assignees, cx),
            t,
            { tone: v.issueAssignee ? t.accent : null, tip: "Cycle the assignee filter" },
          ),
        ]
      : []),
    v.field("gg-issue-search", v.issueSearch, t).w(180),
    div().flex_1(),
    v.button(
      "gg-issue-reload",
      "Reload",
      (cx) => (mineMode ? loadMineIssues(v, cx, true) : loadIssues(v, cx, true)),
      t,
      {
        disabled: mineMode ? Boolean(v.issueMineLoading) : v.issueLoading || !v.root,
        icon: "reload",
      },
    ),
  ];
}

function issueRow(v, issue, t, mineMode = false) {
  const labels = labelNames(issue).slice(0, 2);
  const comments = Number.isFinite(issue.commentCount) ? issue.commentCount : 0;
  const slug = slugOf(issue.url);
  const selected = v.issueSel === issue.number && (v.issueSelSlug == null || v.issueSelSlug === slug);
  const rowId = mineMode
    ? `gg-issue-${slug.replace(/[^A-Za-z0-9]+/g, "-") || "repo"}-${issue.number}`
    : `gg-issue-${issue.number}`;
  return h_flex()
    .id(rowId)
    .w_full()
    .h(ROW)
    .flex_none()
    .px(14)
    .gap(8)
    .items_center()
    .cursor_pointer()
    .when(selected, (e) => e.bg(t.selected))
    .hover((s) => s.bg(t.hover))
    .child(div().w(52).flex_none().text_color(t.dim).child(`#${issue.number}`))
    .when(mineMode, (e) =>
      e.child(
        div()
          .w(140)
          .flex_none()
          .truncate()
          .text_size(12)
          .text_color(t.muted)
          .child(repoLabel(issue) || "unknown repo"),
      ),
    )
    .child(div().flex_1().min_w(0).truncate().child(issue.title))
    .child(stateChip(issue.state, t))
    .children(labels.map((name) => chip(name, t.muted, t, 110)))
    .when(v.wide, (e) =>
      e.child(
        div()
          .w(110)
          .flex_none()
          .truncate()
          .text_size(13)
          .text_color(t.muted)
          .child(asLogin(issue.author)),
      ),
    )
    .child(div().w(84).flex_none().text_size(13).text_color(t.dim).child(ago(issue.updatedAt)))
    .child(
      div()
        .w(74)
        .flex_none()
        .text_size(12)
        .text_color(t.dim)
        .child(`${comments} ${comments === 1 ? "comment" : "comments"}`),
    );
}

function chronologicalComments(comments) {
  return (Array.isArray(comments) ? comments : [])
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      const ta = Date.parse(a.c?.createdAt ?? ""),
        tb = Date.parse(b.c?.createdAt ?? "");
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return a.i - b.i;
    })
    .map(({ c }) => c);
}

function commentView(v, issueNumber, index, comment, t) {
  const author = asLogin(comment.author) || "unknown";
  const parts = splitQuotedBlocks(comment.body).map((segment, i) => ({ ...segment, i }));
  const hasQuote = parts.some((p) => p.type === "quote");
  const expanded = Boolean(v.issueExpandedQuotes?.[index]);
  const visible = expanded ? parts : parts.filter((p) => p.type !== "quote");
  return v_flex()
    .id(`gg-issue-comment-${issueNumber}-${index}`)
    .flex_none()
    .w_full()
    .gap(6)
    .p(10)
    .rounded(6)
    .border_1()
    .border_color(t.border)
    .child(
      h_flex()
        .flex_none()
        .gap(8)
        .items_center()
        .child(div().flex_none().font_semibold().text_color(t.muted).child(author))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(ago(comment.createdAt)))
        .when(hasQuote, (e) =>
          e.child(
            v.small(
              `gg-issue-quote-${issueNumber}-${index}`,
              expanded ? "Hide quoted text" : "Show quoted text",
              (cx) => {
                if (!v.blocked()) toggleIssueQuotes(v, index, cx);
              },
              t,
              null,
              { icon: expanded ? "hide" : "down" },
            ),
          ),
        ),
    )
    .children(
      visible.map((part) =>
        div()
          .flex_none()
          .w_full()
          .child(
            TextView.markdown(`gg-issue-comment-${issueNumber}-${index}-${part.i}-${part.type}`, part.text).selectable(
              true,
            ),
          ),
      ),
    );
}

function detailBody(v, d, t, mono, item, height = BODY_H) {
  const rawBody = String(d.body ?? "").replace(/\r\n?/g, "\n");
  const body = rawBody.trim().slice(0, MAX_BODY);
  const progress = parseTaskProgress(rawBody);
  const labels = labelNames(d);
  const assignees = assigneeLogins(d);
  const comments = chronologicalComments(d.comments);
  const url = String(d.url ?? item?.url ?? "");
  const author = asLogin(d.author);
  const links = issueLinksBar(v, d, t);
  const dispatch = issueDispatchBar(v, d, t);
  return v_flex()
    .id("gg-issue-detail")
    .min_w(0)
    .min_h(0)
    .flex_none()
    .w_full()
    .h(height)
    .overflow_y_scroll()
    .p(14)
    .gap(8)
    .text_size(13)
    .child(
      h_flex()
        .flex_none()
        .gap(8)
        .items_center()
        .flex_wrap()
        .child(stateChip(d.state, t))
        .when(Boolean(author), (e) => e.child(div().flex_none().text_color(t.muted).child(author)))
        .child(div().flex_none().text_color(t.dim).child(`updated ${ago(d.updatedAt)}`))
        .when(progress.total > 0, (e) =>
          e.child(chip(`${progress.done}/${progress.total} tasks`, t.ansi4, t, 140)),
        ),
    )
    .child(
      h_flex()
        .flex_none()
        .gap(8)
        .items_center()
        .child(
          v.small(
            "gg-issue-copy-number",
            `Copy #${d.number}`,
            (cx) => {
              if (!v.blocked()) copyIssueText(v, `#${d.number}`, `#${d.number}`, cx);
            },
            t,
            null,
            { icon: "copy" },
          ),
        )
        .child(
          v.small(
            "gg-issue-copy-url",
            "Copy URL",
            (cx) => {
              if (!v.blocked()) copyIssueText(v, url, "issue URL", cx);
            },
            t,
            null,
            { icon: "copy", disabled: !url },
          ),
        )
        .child(
          v.small(
            "gg-issue-open",
            "Open in browser",
            (cx) => {
              if (!v.blocked() && url) cx.open_url(url);
            },
            t,
            null,
            { icon: "external", disabled: !url },
          ),
        ),
    )
    .when(labels.length > 0 || assignees.length > 0, (e) =>
      e.child(
        h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .flex_wrap()
          .children(labels.map((name) => chip(name, t.muted, t, 140)))
          .children(assignees.map((login) => chip(`@${login}`, t.ansi6, t, 140))),
      ),
    )
    .when(Boolean(links), (e) => e.child(links))
    .when(Boolean(dispatch), (e) => e.child(dispatch))
    .child(section("Description", t))
    .when(Boolean(body), (e) =>
      e.child(
        div()
          .flex_none()
          .w_full()
          .child(TextView.markdown(`gg-issue-body-${d.number}`, body).selectable(true)),
      ),
    )
    .when(!body, (e) => e.child(div().flex_none().text_color(t.dim).child("No description")))
    .child(section(`Comments (${comments.length})`, t))
    .when(!comments.length, (e) => e.child(div().flex_none().text_color(t.dim).child("No comments")))
    .children(comments.map((c, i) => commentView(v, d.number, i, c, t)))
    .when(Boolean(issueSlug(d)), (e) => e.child(issueCommentComposer(v, d, t)));
}

function detailPanel(v, t, mono) {
  const d = v.issueDetail,
    item = v.issueSelItem ?? findIssueItem(v, v.issueSel);
  const head = h_flex()
    .h(HEAD_H)
    .flex_none()
    .px(12)
    .gap(8)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(div().font_family(mono).text_color(t.accent).child(`#${v.issueSel}`))
    .child(div().flex_1().min_w(0).truncate().child(d?.error ? item?.title ?? "" : (d?.title ?? item?.title ?? "")))
    .child(
      v.small(
        "gg-issue-hide",
        "Hide",
        (cx) => {
          clearIssue(v);
          cx.notify();
        },
        t,
        null,
        { icon: "hide" },
      ),
    );
  const bar = hasIssueActions(d);
  const body = !d
    ? div().p(14).text_color(t.dim).child("Loading…")
    : d.error
      ? div().p(14).text_color(t.ansi1).child(d.error)
      : detailBody(v, d, t, mono, item, bar ? BODY_H - BAR_H : BODY_H);
  return v_flex()
    .h(PANEL_H)
    .flex_none()
    .overflow_hidden()
    .border_t(1)
    .border_color(t.border)
    .child(head)
    .when(bar, (e) => e.child(issueActionBar(v, d, t)))
    .child(body);
}

export function issuesPanel(v, t, mono) {
  const mineMode = v.issueScope === "mine";
  const source = mineMode
    ? Array.isArray(v.issueMine)
      ? v.issueMine
      : []
    : Array.isArray(v.issues)
      ? v.issues
      : [];
  const items = filterIssues(source, {
    query: v.issueQuery,
    label: v.issueLabel,
    assignee: v.issueAssignee,
  });
  const filtering = Boolean(String(v.issueQuery ?? "").trim() || v.issueLabel || v.issueAssignee);
  const listError = mineMode ? v.issueMineError : v.issueError;
  const listLoading = mineMode ? v.issueMineLoading : v.issueLoading;
  const empty =
    listError ??
    (mineMode
      ? listLoading && !source.length
        ? "Loading issues…"
        : filtering
          ? "No matching issues"
          : v.issueMineScope === "mentions"
            ? "No issues mentioning you"
            : "No issues assigned to you"
      : !v.root
        ? "Not a git repository"
        : listLoading && !source.length
          ? "Loading issues…"
          : filtering
            ? "No matching issues"
            : `No ${v.issueState} issues`);
  const rowKey = (issue) => (mineMode ? `${slugOf(issue.url)}#${issue.number}` : String(issue.number));
  return v_flex()
    .flex_1()
    .min_h(0)
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        .child(
          v_virtual_list(
            "gg-issues",
            items.length,
            ROW,
            (i) => rowKey(items[i]),
            (range) => items.slice(range.start, range.end).map((issue) => issueRow(v, issue, t, mineMode)),
          )
            .size_full()
            .on_item_click((key, cx) => {
              if (v.blocked?.() ?? false) return;
              if (mineMode) {
                const item = items.find((x) => rowKey(x) === key);
                if (item) selectIssue(v, item.number, cx, item);
              } else {
                selectIssue(v, Number(key), cx);
              }
            }),
        )
        .child(Scrollbar.vertical("gg-issues").viewport_from_layout().absolute().inset_0())
        .when(!items.length, (e) => e.child(v.emptyState(empty, listError ? t.ansi1 : t.dim, t))),
    )
    .when(v.issueSel !== null, (e) => e.child(detailPanel(v, t, mono)));
}