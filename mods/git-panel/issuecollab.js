// The collaboration layer of the Issues tab (Issue #3, Phase 3): dependency links parsed from an
// issue body, one-click dispatch of an issue as a task message to a live agent pane (with a
// two-click confirmation and a JSONL ledger), and the cross-repository "Mine" inbox backed by
// `gh search issues`. Self-contained: no other DIY mod is imported.
import { div, image, svg } from "gpui-kit";
import { InputState, h_flex, v_flex } from "gpui-base";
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

export const NEW_AGENT_PRESETS = [
  { id: "claude", label: "Claude", cmd: "claude", icon: "claude" },
  { id: "codex", label: "Codex", cmd: "codex", icon: "codex" },
  { id: "agy", label: "Agy", cmd: "agy", icon: "agy" },
  { id: "gemini", label: "Gemini", cmd: "gemini", icon: "gemini" },
];

const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MONO_AGENT_ICONS = new Set(["codex"]);
const AGENT_ICON_ALIASES = [
  [/^claude(?:[-_ ]?code)?$/, "claude"],
  [/^codex(?:[-_ ]?cli)?$/, "codex"],
  [/^(?:agy|antigravity)$/, "agy"],
  [/^gemini(?:[-_ ]?cli)?$/, "gemini"],
  [/^openclaw$/, "openclaw"],
];

// Map an agent's app/program/name/title hint to one of the bundled icon keys, or null.
export function resolveAgentIcon(...hints) {
  for (const raw of hints) {
    const s = str(raw).trim().toLowerCase().replace(/\.exe$/, "");
    if (!s) continue;
    for (const [re, key] of AGENT_ICON_ALIASES) if (re.test(s)) return key;
  }
  return null;
}

function agentIconEl(iconKey, size, t) {
  if (!iconKey) {
    return div().flex_none().w(size).text_center().text_size(Math.max(10, size - 2)).text_color(t.dim).child("•");
  }
  const path = `mods/git-panel/icons/agents/${iconKey}.svg`;
  if (MONO_AGENT_ICONS.has(iconKey)) {
    return svg(path).size(size).flex_none().text_color(t.foreground ?? t.muted);
  }
  return image(path).size(size).flex_none();
}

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

// A compact plain-text task prompt for an agent pane: optional user instructions first, then the
// attached issue header with repo slug and number, URL, checklist progress, and trimmed body.
export function formatDispatchMessage(d, slug, note = "") {
  const repo = slug || repoSlugOf(d);
  const n = d?.number;
  const title = str(d?.title).trim() || "(untitled)";
  const url = str(d?.url).trim();
  const raw = String(d?.body ?? "").replace(/\r\n?/g, "\n");
  const progress = parseTaskProgress(raw);
  const trimmed = raw.trim();
  const excerpt = trimmed.length > BODY_LIMIT ? `${trimmed.slice(0, BODY_LIMIT).trimEnd()}…` : trimmed;
  const instructions = str(note).trim();
  const issueLines = [`[${repo}#${n}] ${title}`, `URL: ${url}`];
  if (progress.total > 0) issueLines.push(`Tasks: ${progress.done}/${progress.total} done`);
  if (excerpt) issueLines.push("", excerpt);
  if (!instructions) return issueLines.join("\n");
  return [instructions, "", "---", "Attached issue:", ...issueLines].join("\n");
}

// Build `hc run` arguments for spawning a new agent terminal with the issue attached.
export function buildNewAgentArgs({ agent, number, cwd, message, name } = {}) {
  const preset = NEW_AGENT_PRESETS.find((p) => p.id === agent || p.cmd === agent);
  const cmd = str(preset ? preset.cmd : agent).trim();
  if (!cmd || cmd.startsWith("-")) return null;
  const safeAgent = (preset ? preset.id : cmd).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
  const num = Number.isSafeInteger(Number(number)) && Number(number) > 0 ? Number(number) : null;
  const rawName = str(name).trim() || (num ? `issue-${num}-${safeAgent}` : `issue-${safeAgent}`);
  const safeName = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 32).replace(/^-+|-+$/g, "");
  const args = ["run", "--bg", "--json"];
  if (AGENT_NAME_RE.test(safeName)) args.push("--name", safeName);
  const dir = str(cwd).trim();
  if (dir && !dir.startsWith("-")) args.push("--cwd", dir);
  args.push(cmd, str(message));
  return args;
}

// Live agent panes that can receive a dispatch. Tolerates missing or malformed entries and
// preserves icon hints from `app`, `program`, `template`, `name`, or `title`.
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
    const app = str(raw.app) || str(raw.status?.app);
    const status = typeof raw.status === "string" ? raw.status : str(raw.status?.state);
    const progKey = typeof raw.program === "string" ? raw.program : str(raw.program?.key);
    const progName = str(raw.program?.name);
    const icon = resolveAgentIcon(app, raw.template, progKey, progName, name, title);
    const spaceName = str(raw.space_name);
    out.push({ address, name, status, title, cwd: str(raw.cwd), app, spaceName, icon });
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

// Sends the issue (plus optional user instructions) to one existing agent pane after the shared
// two-click confirmation. The first click arms `issue-dispatch:<slug>#<n>:<address>`; only a
// second click on the same issue and target sends. Refuses without a target or a repository, and
// never fails the dispatch when the ledger append fails.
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
  const note = str(opts.note ?? v.issueDispatchNote?.value?.() ?? "").trim();
  const message = formatDispatchMessage(d, slug, note);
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
          mode: "existing",
          issue: n,
          repo: slug,
          url: d?.url ?? "",
          recipient: address,
          title: d?.title ?? "",
          note,
          messageId,
        },
        opts,
      );
      v.issueDispatchNote?.set_value?.("");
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

// Spawns a brand-new agent terminal via `hc run --bg` with the user's instructions and the issue
// attached as its initial task. Two-click confirmation protects against accidental spawns.
export function dispatchIssueToNewAgent(v, d, agentId, cx, opts = {}) {
  const preset = NEW_AGENT_PRESETS.find((p) => p.id === agentId || p.cmd === agentId);
  const agent = str(preset ? preset.id : agentId).trim();
  if (!agent || agent.startsWith("-")) {
    refuse(v, "Choose an agent to spawn for this issue", cx);
    return;
  }
  if (!issueRepoFromUrl(d?.url)) {
    refuse(v, "Cannot read this issue's repository: reload it first", cx);
    return;
  }
  const slug = repoSlugOf(d);
  const n = d?.number;
  const key = `issue-dispatch-new:${slug}#${n}:${agent}`;
  if (!confirmAction(v, key, cx)) return;
  const run =
    typeof opts.run === "function"
      ? opts.run
      : typeof hc === "function"
        ? (args) => hc(args)
        : null;
  if (!run) {
    refuse(v, "Herdr messaging (hc) is unavailable", cx);
    return;
  }
  const note = str(opts.note ?? v.issueDispatchNote?.value?.() ?? "").trim();
  const message = formatDispatchMessage(d, slug, note);
  const cwd = str(opts.cwd ?? v.root ?? "").trim();
  const args = buildNewAgentArgs({ agent, number: n, cwd, message });
  if (!args) {
    refuse(v, "Invalid agent command", cx);
    return;
  }
  cx.spawn(async (cx2) => {
    const time = Date.now();
    try {
      const result = await run(args);
      if (result && typeof result.code === "number" && result.code !== 0) {
        const why = String(result.stderr || result.stdout || `hc run exited with ${result.code}`)
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .pop();
        throw new Error(why || `hc run exited with ${result.code}`);
      }
      let spawned = "";
      if (typeof result?.stdout === "string" && result.stdout.trim().startsWith("{")) {
        try {
          spawned = str(JSON.parse(result.stdout)?.address);
        } catch {
          spawned = "";
        }
      } else if (typeof result?.address === "string") {
        spawned = result.address;
      }
      const messageId =
        result?.messageId ??
        result?.id ??
        `${time}-${Math.random().toString(36).slice(2, 10)}`;
      const recipient = spawned || `new:${agent}`;
      const ledger = await appendDispatchLedger(
        {
          time,
          type: "dispatch",
          mode: "new",
          agent,
          issue: n,
          repo: slug,
          url: d?.url ?? "",
          recipient,
          title: d?.title ?? "",
          note,
          messageId,
        },
        opts,
      );
      v.issueDispatchNote?.set_value?.("");
      const base = spawned ? `Spawned ${agent} (${spawned}) for #${n}` : `Spawned ${agent} for #${n}`;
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
      v.note = { ok: false, text: `Spawn failed: ${e?.message ?? e}` };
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

// Batch key for the combined existing + new multi-select dispatch confirmation.
export function dispatchBatchKey(d, existingAddresses = [], newAgents = []) {
  const slug = repoSlugOf(d);
  const ex = [...new Set(existingAddresses.map((x) => str(x).trim()).filter(Boolean))].sort();
  const nw = [...new Set(newAgents.map((x) => str(x).trim()).filter(Boolean))].sort();
  return `issue-dispatch-batch:${slug}#${d?.number}:e=${ex.join(",")}:n=${nw.join(",")}`;
}

// Dispatches instructions + attached issue to all selected existing panes (`hc send`) AND spawns
// all selected new agent presets (`hc run --bg --json`). Protected by two-click confirmation keyed
// by the exact target selection.
export function dispatchIssueSelection(v, d, cx, opts = {}) {
  const existing = [...new Set((Array.isArray(opts.existing) ? opts.existing : v.issueDispatchTargets ?? []).map((x) => str(x).trim()).filter(Boolean))];
  const newAgents = [...new Set((Array.isArray(opts.newAgents) ? opts.newAgents : v.issueDispatchNewAgents ?? []).map((x) => str(x).trim()).filter(Boolean))];
  if (!existing.length && !newAgents.length) {
    refuse(v, "Select at least one existing or new agent", cx);
    return;
  }
  if (!issueRepoFromUrl(d?.url)) {
    refuse(v, "Cannot read this issue's repository: reload it first", cx);
    return;
  }
  const key = dispatchBatchKey(d, existing, newAgents);
  if (!confirmAction(v, key, cx)) return;
  const send =
    typeof opts.send === "function"
      ? opts.send
      : typeof hc === "function"
        ? (to, text) => hc(["send", to, text])
        : null;
  const run =
    typeof opts.run === "function"
      ? opts.run
      : typeof hc === "function"
        ? (args) => hc(args)
        : null;
  if ((existing.length && !send) || (newAgents.length && !run)) {
    refuse(v, "Herdr messaging (hc) is unavailable", cx);
    return;
  }
  const slug = repoSlugOf(d);
  const n = d?.number;
  const note = str(opts.note ?? v.issueDispatchNote?.value?.() ?? "").trim();
  const message = formatDispatchMessage(d, slug, note);
  const cwd = str(opts.cwd ?? v.root ?? "").trim();

  cx.spawn(async (cx2) => {
    const time = Date.now();
    const okParts = [];
    const failedParts = [];
    let ledgerFailed = false;
    for (const address of existing) {
      try {
        const result = await send(address, message);
        if (result && typeof result.code === "number" && result.code !== 0) {
          throw new Error(String(result.stderr || result.stdout || `exit ${result.code}`).trim().split(/\r?\n/).pop());
        }
        const ledger = await appendDispatchLedger(
          {
            time,
            type: "dispatch",
            mode: "existing",
            issue: n,
            repo: slug,
            url: d?.url ?? "",
            recipient: address,
            title: d?.title ?? "",
            note,
            messageId: result?.messageId ?? result?.id ?? `${time}-${Math.random().toString(36).slice(2, 10)}`,
          },
          opts,
        );
        if (!ledger.ok) ledgerFailed = true;
        okParts.push(address);
      } catch (e) {
        failedParts.push(`${address}: ${e?.message ?? e}`);
      }
    }
    for (const agentId of newAgents) {
      const args = buildNewAgentArgs({ agent: agentId, number: n, cwd, message });
      if (!args) {
        failedParts.push(`${agentId}: invalid agent`);
        continue;
      }
      try {
        const result = await run(args);
        if (result && typeof result.code === "number" && result.code !== 0) {
          throw new Error(String(result.stderr || result.stdout || `exit ${result.code}`).trim().split(/\r?\n/).pop());
        }
        let spawned = "";
        if (typeof result?.stdout === "string" && result.stdout.trim().startsWith("{")) {
          try {
            spawned = str(JSON.parse(result.stdout)?.address);
          } catch {
            spawned = "";
          }
        } else if (typeof result?.address === "string") {
          spawned = result.address;
        }
        const recipient = spawned || `new:${agentId}`;
        const ledger = await appendDispatchLedger(
          {
            time,
            type: "dispatch",
            mode: "new",
            agent: agentId,
            issue: n,
            repo: slug,
            url: d?.url ?? "",
            recipient,
            title: d?.title ?? "",
            note,
            messageId: result?.messageId ?? result?.id ?? `${time}-${Math.random().toString(36).slice(2, 10)}`,
          },
          opts,
        );
        if (!ledger.ok) ledgerFailed = true;
        okParts.push(spawned ? `${agentId} (${spawned})` : agentId);
      } catch (e) {
        failedParts.push(`${agentId}: ${e?.message ?? e}`);
      }
    }
    if (okParts.length) {
      v.issueDispatchNote?.set_value?.("");
      v.issueDispatchTargets = [];
      v.issueDispatchNewAgents = [];
      v.issueDispatchOpen = null;
    }
    const summary = [
      okParts.length ? `Dispatched #${n} to ${okParts.join(", ")}` : null,
      failedParts.length ? `Failed: ${failedParts.join("; ")}` : null,
      okParts.length && ledgerFailed ? "ledger not saved" : null,
    ].filter(Boolean).join(" · ");
    const mine = (v.note = { ok: failedParts.length === 0, text: summary });
    const timer = cx2?.timer ?? cx?.timer;
    timer?.after?.(5000, (cx3) => {
      if (v.note === mine) {
        v.note = null;
        cx3?.notify?.();
      }
    });
    cx2?.notify?.();
  });
  cx?.notify?.();
}

export function initIssueCollab(v) {
  if (v.issueScope !== "mine") v.issueScope = "repo";
  if (v.issueMineScope !== "mentions") v.issueMineScope = "assigned";
  v.issueMine = [];
  v.issueMineLoading = false;
  v.issueMineError = null;
  v.issueMineAt = 0;
  v.issueMineSeq = 0;
  v.issueDispatchTarget = null;
  v.issueDispatchTargets = [];
  v.issueDispatchNewAgents = [];
  v.issueDispatchOpen = null;
  v.issueDispatchMode = "existing";
  v.issueDispatchNewAgent = "claude";
  v.issueDispatchNote =
    typeof InputState?.new === "function"
      ? InputState.new({ placeholder: "Optional instructions (this issue will be attached below)" })
      : null;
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
  v.issueDispatchTargets = [];
  v.issueDispatchNewAgents = [];
  v.issueDispatchOpen = null;
  v.issueDispatchNote?.set_value?.("");
}

export function clearIssueCollab(v) {
  v.issueDispatchTarget = null;
  v.issueDispatchTargets = [];
  v.issueDispatchNewAgents = [];
  v.issueDispatchOpen = null;
  v.issueDispatchNote?.set_value?.("");
  if (String(v.armed ?? "").startsWith("issue-dispatch")) v.armed = null;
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

function toggleListItem(list, value) {
  const arr = Array.isArray(list) ? list : [];
  return arr.includes(value) ? arr.filter((x) => x !== value) : [...arr, value];
}

function dropdownRow(id, selected, iconKey, label, meta, t, onToggle) {
  return h_flex()
    .id(id)
    .w_full()
    .px(8)
    .py(5)
    .gap(7)
    .items_center()
    .rounded(5)
    .bg(selected ? (t.selected ?? t.hover) : "transparent")
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => {
      cx?.stop_propagation?.();
      onToggle(cx);
    })
    .child(
      div()
        .flex_none()
        .w(14)
        .h(14)
        .flex()
        .items_center()
        .justify_center()
        .rounded(3)
        .border_1()
        .border_color(selected ? t.accent : t.border)
        .bg(selected ? t.accent : "transparent")
        .text_size(10)
        .text_color(t.background)
        .child(selected ? "✓" : ""),
    )
    .child(agentIconEl(iconKey, 14, t))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(label))
    .when(Boolean(meta), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(meta)));
}

// Dispatch section of the issue detail: clickable Existing and New agent dropdowns (both
// multi-select, with agent icons), an optional instructions input whose text precedes the
// attached issue, Dispatch (N) with two-click confirm, and Copy prompt.
export function issueDispatchBar(v, d, t) {
  if (!d || d.error) return null;
  const targets = dispatchTargets(liveAgents());
  const liveSet = new Set(targets.map((a) => a.address));
  const selectedExisting = (Array.isArray(v.issueDispatchTargets) ? v.issueDispatchTargets : []).filter((addr) => liveSet.has(addr));
  const selectedNew = Array.isArray(v.issueDispatchNewAgents) ? v.issueDispatchNewAgents : [];
  const totalSelected = selectedExisting.length + selectedNew.length;
  const openMenu = v.issueDispatchOpen === "existing" || v.issueDispatchOpen === "new" ? v.issueDispatchOpen : null;
  const slug = repoSlugOf(d);
  const clearDispatchArm = () => {
    if (String(v.armed ?? "").startsWith("issue-dispatch")) v.armed = null;
  };
  const copyPrompt = (cx) => {
    if (v.blocked?.() ?? false) return;
    const note = str(v.issueDispatchNote?.value?.() ?? "").trim();
    const message = formatDispatchMessage(d, slug, note);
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
  const copyButton = v.small(
    "gg-issue-dispatch-copy",
    "Copy prompt",
    copyPrompt,
    t,
    null,
    { icon: "copy", tip: "Copy instructions + attached issue prompt" },
  );
  const existingBtn = v.small(
    "gg-issue-dispatch-mode-existing",
    selectedExisting.length ? `Existing (${selectedExisting.length}) ▾` : "Existing ▾",
    (cx) => {
      v.issueDispatchMode = "existing";
      v.issueDispatchOpen = openMenu === "existing" ? null : "existing";
      cx?.notify?.();
    },
    t,
    openMenu === "existing" || selectedExisting.length ? t.accent : null,
    { tip: "Select one or more live agent panes (hc send)" },
  );
  const newBtn = v.small(
    "gg-issue-dispatch-mode-new",
    selectedNew.length ? `New agent (${selectedNew.length}) ▾` : "New agent ▾",
    (cx) => {
      v.issueDispatchMode = "new";
      v.issueDispatchOpen = openMenu === "new" ? null : "new";
      cx?.notify?.();
    },
    t,
    openMenu === "new" || selectedNew.length ? t.accent : null,
    { tip: "Select one or more new agents to spawn (hc run --bg)" },
  );

  const key = totalSelected ? dispatchBatchKey(d, selectedExisting, selectedNew) : "";
  const armed = Boolean(key) && v.armed === key;
  const sendButton = v.small(
    "gg-issue-dispatch-send",
    armed ? `Confirm dispatch (${totalSelected})` : totalSelected ? `Dispatch (${totalSelected})` : "Dispatch",
    (cx) => {
      if (!totalSelected || (v.blocked?.() ?? false)) return;
      dispatchIssueSelection(v, d, cx, { existing: selectedExisting, newAgents: selectedNew });
    },
    t,
    armed ? t.ansi1 : totalSelected ? t.accent : null,
    {
      disabled: !totalSelected || Boolean(v.busy),
      tip: totalSelected
        ? `Send instructions + #${d?.number} to ${selectedExisting.length} existing and ${selectedNew.length} new agent(s)`
        : "Select one or more existing or new agents first",
    },
  );

  let dropdown = null;
  if (openMenu === "existing") {
    const rows = targets.length
      ? targets.map((a) => {
          const selected = selectedExisting.includes(a.address);
          const meta = [a.address, a.status].filter(Boolean).join(" · ");
          return dropdownRow(
            `gg-issue-dispatch-opt-${a.address}`,
            selected,
            a.icon,
            a.name || a.address,
            meta,
            t,
            (cx) => {
              v.issueDispatchTargets = toggleListItem(selectedExisting, a.address);
              v.issueDispatchTarget = v.issueDispatchTargets[0] ?? null;
              clearDispatchArm();
              cx?.notify?.();
            },
          );
        })
      : [div().px(8).py(6).text_size(12).text_color(t.dim).child("No live agents")];
    dropdown = v_flex()
      .id("gg-issue-dispatch-dropdown-existing")
      .w_full()
      .p(4)
      .gap(2)
      .rounded(6)
      .border_1()
      .border_color(t.border)
      .bg(t.chrome ?? t.raised ?? t.background)
      .children(rows);
  } else if (openMenu === "new") {
    dropdown = v_flex()
      .id("gg-issue-dispatch-dropdown-new")
      .w_full()
      .p(4)
      .gap(2)
      .rounded(6)
      .border_1()
      .border_color(t.border)
      .bg(t.chrome ?? t.raised ?? t.background)
      .children(
        NEW_AGENT_PRESETS.map((p) => {
          const selected = selectedNew.includes(p.id);
          return dropdownRow(
            `gg-issue-dispatch-preset-${p.id}`,
            selected,
            p.icon,
            p.label,
            p.cmd,
            t,
            (cx) => {
              v.issueDispatchNewAgents = toggleListItem(selectedNew, p.id);
              v.issueDispatchNewAgent = v.issueDispatchNewAgents[0] ?? "claude";
              clearDispatchArm();
              cx?.notify?.();
            },
          );
        }),
      );
  }

  const noteField =
    v.issueDispatchNote && typeof v.field === "function"
      ? v.field("gg-issue-dispatch-note", v.issueDispatchNote, t).flex_1().min_w(0)
      : null;

  return v_flex()
    .id("gg-issue-dispatch")
    .flex_none()
    .w_full()
    .gap(6)
    .child(
      h_flex()
        .flex_none()
        .w_full()
        .gap(6)
        .items_center()
        .flex_wrap()
        .child(linkLabel("Dispatch", t))
        .child(existingBtn)
        .child(newBtn)
        .child(sendButton)
        .child(copyButton)
        .when(armed, (e) =>
          e.child(
            div()
              .flex_none()
              .text_size(12)
              .text_color(t.ansi1)
              .child(`${selectedExisting.length} existing · ${selectedNew.length} new`),
          ),
        ),
    )
    .when(Boolean(dropdown), (e) => e.child(dropdown))
    .when(Boolean(noteField), (e) =>
      e.child(h_flex().flex_none().w_full().gap(6).items_center().child(noteField)),
    );
}
