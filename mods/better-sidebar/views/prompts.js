// Recognize the current interaction, independent of the program reporting it.
const pointer = /^([›❯➜▶>])\s+/;
const numbered = /^(\d+)[.)]\s+(.+)$/;
const checkbox = /^(?:\[([ xX✓])\]|([☐☑]))\s+(.+)$/;
const unsafe = /[\u202a-\u202e\u2066-\u2069]|…|\.\.\.$/;
const sensitive = /password|passphrase|secret|api[ _-]?key|token|credential|private key|one.time code|密码|密钥|验证码/i;
const lasting = /always|don['’]t ask|never ask|allow all|all edits|for (?:this|the) (?:session|project)|remember|permanent|永久|始终|不再|全部允许|本次会话/i;

export function answerShortcut(lines) {
  const tail = lines.slice(-8).join(" ");
  if (!/(?:[?？]\s*\d+\s+questions?\b|\d+\s+pending questions?\b|question awaiting (?:input|answer)|待回答\s*\d+)/i.test(tail)) return null;
  const m = /\bshift\+(←|left|tab)\s+(?:to answer|回答)/i.exec(tail);
  return m ? (m[1].toLowerCase() === "tab" ? "shift-tab" : "shift-left") : null;
}

export function manualChoice(q, i) {
  const choice = q.choices[i];
  return lasting.test(choice) || (q.approval && !/^(?:yes(?:, proceed)?(?: \(y\))?|no(?:, and tell Codex what to do differently)?(?: \(esc\))?|是|否|允许|拒绝)$/i.test(choice));
}

export function parsePrompt(lines, status) {
  const raw = JSON.stringify(lines);
  const fallback = { kind: "manual", preview: status === "blocked" ? lines.slice(-24) : [], snapshot: raw, choices: [] };
  const shortcut = answerShortcut(lines);
  if (shortcut) {
    const at = lines.findLastIndex(line => /^\?\s+\D/.test(line));
    return { kind: "pending", shortcut, preview: at >= 0 ? lines.slice(at, at + 10) : ["A question is waiting."], choices: [] };
  }
  const visible = lines.filter(line => !/^[─━╌]+$/.test(line));
  const last = visible.at(-1) || "";
  if (status === "blocked" && !unsafe.test(last) && !sensitive.test(last)) {
    if (/^.+(?:\[(?:y\/n|n\/y)\]|\((?:y\/n|n\/y)\))\s*[:?？]?\s*$/i.test(last) && !lasting.test(last))
      return { ...fallback, kind: "yn", preview: visible.slice(-5), choices: ["Yes", "No"], signature: raw };
    if (/^(?:[?❯]\s*)?(?:(?:please\s+)?(?:enter|input|type|provide)\s+.+|(?:请)?输入.+)[:：]$/i.test(last))
      return { ...fallback, kind: "text", prompt: last, preview: visible.slice(-4), signature: raw };
  }
  const confirm = /(?:\benter\b\s+(?:to\s+)?(?:confirm|select|submit|accept|continue)|回车(?:确认|选择|提交))/i;
  const move = /(?:↑.*↓|↓.*↑|arrow keys|up\/down|上下键|方向键)/i;
  const toggle = /(?:space\s+(?:to\s+)?(?:toggle|select)|空格(?:切换|选择))/i;
  const cancel = /^esc to cancel/i;
  if (!confirm.test(last) && !cancel.test(last)) return fallback;
  const rows = visible.slice(0, -1);
  const multi = toggle.test(last);
  const options = [];
  let mode;
  while (rows.length && options.length <= 12) {
    const line = rows.at(-1);
    const selected = pointer.test(line);
    const body = line.replace(pointer, "");
    const num = numbered.exec(body);
    const box = checkbox.exec(body);
    const type = box ? "multi" : num ? "number" : "arrow";
    if (type === "arrow" && (!move.test(last) || /[?？:：]$/.test(body))) break;
    if (mode && mode !== type) break;
    mode = type;
    options.unshift({ selected, label: box?.[3] ?? num?.[2] ?? body,
      checked: Boolean(box && /[xX✓☑]/.test(box[1] || box[2])), number: Number(num?.[1]) });
    rows.pop();
  }
  if (options.length < 2 || options.length > 12 || multi !== (mode === "multi") ||
      (mode === "number" && options.some((o, i) => o.number !== i + 1)) ||
      options.filter(o => o.selected).length !== 1) return fallback;
  const choices = options.map(o => o.label);
  const selected = options.findIndex(o => o.selected);
  const approval = /^(yes\b|是|允许|同意)/i.test(choices[0]);
  const command = /^Yes, proceed/i.test(choices[0]);
  const q = rows.findLastIndex(line => command ? /^Would you like to run the following command\?$/i.test(line) : /[?？:：]$/.test(line));
  if (q < 0 || rows.length - q > 18 || rows.slice(q).some(line => numbered.test(line.replace(pointer, "")))) return fallback;
  let first = q;
  if (approval && /proceed|allow|edit|create|write|read|command|permission|执行|允许/i.test(rows[q]) &&
      !/following command/i.test(rows[q])) {
    const heading = rows.findLastIndex(line => /^(?:Bash command|Edit file|Create file|Write file|Read file|Web Fetch)(?:\s|$)/i.test(line));
    if (heading < 0 || heading >= q || q - heading > 20) return fallback;
    first = heading;
  }
  const preview = rows.slice(first);
  if (/following command/i.test(rows[q]) && !preview.some(s => s.startsWith("$ "))) return fallback;
  if (approval && preview.length === 1 && /command|proceed|changes|permission|allow|执行|允许/i.test(preview[0])) return fallback;
  if (preview.concat(choices).some(s => unsafe.test(s)) || (multi && choices.some(s => lasting.test(s)))) return fallback;
  const checked = options.map(o => o.checked);
  return { kind: multi ? "multi" : "single", preview, choices, selected, checked, approval,
    signature: JSON.stringify([rows, mode, choices, checked, last]) };
}
