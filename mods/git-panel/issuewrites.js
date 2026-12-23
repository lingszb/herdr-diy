// The guarded GitHub issue writes of the Issues tab (Issue #3, Phase 2): close/reopen, comment,
// label and assignee edits. Mirrors prwrites.js: every read and write names the repository with
// `--repo <slug>` taken from the issue URL, close/reopen arm on the first click after a fresh read
// of the issue, and the comment and label/assignee buttons run only on an explicit click.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { op, confirmAction, refuse } from "./ops.js";
import { issueRepoFromUrl, loadIssueDetail, loadIssues } from "./issues.js";

export const BAR_H = 44;

const tail = (r, n = 2) =>
  String(r?.stderr || r?.stdout || "")
    .trim()
    .split(/\r?\n/)
    .slice(-n)
    .join("\n");

const stateOf = (d) => String(d?.state ?? "").toUpperCase();

// `<host>/<owner>/<repo>` of the issue as displayed, or "" when its URL does not name one. Every
// read and write below passes it as `--repo`: without it `gh` picks the repository from the
// checkout's remotes and default, which could point a write at the same number elsewhere.
export function issueSlug(d) {
  const repo = issueRepoFromUrl(d?.url);
  return repo ? `${repo.host}/${repo.owner}/${repo.repo}` : "";
}

// The keys name the repository, the issue number and the state that was clicked, so a click armed
// for an issue never fires on the same number in another repository or after its state changed.
export function closeIssueKey(d) {
  return `issue-close:${issueSlug(d)}#${d?.number}:${stateOf(d)}`;
}

export function reopenIssueKey(d) {
  return `issue-reopen:${issueSlug(d)}#${d?.number}:${stateOf(d)}`;
}

// Whether close/reopen has something to act on for this detail.
export function hasIssueActions(d) {
  const state = stateOf(d);
  return Boolean(d) && !d.error && Boolean(issueRepoFromUrl(d?.url)) && (state === "OPEN" || state === "CLOSED");
}

// A comment body as GitHub should receive it, or null when there is nothing but whitespace.
export function validateCommentBody(text) {
  const body = String(text ?? "").trim();
  return body ? body : null;
}

// Comma-separated labels or assignees: trimmed, non-empty and unique. A value starting with `-`
// is dropped, because it would otherwise be parsed as a CLI flag by `gh`.
export function parseCsvNames(text) {
  const out = [];
  for (const part of String(text ?? "").split(/[,\r\n]/)) {
    const name = part.trim();
    if (!name || name.startsWith("-") || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

function cleanNames(value) {
  if (!Array.isArray(value)) return parseCsvNames(value);
  const out = [];
  for (const raw of value) {
    const name = String(raw ?? "").trim();
    if (!name || name.startsWith("-") || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

const normalizeAssignee = (name) => (/^@?me$/i.test(name) ? "@me" : name);

// `gh issue edit` arguments for label and assignee changes, always naming the repository.
export function buildEditArgs({
  number,
  slug,
  addLabels = [],
  removeLabels = [],
  addAssignees = [],
  removeAssignees = [],
} = {}) {
  const args = ["issue", "edit", String(number), "--repo", slug];
  const push = (flag, names) => {
    for (const raw of Array.isArray(names) ? names : []) {
      const name = String(raw ?? "").trim();
      if (!name || name.startsWith("-")) continue;
      args.push(flag, name);
    }
  };
  push("--add-label", addLabels);
  push("--remove-label", removeLabels);
  push("--add-assignee", addAssignees);
  push("--remove-assignee", removeAssignees);
  return args;
}

// The issue as it is now, read before a state change so a stale click cannot close or reopen what
// the user did not see.
async function rereadIssue(gh, slug, number) {
  const r = await gh(["issue", "view", String(number), "--repo", slug, "--json", "state,labels,assignees"]);
  if (r.code !== 0) return [null, `Could not re-read #${number}: ${tail(r) || `gh exited with ${r.code}`}`];
  let issue;
  try {
    issue = JSON.parse(r.stdout);
  } catch {
    return [null, `Could not re-read #${number}`];
  }
  if (!issue || typeof issue !== "object") return [null, `Could not re-read #${number}`];
  return [issue, null];
}

// The detail the write buttons act on; refuses what cannot be acted on safely.
function target(v, d, cx) {
  // blocked(): the branch menu may be over the button, and a click-through must not reach a write.
  if ((v.blocked?.() ?? false) || v.busy || !v.root || !d || d.error) return null;
  if (v.issueSel != null && v.issueSel !== d.number) return null;
  if (!Number.isSafeInteger(d.number) || d.number <= 0) {
    refuse(v, "Cannot read this issue's number: reload it first", cx);
    return null;
  }
  if (!issueSlug(d)) {
    refuse(v, "Cannot read this issue's repository: reload it first", cx);
    return null;
  }
  return d;
}

// After a successful write: re-read the detail now and mark the list stale so it reloads too.
function afterIssueWrite(v, number, cx) {
  v.issueAt = 0;
  loadIssueDetail(v, number, cx, true);
  loadIssues(v, cx, true);
}

// Close (`targetState === "CLOSED"`) or reopen (`"OPEN"`), two clicks, with the clicked state
// re-checked against GitHub right before the write.
export function toggleIssueState(v, d, targetState, cx) {
  if (targetState !== "CLOSED" && targetState !== "OPEN")
    return refuse(v, "Unknown issue state change", cx);
  const t = target(v, d, cx);
  if (!t) return;
  const closing = targetState === "CLOSED",
    state = stateOf(t);
  if (closing && state !== "OPEN") return refuse(v, "The issue is no longer open", cx);
  if (!closing && state !== "CLOSED") return refuse(v, "The issue is not closed", cx);
  const n = t.number,
    slug = issueSlug(t),
    key = closing ? closeIssueKey(t) : reopenIssueKey(t);
  if (!confirmAction(v, key, cx)) return;
  op(
    v,
    `${closing ? "Close" : "Reopen"} #${n}`,
    ["issue", closing ? "close" : "reopen", String(n), "--repo", slug],
    cx,
    "gh",
    {
      check: async (_run, gh) => {
        const [cur, err] = await rereadIssue(gh, slug, n);
        if (err) return err;
        const now = String(cur.state ?? "").toUpperCase();
        if (closing && now !== "OPEN") return "The issue is no longer open";
        if (!closing && now !== "CLOSED") return "The issue is not closed";
        return null;
      },
      ok: closing
        ? `Closed #${n}. To undo: gh issue reopen ${n} --repo ${slug}`
        : `Reopened #${n}. To undo: gh issue close ${n} --repo ${slug}`,
      keep: true,
      done: (_r, cx2) => afterIssueWrite(v, n, cx2),
    },
  );
}

export function postIssueComment(v, d, body, cx) {
  const t = target(v, d, cx);
  if (!t) return;
  const text = validateCommentBody(body);
  if (!text) return refuse(v, "Write a comment first", cx);
  const n = t.number,
    slug = issueSlug(t);
  op(v, `Comment on #${n}`, ["issue", "comment", String(n), "--repo", slug, "--body", text], cx, "gh", {
    ok: `Commented on #${n}`,
    done: (_r, cx2) => {
      v.issueCommentInput?.set_value?.("");
      afterIssueWrite(v, n, cx2);
    },
  });
}

export function editIssueLabels(v, d, { add = [], remove = [] } = {}, cx) {
  const t = target(v, d, cx);
  if (!t) return;
  const addLabels = cleanNames(add),
    removeLabels = cleanNames(remove);
  if (!addLabels.length && !removeLabels.length) return refuse(v, "Enter a label to add or remove", cx);
  const n = t.number,
    slug = issueSlug(t),
    args = buildEditArgs({ number: n, slug, addLabels, removeLabels });
  op(v, `Labels of #${n}`, args, cx, "gh", {
    ok: `Updated labels of #${n}`,
    done: (_r, cx2) => {
      if (addLabels.length) v.issueLabelInput?.set_value?.("");
      afterIssueWrite(v, n, cx2);
    },
  });
}

export function editIssueAssignees(v, d, { add = [], remove = [] } = {}, cx) {
  const t = target(v, d, cx);
  if (!t) return;
  const addAssignees = cleanNames(add).map(normalizeAssignee),
    removeAssignees = cleanNames(remove).map(normalizeAssignee);
  if (!addAssignees.length && !removeAssignees.length)
    return refuse(v, "Enter an assignee to add or remove", cx);
  const n = t.number,
    slug = issueSlug(t),
    args = buildEditArgs({ number: n, slug, addAssignees, removeAssignees });
  op(v, `Assignees of #${n}`, args, cx, "gh", {
    ok: `Updated assignees of #${n}`,
    done: (_r, cx2) => {
      if (addAssignees.length) v.issueAssigneeInput?.set_value?.("");
      afterIssueWrite(v, n, cx2);
    },
  });
}

export function initIssueWrites(v) {
  v.issueCommentInput = InputState.new({ placeholder: "Write a comment" });
  v.issueLabelInput = InputState.new({ placeholder: "Labels, comma separated" });
  v.issueAssigneeInput = InputState.new({ placeholder: "Assignees, comma separated (@me)" });
  // No submit handler: only the explicit buttons below may send a write.
}

export function clearIssueWrites(v) {
  if (/^issue-/.test(v.armed ?? "")) v.armed = null;
  v.issueCommentInput?.set_value?.("");
  v.issueLabelInput?.set_value?.("");
  v.issueAssigneeInput?.set_value?.("");
}

// The row under the detail header: Close issue (open) or Reopen issue (closed). An armed button
// turns ansi1 and says what the second click will do.
export function issueActionBar(v, d, t) {
  const closed = stateOf(d) === "CLOSED",
    key = closed ? reopenIssueKey(d) : closeIssueKey(d),
    armed = v.armed === key,
    text = armed
      ? `Click again to ${closed ? "reopen" : "close"} #${d?.number}`
      : closed
        ? "Reopen issue"
        : "Close issue";
  return h_flex()
    .h(BAR_H)
    .flex_none()
    .px(12)
    .gap(8)
    .items_center()
    .overflow_hidden()
    .border_b(1)
    .border_color(t.border)
    .child(
      v.small(
        "gg-issue-toggle",
        text,
        (cx) => {
          if (v.blocked?.() ?? false) return;
          toggleIssueState(v, d, closed ? "OPEN" : "CLOSED", cx);
        },
        t,
        armed ? t.ansi1 : null,
        { icon: closed ? "restore" : "pr-closed", disabled: Boolean(v.busy) },
      ),
    )
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_size(12)
        .text_color(t.dim)
        .child(closed ? "This issue is closed" : "This issue is open"),
    );
}

const asLabelName = (l) => (typeof l === "string" ? l : typeof l?.name === "string" ? l.name : "");
const asLogin = (u) => (typeof u === "string" ? u : typeof u?.login === "string" ? u.login : "");

// The write forms under the issue detail: comment, add/remove labels and add/remove assignees
// (with an `@me` shortcut). Nothing here submits on Enter; each write is an explicit button click.
export function issueCommentComposer(v, d, t) {
  if (!d || d.error) return v_flex().flex_none();
  const canWrite = Boolean(issueSlug(d)),
    labels = (Array.isArray(d.labels) ? d.labels : []).map(asLabelName).filter(Boolean),
    assignees = (Array.isArray(d.assignees) ? d.assignees : []).map(asLogin).filter(Boolean);
  const blocked = () => (v.blocked?.() ?? false) || Boolean(v.busy);
  const act = (id, label, onClick, icon, tip) =>
    v.small(
      id,
      label,
      (cx) => {
        if (!blocked()) onClick(cx);
      },
      t,
      null,
      { icon, disabled: !canWrite, tip },
    );
  const row = (fieldId, state, buttonId, buttonLabel, onClick, icon) =>
    h_flex()
      .flex_none()
      .w_full()
      .gap(8)
      .items_center()
      .child(state ? v.field(fieldId, state, t).flex_1() : div().flex_1())
      .child(act(buttonId, buttonLabel, onClick, icon));
  const removers = (kind, names, makeId, remove) =>
    h_flex()
      .flex_none()
      .gap(6)
      .items_center()
      .flex_wrap()
      .children(
        names.map((name, i) =>
          act(
            `${makeId}-${i}`,
            `− ${kind === "label" ? name : `@${name}`}`,
            (cx) => remove(name, cx),
            "trash",
            `Remove ${kind} ${kind === "label" ? name : `@${name}`}`,
          ),
        ),
      );
  return v_flex()
    .id("gg-issue-writes")
    .flex_none()
    .w_full()
    .gap(8)
    .p(10)
    .rounded(6)
    .border_1()
    .border_color(t.border)
    .child(div().flex_none().text_size(12).text_color(t.dim).font_semibold().child("WRITE"))
    .child(
      row(
        "gg-issue-comment-input",
        v.issueCommentInput,
        "gg-issue-comment-send",
        "Comment",
        (cx) => postIssueComment(v, d, v.issueCommentInput?.value?.() ?? "", cx),
        null,
      ),
    )
    .child(
      row(
        "gg-issue-label-input",
        v.issueLabelInput,
        "gg-issue-label-add",
        "Add labels",
        (cx) => editIssueLabels(v, d, { add: v.issueLabelInput?.value?.() ?? "", remove: [] }, cx),
        "tag",
      ),
    )
    .when(labels.length > 0, (e) =>
      e.child(
        removers("label", labels, "gg-issue-label-del", (name, cx) =>
          editIssueLabels(v, d, { add: [], remove: [name] }, cx),
        ),
      ),
    )
    .child(
      row(
        "gg-issue-assignee-input",
        v.issueAssigneeInput,
        "gg-issue-assignee-add",
        "Add assignees",
        (cx) => editIssueAssignees(v, d, { add: v.issueAssigneeInput?.value?.() ?? "", remove: [] }, cx),
        null,
      ),
    )
    .child(
      h_flex()
        .flex_none()
        .w_full()
        .gap(8)
        .items_center()
        .child(
          act(
            "gg-issue-assignee-me",
            "Assign to @me",
            (cx) => editIssueAssignees(v, d, { add: ["@me"], remove: [] }, cx),
            null,
            "Assign the issue to yourself",
          ),
        ),
    )
    .when(assignees.length > 0, (e) =>
      e.child(
        removers("assignee", assignees, "gg-issue-assignee-del", (name, cx) =>
          editIssueAssignees(v, d, { add: [], remove: [name] }, cx),
        ),
      ),
    );
}