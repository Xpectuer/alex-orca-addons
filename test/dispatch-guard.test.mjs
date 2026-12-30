import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMPLEMENTATIONS = [
  { name: "pi", file: path.join(REPO_ROOT, "extention/pi/dispatch-guard.ts") },
  { name: "omp", file: path.join(REPO_ROOT, "extention/omp/dispatch-guard.ts") },
];

async function loadGuard(file) {
  const mod = await import(pathToFileURL(file).href);
  let handler;
  mod.default({
    on(event, fn) {
      assert.equal(event, "tool_call");
      handler = fn;
    },
  });
  assert.equal(typeof handler, "function");
  return (toolName, input) => handler({ toolName, input });
}

test("dispatch guard blocks ssh and keeps existing behavior", async (t) => {
  const originalCwd = process.cwd();
  const savedEnv = {
    HOME: process.env.HOME,
    ORCA_CHAT_SCRATCH_DIR: process.env.ORCA_CHAT_SCRATCH_DIR,
    ORCA_GUARDED_CWDS: process.env.ORCA_GUARDED_CWDS,
  };
  const root = mkdtempSync(path.join(os.tmpdir(), "dispatch-guard-test-"));
  const home = path.join(root, "home");
  const bots = path.join(home, ".orca", "bots");
  const botDir = path.join(bots, "bot");
  const otherBotDir = path.join(bots, "bot-2");
  const worktree = path.join(home, ".orca", "workspaces", "wt");
  const scratch = path.join(root, "scratch");
  for (const dir of [botDir, otherBotDir, worktree, scratch]) mkdirSync(dir, { recursive: true });
  const outside = path.join(path.parse(os.tmpdir()).root, "dispatch-guard-outside-test", "blocked.txt");

  try {
    for (const impl of IMPLEMENTATIONS) {
      await t.test(impl.name, async (st) => {
        process.env.HOME = home;
        process.env.ORCA_CHAT_SCRATCH_DIR = scratch;
        delete process.env.ORCA_GUARDED_CWDS;

        const guard = await loadGuard(impl.file);
        const call = (toolName, input) => guard(toolName, input);
        const assertBlocked = async (toolName, input, label) => {
          const result = await call(toolName, input);
          assert.ok(result && result.block === true, `${label}: expected block, got ${JSON.stringify(result)}`);
          assert.match(result.reason, /^\[主对话护栏\] 已拦截 /);
          return result;
        };
        const assertAllowed = async (toolName, input, label) => {
          const result = await call(toolName, input);
          assert.equal(result, undefined, `${label}: expected allow, got ${JSON.stringify(result)}`);
        };
        const assertSshBlocked = async (command, label) => {
          const result = await assertBlocked("bash", { command }, label);
          assert.match(result.reason, /SSH 命令/);
          assert.match(result.reason, /禁止直接 SSH/);
          assert.match(result.reason, /orca orchestration worker-start/);
          assert.match(result.reason, /orca orchestration send/);
        };

        await st.test("blocks ssh invocations and wrappers", async () => {
          process.chdir(botDir);
          const blocked = [
            "ssh user@example.com",
            "/usr/bin/ssh user@example.com",
            "\\ssh user@example.com",
            "sudo ssh user@example.com",
            "sudo -u root ssh user@example.com",
            "env FOO=bar ssh user@example.com",
            "env -u FOO ssh user@example.com",
            "timeout 10 ssh user@example.com",
            "timeout -s KILL 5 ssh user@example.com",
            "nohup ssh user@example.com &",
            "nice -n 5 ssh user@example.com",
            "command ssh user@example.com",
            "command -p ssh user@example.com",
            "rtk proxy ssh user@example.com",
            "xargs -n 1 ssh user@example.com",
            "sshpass -p secret ssh user@example.com",
            "/usr/bin/sudo /usr/bin/ssh user@example.com",
            "bash -c 'ssh user@example.com'",
            "bash -lc 'ssh user@example.com'",
            "eval 'ssh user@example.com'",
            "echo ok && ssh user@example.com",
            "ls; ssh user@example.com",
            "(ssh user@example.com)",
            "echo $(ssh user@example.com)",
            "if ssh user@example.com; then echo ok; fi",
            "echo hi | ssh user@example.com",
            "VAR=1 ssh user@example.com",
          ];
          for (const command of blocked) await assertSshBlocked(command, command);
        });

        await st.test("allows ordinary commands and eval/text containing ssh", async () => {
          process.chdir(botDir);
          const allowed = [
            "echo ssh",
            "echo 'ssh user@example.com'",
            "printf '%s\\n' ssh",
            "grep -r ssh .",
            "rg ssh .",
            "sed -n '/ssh/p' notes.md",
            "git log --grep=ssh",
            "ls -la | grep ssh",
            "python3 -c 'print(\"ssh\")'",
            "node -e 'console.log(\"ssh\")'",
            "command -v ssh",
            "command -pv ssh",
            "which ssh",
            "type ssh",
            "bash -c 'echo ssh'",
            "bash -lc 'echo ssh'",
            "eval 'echo ssh'",
            "if echo ssh; then :; fi",
            "FOO=ssh echo \"$FOO\"",
          ];
          for (const command of allowed) await assertAllowed("bash", { command }, command);
          await assertAllowed("eval", { code: "const target = 'ssh user@example.com'; console.log(target)" }, "eval tool");
          await assertAllowed("write", { path: "notes.md", content: "ssh user@example.com" }, "write text");
        });

        await st.test("keeps write/edit/path and heavy command guard behavior", async () => {
          process.chdir(botDir);
          await assertAllowed("write", { path: "notes.md" }, "write in bot cwd");
          await assertAllowed("write", { path: path.join(botDir, "nested/new.md") }, "write nested in bot cwd");
          await assertAllowed("write", { path: path.join(scratch, "ok.txt") }, "write scratch");
          await assertAllowed("write", { path: "/tmp/dispatch-guard-test-tmp" }, "write tmp");
          await assertAllowed("write", { path: "/dev/null" }, "write /dev/null");
          await assertBlocked("write", { path: outside }, "write outside");
          await assertBlocked("edit", { file_path: outside }, "edit outside");
          await assertBlocked("write", {}, "write without path");

          await assertAllowed("bash", { command: "ls -la" }, "ls");
          await assertAllowed("bash", { command: "git status" }, "git status");
          await assertAllowed("bash", { command: "echo hi > /tmp/dispatch-guard-test-out" }, "redirect tmp");
          await assertBlocked("bash", { command: "npm run build" }, "npm build");
          await assertBlocked("bash", { command: "git commit -m x" }, "git commit");
          await assertBlocked("bash", { command: `rm -rf ${outside}` }, "rm outside");
          await assertBlocked("bash", { command: "sed -i s/a/b/ notes.md" }, "sed -i");
          await assertBlocked("bash", { command: `echo hi > ${outside}` }, "redirect outside");
        });

        await st.test("keeps guard scope: worker cwd and ORCA_GUARDED_CWDS", async () => {
          process.chdir(worktree);
          await assertAllowed("write", { path: outside }, "worker write outside");
          await assertAllowed("bash", { command: "npm run build" }, "worker heavy bash");
          await assertAllowed("bash", { command: "ssh user@example.com" }, "worker ssh");
          await assertAllowed("bash", { command: "eval 'ssh user@example.com'" }, "worker eval ssh");

          process.env.ORCA_GUARDED_CWDS = worktree;
          await assertSshBlocked("ssh user@example.com", "override ssh");
          await assertBlocked("write", { path: outside }, "override write outside");
          process.env.ORCA_GUARDED_CWDS = "";
          await assertAllowed("bash", { command: "ssh user@example.com" }, "empty override ssh");
          delete process.env.ORCA_GUARDED_CWDS;

          process.chdir(otherBotDir);
          await assertSshBlocked("ssh user@example.com", "other direct child ssh");
        });
      });
    }
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
