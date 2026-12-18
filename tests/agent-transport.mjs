import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectAgent, sendToAgent } from "../mods/better-sidebar/transport.js";

function fixture() {
  const agent = { address: "t47", pid: 123, created_ms: 1, turn: 3, state: "live",
    status: { app: "codex", state: "idle" }, foreground: { pid: 9 } };
  const writes = [];
  const hc = async args => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify(agent) };
    writes.push(args);
    return { code: 0, stdout: '{"turn":3,"started":false}' };
  };
  return { agent, writes, hc };
}

test("only submits plain text as one argument to the selected live agent", async () => {
  const { hc, writes } = fixture();
  const snapshot = await inspectAgent(hc, "t47");
  const text = "--force\n中文 ' $HOME";
  assert.deepEqual(await sendToAgent(hc, snapshot, text), { status: "submitted", started: false, turn: 3 });
  assert.deepEqual(writes, [["send", "--json", "--if", "idle", "--", "t47", text]]);
  await assert.rejects(sendToAgent(hc, snapshot, "\x1b[1m"));
  await assert.rejects(inspectAgent(hc, "review"));
});

test("no send on prompt, recycled terminal, foreground replacement, or changed turn", async () => {
  for (const change of [a => a.status.state = "blocked", a => a.pid++, a => a.created_ms++,
    a => a.turn++, a => a.foreground.pid++, a => a.status.app = "other", a => a.state = "finished"]) {
    const { hc, agent, writes } = fixture();
    const snapshot = await inspectAgent(hc, "t47");
    change(agent);
    await assert.rejects(sendToAgent(hc, snapshot, "test"));
    assert.equal(writes.length, 0);
  }
});

test("no duplicate send and no retry after lost acknowledgement", async () => {
  const { hc } = fixture();
  const snapshot = await inspectAgent(hc, "t47");
  let attempts = 0;
  const lost = async args => {
    if (args[0] === "get") return hc(args);
    attempts++;
    throw Error("timeout");
  };
  const first = sendToAgent(lost, snapshot, "one");
  await assert.rejects(sendToAgent(lost, snapshot, "two"));
  assert.deepEqual(await first, { status: "unconfirmed" });
  assert.equal(attempts, 1);
});
