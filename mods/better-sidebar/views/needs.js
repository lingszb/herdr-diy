// Needs you reads only attached, blocked terminals. Never persist terminal text or answer drafts.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, checking, layout, notify, run, setShared, shared, terminalRows, theme, window } from "herdr";
import { findNode } from "./find-node.js";

const TARGET = "better-sidebar.needs";
const BUSY = "better-sidebar.reply";
const optionLine = /^([›❯])?\s*(\d+)[.)]\s+(.+)$/;
const permanent = /always|don't ask|don’t ask|never ask|allow all|all edits|for (?:this|the) (?:session|project)|remember|永久|始终|不再|全部允许|本次会话/i;

function identity(a) {
  return JSON.stringify([a.address, a.pane, a.tab, a.app, a.seq, a.since]);
}

function screen(address) {
  try {
    const total = terminalRows(address, 0, 1)?.total;
    if (!total) return [];
    const from = Math.max(0, total - 48);
    const view = terminalRows(address, from, total - from);
    if (view?.total !== total || view.rows.length !== total - from) return [];
    const lines = [];
    let line = "";
    for (const row of view.rows) {
      line += row.cells.map(c => c.text || " ").join("");
      if (!row.wrapped) {
        if (line.trim()) lines.push(line.trim());
        line = "";
      }
    }
    return line ? [] : lines;
  } catch {
    return [];
  }
}

// Match a complete, numbered menu at the bottom, never an example earlier in the transcript.
export function readQuestion(a) {
  const lines = screen(a.address);
  const hint = lines.findLast(line => /[?？]$/.test(line) || line.startsWith("$ "));
  const fallback = { preview: lines.slice(-10), summary: hint || lines.at(-1) || "Open the pane to review", choices: [] };
  const codex = a.app === "codex";
  if (!codex && a.app !== "claude-code") return fallback;
  const footer = lines.at(-1) || "";
  if (!(codex ? /^(?:press )?enter to (?:confirm|select|submit).*esc to cancel/i :
    /^(?:esc to cancel|enter to select.*esc to cancel)/i).test(footer)) return fallback;
  const rows = lines.slice(0, -1).filter(line => !/^[─━╌]+$/.test(line));
  let start = rows.length;
  while (start && optionLine.test(rows[start - 1])) start--;
  const options = rows.slice(start).map(line => optionLine.exec(line));
  if (options.length < 2 || options.length > 6 || options.some((o, i) => Number(o[2]) !== i + 1)) return fallback;
  const selected = options.findIndex(o => o[1]);
  if (options.filter(o => o[1]).length !== 1 || options[selected][1] !== (codex ? "›" : "❯")) return fallback;
  const before = rows.slice(0, start);
  const command = codex && /^Yes, proceed/i.test(options[0][3]);
  const q = command
    ? before.findLastIndex(line => /^Would you like to run the following command\?$/i.test(line))
    : before.findLastIndex(line => /[?？]$/.test(line));
  if (q < 0 || before.length - q > 18 || before.slice(q).some(line => optionLine.test(line))
    || /multi.select|space to (?:toggle|select)/i.test(lines.join(" "))) return fallback;
  const choices = options.map(o => o[3]);
  const approval = /^(yes\b|是|允许|同意)/i.test(choices[0]);
  // Claude shows the command above its question. Without the whole action, keep it read-only.
  let first = q;
  if (!codex && approval && /proceed|allow|edit|create|write|read|command|permission|执行|允许/i.test(before[q])) {
    const heading = before.findLastIndex(line => /^(?:Bash command|Edit file|Create file|Write file|Read file|Web Fetch)(?:\s|$)/i.test(line));
    if (heading < 0 || heading >= q || q - heading > 20 || before.slice(heading).some(line => optionLine.test(line))) return fallback;
    first = heading;
  }
  const preview = before.slice(first);
  if (codex && /following command/i.test(before[q]) && !preview.some(s => s.startsWith("$ "))) return fallback;
  if (approval && preview.length === 1 && /command|proceed|changes|permission|allow|执行|允许/i.test(preview[0])) return fallback;
  if (preview.concat(choices).some(s => /[\u202a-\u202e\u2066-\u2069]|…|\.\.\.$/.test(s))) return fallback;
  const summary = preview.find(line => /^\$\s/.test(line)) || (first < q ? before[first + 1] : before[q]);
  return { preview, summary, choices, selected, approval,
    signature: JSON.stringify([identity(a), before, choices, footer]) };
}

function currentAgent(target) {
  return agents().find(a => a.status === "blocked" && identity(a) === target);
}

function manualChoice(q, i) {
  const choice = q.choices[i];
  return permanent.test(choice) || (q.approval && !/^(?:yes(?:, proceed)?(?: \(y\))?|no(?:, and tell Codex what to do differently)?(?: \(esc\))?|是|否|允许|拒绝)$/i.test(choice));
}

function answer(a, question, index, cx) {
  if (!question.signature || !question.choices[index] || manualChoice(question, index)) return;
  const target = identity(a);
  const now = Date.now();
  const until = now + 3500;
  const lock = shared(BUSY);
  if (lock?.until > now && lock.target === target) return;
  setShared(BUSY, { target, until });
  let expected = question.selected;
  const stop = ctx => {
    notify({ title: "Question changed or unavailable. Check the pane.", level: "warning" });
    ctx.notify();
  };
  function step(cx, attempts = 0) {
    const live = currentAgent(target);
    const next = live && readQuestion(live);
    const owner = shared(BUSY);
    if (!next || next.signature !== question.signature || owner?.target !== target ||
        owner.until !== until || Date.now() >= until) return stop(cx);
    if (next.selected !== expected) {
      if (attempts > 0 && attempts < 6 && next.selected === expected - Math.sign(index - question.selected))
        return cx.timer.after(80, ctx => step(ctx, attempts + 1));
      return stop(cx);
    }
    const delta = Math.sign(index - expected);
    // One addressed key at a time. Never queue Enter behind an unverified cursor move.
    try {
      run("terminal.send_key", { terminal: a.address, keys: delta ? (delta > 0 ? "down" : "up") : "enter" });
    } catch {
      return stop(cx);
    }
    if (delta) {
      expected += delta;
      cx.timer.after(80, ctx => step(ctx, 1));
    } else {
      cx.timer.after(1200, ctx => {
        const same = currentAgent(target);
        if (same && readQuestion(same).signature === question.signature)
          notify({ title: "Still waiting. Check the original pane.", level: "warning" });
        ctx.notify();
      });
    }
  }
  step(cx);
}

function needsButton(id, label, t, click, tone = t.accent) {
  return div().id(id).flex_none().px(8).py(5).rounded(6).text_size(12).text_color(tone)
    .bg(tone + "16").hover(s => s.bg(tone + "30")).cursor_pointer().accessibility_label(label)
    .on_click((_e, cx) => { cx.stop_propagation(); click(cx); }).child(label);
}

function openDetails(a) {
  const root = layout();
  const panel = findNode(root, "panel");
  const active = findNode(root, "panel-body")?.active;
  const previous = active === "needs" ? shared(TARGET)?.previous : panel?.hidden ? null : active;
  setShared(TARGET, { id: identity(a), previous: previous ?? null });
  run("layout.select", { stack: "panel-body", child: "needs" });
  run("layout.show", { id: "panel" });
}

function closeDetails() {
  const previous = shared(TARGET)?.previous;
  setShared(TARGET, null);
  run("layout.select", { stack: "panel-body", child: previous || "files" });
  if (!previous) run("layout.hide", { id: "panel" });
}

export function questionCard(a, t) {
  const q = readQuestion(a);
  const quick = q.choices.map((text, i) => ({ text, i })).filter(({ i }) => !manualChoice(q, i));
  const simple = quick.length === 2 && quick.every(({ text }) => text.length <= 5 || q.approval)
    && q.preview.join(" ").length <= 100 && (q.preview.length === 1 ||
       (q.preview.length === 2 && q.preview[1].startsWith("$ ")));
  const summary = q.summary.length > 90 ? q.summary.slice(0, 89) + "…" : q.summary;
  return v_flex().id("needs-" + a.address).flex_none().mx(6).mb(6).p(8).rounded(7).gap(6)
    .bg(t.blocked + "0e").border_1().border_color(t.blocked + "30")
    .child(div().text_size(12).text_color(t.foreground).child(simple ? q.preview.join("\n") : summary))
    .child(h_flex().gap(5).items_center()
      .when(simple, row => row.children(quick.map(({ text, i }) =>
        needsButton("answer-" + a.address + "-" + i, q.approval ? text.split(/[, (]/)[0] : text, t, cx => answer(a, q, i, cx)))))
      .child(needsButton("details-" + a.address, "Details", t, () => openDetails(a), t.muted)));
}

export class Needs {
  init(_props, cx) {
    if (!checking()) cx.timer.every(1000, cx => { if (this.waiting && window()?.visible !== false) cx.notify(); });
  }

  render() {
    const t = theme();
    const target = shared(TARGET);
    const a = target && currentAgent(target.id);
    this.waiting = Boolean(a);
    const box = v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().px(12).h(42).flex_none().items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().font_semibold().text_color(t.blocked).child("Needs you"))
        .child(needsButton("needs-close", "Back", t, closeDetails, t.muted)));
    if (!a) return box.child(div().p(14).text_color(t.dim).child("This request is no longer active."));
    const q = readQuestion(a);
    const focus = () => {
      const live = currentAgent(target.id);
      if (live) run("pane.focus", { pane: live.pane });
    };
    const content = v_flex().id("needs-content").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10)
      .child(div().font_semibold().child(a.title || a.tab_name || a.program?.name || "Agent"))
      .child(div().text_color(t.dim).child([a.space_name, a.app].filter(Boolean).join(" · ")))
      .child(v_flex().flex_none().p(10).rounded(7).gap(5).bg(t.chrome)
        .children((q.preview.length ? q.preview : [q.summary]).map(line => div().flex_none().child(line))));
    if (!q.choices.length) content.child(div().text_color(t.dim).child("Preview only. Answer in the original pane."));
    for (const [i, text] of q.choices.entries()) {
      const manual = manualChoice(q, i);
      content.child(needsButton("choice-" + i, (i + 1) + ". " + text + (manual ? " ↗" : ""), t,
        manual ? focus : cx => answer(a, q, i, cx), manual ? t.muted : t.accent));
    }
    if (q.choices.some((_, i) => manualChoice(q, i)))
      content.child(div().text_size(12).text_color(t.muted).child("↗ Review and confirm in the original pane."));
    return box.child(content).child(div().p(12).child(needsButton("needs-pane", "Open pane ↗", t, focus)));
  }
}
