// Pure helpers for Mermaid SVG rendering (adapted from werlang/herdr-file-editor, MIT).
// See NOTICE and vendor/beautiful-mermaid.LICENSES.txt.

export const MERMAID_RENDER_VERSION = "beautiful-mermaid@1.1.3/3";

const MAX_SOURCE_CHARS = 20_000;
const MAX_SOURCE_LINES = 250;

export function mermaidSourceFits(source) {
  return typeof source === "string"
    && source.length <= MAX_SOURCE_CHARS
    && source.split("\n", MAX_SOURCE_LINES + 1).length <= MAX_SOURCE_LINES;
}

export function mermaidSourcePreview(source) {
  const lines = source.slice(0, 3_600).replace(/[\uD800-\uDBFF]$/, "").split("\n", 61);
  const excerpt = lines.slice(0, 60).join("\n");
  return excerpt.length < source.length ? `${excerpt}\n… Open Raw to view the full diagram source.` : excerpt;
}

export const MERMAID_FONTS = "Inter, 'Segoe UI', 'Helvetica Neue', Helvetica, Arial, 'Noto Sans', 'DejaVu Sans', sans-serif";

const MAX_RASTER_SCALE = 3;
const MAX_RASTER_SIDE = 2400;

export function isMermaidLang(lang) {
  return typeof lang === "string" && lang.trim().toLowerCase() === "mermaid";
}

export function mermaidColors(t) {
  const colors = { bg: t?.background || "#ffffff", fg: t?.foreground || "#27272a" };
  if (t?.accent) colors.accent = t.accent;
  if (t?.muted) colors.muted = t.muted;
  return colors;
}

// The bundled parser consumes trailing dashes as part of a bare flowchart ID.
// Leave quoted text, shape labels, comments and other diagram grammars alone.
export function diagramSource(source) {
  if (!/^(?:\s*%%[^\n]*\n)*\s*(?:graph|flowchart)\b/i.test(source)) return source;
  return source.replace(/%%[^\n]*|"[^"\n]*"|\[[^\]\n]*\]|\([^)\n]*\)|\{[^}\n]*\}|[\w](?=-->)/g,
    token => token.length === 1 ? token + " " : token);
}

export function mermaidKey(source, colors) {
  const text = `${MERMAID_RENDER_VERSION}\n${JSON.stringify(colors ?? {})}\n${source ?? ""}`;
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

export function mermaidDisplaySize(natural, maxWidth) {
  const w = Math.max(1, natural?.width || 1);
  const h = Math.max(1, natural?.height || 1);
  const limit = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : w;
  const width = Math.min(w, limit);
  return { width, height: Math.max(1, Math.round(h * width / w)) };
}

export function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export function flattenMermaidSvg(svg) {
  const root = /<svg\b[^>]*>/i.exec(svg);
  if (!root) throw new Error("the renderer returned no <svg>");
  const tag = root[0];

  const vars = new Map();
  for (const block of svg.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) || []) collectCustomProperties(block, vars);
  collectCustomProperties(attribute(tag, "style") ?? "", vars);

  const viewBox = (attribute(tag, "viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const hasViewBox = viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0;
  const width = hasViewBox ? viewBox[2] : Number.parseFloat(attribute(tag, "width") ?? "") || 300;
  const height = hasViewBox ? viewBox[3] : Number.parseFloat(attribute(tag, "height") ?? "") || 150;
  const scale = Math.min(MAX_RASTER_SCALE, MAX_RASTER_SIDE / Math.max(width, height));

  const stripAttr = hasViewBox
    ? /\s(?:width|height|style)\s*=\s*(?:"[^"]*"|'[^']*')/gi
    : /\s(?:width|height|style|viewBox)\s*=\s*(?:"[^"]*"|'[^']*')/gi;
  let rootTag = tag
    .replace(stripAttr, "")
    .replace(/^<svg/i, `<svg width="${Math.max(1, Math.round(width * scale))}" height="${Math.max(1, Math.round(height * scale))}"`);
  if (!hasViewBox) rootTag = rootTag.replace(/^<svg/i, `<svg viewBox="0 0 ${width} ${height}"`);

  let body = svg.slice(0, root.index) + rootTag + svg.slice(root.index + tag.length);
  const resolve = (css) => resolveColorMix(resolveVars(css, vars, 0));
  body = body.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs, css) => {
    const cleaned = css
      .replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;/g, "")
      .replace(/(^|[;{\s])--[\w-]+\s*:[^;{}]*;/g, "$1")
      .replace(/font-family\s*:[^;}]*/g, `font-family: ${MERMAID_FONTS}`);
    return `<style${attrs}>${resolve(cleaned)}</style>`;
  });
  body = body.replace(/(<[A-Za-z][^<>]*>)/g, (tag) =>
    tag.replace(/(\s)([\w:-]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)')/g, (m, sp, name, eq, dq, sq) => {
      const q = dq !== undefined ? '"' : "'";
      const value = dq ?? sq;
      return name.startsWith("data-") || !/var\(|color-mix\(/.test(value) ? m : `${sp}${name}${eq}${q}${resolve(value)}${q}`;
    })
  );
  return { text: body, width: round2(width), height: round2(height) };
}

export function readMermaidSvgSize(svg) {
  if (!svg?.trimEnd().endsWith("</svg>")) return null;
  const root = /<svg\b[^>]*>/i.exec(svg ?? "");
  if (!root) return null;
  const viewBox = (attribute(root[0], "viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (viewBox.length !== 4 || !viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[3] <= 0) return null;
  return { width: round2(viewBox[2]), height: round2(viewBox[3]) };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function attribute(tag, name) {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[1] ?? m[2]) : null;
}

function collectCustomProperties(css, vars) {
  const re = /(--[\w-]+)\s*:\s*([^;{}]+)/g;
  let m;
  while ((m = re.exec(css))) vars.set(m[1], m[2].trim());
}

function closingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (text[i] === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim());
}

function resolveVars(text, vars, depth) {
  if (depth > 16 || !text.includes("var(")) return text;
  let out = "";
  let i = 0;
  for (;;) {
    const at = text.indexOf("var(", i);
    if (at < 0) return out + text.slice(i);
    const end = closingParen(text, at + 3);
    if (end < 0) return out + text.slice(i);
    const [name, ...rest] = splitTopLevel(text.slice(at + 4, end));
    const fallback = rest.length ? rest.join(", ") : null;
    const value = vars.has(name) ? vars.get(name) : fallback ?? "";
    out += text.slice(i, at) + resolveVars(value, vars, depth + 1);
    i = end + 1;
  }
}

function resolveColorMix(text) {
  let out = "";
  let i = 0;
  for (;;) {
    const at = text.indexOf("color-mix(", i);
    if (at < 0) return out + text.slice(i);
    const end = closingParen(text, at + 9);
    if (end < 0) return out + text.slice(i);
    out += text.slice(i, at) + mixColors(resolveColorMix(text.slice(at + 10, end)));
    i = end + 1;
  }
}

function mixColors(args) {
  const [, first = "", second = ""] = splitTopLevel(args);
  const a = colorStop(first);
  const b = colorStop(second);
  if (!a.color || !b.color) return a.color ? formatColor(a.color) : b.color ? formatColor(b.color) : "#000000";
  let pa = a.pct;
  let pb = b.pct;
  if (pa == null && pb == null) pa = pb = 50;
  else if (pa == null) pa = 100 - pb;
  else if (pb == null) pb = 100 - pa;
  const total = pa + pb;
  if (total <= 0) return formatColor(a.color);
  pa /= total;
  pb /= total;
  const alpha = a.color.a * pa + b.color.a * pb;
  const channel = (k) => (alpha > 0 ? (a.color[k] * a.color.a * pa + b.color[k] * b.color.a * pb) / alpha : 0);
  return formatColor({ r: channel("r"), g: channel("g"), b: channel("b"), a: alpha });
}

function colorStop(text) {
  const m = /^(.*?)(?:\s+(-?\d+(?:\.\d+)?)%)?$/.exec(text.trim());
  return { color: parseColor(m?.[1] ?? ""), pct: m?.[2] != null ? Number(m[2]) : null };
}

export function parseColor(text) {
  const s = String(text ?? "").trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (s === "white") return { r: 255, g: 255, b: 255, a: 1 };
  if (s === "black") return { r: 0, g: 0, b: 0, a: 1 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const fn = /^rgba?\(([^)]*)\)$/.exec(s);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const channel = (p) => (p.endsWith("%") ? (Number.parseFloat(p) * 255) / 100 : Number.parseFloat(p));
    const alpha = parts[3] == null ? 1 : parts[3].endsWith("%") ? Number.parseFloat(parts[3]) / 100 : Number.parseFloat(parts[3]);
    const c = { r: channel(parts[0]), g: channel(parts[1]), b: channel(parts[2]), a: alpha };
    return [c.r, c.g, c.b, c.a].every(Number.isFinite) ? c : null;
  }
  return null;
}

function formatColor(c) {
  const byte = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const a = Math.max(0, Math.min(1, c.a));
  if (a >= 0.999) return "#" + [c.r, c.g, c.b].map((v) => byte(v).toString(16).padStart(2, "0")).join("");
  return `rgba(${byte(c.r)},${byte(c.g)},${byte(c.b)},${Math.round(a * 1000) / 1000})`;
}
