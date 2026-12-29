import { hostPlatform } from "./host.js";
// Schedules one visible Mermaid diagram at a time and caches flattened SVGs under
// data/cria-file-preview/mermaid/. Uses only herdr APIs (no Node built-ins).
import { appHome, checking, exec, readTextFile, writeTextFile } from "herdr";
import { diagramSource, flattenMermaidSvg, mermaidKey, mermaidSourceFits, readMermaidSvgSize, utf8ByteLength } from "./mermaid-svg.js";
import { powershell, win } from "./platform.js";

const CACHE_DIR = "data/cria-file-preview/mermaid";
const MAX_RECENT_DRAWINGS = 200;
const MAX_SVG_BYTES = 1024 * 1024;
const PENDING = { status: "pending" };
const DIAGRAM_TOO_LARGE = { status: "error", message: "Diagram is too large to render in the preview." };
let pruning;

export class MermaidDiagrams {
  constructor() {
    this.entries = new Map();
    this.beginFrame();
    this.inFlight = null;
    this.closed = false;
  }

  beginFrame() {
    this.visible = new Set();
    this.next = null;
  }

  get(source, colors) {
    if (!mermaidSourceFits(source)) return DIAGRAM_TOO_LARGE;
    const key = mermaidKey(source, colors);
    this.visible.add(key);
    const drawing = this.entries.get(key);
    if (drawing) {
      this.entries.delete(key);
      this.entries.set(key, drawing);
      return drawing;
    }
    if (key !== this.inFlight) this.next ??= { key, source, colors };
    return PENDING;
  }

  pump(cx) {
    if (this.entries.size > MAX_RECENT_DRAWINGS) {
      for (const key of this.entries.keys()) {
        if (!this.visible.has(key)) this.entries.delete(key);
        if (this.entries.size <= MAX_RECENT_DRAWINGS) break;
      }
    }
    if (this.closed || this.inFlight || !this.next || checking()) return;
    const job = this.next;
    this.inFlight = job.key;
    cx.spawn(async (taskCx) => {
      try {
        const result = await drawDiagram(job);
        if (!this.closed) this.entries.set(job.key, result);
      } finally {
        this.inFlight = null;
        if (!this.closed) taskCx.notify();
      }
    });
  }

  close() {
    this.closed = true;
    this.entries.clear();
    this.beginFrame();
  }
}

async function ensureDir(dir) {
  if (hostPlatform() === "windows") {
    await exec(...powershell("[void][IO.Directory]::CreateDirectory($args[0])", win(dir))).catch(() => null);
  } else {
    await exec("mkdir", ["-p", dir]).catch(() => null);
  }
}

async function drawDiagram({ key, source, colors }) {
  const src = `${CACHE_DIR}/${key}.svg`;
  try {
    const home = appHome().replaceAll("\\", "/");
    const dir = `${home}/${CACHE_DIR}`;
    const path = `${home}/${src}`;
    await pruneOldDrawings(dir);
    const snapshot = await readTextFile(path);
    const cachedSize = readMermaidSvgSize(snapshot);
    if (cachedSize) return { status: "ready", src, ...cachedSize };

    const { renderMermaidSVG } = await import("./vendor/beautiful-mermaid.js");
    const svg = flattenMermaidSvg(renderMermaidSVG(diagramSource(source), { ...colors, transparent: true }));
    if (utf8ByteLength(svg.text) > MAX_SVG_BYTES) return DIAGRAM_TOO_LARGE;
    await ensureDir(dir);
    try {
      await writeTextFile(path, svg.text, snapshot);
    } catch (error) {
      const size = readMermaidSvgSize(await readTextFile(path).catch(() => null));
      if (!size) throw error;
      return { status: "ready", src, ...size };
    }
    return { status: "ready", src, width: svg.width, height: svg.height };
  } catch (error) {
    const message = String(error?.message ?? error).trim().split("\n")[0].slice(0, 300);
    return { status: "error", message: message || "Could not draw this diagram." };
  }
}

function pruneOldDrawings(dir) {
  if (hostPlatform() === "windows") return;
  pruning ??= exec("find", [dir, "-name", "*.svg", "-type", "f", "-mtime", "+30", "-delete"]).catch(() => null);
  return pruning;
}
