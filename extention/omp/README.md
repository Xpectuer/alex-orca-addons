# OMP dispatch guard

OMP port of the [Pi dispatch guard](../pi/dispatch-guard.ts). Keep Orca main
chats available for coordination. The extension checks OMP's `tool_call` event
before execution. A blocked call explains why and suggests an Orca worker
command with placeholders for the project, agent and task.

## Install

From the repository root on the target machine, run

```sh
mkdir -p ~/.omp/agent/extensions
cp extention/omp/dispatch-guard.ts ~/.omp/agent/extensions/
```

Do not overwrite existing extensions such as
`~/.omp/agent/extensions/chief-dispatch-guard.ts`. OMP loads user extensions
from `~/.omp/agent/extensions/` in new sessions. Start a new OMP session or
restart OMP after copying the file or changing the launch environment.

To turn it off without deleting the file, add it to `disabledExtensions` in
`~/.omp/agent/config.yml`:

```yaml
disabledExtensions:
  - extension-module:dispatch-guard
```

## Select main chats

By default, the process working directory must be a direct child of
`$HOME/.orca/bots`. The parent directory, deeper worker worktrees and
unrelated sessions are unaffected. Selection depends only on the directory.

Set `ORCA_GUARDED_CWDS` before launching OMP to replace automatic detection
with an exact list of directories. Separate entries with Node's
`path.delimiter` (`:` on Unix, `;` on Windows). A leading `~` expands to the
home directory. For example, on Unix run

```sh
export ORCA_GUARDED_CWDS='~/coordination:~/other-main-chat'
```

An empty list disables guarding. Unset the variable to restore detection.
Existing directories are compared by real path, so a symlink and its target
match the same session. This also applies to linked homes and direct children.

On a host with more than one Orca bot under `~/.orca/bots` running OMP, the
default detection applies to all of their main chats, not only this bot's.
Use `ORCA_GUARDED_CWDS` when only specific bots should be guarded.

## Behavior

- Write and edit tools, including common aliases, may target the active
  guarded directory, `ORCA_CHAT_SCRATCH_DIR` when set, `os.tmpdir()`, `/tmp`,
  `/private/tmp` and `/dev/*` (including `/dev/null`). Relative paths resolve
  against `process.cwd()`. Missing write targets are blocked.
- Shell checks allow inspection such as `ls` and `git status`. They block
  common builds, tests, installs, deployments, media processing and Git
  mutations even when output goes to a temporary directory.
- Direct SSH invocations are blocked in guarded sessions, including absolute
  paths, common wrappers (`sudo`, `env`, `command`, `nohup`, `timeout`, `xargs`,
  `sshpass`, `rtk` and similar), shell chains, subshells, command substitutions,
  `bash -c` / `bash -lc`, and shell `eval`. The block reason tells the caller
  to use an Orca worker (`worker-start` / `send`) for the target workspace
  instead. Plain text or code that only mentions `ssh` (such as `echo ssh`,
  `grep ssh`, inline Python/Node snippets or the `eval` tool) is not matched.
- Common file operations such as `rm`, `mv`, `tee` and output redirections
  are checked against the allowed paths. In-place editors such as `sed -i`
  are blocked conservatively.

## OMP vs Pi differences

- Only the type-only `ExtensionAPI` import changes, from
  `@earendil-works/pi-coding-agent` to `@oh-my-pi/pi-coding-agent`.
- The hook contract is the same: `pi.on("tool_call", ...)` with
  `event.toolName` / `event.input`, returning `{ block: true, reason }`.
- OMP loads extensions in subagents too. Selection still depends on the
  session's working directory, so worker worktrees stay unguarded unless they
  match the guarded list.

For new files, the guard resolves the nearest existing ancestor. This is a
workflow guard. Broken links, shell expansion, directory changes and scripts can
produce missed detections or false positives. Use OS isolation for security.
