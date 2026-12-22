// Needs you reads only the current prompt. Never persist terminal text or answer drafts.
import { div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { agents, checking, hc, layout, notify, openOverlay, run, setShared, shared, terminalRows, theme, window } from "herdr";
import { findNode } from "./find-node.js";

import { parsePrompt, answerShortcut, manualChoice } from "./prompts.js";

const TARGET = "better-sidebar.needs";
const BUSY = "better-sidebar.reply";
function identity(a) {
  return JSON.stringify([a.address, a.pane, a.tab, a.app, a.status, a.status === "working" ? null : a.seq, a.since]);
}

function screen(address, count = 48) {
  try {
    const total = terminalRows(address, 0, 1)?.total;
    if (!total) return [];
    const from = Math.max(0, total - count);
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

const NOTICE = "better-sidebar.needs.notice.";
function noticeKey(a) {
  return NOTICE + a.address;
}

export function watchQuestions(cx) {
  const seen = new Set();
  let checkingNow = false;
  cx.timer.every(1800, ctx => {
    if (checkingNow) return;
    checkingNow = true;
    ctx.spawn(async () => {
      try {
        const active = new Set();
        for (const a of agents()) {
          let id = identity(a);
          if (a.status === "working") {
            let rows = screen(a.address);
            if (!rows.length) {
              try {
                const r = await hc(["read", "--lines", "0", a.address]);
                if (r.code !== 0) continue;
                rows = r.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
              } catch { continue; }
            }
            if (!answerShortcut(rows) || !agents().some(x => identity(x) === id && x.status === "working")) continue;
            // Progress updates can change seq while the same question remains open.
            id = JSON.stringify([a.address, a.pane, a.since, "ask"]);
          } else if (a.status !== "blocked") continue;
          active.add(id);
          if (seen.has(id)) continue;
          seen.add(id);
          // Herdr usually posts the background notification itself.
          if (a.status === "blocked" && shared(noticeKey(a)) === id) continue;
          notify({ title: (a.program?.name || a.app || "Agent") + " needs you",
            body: a.title || a.tab_name || a.space_name, level: "warning", timeout: 12000,
            action: { name: "agent.focus", args: { terminal: a.address } } });
        }
        for (const id of seen) if (!active.has(id)) seen.delete(id);
      } finally { checkingNow = false; }
    });
  });
}

export function markNotice(a) {
  if (a.status === "blocked" && shared(noticeKey(a)) !== identity(a))
    setShared(noticeKey(a), identity(a));
}

export function readQuestion(a) {
  const q = parsePrompt(screen(a.address), a.status);
  q.target = identity(a);
  return q;
}

function currentAgent(target) {
  return agents().find(a => identity(a) === target &&
    (a.status === "blocked" || a.status === "working"));
}

function answer(a, question, index, cx) {
  if (!question.signature || !question.choices[index] || manualChoice(question, index)) return;
  const target = question.target;
  const now = Date.now();
  const until = now + 6500;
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
    if (shared(TARGET)?.id !== target || !next || next.signature !== question.signature || owner?.target !== target ||
        owner.until !== until || Date.now() >= until) return stop(cx);
    if (next.selected !== expected) {
      if (attempts > 0 && attempts < 6 && next.selected === expected - Math.sign(index - question.selected))
        return cx.timer.after(80, ctx => step(ctx, attempts + 1));
      return stop(cx);
    }
    const delta = question.kind === "yn" ? 0 : Math.sign(index - expected);
    const key = question.kind === "yn" ? ["y", "n"][index] : question.kind === "multi" ? "space" : "enter";
    // One addressed key at a time. Never queue Enter behind an unverified cursor move.
    try {
      run("terminal.send_key", { terminal: a.address, keys: delta ? (delta > 0 ? "down" : "up") : key });
    } catch {
      return stop(cx);
    }
    if (delta) {
      expected += delta;
      cx.timer.after(80, ctx => step(ctx, 1));
    } else {
      setShared(BUSY, { target, until: Date.now() + (question.kind === "multi" ? 250 : 1500) });
      if (question.kind === "multi") return cx.timer.after(260, ctx => ctx.notify());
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
  if (!currentAgent(identity(a))) {
    notify({ title: "This request is no longer active.", level: "info" });
    return;
  }
  const root = layout();
  const panel = findNode(root, "panel");
  const active = findNode(root, "panel-body")?.active;
  const previous = active === "needs" ? shared(TARGET)?.previous : panel?.hidden ? null : active;
  setShared(TARGET, { id: identity(a), previous: previous ?? null });
  run("layout.select", { stack: "panel-body", child: "needs" });
  run("layout.show", { id: "panel" });
  if (!screen(a.address).length) liveTerminal(a);
}

function closeDetails() {
  const previous = shared(TARGET)?.previous;
  setShared(TARGET, null);
  run("layout.select", { stack: "panel-body", child: previous || "files" });
  if (!previous) run("layout.hide", { id: "panel" });
}

export function detailsButton(a, t, dismiss) {
  return needsButton("details-" + a.address, "Details", t, () => { openDetails(a); dismiss(); }, t.blocked)
    .py(2).px(5).text_size(11).tooltip("Review and answer");
}

function liveTerminal(a) {
  if (!currentAgent(identity(a))) return;
  openOverlay({ kind: "window", key: "needs-" + a.address, at: { x: 12, y: 58 }, width: 0.56, height: 0.7,
    layout: { type: "column", children: [
      { type: "block", size: { px: 34 }, content: { mod: "better-sidebar", props: { view: "peek", terminal: a.address } } },
      { type: "block", content: { terminal: a.address } },
    ] },
  });
}

export class Needs {
  init(_props, cx) {
    this.input = InputState.new({ placeholder: "Reply" });
    if (!checking()) cx.timer.every(1000, cx => { if (this.waiting && window()?.visible !== false) cx.notify(); });
  }

  reply(a, q, cx) {
    const value = this.input.value();
    const target = q.target;
    const lock = shared(BUSY);
    if (lock?.target === target && lock.until > Date.now()) return;
    if (!value || value !== value.trim() || value.length > 160 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)) {
      notify({ title: "Use a single line of up to 160 characters.", level: "warning" });
      return;
    }
    const live = currentAgent(target);
    if (!live || readQuestion(live).signature !== q.signature || q.kind !== "text") {
      notify({ title: "Prompt changed. Review the terminal.", level: "warning" });
      return;
    }
    const until = Date.now() + 2000;
    this.typingUntil = until;
    setShared(BUSY, { target, until });
    // Separate literal keys from Enter. Never submit a partial or transformed echo.
    try {
      for (const ch of value) run("terminal.send_key", { terminal: live.address, keys: ch === " " ? "space" : ch });
    } catch {
      notify({ title: "Typing interrupted. Review the terminal before retrying.", level: "warning" });
      return;
    }
    const verify = ctx => {
      const owner = shared(BUSY);
      const rows = screen(live.address);
      const tail = rows.at(-1) || "";
      const echo = tail === q.prompt + value || tail === q.prompt + " " + value;
      if (owner?.target !== target || owner.until !== until || !currentAgent(target) || Date.now() >= until) {
        notify({ title: "Reply not confirmed. Check the terminal before retrying.", level: "warning" });
        return;
      }
      if (!echo || JSON.stringify([...rows.slice(0, -1), q.prompt]) !== q.snapshot)
        return ctx.timer.after(100, verify);
      if (shared(TARGET)?.id !== target || this.input.value() !== value) return;
      run("terminal.send_key", { terminal: live.address, keys: "enter" });
      this.typingUntil = 0;
      this.input.set_value("");
      ctx.notify();
    };
    cx.timer.after(100, verify);
  }

  press(a, q, keys, cx) {
    const target = q.target;
    const live = currentAgent(target);
    const now = Date.now();
    const lock = shared(BUSY);
    if (lock?.target === target && lock.until > now) return;
    const current = live && readQuestion(live);
    const same = current && (q.kind === "multi" ?
      current.signature === q.signature && current.selected === q.selected : current.snapshot === q.snapshot);
    if (!same || !q.preview.length) {
      this.confirm = null;
      notify({ title: "Question changed. Review the current screen.", level: "warning" });
      cx.notify();
      return;
    }
    if (keys === "enter" && q.kind !== "multi" && !(this.confirm?.target === target && this.confirm.snapshot === q.snapshot && this.confirm.until > now)) {
      this.confirm = { target, snapshot: q.snapshot, until: now + 4000 };
      cx.notify();
      return;
    }
    this.confirm = null;
    if (keys === "enter" || keys === "escape") setShared(BUSY, { target, until: now + 1500 });
    run("terminal.send_key", { terminal: a.address, keys });
    cx.timer.after(100, ctx => ctx.notify());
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
    if (!a) this.confirm = null;
    if (!a) return box.child(div().p(14).text_color(t.dim).child("This request is no longer active."));
    const q = readQuestion(a);
    if (this.draftTarget !== target.id || (this.draftQuestion !== q.signature && !(this.typingUntil > Date.now()))) {
      this.draftTarget = target.id;
      this.draftQuestion = q.signature;
      if (this.input?.value()) this.input.set_value("");
    }
    const focus = () => {
      const live = currentAgent(target.id);
      if (live) run("pane.focus", { pane: live.pane });
    };
    const content = v_flex().id("needs-content").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10)
      .child(div().font_semibold().child(a.title || a.tab_name || a.program?.name || "Agent"))
      .child(div().text_color(t.dim).child([a.space_name, a.app].filter(Boolean).join(" · ")))
      .child(v_flex().flex_none().p(10).rounded(7).gap(5).bg(t.chrome)
        .children((q.preview.length ? q.preview : [a.status === "working" ? "Check the live terminal for an active question." : "No attached screen. Use Live terminal to respond."]).map(line => div().flex_none().child(line))));
    if (q.kind === "text") {
      content.child(div().text_size(12).text_color(t.dim).child("Single line · submits only after matching the echo"))
        .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).h(30).border_1().border_color(t.border).rounded(5).px(6)
          .child(Input.new(this.input).h_full().text_color(t.foreground)))
        .child(needsButton("needs-send", "Send", t, cx => this.reply(a, q, cx))));
    } else if (q.kind === "pending") {
      content.child(needsButton("needs-answer", "Answer · " + q.shortcut, t, cx => {
        const live = currentAgent(target.id);
        if (!live || answerShortcut(screen(live.address)) !== q.shortcut) {
          cx.notify();
          return;
        }
        run("terminal.send_key", { terminal: live.address, keys: q.shortcut });
        liveTerminal(live);
        cx.timer.after(180, ctx => ctx.notify());
      }));
    } else if (!q.choices.length && q.preview.length && a.status === "blocked") {
      const armed = this.confirm?.target === target.id && this.confirm.snapshot === q.snapshot && this.confirm.until > Date.now();
      content.child(div().text_color(t.dim).child("Control the terminal directly. Enter requires two clicks."))
        .child(h_flex().gap(5).children([["left", "←"], ["right", "→"], ["tab", "Tab"], ["space", "Space"]]
          .map(([key, label]) => needsButton("key-" + key, label, t, cx => this.press(a, q, key, cx)))))
        .child(h_flex().gap(5).children([["up", "↑"], ["down", "↓"], ["escape", "Esc"], ["enter", armed ? "Confirm Enter" : "Enter"]]
          .map(([key, label]) => needsButton("key-" + key, label, t, cx => this.press(a, q, key, cx)))));
    }

    for (const [i, text] of q.choices.entries()) {
      const manual = manualChoice(q, i);
      const prefix = q.kind === "multi" ? (q.checked[i] ? "☑ " : "☐ ") : q.kind === "yn" ? "" : (i + 1) + ". ";
      content.child(needsButton("choice-" + i, prefix + text + (manual ? " ↗" : ""), t,
        manual ? () => liveTerminal(a) : cx => answer(a, q, i, cx), manual ? t.muted : t.accent));
    }
    if (q.kind === "multi")
      content.child(needsButton("needs-submit", "Submit selection", t, cx => this.press(a, q, "enter", cx)));
    if (q.choices.some((_, i) => manualChoice(q, i)))
      content.child(div().text_size(12).text_color(t.muted).child("↗ Review and confirm in the live terminal."));
    return box.child(content).child(h_flex().p(12).gap(6)
      .child(needsButton("needs-live", "Live terminal", t, () => liveTerminal(a)))
      .child(needsButton("needs-pane", "Open pane ↗", t, focus, t.muted)));
  }
}
