// Automatic A2A scanner, parser, review/file extractor, thread builder, and persistence.
// Sources:
//   1. Authoritative parent/argv/created_ms spawn metadata from terminals()
//   2. Live terminal screen lines via terminalRows() (no scrolling, no process spawning)
// Persistence: serialized atomic writeTextFile() with clear-list and corrupt-JSON recovery.
import { appHome, checking, readTextFile, setShared, shared, terminalRows, terminals, window, writeTextFile } from "herdr";

export const A2A_LOG_FILE = "/data/diy-a2a-log.json";
export const A2A_REV_KEY = "better-sidebar.a2a.rev";
export const A2A_MAX_ITEMS = 1000;
export const A2A_POLL_INTERVAL_MS = 2000;
const A2A_MAX_CLEARED = 2000;
const TAIL_PROBE_ROWS = 4;
const MEMO_LIMIT = 1000;
const MEMO_MAX_TEXT = 8192;

const fileRefsCache = new Map();
const reviewCache = new Map();
const a2aIdCache = new Map();
const EMPTY_REVIEW = { isReview: false, verdict: null, comments: [] };

function memoSet(map, key, value) {
  if (map.size >= MEMO_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
  return value;
}

function rowCellsText(row) {
  const cells = row?.cells;
  if (!cells?.length) return "";
  let s = "";
  for (let i = 0; i < cells.length; i++) s += cells[i].text || " ";
  return s;
}

function computeTailFp(rows, from) {
  const start = Math.max(0, rows.length - TAIL_PROBE_ROWS);
  const absFrom = from + start;
  let tailStr = `${absFrom}:`;
  for (let i = start; i < rows.length; i++) {
    const r = rows[i];
    tailStr += `${r?.wrapped ? "1" : "0"}:${rowCellsText(r)}\n`;
  }
  return hashText(tailStr);
}

function rowsToLines(rows) {
  const lines = [];
  let line = "";
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    line += rowCellsText(row);
    if (row.wrapped) continue;
    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
    line = "";
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

function probeTerminalTail(address, readRows) {
  if (!address || typeof readRows !== "function") return null;
  const head = readRows(address, 0, 1);
  if (!head) return null;
  const total = head.total;
  if (!total) return { total: 0, tailFp: "0" };
  if (total === 1 && Array.isArray(head.rows) && head.rows.length === 1) {
    return { total: 1, tailFp: computeTailFp(head.rows, 0), tailPage: head, tailFrom: 0 };
  }
  const count = Math.min(TAIL_PROBE_ROWS, total);
  const from = total - count;
  const page = readRows(address, from, count);
  if (!page || page.total !== total || !Array.isArray(page.rows) || page.rows.length !== count) {
    return null;
  }
  return { total, tailFp: computeTailFp(page.rows, from), tailPage: page, tailFrom: from };
}

function readTerminalLinesWithMeta(address, readRows, maxRows = 1024, knownTotal = undefined) {
  if (!address || typeof readRows !== "function") return null;
  let total = knownTotal;
  let singleRow = null;
  if (total === undefined) {
    const head = readRows(address, 0, 1);
    if (!head) return null;
    total = head.total;
    if (total === 1 && Array.isArray(head.rows) && head.rows.length === 1) {
      singleRow = head.rows[0];
    }
  }
  if (!total) return { lines: [], total: 0, tailFp: "0" };
  const lines = [];
  const tailRows = [];
  const pushTail = (row) => {
    tailRows.push(row);
    if (tailRows.length > TAIL_PROBE_ROWS) tailRows.shift();
  };
  let line = "";
  if (singleRow) {
    pushTail(singleRow);
    const trimmed = rowCellsText(singleRow).trim();
    if (trimmed) lines.push(trimmed);
  } else {
    for (let from = Math.max(0, total - maxRows); from < total; from += 128) {
      const count = Math.min(128, total - from);
      const page = readRows(address, from, count);
      if (!page || page.total !== total || page.rows.length !== count) return null;
      for (let i = 0; i < page.rows.length; i++) {
        const row = page.rows[i];
        pushTail(row);
        line += rowCellsText(row);
        if (row.wrapped) continue;
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
        line = "";
      }
    }
    if (line.trim()) lines.push(line.trim());
  }
  return { lines, total, tailFp: computeTailFp(tailRows, total - tailRows.length) };
}

const ADDR_RE = /^(?:[^/\s"]+\/)?t[a-z0-9]+$/;
const MARKER_OPEN_RE = /^(?:[>❯›]\s*)?<hc from="((?:[^/\s"]+\/)?t[a-z0-9]+)(?: ([^"]*))?"(?: reach="([^"]*)")?>(.*)$/;
const PROMPT_PREFIX_RE = /^(?:PS\s+[^>]+>|❯|›|\$|%|#\s+(?=hc(?:\.(?:exe|cmd|bat|com))?["']?\s)|[●•▸]\s*(?:Ran|Running|Command|Exec)\s*[:(]?)\s*/i;
const PLACEHOLDER_RE = /^(?:<[^>]+>|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]+\}|%[A-Za-z_][A-Za-z0-9_]*%|\.\.\.)$/;
const BARE_FILE_TARGET_RE = /\.(?:py|js|cjs|mjs|ts|tsx|jsx|rs|go|md|json|toml|ya?ml|css|html|ps1|sh|sql|txt|svg)$/i;
const SHELL_NOISE_RUN_RE = /^(?:cargo|npm|pnpm|yarn|bun|pytest|python|python3|node|go|git|make|mvn|gradle|docker|curl|echo|ls|dir|cat|rg|grep|pwsh|powershell|bash|sh|cmd)$/i;

const CODE_EXT = "py|js|cjs|mjs|ts|tsx|jsx|mts|cts|rs|go|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|dart|lua|sh|bash|zsh|ps1|psm1|sql|json|jsonc|toml|ya?ml|xml|html|css|scss|less|vue|svelte|md|mdx|markdown|txt|svg|ini|cfg|env|lock|gradle|dockerfile";
const FILE_URL_RE = /file:\/\/\/([A-Za-z]:\/[^\s"'`<>()[\]]+|\/[^\s"'`<>()[\]]+)/gi;
const WIN_ABS_FILE_RE = new RegExp(
  `(?<![A-Za-z0-9_/@])([A-Za-z]:[\\\\/][^\\s"'\`<>()[\\],;]+?\\.(?:${CODE_EXT}))(?::(\\d+)(?::\\d+)?|#L(\\d+)(?:-L?(\\d+))?)?(?![A-Za-z0-9_])`,
  "gi",
);
const REL_FILE_RE = new RegExp(
  `(?<![A-Za-z0-9_:/@.-])((?:\\.{1,2}[\\\\/])?(?:[A-Za-z0-9_.-]+[\\\\/])*[A-Za-z0-9_.-]+\\.(?:${CODE_EXT}))(?::(\\d+)(?::\\d+)?|#L(\\d+)(?:-L?(\\d+))?)?(?![A-Za-z0-9_/-])`,
  "gi",
);
const BRAND_JS_NAMES = new Set([
  "vue.js", "next.js", "node.js", "react.js", "nuxt.js", "express.js",
  "chart.js", "d3.js", "solid.js", "alpine.js", "three.js", "electron.js",
  "deno.js", "bun.js", "nest.js", "astro.js", "svelte.js", "ember.js",
]);

const REVIEW_STRONG_RE = /\b(?:review\s+(?:findings|comments|summary|report)|code\s+review|lgtm|approved?|changes?\s+requested|request\s+changes|blocker|regression|nit(?:pick)?|p[0-2])\b|审查|复核|评审|阻塞|缺陷/i;
const SEVERITY_CRITICAL_RE = /\b(?:p0|blocker|critical|severe|security|crash|data\s+loss)\b|严重|阻塞|崩溃|安全/i;
const SEVERITY_WARN_RE = /\b(?:p1|regression|warning|warn|bug|vuln(?:erability)?)\b|缺陷|风险|错误|失败/i;
const SEVERITY_NIT_RE = /\b(?:p2|nit(?:pick)?|minor|style|cleanup)\b|小问题|风格/i;
const VERDICT_CHANGES_RE = /\b(?:changes?\s+requested|request\s+changes|needs?\s+fix(?:es)?|fix\s+before)\b|需修改|需要修复/i;
const VERDICT_LGTM_NEG_RE = /\b(?:not|never|don'?t|cannot|can'?t)\s+(?:be\s+)?(?:lgtm|approved?|looks?\s+good)\b|未通过|不通过|不可合并/i;
const VERDICT_LGTM_RE = /\b(?:lgtm|approved?|looks\s+good)\b|审查通过|通过/i;
const COMMENT_LINE_RE = /^(?:[-*•]|\d+[.)]|\[(?:bug|nit|p[0-2]|warn|warning|critical|blocker|comment|issue|todo)\])\s+(.+)$/i;

const HC_SEND_VALUE_FLAGS = new Set(["--if", "--timeout", "--on"]);
const HC_RUN_VALUE_FLAGS = new Set(["--name", "--cwd", "--on", "--parent", "--timeout", "--template", "--label", "--stop", "--submit"]);

export function hashText(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = String(input ?? "");
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

const normalizeSpace = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

const AGENT_APP_ALIASES = {
  "claude-code": ["claude", "claude-code", "claude code", "claude-cli"],
  "claude-desktop": ["claude-desktop", "claude desktop"],
  codex: ["codex", "codex-cli", "codex cli"],
  gemini: ["gemini", "gemini-cli", "gemini cli"],
  grokbuild: ["grok", "grokbuild", "grok-build", "grok build", "grokbuild-cli"],
  opencode: ["opencode", "open-code", "open code"],
  openclaw: ["openclaw", "open-claw", "open claw"],
  hermes: ["hermes", "hermes-cli"],
  pi: ["pi", "pi-cli"],
  mcode: ["mcode", "minimax", "minimax-code", "minimax code", "minimax-cli"],
  kimi: ["kimi", "kimi-code", "kimi code", "kimi-cli"],
  dsh: ["dsh", "deepseek", "deepseek-harness", "deepseek harness", "deepseek-harness-cli"],
  qoder: ["qoder", "qoder-cli", "qoder cli"],
  agy: ["agy", "antigravity", "anti-gravity", "antigravity-cli"],
  omp: ["omp", "oh-my-pi", "oh my pi", "oh-my-pi-cli"],
  copilot: ["copilot", "copilot-cli", "github-copilot", "github copilot", "github-copilot-cli", "github copilot cli"],
  workbuddy: ["workbuddy", "work-buddy", "work buddy"],
  codebuddy: ["codebuddy", "codebuddy-cli", "code-buddy", "code buddy", "codebuddy cli"],
  zcode: ["zcode", "z-code", "z code"],
};

function normalizeAgentKey(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/i, "")
    .replace(/[\s_-]+/g, "-");
}

const AGENT_APP_BY_ALIAS = new Map();
for (const [app, aliases] of Object.entries(AGENT_APP_ALIASES)) {
  for (const alias of aliases) AGENT_APP_BY_ALIAS.set(normalizeAgentKey(alias), app);
}

// Normalize one raw value (path, .exe/.cmd name, program key, alias) to a canonical app name.
export function inferAgentApp(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  const base = s.split(/[\\/]/).pop() || "";
  for (const candidate of [base, s]) {
    const cleaned = candidate.replace(/\.(?:exe|cmd|bat|com|ps1|sh)$/i, "").trim();
    if (!cleaned) continue;
    const app = AGENT_APP_BY_ALIAS.get(normalizeAgentKey(cleaned));
    if (app) return app;
  }
  return null;
}

// Only accept a single executable path/name from a shell command string (never a full command line).
function singleCommandCandidate(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  if (/\s/.test(s)) {
    if (!/[\\/]/.test(s) || !/\.(?:exe|cmd|bat|com|ps1|sh)$/i.test(s)) return null;
    if (/[|&;<>]/.test(s)) return null;
  }
  return s;
}

// Extract an agent app from every terminal/agent metadata shape Herdr exposes.
// Shell metadata (pwsh.exe etc.) is ignored, so a parent running inside a shell
// is identified by report/foreground/argv metadata rather than argv[0] alone.
export function detectTerminalApp(term) {
  if (!term || typeof term !== "object") return null;
  const fg = term.foreground;
  const program = term.program;
  const candidates = [
    term.report?.app,
    term.report?.program,
    term.status?.app,
    term.app,
    term.agent,
    term.template,
    program,
    program?.key,
    program?.id,
    program?.name,
    program?.agent,
    fg?.app,
    singleCommandCandidate(fg?.command),
    fg?.name,
    fg?.argv?.[0],
    term.argv?.[0],
    term.name,
  ];
  for (const value of candidates) {
    const app = inferAgentApp(value);
    if (app) return app;
  }
  return null;
}

// Deterministic content ID shared across hc_send and hc_marker so both sides dedupe cleanly.
export function pairContentKey(sender, recipient, text) {
  return [sender || "", recipient || "", normalizeSpace(text || "")].join("\x1f");
}

export function a2aId(record) {
  if (record.kind === "hc_spawn" && record.createdMs && ADDR_RE.test(record.recipient || "")) {
    const key = [record.sender || "", record.recipient, String(record.createdMs)].join("\x1f");
    const cached = a2aIdCache.get(key);
    if (cached) return cached;
    return memoSet(a2aIdCache, key, "spawn-" + hashText(key));
  }
  const scope = record.kind === "hc_spawn" ? "spawn" : "msg";
  const body = record.text || record.command || "";
  const rawKey = `${scope}\x1f${record.sender || ""}\x1f${record.recipient || ""}\x1f${body}`;
  if (rawKey.length <= MEMO_MAX_TEXT) {
    const cached = a2aIdCache.get(rawKey);
    if (cached) return cached;
    return memoSet(a2aIdCache, rawKey, "a2a-" + scope + "-" + hashText(pairContentKey(record.sender, record.recipient, body)));
  }
  return "a2a-" + scope + "-" + hashText(pairContentKey(record.sender, record.recipient, body));
}

export function readTerminalLines(address, readRows, maxRows = 1024) {
  if (!address || typeof readRows !== "function") return [];
  const res = readTerminalLinesWithMeta(address, readRows, maxRows);
  return res ? res.lines : null;
}

export function splitShellSegments(input) {
  const s = String(input ?? "");
  const segments = [];
  let cur = "";
  let quote = null;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (quote === "'" && ch === "'") {
        if (s[i + 1] === "'") {
          cur += s[i + 1];
          i += 2;
          continue;
        }
        quote = null;
      } else if (quote === '"' && (ch === "\\" || ch === "`") && i + 1 < s.length) {
        cur += s[i + 1];
        i += 2;
        continue;
      } else if (quote === '"' && ch === '"') {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      i++;
      continue;
    }
    if ((ch === "&" && s[i + 1] === "&") || (ch === "|" && s[i + 1] === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

export function tokenizeShell(input) {
  const tokens = [];
  let i = 0;
  const s = String(input ?? "");
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let tok = "";
    let quote = null;
    let quoted = false;
    while (i < s.length) {
      const ch = s[i];
      if (quote) {
        if (quote === "'" && ch === "'") {
          if (s[i + 1] === "'") {
            tok += "'";
            i += 2;
            continue;
          }
          quote = null;
          i++;
          continue;
        }
        if (quote === '"' && ch === '"') {
          quote = null;
          i++;
          continue;
        }
        if (quote === '"' && (ch === "\\" || ch === "`") && i + 1 < s.length && ['"', "\\", "`", "$"].includes(s[i + 1])) {
          tok += s[i + 1];
          i += 2;
          continue;
        }
        tok += ch;
        i++;
      } else {
        if (/\s/.test(ch)) break;
        if (ch === "'" || ch === '"') {
          quote = ch;
          quoted = true;
          i++;
          continue;
        }
        if (ch === "\\" && i + 1 < s.length && ['"', "'", " "].includes(s[i + 1])) {
          tok += s[i + 1];
          i += 2;
          continue;
        }
        tok += ch;
        i++;
      }
    }
    if (quote) return { tokens, closed: false };
    tokens.push({ value: tok, quoted });
  }
  return { tokens, closed: true };
}

function buildTerminalIndex(liveTerminals = []) {
  const byAddr = new Map();
  const byName = new Map();
  const byBareAddr = new Map();
  for (const t of liveTerminals) {
    if (!t?.address) continue;
    byAddr.set(t.address, t);
    const bare = String(t.address).split("/").pop();
    if (bare) {
      if (!byBareAddr.has(bare)) byBareAddr.set(bare, t);
      else if (byBareAddr.get(bare) !== t) byBareAddr.set(bare, null);
    }
    if (typeof t.name === "string" && t.name.trim()) {
      const key = t.name.trim().toLowerCase();
      if (!byName.has(key)) byName.set(key, t.address);
    }
  }
  return { byAddr, byName, byBareAddr };
}

// Exact address first; otherwise accept a unique bare-ID match ignoring a machine prefix.
function findTerminal(index, addr) {
  if (!addr || !index) return null;
  const exact = index.byAddr?.get(addr);
  if (exact) return exact;
  if (!index.byBareAddr || !ADDR_RE.test(addr)) return null;
  const bare = String(addr).split("/").pop();
  const match = bare ? index.byBareAddr.get(bare) : null;
  return match || null;
}

function resolveTarget(raw, index, allowUnknownName = false) {
  const token = String(raw ?? "").trim();
  if (!token || PLACEHOLDER_RE.test(token)) return null;
  if (token.startsWith("-") || /^https?:\/\//i.test(token)) return null;
  if (ADDR_RE.test(token)) return { address: token, label: findTerminal(index, token)?.name || null };
  const mapped = index.byName.get(token.toLowerCase());
  if (mapped) return { address: mapped, label: token };
  if (allowUnknownName && !BARE_FILE_TARGET_RE.test(token) && /^[A-Za-z][A-Za-z0-9._-]{0,39}$/.test(token)) {
    return { address: token, label: token };
  }
  return null;
}

export function extractFileRefs(text) {
  const raw = String(text ?? "");
  if (!raw) return [];
  if (raw.length <= MEMO_MAX_TEXT) {
    const cached = fileRefsCache.get(raw);
    if (cached) return cached;
  }
  const seen = new Set();
  const refs = [];
  const push = (matchRaw, path, line, endLine) => {
    const cleaned = String(path ?? "").replace(/[.,;:!?)]+$/, "");
    if (!cleaned || cleaned.length > 260) return;
    if (/^https?:\/\//i.test(cleaned)) return;
    const norm = cleaned.replace(/\\/g, "/");
    const base = norm.split("/").pop() || norm;
    if (!norm.includes("/") && BRAND_JS_NAMES.has(base.toLowerCase())) return;
    const ln = line ? Number(line) : null;
    const end = endLine ? Number(endLine) : null;
    const key = `${norm.toLowerCase()}:${ln || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      raw: matchRaw,
      path: cleaned,
      line: Number.isFinite(ln) && ln > 0 ? ln : null,
      endLine: Number.isFinite(end) && end > 0 ? end : null,
      label: ln ? `${base}:${ln}` : base,
    });
  };

  for (const m of raw.matchAll(FILE_URL_RE)) {
    let target = m[1];
    let line = null;
    let endLine = null;
    const hash = /#L(\d+)(?:-L?(\d+))?$/i.exec(target);
    if (hash) {
      line = hash[1];
      endLine = hash[2];
      target = target.slice(0, hash.index);
    }
    try {
      target = decodeURIComponent(target);
    } catch {
      continue;
    }
    push(m[0], target, line, endLine);
  }
  for (const m of raw.matchAll(WIN_ABS_FILE_RE)) {
    push(m[0], m[1], m[2] || m[3], m[4]);
  }
  const masked = raw
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(FILE_URL_RE, " ")
    .replace(WIN_ABS_FILE_RE, " ");
  for (const m of masked.matchAll(REL_FILE_RE)) {
    const candidate = m[1];
    if (/^\d+\.\d+/.test(candidate)) continue;
    push(m[0], candidate, m[2] || m[3], m[4]);
  }
  const result = refs.slice(0, 20);
  if (raw.length <= MEMO_MAX_TEXT) memoSet(fileRefsCache, raw, result);
  return result;
}

function normalizePosixSegments(p) {
  const isAbs = p.startsWith("/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!isAbs) parts.push("..");
    } else {
      parts.push(seg);
    }
  }
  return (isAbs ? "/" : "") + parts.join("/");
}

function escapesBase(base, candidate) {
  const normBase = base.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const normCand = candidate.replace(/\\/g, "/").toLowerCase();
  return !(normCand === normBase || normCand.startsWith(normBase + "/"));
}

export function resolveFilePath(refPath, baseDirs = [], isWindows = true) {
  let p = String(refPath ?? "").trim();
  if (!p || /[\x00-\x1f]/.test(p)) return null;
  if (/^file:\/\/\//i.test(p)) {
    try {
      p = decodeURIComponent(p.slice(8).split(/[?#]/, 1)[0]);
    } catch {
      return null;
    }
    if (!/^[A-Za-z]:[\\/]/.test(p) && !p.startsWith("/")) p = "/" + p;
  }
  // Reject UNC network paths for safety.
  if (/^\\\\/.test(p) || /^\/\//.test(p)) return null;
  const winAbs = /^[A-Za-z]:[\\/]/.test(p);
  const posixAbs = p.startsWith("/");
  if (winAbs) {
    if (!isWindows) return null;
    const drive = p.slice(0, 2);
    const rest = normalizePosixSegments(p.slice(2).replace(/\\/g, "/"));
    return (drive + rest).replace(/\//g, "\\");
  }
  if (posixAbs) {
    return isWindows ? null : normalizePosixSegments(p);
  }
  const base = baseDirs.find((d) => typeof d === "string" && d.trim());
  if (!base) return null;
  const baseNorm = base.replace(/\\/g, "/").replace(/\/+$/, "");
  const joined = `${baseNorm}/${p.replace(/\\/g, "/")}`;
  let normalized;
  if (/^[A-Za-z]:\//.test(joined)) {
    normalized = joined.slice(0, 2) + normalizePosixSegments(joined.slice(2));
  } else {
    normalized = normalizePosixSegments(joined);
  }
  if (escapesBase(baseNorm, normalized)) return null;
  return isWindows ? normalized.replace(/\//g, "\\") : normalized;
}

function classifySeverity(text) {
  if (SEVERITY_CRITICAL_RE.test(text)) return "critical";
  if (SEVERITY_WARN_RE.test(text)) return "warning";
  if (SEVERITY_NIT_RE.test(text)) return "nit";
  return "info";
}

export function detectReview(record) {
  if (record?.kind === "hc_spawn" || record?.kind === "spawn_agent") {
    return EMPTY_REVIEW;
  }
  const text = String(record?.text ?? "");
  const senderLabel = String(record?.senderLabel ?? "");
  const cacheKey = text.length <= MEMO_MAX_TEXT ? `${senderLabel}\x1f${text}` : null;
  if (cacheKey !== null) {
    const cached = reviewCache.get(cacheKey);
    if (cached) return cached;
  }
  // Only sender's role identifies a review reply (not a task sent TO a reviewer).
  const senderIsReview = /\breview(?:er)?\b|审查|复核|评审/i.test(senderLabel);
  const hasStrongReview = REVIEW_STRONG_RE.test(text);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const comments = [];
  for (const line of lines) {
    const m = COMMENT_LINE_RE.exec(line);
    if (!m) continue;
    const body = m[1].trim();
    const files = extractFileRefs(body);
    const hasSevOrReview = REVIEW_STRONG_RE.test(body) || /^\[?(?:p[0-2]|bug|nit|warn|warning|critical|blocker)\]?[:\s]/i.test(body) || /\bsuggestion\b|建议|意见/i.test(body);
    if (hasSevOrReview || (senderIsReview && files.length)) {
      comments.push({ text: body, severity: classifySeverity(body), files });
    }
  }
  const isReview = Boolean(senderIsReview || hasStrongReview || comments.length > 0);
  if (!isReview) {
    if (cacheKey !== null) memoSet(reviewCache, cacheKey, EMPTY_REVIEW);
    return EMPTY_REVIEW;
  }
  let verdict = null;
  if (VERDICT_CHANGES_RE.test(text)) verdict = "changes";
  else if (!VERDICT_LGTM_NEG_RE.test(text) && VERDICT_LGTM_RE.test(text)) verdict = "lgtm";
  const result = { isReview: true, verdict, comments: comments.slice(0, 12) };
  if (cacheKey !== null) memoSet(reviewCache, cacheKey, result);
  return result;
}

function stripPromptPrefix(line) {
  let s = String(line ?? "").trim();
  for (let i = 0; i < 3; i++) {
    const next = s.replace(PROMPT_PREFIX_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function splitOption(tok) {
  if (!tok.startsWith("--") || tok === "--") return { flag: tok, inlineVal: undefined };
  const eq = tok.indexOf("=");
  if (eq === -1) return { flag: tok, inlineVal: undefined };
  return { flag: tok.slice(0, eq), inlineVal: tok.slice(eq + 1) };
}

const HC_EXEC_NAME_RE = /^hc(?:\.(?:exe|cmd|bat|com))?$/i;

function isHcExecutable(value) {
  let s = String(value ?? "").trim();
  if (!s) return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  const base = s.split(/[\\/]/).pop() || "";
  return HC_EXEC_NAME_RE.test(base);
}

// Match `hc [--json] send|run ...` where the executable may be `hc.exe` or a full path.
function parseHcInvocation(tokens) {
  if (!tokens?.length) return null;
  if (!isHcExecutable(tokens[0].value)) return null;
  let i = 1;
  while (i < tokens.length) {
    const { value, quoted } = tokens[i];
    if (!quoted && (value === "--json" || value.startsWith("--json="))) { i++; continue; }
    break;
  }
  if (i >= tokens.length) return null;
  const verb = String(tokens[i].value || "").toLowerCase();
  if (verb !== "send" && verb !== "run") return null;
  return { verb, args: tokens.slice(i + 1) };
}

function parseHcSendTokens(args, owner, index, rawLine) {
  const positional = [];
  let afterDash = false;
  let on = null;
  for (let i = 0; i < args.length; i++) {
    const { value, quoted } = args[i];
    if (!afterDash && !quoted && value === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && !quoted && value.startsWith("-")) {
      const { flag, inlineVal } = splitOption(value);
      if (HC_SEND_VALUE_FLAGS.has(flag)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i]?.value;
        if (flag === "--on" && val) on = val;
      }
      continue;
    }
    positional.push(value);
  }
  if (positional.length < 2) return null;
  const targetRaw = on && !positional[0].includes("/") ? `${on}/${positional[0]}` : positional[0];
  const target = resolveTarget(targetRaw, index, false);
  if (!target) return null;
  const text = positional.slice(1).join(" ").trim();
  if (!text || PLACEHOLDER_RE.test(text) || /^<[^>]+>$/.test(text)) return null;
  return {
    source: "a2a",
    kind: "hc_send",
    command: "hc send",
    sender: owner,
    senderLabel: findTerminal(index, owner)?.name || null,
    recipient: target.address,
    recipientLabel: target.label,
    text,
    rawCommand: rawLine.slice(0, 500),
  };
}

function parseHcRunTokens(args, owner, index, rawLine) {
  let bg = false;
  let name = null;
  let cwd = null;
  let on = null;
  let parent = null;
  let templateOverride = null;
  let afterDash = false;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const { value, quoted } = args[i];
    if (!afterDash && !quoted && value === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && !quoted && value.startsWith("-")) {
      const { flag, inlineVal } = splitOption(value);
      if (flag === "--bg") { bg = true; continue; }
      if (HC_RUN_VALUE_FLAGS.has(flag)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i]?.value;
        if (flag === "--name" && val) name = val;
        else if (flag === "--cwd" && val) cwd = val;
        else if (flag === "--on" && val) on = val;
        else if (flag === "--parent" && val) parent = val;
        else if (flag === "--template" && val) templateOverride = val;
        continue;
      }
      const pEq = /^-p=(.*)$/.exec(value);
      if (value === "-p" || pEq) {
        if (positional.length >= 1) {
          // Once the target command is known, -p belongs to that subcommand (e.g. `claude -p "task"`).
          positional.push(value);
          continue;
        }
        // Before the target, accept `-p <addr>` as shorthand for --parent and consume its value.
        const val = pEq ? pEq[1] : args[++i]?.value;
        if (val && ADDR_RE.test(val)) parent = val;
        continue;
      }
      // Unknown flags after the target are subcommand arguments; before it they are ignored hc options.
      if (positional.length >= 1) positional.push(value);
      continue;
    }
    positional.push(value);
  }
  const template = templateOverride || positional[0] || null;
  if (!template) return null;
  const taskArgs = templateOverride ? positional : positional.slice(1);
  const task = taskArgs.join(" ").trim();
  const isForegroundSpawn = taskArgs.length >= 1 && !SHELL_NOISE_RUN_RE.test(template) && Boolean(task);
  if (!bg && !name && !isForegroundSpawn) return null;
  if (task && PLACEHOLDER_RE.test(task)) return null;
  const sender = parent && ADDR_RE.test(parent) ? parent : owner;
  const targetRaw = name || template;
  const fullTarget = on && !targetRaw.includes("/") ? `${on}/${targetRaw}` : targetRaw;
  const target = resolveTarget(fullTarget, index, true);
  if (!target) return null;
  return {
    source: "a2a",
    kind: "hc_spawn",
    command: "hc run",
    sender,
    senderLabel: findTerminal(index, sender)?.name || null,
    recipient: target.address,
    recipientLabel: name || target.label || template,
    template,
    cwd: cwd || null,
    text: task || `Spawned ${template}`,
    rawCommand: rawLine.slice(0, 500),
  };
}

function parseDiyRelay(line, owner, index) {
  const m = /(['"])(.+?)\1\s*\|\s*(?:[^\s|]+\s+)*agent_history\.py\s+--send-to(?:=|\s+)([^\s|]+)/i.exec(line);
  if (!m) return null;
  const text = m[2].trim();
  if (!text || PLACEHOLDER_RE.test(text) || /^<[^>]+>$/.test(text)) return null;
  const target = resolveTarget(m[3], index, false);
  if (!target) return null;
  return {
    source: "a2a",
    kind: "hc_send",
    command: "agent_history --send-to",
    sender: owner,
    senderLabel: index.byAddr.get(owner)?.name || null,
    recipient: target.address,
    recipientLabel: target.label,
    text,
    rawCommand: line.slice(0, 500),
  };
}

export function parseHcCommands(lines, ownerAddress, liveTerminals = [], prebuiltIndex = null) {
  const index = prebuiltIndex || buildTerminalIndex(liveTerminals);
  const found = [];
  for (const raw of lines) {
    const rawTrim = String(raw ?? "").trim();
    if (!rawTrim || /^(?:\/\/|<!--|\*|-\s+use\b|\d+\.\s+)/i.test(rawTrim)) continue;
    // Skip shell comments except root prompt `# hc send/run` (including hc.exe / --json forms).
    if (/^#\s+/.test(rawTrim)) {
      const body = rawTrim.replace(/^#\s+/, "").replace(/^&\s+/, "");
      if (!parseHcInvocation(tokenizeShell(body).tokens)) continue;
    }
    if (!/\bhc(?:\.(?:exe|cmd|bat|com))?["']?\s/i.test(rawTrim) && !/agent_history\.py/i.test(rawTrim)) continue;
    const cleanedLine = stripPromptPrefix(rawTrim);
    if (!cleanedLine) continue;
    if (!/\bhc(?:\.(?:exe|cmd|bat|com))?["']?\s/i.test(cleanedLine) && !/agent_history\.py\s+--send-to/i.test(cleanedLine)) continue;
    const relay = parseDiyRelay(cleanedLine, ownerAddress, index);
    if (relay) {
      found.push(relay);
      continue;
    }
    for (const seg of splitShellSegments(cleanedLine)) {
      let part = stripPromptPrefix(seg).replace(/^&\s+/, "");
      if (part.startsWith("(") && part.endsWith(")")) part = part.slice(1, -1).trim();
      const { tokens, closed } = tokenizeShell(part);
      if (!closed) continue;
      const invocation = parseHcInvocation(tokens);
      if (!invocation) continue;
      const parsed = invocation.verb === "send"
        ? parseHcSendTokens(invocation.args, ownerAddress, index, part)
        : parseHcRunTokens(invocation.args, ownerAddress, index, part);
      if (parsed) found.push(parsed);
    }
  }
  return found;
}

export function parseHcMarkers(lines, ownerAddress, liveTerminals = [], prebuiltIndex = null) {
  const index = prebuiltIndex || buildTerminalIndex(liveTerminals);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = String(lines[i] ?? "").trim();
    if (!raw.includes('<hc from="')) continue;
    const open = MARKER_OPEN_RE.exec(raw);
    if (!open) continue;
    const sender = open[1];
    const senderLabel = (open[2] || findTerminal(index, sender)?.name || "").trim() || null;
    const reach = open[3] || null;
    const rest = open[4];
    const closeIdx = rest.indexOf("</hc>");
    let body = "";
    if (closeIdx !== -1) {
      body = rest.slice(0, closeIdx).trim();
    } else {
      // Multi-line <hc from="...">...</hc> block.
      const parts = rest ? [rest] : [];
      let closed = false;
      for (let j = i + 1; j < lines.length && j - i <= 80; j++) {
        const nextLine = String(lines[j] ?? "");
        const end = nextLine.indexOf("</hc>");
        if (end !== -1) {
          if (nextLine.slice(0, end).trim()) parts.push(nextLine.slice(0, end));
          i = j;
          closed = true;
          break;
        }
        parts.push(nextLine);
        if (parts.join("\n").length > 8000) break;
      }
      if (!closed) continue;
      body = parts.join("\n").trim();
    }
    if (!body) continue;
    found.push({
      source: "a2a",
      kind: "hc_marker",
      command: "<hc>",
      sender,
      senderLabel,
      recipient: ownerAddress,
      recipientLabel: findTerminal(index, ownerAddress)?.name || null,
      reach,
      text: body,
    });
  }
  return found;
}

export function collectSpawnRecords(liveTerminals = [], now = Date.now(), prebuiltIndex = null) {
  const index = prebuiltIndex || buildTerminalIndex(liveTerminals);
  const out = [];
  for (const t of liveTerminals) {
    if (!t?.address || !t?.parent) continue;
    const argv = Array.isArray(t.argv) ? t.argv.filter((x) => typeof x === "string") : [];
    const cmdOrTemplate = t.template || argv[0] || t.program?.key || "agent";
    const task = argv.slice(1).join(" ").trim();
    out.push(
      enrichRecord(
        {
          source: "a2a",
          kind: "hc_spawn",
          command: "hc run",
          sender: t.parent,
          senderLabel: index.byAddr.get(t.parent)?.name || null,
          recipient: t.address,
          recipientLabel: t.name || t.program?.name || null,
          template: cmdOrTemplate,
          cwd: t.cwd || null,
          createdMs: Number.isFinite(t.created_ms) ? t.created_ms : null,
          time: Number.isFinite(t.created_ms) ? t.created_ms : now,
          text: task || `Spawned ${cmdOrTemplate}`,
          rawCommand: argv.length ? `hc run ${argv.join(" ")}`.slice(0, 500) : null,
        },
        liveTerminals,
        now,
        index,
      ),
    );
  }
  return out;
}

export function enrichRecord(record, liveTerminals = [], now = Date.now(), prebuiltIndex = null) {
  const index = prebuiltIndex || buildTerminalIndex(liveTerminals);
  const senderTerm = findTerminal(index, record.sender);
  const recipientTerm = findTerminal(index, record.recipient);
  const isSpawn = record.kind === "hc_spawn" || record.kind === "spawn_agent";
  // Never infer senderApp from a spawn template: that template describes the child.
  const senderApp = record.senderApp || detectTerminalApp(senderTerm) || null;
  const recipientApp = record.recipientApp || detectTerminalApp(recipientTerm)
    || (isSpawn ? inferAgentApp(record.template) : null) || null;
  const files = extractFileRefs(record.text);
  const review = detectReview(record);
  const cwd = record.cwd || senderTerm?.cwd || recipientTerm?.cwd || null;
  const full = {
    ...record,
    session: "a2a",
    time: Number.isFinite(record.time) ? record.time : now,
    senderLabel: record.senderLabel || senderTerm?.name || null,
    recipientLabel: record.recipientLabel || recipientTerm?.name || null,
    senderApp,
    recipientApp,
    cwd,
    files,
    isReview: review.isReview,
    verdict: review.verdict,
    comments: review.comments,
  };
  full.id = record.id || a2aId(full);
  return full;
}

export function mergeA2ARecords(existing = [], incoming = [], clearedIds = new Set(), maxItems = A2A_MAX_ITEMS) {
  if (!incoming.length) {
    const hasCleared = clearedIds.size > 0 && existing.some((item) => item?.id && clearedIds.has(item.id));
    if (!hasCleared && existing.length <= maxItems) {
      return { records: existing, changed: false };
    }
  }
  const map = new Map();
  let changed = false;
  for (const item of existing) {
    if (!item?.id || clearedIds.has(item.id)) continue;
    map.set(item.id, item);
  }
  for (const item of incoming) {
    if (!item?.id || clearedIds.has(item.id)) continue;
    const prev = map.get(item.id);
    if (!prev) {
      map.set(item.id, item);
      changed = true;
      continue;
    }
    const senderLabel = prev.senderLabel || item.senderLabel || null;
    const recipientLabel = prev.recipientLabel || item.recipientLabel || null;
    const senderApp = prev.senderApp || item.senderApp || null;
    const recipientApp = prev.recipientApp || item.recipientApp || null;
    const cwd = prev.cwd || item.cwd || null;
    const reach = prev.reach || item.reach || null;
    const files = prev.files?.length ? prev.files : (item.files ?? []);
    const isReview = Boolean(prev.isReview || item.isReview);
    const verdict = prev.verdict || item.verdict || null;
    const comments = prev.comments?.length ? prev.comments : (item.comments ?? []);
    const text = (item.text?.length ?? 0) > (prev.text?.length ?? 0) ? item.text : prev.text;
    const rawCommand = prev.rawCommand || item.rawCommand || null;
    if (
      senderLabel !== (prev.senderLabel ?? null) ||
      recipientLabel !== (prev.recipientLabel ?? null) ||
      senderApp !== (prev.senderApp ?? null) ||
      recipientApp !== (prev.recipientApp ?? null) ||
      cwd !== (prev.cwd ?? null) ||
      reach !== (prev.reach ?? null) ||
      files.length !== (prev.files?.length ?? 0) ||
      isReview !== Boolean(prev.isReview) ||
      verdict !== (prev.verdict ?? null) ||
      comments.length !== (prev.comments?.length ?? 0) ||
      text !== prev.text ||
      rawCommand !== (prev.rawCommand ?? null)
    ) {
      map.set(item.id, {
        ...prev,
        senderLabel,
        recipientLabel,
        senderApp,
        recipientApp,
        cwd,
        reach,
        files,
        isReview,
        verdict,
        comments,
        text,
        rawCommand,
      });
      changed = true;
    }
  }
  const records = [...map.values()]
    .sort((a, b) => (b.time || 0) - (a.time || 0))
    .slice(0, maxItems);
  return { records, changed };
}

const terminalProbeCache = new Map();

export function scanLiveA2A(readRows, liveTerminals = [], existing = [], now = Date.now(), options = {}) {
  const clearedIds = options.clearedIds instanceof Set ? options.clearedIds : new Set();
  const useCache = Boolean(options.useFingerprintCache);
  const index = buildTerminalIndex(liveTerminals);
  const incoming = [];
  // 1. Authoritative parent/argv/created_ms spawns from Core.
  for (const spawn of collectSpawnRecords(liveTerminals, now, index)) {
    incoming.push(spawn);
  }
  // 2. Screen-scraped hc send/run commands and multi-line <hc> reports.
  for (const term of liveTerminals) {
    if (!term?.address || (term.state && term.state !== "live")) continue;
    try {
      let meta = null;
      if (useCache) {
        const cached = terminalProbeCache.get(term.address);
        if (cached) {
          const probe = probeTerminalTail(term.address, readRows);
          if (!probe) continue;
          if (probe.total < cached.total) {
            terminalProbeCache.delete(term.address);
          } else if (probe.total === cached.total && probe.tailFp === cached.tailFp) {
            continue;
          }
          if (probe.total === 0) {
            terminalProbeCache.set(term.address, { total: 0, tailFp: "0" });
            continue;
          }
          if (probe.tailPage && probe.tailFrom === 0 && probe.tailPage.rows.length === probe.total) {
            meta = {
              lines: rowsToLines(probe.tailPage.rows),
              total: probe.total,
              tailFp: probe.tailFp,
            };
          } else {
            meta = readTerminalLinesWithMeta(term.address, readRows, 1024, probe.total);
          }
        }
      }
      if (!meta) {
        meta = readTerminalLinesWithMeta(term.address, readRows, 1024);
      }
      if (!meta) continue;
      terminalProbeCache.set(term.address, { total: meta.total, tailFp: meta.tailFp });
      const lines = meta.lines;
      if (!lines.length) continue;
      for (const m of parseHcMarkers(lines, term.address, liveTerminals, index)) {
        incoming.push(enrichRecord(m, liveTerminals, now, index));
      }
      for (const c of parseHcCommands(lines, term.address, liveTerminals, index)) {
        incoming.push(enrichRecord(c, liveTerminals, now, index));
      }
    } catch {
      // Never abort remaining terminals on a transient read error.
    }
  }
  return mergeA2ARecords(existing, incoming, clearedIds);
}

function canonicalParty(id, label, byName) {
  const raw = String(id ?? "").trim();
  if (!raw) return "unknown";
  if (raw === "You" || ADDR_RE.test(raw)) return raw;
  if (label && byName.has(label.toLowerCase())) return byName.get(label.toLowerCase());
  return byName.get(raw.toLowerCase()) || raw;
}

export function buildThreads(records = [], liveTerminals = []) {
  const { byAddr, byName } = buildTerminalIndex(liveTerminals);
  const byPair = new Map();
  const spawnParent = new Map(); // child -> { parent, time }
  // Process oldest -> newest so latest spawn wins parent mapping.
  const orderedRecords = [...records].sort((a, b) => (a.time || 0) - (b.time || 0));
  for (const r of orderedRecords) {
    const a = canonicalParty(r.sender, r.senderLabel, byName);
    const b = canonicalParty(r.recipient, r.recipientLabel, byName);
    if (r.kind === "hc_spawn" || r.kind === "spawn_agent") {
      spawnParent.set(b, a);
    }
    const pair = [a, b].sort();
    const id = pair.join(" ↔ ");
    let thread = byPair.get(id);
    if (!thread) {
      thread = {
        id,
        parties: pair,
        parent: null,
        child: null,
        records: [],
        files: [],
        reviewCount: 0,
        spawnCount: 0,
        lastTime: 0,
        _fileKeys: new Set(),
      };
      byPair.set(id, thread);
    }
    thread.records.push(r);
    if (r.kind === "hc_spawn" || r.kind === "spawn_agent") thread.spawnCount++;
    if (r.isReview) thread.reviewCount++;
    if ((r.time || 0) > thread.lastTime) thread.lastTime = r.time || 0;
    for (const f of r.files ?? extractFileRefs(r.text)) {
      const fk = `${f.path.toLowerCase()}:${f.line || ""}`;
      if (!thread._fileKeys.has(fk)) {
        thread._fileKeys.add(fk);
        thread.files.push(f);
      }
    }
  }

  const threads = [];
  for (const t of byPair.values()) {
    delete t._fileKeys;
    const [p0, p1] = t.parties;
    if (spawnParent.get(p1) === p0 || byAddr.get(p1)?.parent === p0) {
      t.parent = p0;
      t.child = p1;
    } else if (spawnParent.get(p0) === p1 || byAddr.get(p0)?.parent === p1) {
      t.parent = p1;
      t.child = p0;
    }
    threads.push(t);
  }
  threads.sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0));
  const parentCounts = new Map();
  for (const t of threads) {
    if (t.parent) parentCounts.set(t.parent, (parentCounts.get(t.parent) ?? 0) + 1);
  }
  const ordered = [];
  const placed = new Set();
  for (const t of threads) {
    if (placed.has(t.id)) continue;
    if (t.parent && (parentCounts.get(t.parent) ?? 0) > 1) {
      const siblings = threads.filter((o) => !placed.has(o.id) && o.parent === t.parent);
      siblings.forEach((s, i) => {
        placed.add(s.id);
        ordered.push({ ...s, tree: i === siblings.length - 1 ? "└" : "├" });
      });
    } else {
      placed.add(t.id);
      ordered.push({ ...t, tree: null });
    }
  }
  return ordered;
}

// ── Serialized persistence & lifecycle-safe watcher ─────────────────────────

let cache = { records: [], clearedIds: new Set(), raw: null, loaded: false };
let saving = Promise.resolve();
let lastWatcherTick = 0;

function parseLogFile(raw) {
  if (!raw) return { records: [], clearedIds: new Set() };
  try {
    const parsed = JSON.parse(raw);
    const records = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.records) ? parsed.records : []);
    const clearedIds = new Set(Array.isArray(parsed?.clearedIds) ? parsed.clearedIds : []);
    return { records, clearedIds };
  } catch {
    return null;
  }
}

function serializeLog(records, clearedIds) {
  const trimmedCleared = [...clearedIds].slice(-A2A_MAX_CLEARED);
  return JSON.stringify({ version: 1, records, clearedIds: trimmedCleared }, null, 2);
}

async function loadUnlocked() {
  const path = appHome() + A2A_LOG_FILE;
  try {
    const raw = await readTextFile(path);
    if (raw === null) {
      cache = { records: [], clearedIds: new Set(), raw: null, loaded: true };
      return cache.records;
    }
    const parsed = parseLogFile(raw);
    if (!parsed) {
      // Corrupt JSON on disk: keep exact raw snapshot so next save can atomically replace it.
      cache = { records: [], clearedIds: new Set(), raw, loaded: true };
      return cache.records;
    }
    cache = { records: parsed.records, clearedIds: parsed.clearedIds, raw, loaded: true };
    return cache.records;
  } catch {
    cache = { ...cache, loaded: true };
    return cache.records;
  }
}

export function loadA2ALog() {
  const run = saving.then(() => loadUnlocked());
  saving = run.catch(() => {});
  return run;
}

export function cachedA2ARecords() {
  return cache.records;
}

async function saveUnlocked(records, clearedIds, isClear = false) {
  const path = appHome() + A2A_LOG_FILE;
  const payload = serializeLog(records, clearedIds);
  if (payload === cache.raw) return false;
  try {
    await writeTextFile(path, payload, cache.raw);
    cache = { records, clearedIds: new Set(clearedIds), raw: payload, loaded: true };
    setShared(A2A_REV_KEY, (shared(A2A_REV_KEY) ?? 0) + 1);
    return true;
  } catch {
    // Re-read once on stale snapshot; handle corrupt JSON cleanly without deadlocking.
    try {
      const freshRaw = await readTextFile(path);
      const freshParsed = parseLogFile(freshRaw);
      let nextRecords;
      let nextCleared;
      if (isClear) {
        nextCleared = new Set([...(freshParsed?.clearedIds ?? []), ...clearedIds]);
        nextRecords = [];
      } else {
        nextCleared = new Set([...(freshParsed?.clearedIds ?? []), ...clearedIds]);
        nextRecords = freshParsed
          ? mergeA2ARecords(freshParsed.records, records, nextCleared).records
          : records;
      }
      const nextPayload = serializeLog(nextRecords, nextCleared);
      await writeTextFile(path, nextPayload, freshRaw);
      cache = { records: nextRecords, clearedIds: nextCleared, raw: nextPayload, loaded: true };
      setShared(A2A_REV_KEY, (shared(A2A_REV_KEY) ?? 0) + 1);
      return true;
    } catch {
      return false;
    }
  }
}

export function scanAndPersistA2A(options = {}) {
  const task = saving.then(async () => {
    if (!cache.loaded) await loadUnlocked();
    const result = scanLiveA2A(terminalRows, terminals(), cache.records, Date.now(), {
      clearedIds: cache.clearedIds,
      useFingerprintCache: options.useFingerprintCache,
    });
    if (result.changed) await saveUnlocked(result.records, cache.clearedIds, false);
    return result;
  }).catch(() => ({ records: cache.records, changed: false }));
  saving = task.catch(() => {});
  return task;
}

export function clearA2ALog() {
  const task = saving.then(async () => {
    if (!cache.loaded) await loadUnlocked();
    const nextCleared = new Set(cache.clearedIds);
    for (const r of cache.records) if (r?.id) nextCleared.add(r.id);
    // Also dismiss currently visible spawn/screen items so the next tick won't resurrect them.
    const current = scanLiveA2A(terminalRows, terminals(), [], Date.now(), {
      clearedIds: new Set(),
      useFingerprintCache: false,
    });
    for (const r of current.records) if (r?.id) nextCleared.add(r.id);
    terminalProbeCache.clear();
    return saveUnlocked([], nextCleared, true);
  }).catch(() => false);
  saving = task.catch(() => {});
  return task;
}

export function watchA2A(cx) {
  if (checking()) return;
  const now = Date.now();
  if (now - lastWatcherTick < 15000 && lastWatcherTick > 0) return;
  lastWatcherTick = now;
  cx.spawn(async () => {
    await loadA2ALog();
    await scanAndPersistA2A({ useFingerprintCache: false });
    setShared(A2A_REV_KEY, (shared(A2A_REV_KEY) ?? 0) + 1);
  });
  cx.timer.every(A2A_POLL_INTERVAL_MS, (ctx) => {
    lastWatcherTick = Date.now();
    if (window()?.visible === false) return;
    ctx.spawn(async () => {
      await scanAndPersistA2A({ useFingerprintCache: true });
    });
  });
}
