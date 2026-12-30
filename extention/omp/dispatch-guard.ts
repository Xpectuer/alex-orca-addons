// OMP port of extention/pi/dispatch-guard.ts. Keep the guard logic in sync with the Pi version.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import os from "node:os";

function resolvePath(value: string): string {
  const absolute = path.resolve(process.cwd(), value.replace(/^~(?=[/\\]|$)/, () => os.homedir()));
  // A new write target may have several missing components under a symlink.
  let existing = absolute;
  while (true) {
    try {
      return path.resolve(realpathSync.native(existing), path.relative(existing, absolute));
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      existing = parent;
    }
  }
}

function isGuarded(): boolean {
  const cwd = resolvePath(process.cwd());
  const override = process.env.ORCA_GUARDED_CWDS;
  if (override !== undefined) {
    return override.split(path.delimiter).some((entry) => entry !== "" && resolvePath(entry) === cwd);
  }
  const homes = resolvePath(path.join(os.homedir(), ".orca", "bots"));
  if (path.dirname(cwd) === homes) return true;
  // A direct child may itself link to a directory outside the homes directory.
  try {
    return readdirSync(homes, { withFileTypes: true }).some(
      (entry) => entry.isSymbolicLink() && resolvePath(path.join(homes, entry.name)) === cwd,
    );
  } catch {
    return false;
  }
}

function isAllowedWritePath(raw: string): boolean {
  const cleaned = raw.replace(/^["']|["']$/g, "");
  // Device aliases such as /dev/stdout can resolve outside /dev on Linux.
  if (path.resolve(cleaned).startsWith("/dev/")) return true;
  const target = resolvePath(cleaned);
  const roots = [process.cwd(), os.tmpdir(), "/tmp", "/private/tmp", "/dev"];
  const scratch = process.env.ORCA_CHAT_SCRATCH_DIR;
  if (scratch) roots.push(scratch);
  return roots.some((root) => {
    const relative = path.relative(resolvePath(root), target);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  });
}

const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "write_file",
  "edit_file",
  "edit_files",
  "multiedit",
  "multi_edit",
  "apply_patch",
  "create_file",
  "delete_file",
  "move_file",
  "replace_in_file",
  "str_replace_editor",
]);

const WRITE_TOOL_PATH_KEYS = ["path", "file_path", "filePath", "target", "target_file", "filename", "file"];

function writeToolPath(input: any): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const k of WRITE_TOOL_PATH_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

const WORKER_HINT =
  "请派 worker 执行 `orca orchestration worker-start --worktree new-child --repo <project> --agent <agent> --spec '...'`。";
const SSH_KIND = "SSH 命令";
const SSH_HINT =
  "受保护 bot 主对话禁止直接 SSH。请改用 Orca worker 到目标工作区执行：`orca orchestration worker-start --worktree new-child --repo <project> --agent <agent> --spec '...'`，或向已有 worker 发送任务 `orca orchestration send ...`。";

function blockReason(kind: string, detail: string): string {
  const snippet = detail.length > 160 ? detail.slice(0, 157) + "..." : detail;
  if (kind === SSH_KIND) return `[主对话护栏] 已拦截 ${kind}（${snippet}）。${SSH_HINT}`;
  return `[主对话护栏] 已拦截 ${kind}（${snippet}）。${WORKER_HINT}主对话可写入 ${process.cwd()}、聊天暂存目录、临时目录和 /dev 下的路径。`;
}

// ---------------------------------------------------------------------------
// Command splitting / tokenizing

function splitSegments(command: string): string[] {
  const sanitized = command.replace(/\d*>&\d+/g, " ").replace(/>&\d+/g, " ");
  const segs: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < sanitized.length; i++) {
    const ch = sanitized[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < sanitized.length) cur += sanitized[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < sanitized.length) {
      cur += ch + sanitized[++i];
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      segs.push(cur);
      cur = "";
      continue;
    }
    if ((ch === "&" && sanitized[i + 1] === "&") || (ch === "|" && sanitized[i + 1] === "|")) {
      segs.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "|" && sanitized[i + 1] === "&") {
      segs.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "|") {
      segs.push(cur);
      cur = "";
      continue;
    }
    if (ch === "&") {
      if (sanitized[i + 1] === ">") {
        cur += "&>";
        i++;
        continue;
      }
      segs.push(cur);
      cur = "";
      continue;
    }
    if (ch === ">") {
      cur += " >";
      if (sanitized[i + 1] === ">") cur += sanitized[++i];
      if (sanitized[i + 1] === "|") cur += sanitized[++i];
      cur += " ";
      continue;
    }
    cur += ch;
  }
  segs.push(cur);

  // Inline command substitutions: classify their contents too.
  const nested: string[] = [];
  let m: RegExpExecArray | null;
  const subRe = /\$\(([^()]*)\)|`([^`]*)`/g;
  while ((m = subRe.exec(sanitized))) {
    const inner = m[1] ?? m[2] ?? "";
    if (inner.trim()) nested.push(...splitSegments(inner));
  }
  return segs.concat(nested).map((s) => s.trim()).filter(Boolean);
}

function tokenize(segment: string): string[] {
  const out: string[] = [];
  const re = /'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment))) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(m[2].replace(/\\(.)/g, "$1"));
    else out.push(m[3]);
  }
  return out;
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_PREFIX_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!"]);
const PREFIX_WORDS = new Set([
  "sudo", "doas", "env", "command", "builtin", "time", "nohup", "exec", "nice",
  "timeout", "gtimeout", "caffeinate", "rtk", "xargs", "sshpass",
]);
const PREFIX_ARG_OPTIONS: Record<string, readonly string[]> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-T", "-r", "-t", "-U", "-D", "-R"],
  doas: ["-C", "-u"],
  env: ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"],
  nice: ["-n", "--adjustment"],
  exec: ["-a"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  gtimeout: ["-s", "--signal", "-k", "--kill-after"],
  caffeinate: ["-t", "-w"],
  xargs: ["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"],
  sshpass: ["-p", "-f", "-d", "-P"],
};
const PREFIX_DURATION_WORDS = new Set(["timeout", "gtimeout"]);

function stripPrefixes(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (ASSIGN_RE.test(t) || SHELL_PREFIX_WORDS.has(t)) {
      i++;
      continue;
    }
    const base = path.basename(t);
    if (!PREFIX_WORDS.has(base)) break;
    i++;
    const argOptions = PREFIX_ARG_OPTIONS[base];
    while (i < tokens.length && tokens[i].startsWith("-")) {
      const opt = tokens[i];
      i++;
      if (opt === "--") break;
      if (base === "command" && /^-[pvV]+$/.test(opt) && /[vV]/.test(opt)) return [];
      if (argOptions?.includes(opt) && i < tokens.length) i++;
    }
    if (PREFIX_DURATION_WORDS.has(base) && i < tokens.length && !tokens[i].startsWith("-")) i++;
    if (base === "rtk" && tokens[i] === "proxy") i++;
  }
  return tokens.slice(i);
}

// ---------------------------------------------------------------------------
// Bash classification

const GIT_READ_ONLY = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "rev-parse",
  "rev-list",
  "describe",
  "cat-file",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "grep",
  "shortlog",
  "show-ref",
  "for-each-ref",
  "name-rev",
  "whatchanged",
  "check-ignore",
  "check-attr",
  "help",
  "version",
  "var",
]);

function gitSubcommand(tokens: string[]): { sub?: string; args: string[] } {
  let i = 1; // skip "git"
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree" || t === "--namespace") {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i++;
      continue;
    }
    return { sub: t, args: tokens.slice(i + 1) };
  }
  return { args: [] };
}

function classifyGit(tokens: string[]): string | null {
  const { sub, args } = gitSubcommand(tokens);
  if (!sub) return null;
  if (GIT_READ_ONLY.has(sub)) return null;

  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  const first = args[0];

  switch (sub) {
    case "branch": {
      const writeFlags = ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--create", "-f", "--force", "--edit-description", "--unset-upstream"];
      if (has(...writeFlags)) return "git 写入命令 (git branch)";
      const valueFlags = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "--abbrev"]);
      let positional = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith("-")) {
          if (valueFlags.has(a)) i++;
          continue;
        }
        positional = true;
      }
      if (positional && !has("-l", "--list", "-a", "-r", "-v", "-vv", "--show-current", "--all", "--remotes")) {
        return "git 写入命令 (git branch)";
      }
      return null;
    }
    case "remote": {
      if (!first || first === "-v" || first === "--verbose" || first === "show" || first === "get-url") return null;
      return "git 写入命令 (git remote)";
    }
    case "tag": {
      if (!first) return null;
      if (has("-l", "--list")) return null;
      if (first.startsWith("-") && ["--contains", "--no-contains", "--points-at", "--sort", "--format"].includes(first)) return null;
      if (first === "-n" || /^-\d+$/.test(first)) return null;
      if (!first.startsWith("-")) return "git 写入命令 (git tag)";
      return "git 写入命令 (git tag)";
    }
    case "stash": {
      if (first === "list" || first === "show") return null;
      return "git 写入命令 (git stash)";
    }
    case "config": {
      if (has("--unset", "--unset-all", "--add", "--replace-all", "--remove-section", "--rename-section", "-e", "--edit")) {
        return "git 写入命令 (git config)";
      }
      if (has("--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--show-origin", "--show-scope")) return null;
      const positionals = args.filter((a) => !a.startsWith("-"));
      if (positionals.length <= 1) return null;
      return "git 写入命令 (git config)";
    }
    case "reflog": {
      if (has("expire", "delete", "--expire", "--expire-unreachable")) return "git 写入命令 (git reflog)";
      return null;
    }
    case "worktree": {
      if (!first || first === "list") return null;
      return "git 写入命令 (git worktree)";
    }
    case "submodule": {
      if (!first || first === "status" || first === "summary") return null;
      return "git 写入命令 (git submodule)";
    }
    default:
      return `git 写入命令 (git ${sub})`;
  }
}

const HEAVY_BASE = new Set([
  // builds / tests
  "make", "cmake", "ninja", "meson", "bazel", "buck", "gradle", "gradlew", "mvn", "ant", "scons",
  "xcodebuild", "xcrun", "swift", "xctest", "xcbeautify", "tsc", "webpack", "vite", "nuxt", "next",
  "esbuild", "rollup", "parcel", "turbo", "nx", "tsup", "pytest", "tox", "nox", "jest", "vitest",
  "mocha", "ava", "tap", "playwright", "cypress", "clang", "clang++", "gcc", "g++", "javac", "kotlinc", "msbuild", "dotnet",
  "convert",
  // toolchains whose every subcommand builds or installs
  "cargo", "rustc", "rustup", "go",
  // packaging / signing
  "hdiutil", "create-dmg", "electron-builder", "pkgbuild", "productbuild", "codesign", "notarytool",
  "stapler", "dmgbuild", "appdmg", "makensis", "iscc",
  // rendering / media
  "ffmpeg", "ffplay", "magick", "mogrify", "blender", "manim", "sox", "gifsicle", "cwebp", "webpmux",
  "pandoc",
  // deploy / infra / containers
  "docker", "podman", "nerdctl", "kubectl", "helm", "terraform", "pulumi", "ansible", "ansible-playbook",
  "flyctl", "fly", "vercel", "netlify", "wrangler", "firebase", "serverless", "sls", "gcloud", "aws",
  "az", "heroku", "railway", "surge", "gh-pages", "dokku", "cap",
  // transfers / archives
  "rsync", "scp", "sftp", "wget", "zip", "unzip",
  // package managers (all install/build-ish)
  "brew", "port", "gem", "bundle", "pod", "pip", "pip3", "pipx", "uv", "poetry", "conda", "mamba",
]);

const HEAVY_SCRIPT_NAME =
  /(?:^|[-_.])(build|rebuild|deploy|release|publish|package|pack|dmg|sign|notarize|notar|render|ffmpeg|encode|transcode|test|tests|e2e|bench|benchmark|migrate|install|setup|bootstrap|compile|bundle|archive|upload|packaging)(?:[-_.]|$)/i;

function isHeavyScriptName(name: string): boolean {
  return HEAVY_SCRIPT_NAME.test(name);
}

const JS_PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "npxc"]);
const NPM_HEAVY = new Set([
  "install", "i", "ci", "add", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "publish",
  "pack", "link", "unlink", "run", "run-script", "start", "test", "t", "build", "exec", "x", "create",
  "init", "dedupe", "prune", "rebuild", "dlx", "patch", "fetch", "store", "version", "bump",
]);
const PY_HEAVY_MODULES = new Set([
  "pip", "pytest", "build", "venv", "venv3", "unittest", "setuptools", "twine", "tox", "nox", "mypy", "ruff", "black", "pre-commit", "hatch", "flit",
]);

function classifyJsPm(base: string, args: string[]): string | null {
  const first = args.find((a) => !a.startsWith("-")) ?? "";
  if (!first) return null;
  if (base === "npx" || base === "npxc") return "依赖/脚本执行命令 (npx)";
  if (base === "bun") {
    if (["run", "test", "build", "install", "i", "add", "remove", "rm", "update", "up", "x", "create", "link", "publish", "pack", "pm"].includes(first)) {
      return `构建/测试/依赖命令 (bun ${first})`;
    }
    // `bun script.ts` runs a script
    if (isHeavyScriptName(path.basename(first))) return `重型脚本 (bun ${first})`;
    return null;
  }
  if (NPM_HEAVY.has(first)) return `构建/测试/依赖命令 (${base} ${first})`;
  return null;
}

function classifyPython(base: string, args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-m" || a === "--module") {
      const mod = args[i + 1] ?? "";
      if (PY_HEAVY_MODULES.has(mod)) return `构建/测试/依赖命令 (${base} -m ${mod})`;
      return null;
    }
    if (a === "-c") return null; // inline snippet, treated as light
    if (a.startsWith("-")) continue;
    if (path.basename(a) === "setup.py" || isHeavyScriptName(path.basename(a))) {
      return `重型脚本 (${base} ${a})`;
    }
    return null;
  }
  return null;
}

function classifyRunner(base: string, args: string[]): string | null {
  // bash/sh/zsh/node/deno/tsx/ruby/php runners
  if (base === "bash" || base === "sh" || base === "zsh" || base === "dash") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if ((a === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) && args[i + 1] !== undefined) return classifyCommand(args[i + 1]);
      if (a.startsWith("-")) continue;
      if (isHeavyScriptName(path.basename(a))) return `重型脚本 (${base} ${a})`;
      return null;
    }
    return null;
  }
  if (base === "node" || base === "deno" || base === "tsx") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-e" || a === "--eval" || a === "-p" || a === "--print") return null;
      if (a.startsWith("-")) {
        if (a === "-r" || a === "--require" || a === "--import") i++;
        continue;
      }
      if (isHeavyScriptName(path.basename(a))) return `重型脚本 (${base} ${a})`;
      return null;
    }
    return null;
  }
  if (base === "ruby" || base === "php" || base === "perl") {
    if (base === "perl" && args.some((a) => a.startsWith("-i") || a === "-pi" || a === "-pie")) {
      return "文件修改命令 (perl -i)";
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith("-")) continue;
      if (isHeavyScriptName(path.basename(a))) return `重型脚本 (${base} ${a})`;
      return null;
    }
    return null;
  }
  return null;
}

function classifyGh(args: string[]): string | null {
  const [a, b] = [args[0], args[1]];
  if (a === "release" && ["create", "upload", "delete", "edit"].includes(b ?? "")) {
    return `发布命令 (gh release ${b})`;
  }
  if (a === "pr" && ["merge", "create"].includes(b ?? "")) {
    return `git/PR 写入命令 (gh pr ${b})`;
  }
  if (a === "workflow" && ["run", "enable", "disable"].includes(b ?? "")) {
    return `CI/部署命令 (gh workflow ${b})`;
  }
  if (a === "repo" && ["create", "clone", "fork", "delete", "edit", "rename"].includes(b ?? "")) {
    return `git 仓库写入命令 (gh repo ${b})`;
  }
  return null;
}

const FILE_MUTATING = new Set(["rm", "rmdir", "mv", "cp", "chmod", "chown", "dd", "truncate", "touch", "mkdir", "ln", "install", "mktemp"]);

function classifyTokens(rawTokens: string[]): string | null {
  const tokens = stripPrefixes(rawTokens);
  if (tokens.length === 0) return null;
  const cmd = tokens[0];
  const base = path.basename(cmd).replace(/^\\+/, "");
  const args = tokens.slice(1);

  if (base === "ssh" || base === "ssh.exe") return SSH_KIND;
  if (base === "eval") return classifyCommand(args.join(" "));
  if (base === "git") return classifyGit(tokens);
  if (base === "gh") return classifyGh(args);
  if (base === "ffmpeg" || base === "ffplay") return `渲染/媒体处理命令 (${base})`;
  if (base === "sed" && args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place")) {
    return "文件修改命令 (sed -i)";
  }
  if (JS_PKG_MANAGERS.has(base)) return classifyJsPm(base, args);
  if (base === "python" || base === "python3" || /^python3\.\d+$/.test(base)) return classifyPython(base, args);
  if (base === "bash" || base === "sh" || base === "zsh" || base === "dash" || base === "node" || base === "deno" || base === "tsx" || base === "ruby" || base === "php" || base === "perl") {
    const hit = classifyRunner(base, args);
    if (hit) return hit;
  }
  if (base === "curl") {
    if (args.some((a) => a === "-o" || a === "-O" || a === "--output" || a === "--remote-name" || a === "-T" || a === "--upload-file" || a.startsWith("--output="))) {
      return "下载/上传命令 (curl)";
    }
    return null;
  }
  if (base === "tar") {
    const joined = args.join(" ");
    if (!args.length || args.some((a) => /^(?:-[A-Za-z]*[xcu]|--extract|--create|--append|--update)/.test(a)) || /[xcu]/.test(args[0] ?? "")) {
      if (args.some((a) => a.startsWith("--list") || a === "-t" || /^-[A-Za-z]*t/.test(a))) return null;
      if (args.length) return "归档命令 (tar)";
    }
    return null;
  }
  if (HEAVY_BASE.has(base)) {
    if (base === "swift" && ["--version", "version"].includes(args[0] ?? "")) return null;
    if (base === "go" && ["version", "env", "list", "doc", "help"].includes(args[0] ?? "")) return null;
    if (base === "uv" && ["--version", "--help"].includes(args[0] ?? "")) return null;
    if (base === "dotnet" && ["--version", "--info", "--list-sdks", "--list-runtimes"].includes(args[0] ?? "")) return null;
    if (base === "docker" || base === "podman") {
      if (["ps", "images", "info", "--version", "version", "logs", "inspect"].includes(args[0] ?? "")) return null;
    }
    return `重型命令 (${base})`;
  }
  if (base === "tee") {
    const positional = args.filter((a) => !a.startsWith("-"));
    if (positional.every(isAllowedWritePath)) return null;
    return "文件写入命令 (tee)";
  }
  if (FILE_MUTATING.has(base)) {
    const positional = args.filter((a) => !a.startsWith("-"));
    if (base === "touch") {
      if (positional.every(isAllowedWritePath)) return null;
      return "文件修改命令 (touch)";
    }
    if (positional.length > 0 && positional.every(isAllowedWritePath)) return null;
    return `文件修改命令 (${base})`;
  }
  // Direct invocation of a script/binary with a heavy name (e.g. ./scripts/build-dmg.sh)
  if (isHeavyScriptName(base)) return `重型脚本 (${cmd})`;
  return null;
}

function redirectionTargets(tokens: string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^(?:\d*|&)>{1,2}\|?$/.test(t)) {
      const next = tokens[i + 1];
      if (next) {
        targets.push(next);
        i++;
      }
      continue;
    }
    const m = t.match(/^(?:\d*|&)>{1,2}\|?(.+)$/);
    if (m) targets.push(m[1]);
  }
  return targets;
}

function classifyCommand(command: string): string | null {
  const segments = splitSegments(command);
  for (const seg of segments) {
    const tokens = tokenize(seg);
    if (!tokens.length) continue;
    for (const target of redirectionTargets(tokens)) {
      if (!isAllowedWritePath(target)) {
        return `文件写入命令 (${seg.slice(0, 60)} → ${target})`;
      }
    }
    const hit = classifyTokens(tokens);
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Extension entry

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (!isGuarded()) return undefined;

    const toolName = String(event.toolName ?? "");
    const input: any = event.input ?? {};

    if (WRITE_TOOLS.has(toolName)) {
      const target = writeToolPath(input);
      if (target && isAllowedWritePath(target)) return undefined;
      const detail = target ? `${toolName} → ${target}` : `${toolName}`;
      return { block: true, reason: blockReason("写文件工具", detail) };
    }

    if (toolName === "bash" || toolName === "shell" || toolName === "terminal") {
      const command: string = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : "";
      if (!command.trim()) return undefined;
      const hit = classifyCommand(command);
      if (hit) {
        return { block: true, reason: blockReason(hit, command.replace(/\s+/g, " ").trim()) };
      }
    }

    return undefined;
  });
}
