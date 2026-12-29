import { hostPlatform } from "./host.js";
// Pictures for image(), which reads only from the Herdr home: a local picture file is
// copied into data/cria-file-preview/, named by its path and modification time; a web
// image, once the person asked, is downloaded there (https only, 5 MB, 10 s, image
// types only). Each is measured: sips on macOS, `file` on Linux, WPF on
// Windows, the SVG's own width/height or viewBox.
import { exec, appHome } from "herdr";
import { extension, viewerFor } from "./kinds.js";
import { svgSize } from "./svg-size.js";
import { imageExtension } from "./mime.js";
import { programs, pictureSize } from "./programs.js";
import { readText } from "./viewers/text.js";

const DIR = () => `${appHome().split("\\").join("/")}/data/cria-file-preview`;
const here = () => programs(hostPlatform());

// A short, stable name for a path (FNV-1a).
export function key(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

// Size in pixels of a cached picture, by its name in data/cria-file-preview/.
async function measure(name) {
  const file = `${DIR()}/${name}`;
  if (name.endsWith(".svg")) return svgSize(await readText(file));
  return pictureSize((await exec(...here().size(file))).stdout);
}

async function picture(name) {
  const size = await measure(name);
  if (!(size.width > 0 && size.height > 0)) throw new Error("This image format can't be shown");
  return { path: `data/cria-file-preview/${name}`, ...size };
}

// A document's images stage when it opens, with no click, so a document must not be able
// to fill the disk: picture types only, each up to STAGE_BYTES, at most STAGE_COUNT of them.
export const STAGE_BYTES = 10 * 1024 * 1024, STAGE_COUNT = 50;

/** Resolves { path (for image()), width, height } for a local picture. */
export async function stageImage(file) {
  if (viewerFor(file) !== "image") throw new Error("Not a picture file");
  const r = await exec(...here().stage(file, DIR(), key(file), extension(file), STAGE_BYTES));
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot read this image");
  const name = r.stdout.trim();
  return picture(name).catch(async (e) => { await exec(...here().remove(`${DIR()}/${name}`)); throw e; });
}

/** The same for a web image: downloaded, then kept only when it is an image. */
export async function fetchImage(url) {
  const k = key(url), r = await exec(...here().fetch(url, DIR(), k));
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Download failed");
  const ext = imageExtension(r.stdout.trim()), tmp = `${DIR()}/${k}.download`;
  if (!ext) { await exec(...here().remove(tmp)); throw new Error(`Not an image (${r.stdout.trim()})`); }
  const kept = `${DIR()}/${k}.${ext}`;
  await exec(...here().move(tmp, kept));
  return picture(`${k}.${ext}`).catch(async (e) => { await exec(...here().remove(kept)); throw e; });
}

/** Drops cached pages and pictures older than two weeks. */
export function pruneCache() {
  return exec(...here().prune(DIR())).catch(() => null);
}
