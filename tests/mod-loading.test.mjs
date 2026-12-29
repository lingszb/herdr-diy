import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import { VIEWER_OF } from "../mods/files-icons-markdown/preview/kinds.js";

// Follow the literal relative imports used by Herdr mods. Count UTF-8 source
// with normalized line endings, not runtime memory or time spent in QuickJS.
function graph(mod, includeDynamic = false) {
  const files = new Set();
  let bytes = 0;
  function visit(file) {
    if (files.has(file)) return;
    assert.ok(!file.startsWith("../"), mod + " imports outside its directory: " + file);
    files.add(file);
    const source = readFileSync(new URL("../mods/" + mod + "/" + file, import.meta.url), "utf8");
    bytes += Buffer.byteLength(source.replaceAll("\r\n", "\n"));
    const follow = path => visit(posix.join(posix.dirname(file), path));
    for (const match of source.matchAll(/^import\s+(?:[^;]*?\s+from\s+)?["'](\.[^"']+)["']/gm)) follow(match[1]);
    if (includeDynamic) {
      for (const match of source.matchAll(/\bimport\(["'](\.[^"']+)["']\)/g)) follow(match[1]);
    }
  }
  visit("main.js");
  return { files, bytes };
}

for (const [mod, deferred] of [
  ["better-sidebar", ["views/messages.js", "views/usage.js", "views/usage-charts.js"]],
  ["files-icons-markdown", [
    ...Array.from(new Set(["code", ...Object.values(VIEWER_OF)]), kind => "preview/viewers/" + kind + ".js"),
    "preview/vendor/beautiful-mermaid.js",
  ]],
]) {
  test(mod + " keeps optional modules reachable outside the static import chain", t => {
    const initial = graph(mod);
    const full = graph(mod, true);
    t.diagnostic(initial.files.size + " static files, " + initial.bytes + " bytes");
    for (const file of deferred) {
      assert.ok(!initial.files.has(file), "loaded eagerly: " + file);
      assert.ok(full.files.has(file), "missing lazy import: " + file);
    }
  });
}
