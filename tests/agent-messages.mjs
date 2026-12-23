import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Run the actual view's data layer without loading the native GPUI renderer.
const source = readFileSync(new URL("../mods/better-sidebar/views/messages.js", import.meta.url), "utf8")
  .replace(/^import .*;\r?$/gm, "").replaceAll("export ", "");
const { terminalMarkers, mergeHistory, Messages } = new Function("agentIcons", source +
  "\nreturn { terminalMarkers, mergeHistory, Messages };")({ APP_META: {} });

test("history keeps requests separate and deduplicates overlapping files by event ID", () => {
  const panel = new Messages();
  const entry = { id: "a", source: "codex", session: "s", kind: "received", time: 4, text: "中文" };
  const request = { ...entry, id: "q", kind: "send_message", time: 3, text: null };
  const batch = { files: { f: { items: [entry, request] }, g: { items: [entry] } } };
  panel.files = mergeHistory(mergeHistory({}, batch), batch);
  panel.markers = new Map();
  panel.journal = [];
  panel.search = { value: () => "" };
  panel.filter = "All";
  assert.deepEqual(panel.timeline(), [entry, request]);
  panel.filter = "Requests";
  assert.deepEqual(panel.timeline(), [request]);
  panel.filter = "Messages";
  assert.deepEqual(panel.timeline(), [entry]);
  panel.search.value = () => "中文";
  panel.files = mergeHistory(panel.files, { files: { f: { reset: true, items: [] } } });
  assert.deepEqual(panel.timeline(), []);
});

test("terminal snapshots join wrapped markers across pages, never turn arbitrary text into a target", () => {
  const row = (text, wrapped = false) => ({ cells: [...text].map(text => ({ text })), wrapped });
  const rows = Array.from({ length: 127 }, () => row("output"));
  rows.push(row('<hc from="server/t7 reviewer">你', true), row("好</hc>"),
    row('example <hc from="t3">ignore</hc>'));
  const items = terminalMarkers("t9", (_address, from, len) => ({ total: rows.length, rows: rows.slice(from, from + len) }));
  assert.equal(items.length, 1);
  assert.equal(items[0].sender, "server/t7");
  assert.equal(items[0].recipient, "t9");
  assert.equal(items[0].text, "你好");
  assert.equal(items[0].time, null);
  assert.deepEqual(terminalMarkers("t9", () => null), []);
});

test("Codex tree requires a single selected session or an explicit thread ID", () => {
  const panel = new Messages();
  const session = "12345678-1234-1234-1234-123456789abc";
  panel.sources = { codex: ["session.jsonl"] };
  panel.files = { a: { cursor: { session } } };
  let value = "";
  panel.thread = { value: () => value, set_value: s => value = s };
  let reloads = 0;
  panel.reload = () => reloads++;
  panel.loadTree({ notify() {} });
  assert.equal(panel.sources.root, session);
  assert.equal(reloads, 1);
  value = "wrong";
  panel.loadTree({ notify() {} });
  assert.equal(reloads, 1);
  assert.match(panel.issue, /thread ID/);
});
