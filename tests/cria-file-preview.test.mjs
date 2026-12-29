import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

import { viewerFor } from "../mods/files-icons-markdown/preview/kinds.js";
import { splitBlocks } from "../mods/files-icons-markdown/preview/markdown-blocks.js";
import {
  diagramSource,
  flattenMermaidSvg,
  mermaidColors,
  mermaidKey,
  mermaidSourceFits,
  readMermaidSvgSize,
  utf8ByteLength,
} from "../mods/files-icons-markdown/preview/mermaid-svg.js";
import { renderMermaidSVG } from "../mods/files-icons-markdown/preview/vendor/beautiful-mermaid.js";
import {
  PYTHON_SQLITE,
  columnWidthsFor,
  duckdbCommand,
  duckdbCountSql,
  duckdbDescribeSql,
  duckdbRowsSql,
  duckdbTablesSql,
  formatCell,
  isDatabaseExt,
  parseDuckdbJson,
  quoteIdent,
} from "../mods/files-icons-markdown/preview/database.js";

test("compact Mermaid arrows connect nodes without changing labels or sequence diagrams", () => {
  const source = 'graph LR\nA-->B-->C["a-->b"]';
  const prepared = diagramSource(source);
  assert.equal(prepared, 'graph LR\nA -->B -->C["a-->b"]');
  const svg = renderMermaidSVG(prepared);
  assert.match(svg, /data-id="B"/);
  assert.match(svg, /data-id="C"/);
  assert.equal(diagramSource("sequenceDiagram\nA-->>B: hi"), "sequenceDiagram\nA-->>B: hi");
});

test("kinds.js routes extended formats correctly", () => {
  assert.equal(viewerFor("README.md"), "markdown");
  assert.equal(viewerFor("doc.pdf"), "pdf");
  assert.equal(viewerFor("data.csv"), "table");
  assert.equal(viewerFor("config.json"), "json");
  assert.equal(viewerFor("pic.png"), "image");
  assert.equal(viewerFor("scan.tif"), "image");
  assert.equal(viewerFor("scan.tiff"), "image");
  assert.equal(viewerFor("flow.mmd"), "mermaid");
  assert.equal(viewerFor("arch.mermaid"), "mermaid");
  for (const ext of ["sqlite", "sqlite3", "db", "db3", "s3db", "duckdb"]) {
    assert.equal(viewerFor(`store.${ext}`), "database", ext);
    assert.equal(isDatabaseExt(ext), true, ext);
  }
  assert.equal(viewerFor("main.rs"), "code");
  assert.equal(isDatabaseExt("txt"), false);
});

test("markdown-blocks splits Mermaid fences without losing headings, images or unclosed blocks", () => {
  const md = [
    "# Intro",
    "Before diagram.",
    "```mermaid",
    "flowchart LR",
    "  A[Start] --> B[End]",
    "```",
    "![logo](logo.png)",
    "~~~mermaid",
    "sequenceDiagram",
    "  Alice->>Bob: Hi",
    "~~~",
    "```js",
    "const x = '```mermaid';",
    "```",
    "[ref]: https://example.com",
    "",
  ].join("\n");
  const blocks = splitBlocks(md);
  assert.equal(blocks.filter((b) => b.mermaid !== undefined).length, 2);
  assert.equal(blocks.find((b) => b.mermaid?.startsWith("flowchart"))?.mermaid, "flowchart LR\n  A[Start] --> B[End]");
  assert.equal(blocks.find((b) => b.mermaid?.startsWith("sequenceDiagram"))?.mermaid, "sequenceDiagram\n  Alice->>Bob: Hi");
  assert.equal(blocks.filter((b) => b.image).length, 1);
  assert.equal(blocks.find((b) => b.heading)?.heading.slug, "intro");

  const unclosed = splitBlocks("# Open\n```mermaid\nflowchart TD\n  A --> B\n");
  assert.equal(unclosed.filter((b) => b.mermaid !== undefined).length, 0);
  assert.match(unclosed.map((b) => b.text ?? "").join(""), /flowchart TD/);
});

test("Mermaid SVG flattening and bundled renderer handle real diagrams", () => {
  assert.equal(utf8ByteLength("abc中文😀"), 3 + 6 + 4);
  assert.equal(mermaidSourceFits("flowchart LR\nA-->B"), true);
  assert.equal(mermaidSourceFits("A\n".repeat(260)), false);

  const colors = mermaidColors({ background: "#1e1e2e", foreground: "#cdd6f4", accent: "#89b4fa", muted: "#a6adc8" });
  const keyA = mermaidKey("flowchart LR\nA-->B", colors);
  const keyB = mermaidKey("flowchart LR\nA-->B", { ...colors, background: "#ffffff" });
  assert.notEqual(keyA, keyB);

  const families = [
    "flowchart LR\n  A[输入] --> B[处理] --> C[输出]",
    "sequenceDiagram\n  Client->>Server: Request\n  Server-->>Client: Response",
    "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running",
    "classDiagram\n  class Preview {\n    +render()\n  }",
    "erDiagram\n  USER ||--o{ ORDER : places",
  ];
  for (const src of families) {
    const raw = renderMermaidSVG(src, { ...colors, transparent: true });
    const flat = flattenMermaidSvg(raw);
    assert.ok(flat.width > 0 && flat.height > 0, src.split("\n")[0]);
    assert.doesNotMatch(flat.text, /@import\s+url/);
    assert.deepEqual(readMermaidSvgSize(flat.text), { width: flat.width, height: flat.height });
    assert.ok(utf8ByteLength(flat.text) > 100);
  }
});

test("database.js pure helpers quote identifiers and format cells safely", () => {
  assert.equal(quoteIdent('weird "name"'), '"weird ""name"""');
  assert.deepEqual(formatCell(null), { text: "NULL", kind: "null" });
  assert.deepEqual(formatCell({ __blob__: 16 }), { text: "<BLOB 16 B>", kind: "blob" });
  assert.deepEqual(formatCell(true), { text: "true", kind: "bool" });
  assert.deepEqual(formatCell(42), { text: "42", kind: "number" });
  assert.equal(formatCell("a\nb\tc").text, "a ↵ b → c");
  assert.ok(formatCell("x".repeat(300)).text.endsWith("…"));
  const widths = columnWidthsFor([{ name: "id", pk: true }, { name: "note", pk: false }], [[1, "hello world"]]);
  assert.equal(widths.length, 2);
  assert.ok(widths[0] >= 84 && widths[1] >= 84);
});

test("PYTHON_SQLITE reads tables, views, indexes, BLOBs, NULLs and Chinese strictly read-only", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-db-test-"));
  const dbPath = path.join(dir, "中文 sample.sqlite");
  try {
    execFileSync("python", ["-c", `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('CREATE TABLE "items ""v1""" (id INTEGER PRIMARY KEY, label TEXT NOT NULL, val REAL, raw BLOB)')
c.execute('CREATE INDEX idx_label ON "items ""v1""" (label)')
c.execute("INSERT INTO \\"items \\"\\"v1\\"\\"\\" VALUES (1, '中文', 3.5, X'000102'), (2, 'empty', NULL, NULL)")
c.execute('CREATE VIEW v_items AS SELECT id, label FROM "items ""v1"""')
c.commit(); c.close()
`, dbPath]);

    const tablesOut = execFileSync("python", ["-I", "-S", "-X", "utf8", "-c", PYTHON_SQLITE, dbPath, "tables"], { encoding: "utf8" });
    const tablesData = JSON.parse(tablesOut);
    assert.equal(tablesData.engine, "sqlite");
    assert.equal(tablesData.tables.length, 2);
    assert.equal(tablesData.tables[0].name, 'items "v1"');
    assert.equal(tablesData.tables[0].rowCount, 2);
    assert.equal(tablesData.tables[1].type, "view");

    const rowOut = execFileSync("python", ["-I", "-S", "-X", "utf8", "-c", PYTHON_SQLITE, dbPath, "table", 'items "v1"', "1", "0"], { encoding: "utf8" });
    const rowData = JSON.parse(rowOut);
    assert.equal(rowData.columns.length, 4);
    assert.equal(rowData.columns[0].pk, true);
    assert.equal(rowData.indexes.length, 1);
    assert.equal(rowData.rows.length, 1);
    assert.deepEqual(rowData.rows[0], [1, "中文", 3.5, { __blob__: 3 }]);
    assert.match(rowData.sql, /CREATE TABLE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DuckDB magic detection and DuckDB CLI read-only queries work on .duckdb", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-duck-test-"));
  const duckPath = path.join(dir, "metrics.duckdb");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  try {
    execFileSync("duckdb", [duckPath, "-c", 'CREATE TABLE "daily metrics" (id INTEGER PRIMARY KEY, name VARCHAR, score DOUBLE); INSERT INTO "daily metrics" VALUES (1, \'alpha\', 9.5), (2, NULL, 12.0);'], { env });

    const sniff = JSON.parse(execFileSync("python", ["-I", "-S", "-X", "utf8", "-c", PYTHON_SQLITE, duckPath, "tables"], { encoding: "utf8" }));
    assert.equal(sniff.engine, "duckdb");

    const tables = parseDuckdbJson(execFileSync(...duckdbCommand(duckPath, duckdbTablesSql()), { encoding: "utf8", env }));
    assert.equal(tables.length, 1);
    assert.equal(tables[0].table_name, "daily metrics");

    const desc = parseDuckdbJson(execFileSync(...duckdbCommand(duckPath, duckdbDescribeSql("main", "daily metrics")), { encoding: "utf8", env }));
    assert.equal(desc.length, 3);
    assert.equal(desc[0].key, "PRI");

    const count = parseDuckdbJson(execFileSync(...duckdbCommand(duckPath, duckdbCountSql("main", "daily metrics")), { encoding: "utf8", env }));
    assert.equal(Number(count[0].n), 2);

    const rows = parseDuckdbJson(execFileSync(...duckdbCommand(duckPath, duckdbRowsSql("main", "daily metrics", 1, 1)), { encoding: "utf8", env }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 2);
    assert.equal(rows[0].name, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
