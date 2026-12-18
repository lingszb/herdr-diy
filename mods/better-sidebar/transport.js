// Use only explicit Core addresses. History entries never become send targets.
export async function inspectAgent(hc, address) {
  if (!/^(?:[^/\s-][^/\s]*\/)?t[a-z0-9]+$/.test(address)) throw Error("An exact terminal address is required");
  const result = await hc(["get", "--json", address]);
  if (result.code !== 0) throw Error("Terminal unavailable");
  const t = JSON.parse(result.stdout);
  if (t.address !== address || t.state !== "live" || !t.created_ms || !t.pid || !t.status?.app)
    throw Error("No live agent at this address");
  return { address, created: t.created_ms, pid: t.pid, app: t.status.app, state: t.status.state,
    turn: t.turn, changed: t.status_ms, foreground: t.foreground?.pid };
}

const pending = new Set();

// Only a deliberate user action may invoke this. The snapshot belongs to the selected recipient.
export async function sendToAgent(hc, snapshot, text) {
  if (typeof text !== "string" || !text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))
    throw Error("Expected plain, non-empty text");
  const { address, state } = snapshot;
  if (state !== "idle" && state !== "working") throw Error("Agent is not accepting messages");
  if (pending.has(address)) throw Error("A send is pending");
  pending.add(address);
  try {
    const live = await inspectAgent(hc, address);
    if (Object.keys(live).some(key => snapshot[key] !== live[key])) throw Error("Recipient changed; reselect it");
    // Never force through a permission prompt. Pass text as a single argument, not shell input.
    try {
      const r = await hc(["send", "--json", "--if", state, "--", address, text]);
      if (r.code !== 0) return { status: "unconfirmed" };
      const result = JSON.parse(r.stdout);
      if (!Number.isSafeInteger(result.turn)) return { status: "unconfirmed" };
      return { status: "submitted", turn: result.turn, started: result.started ?? null };
    } catch {
      // No retries: a timeout does not tell us whether the paste happened.
      return { status: "unconfirmed" };
    }
  } finally {
    pending.delete(address);
  }
}
