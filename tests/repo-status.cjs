const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

async function main() {
  let calls = 0;
  let active = true;
  const context = vm.createContext({
    window: () => ({ active }),
    exec: async () => ({ code: 0, stdout: String(++calls) }),
  });
  const load = (mod) => {
    const file = path.join(__dirname, "..", "mods", mod, "repo-status.js");
    const source = fs.readFileSync(file, "utf8")
      .replace(/^import .*;\r?\n/gm, "")
      .replace(/^export /gm, "");
    return vm.runInContext(`(() => { ${source}\nreturn { repoStatus, invalidateRepoStatus }; })()`, context);
  };
  const files = load("files-icons-markdown");
  const changes = load("better-changes");
  const cx = {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    spawn(fn) {
      let done = false;
      void fn(cx).finally(() => { done = true; });
      return { is_done: () => done };
    },
  };
  const scan = (mod, root, on = null) => mod.repoStatus(root, on, { after: 0 }, cx, () => true);
  const both = await Promise.all([scan(files, "/tree"), scan(changes, "/tree")]);
  assert.equal(calls, 1);
  assert.equal(both[0], both[1]);
  await scan(files, "/other-worktree");
  await scan(changes, "/tree", "remote");
  assert.equal(calls, 3);
  changes.invalidateRepoStatus("/tree", null);
  assert.equal((await scan(files, "/tree")).status.stdout, "4");
  active = false;
  assert.equal(await scan(changes, "/inactive"), null);
  assert.equal(calls, 4);
  console.log("PASS: shared scan, worktree/machine isolation, invalidation, inactive window");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
