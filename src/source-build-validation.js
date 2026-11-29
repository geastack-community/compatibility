import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { resolve, relative, sep, isAbsolute, join, dirname } from "node:path";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";

const execFile = promisify(execFileCallback);
const MAX_TIMEOUT_MS = 1_200_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SHA_RE = /^[a-f0-9]{40}$/;

function isWithin(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function safeRelativePath(value, label) {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value) ||
      value.includes("\\") || value.split("/").some((part) => part === ".." || part === "")) {
    throw new TypeError(`${label} must be a safe relative POSIX path`);
  }
  return value;
}

function isValidRepository(value) {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) =>
    /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== ".."
  );
}

function safeEnv(overrides = {}) {
  const env = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME"]) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string") {
      throw new TypeError("Command env must contain valid string key/value pairs");
    }
    env[key] = value;
  }
  return env;
}

async function run(executable, args, cwd, timeoutMs, env = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`Command timeout must be between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  const started = Date.now();
  try {
    const result = await execFile(executable, args, {
      cwd, env: safeEnv(env), timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES, windowsHide: true, shell: false, encoding: "utf8"
    });
    return {
      executable, args, cwd, status: "passed", exit_code: 0,
      duration_ms: Date.now() - started,
      stdout: result.stdout, stderr: result.stderr
    };
  } catch (error) {
    return {
      executable, args, cwd, status: error.code === "ETIMEDOUT" ? "timed_out" : "failed",
      exit_code: Number.isInteger(error.code) ? error.code : null,
      duration_ms: Date.now() - started,
      stdout: typeof error.stdout === "string" ? error.stdout : "",
      stderr: typeof error.stderr === "string" ? error.stderr : "",
      message: error.code === "ETIMEDOUT" ? `Command exceeded ${timeoutMs} ms` : error.message
    };
  }
}

function validateCommand(command, label) {
  if (!command || typeof command !== "object" ||
      typeof command.executable !== "string" || command.executable.length === 0 ||
      !Array.isArray(command.args) || command.args.some((item) => typeof item !== "string")) {
    throw new TypeError(`${label} requires an executable and string args`);
  }
  const cwd = command.cwd ?? ".";
  if (cwd !== ".") safeRelativePath(cwd, `${label} cwd`);
  const timeout = command.timeout_ms ?? 120_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new RangeError(`${label} timeout must be between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  return { cwd, timeout };
}

async function runPlanCommand(command, repoRoot, label) {
  const { cwd: relativeCwd, timeout } = validateCommand(command, label);
  const requested = resolve(repoRoot, relativeCwd);
  if (!isWithin(repoRoot, requested)) {
    return { status: "rejected", message: "Command cwd escapes source checkout" };
  }
  const actual = await realpath(requested).catch(() => requested);
  if (!isWithin(repoRoot, actual)) {
    return { status: "rejected", message: "Command cwd symlink escapes source checkout" };
  }
  const info = await stat(actual).catch(() => null);
  if (!info?.isDirectory()) {
    return { status: "not_run", message: "Command cwd does not exist" };
  }
  const result = await run(command.executable, command.args, actual, timeout, command.env);
  return { ...result, cwd: relative(repoRoot, actual).split(sep).join("/") || "." };
}

async function checkoutExactCommit(repository, commit, destination) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.includes("..")) {
    throw new TypeError(`Invalid GitHub repository identifier: ${repository}`);
  }
  if (!SHA_RE.test(commit)) throw new TypeError("Source commit must be a full 40-character lowercase SHA");
  const url = `https://github.com/${repository}.git`;
  const steps = [
    ["git", ["init", destination]],
    ["git", ["-C", destination, "remote", "add", "origin", url]],
    ["git", ["-C", destination, "fetch", "--depth=1", "--no-tags", "origin", commit]],
    ["git", ["-C", destination, "checkout", "--detach", "FETCH_HEAD"]]
  ];
  const results = [];
  for (const [executable, args] of steps) {
    const result = await run(executable, args, process.cwd(), 120_000);
    results.push(result);
    if (result.status !== "passed") return { status: "failed", results };
  }
  const head = await run("git", ["-C", destination, "rev-parse", "HEAD"], process.cwd(), 30_000);
  results.push(head);
  if (head.status !== "passed" || head.stdout.trim() !== commit) {
    return { status: "failed", results, message: "Checked-out HEAD does not match requested source commit" };
  }
  return { status: "passed", results, head: head.stdout.trim() };
}

/**
 * Check exact npm gitHead source revisions in disposable source checkouts.
 * This is deliberately separate from npm artifact build validation.
 * Commands run with the current user's permissions; this is not a sandbox.
 */
export async function validateSourceBuilds({ solution, snapshot, plan, workspaceDir } = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("Source validation requires a constraints_satisfied solver result");
  }
  if (!snapshot || !Array.isArray(snapshot.sources)) {
    throw new TypeError("Source validation requires a collected source snapshot");
  }
  if (!plan || plan.schema_version !== 1 || !Array.isArray(plan.targets)) {
    throw new TypeError("Source validation plan must have schema_version 1 and targets");
  }
  if (!workspaceDir || typeof workspaceDir !== "string") {
    throw new TypeError("A new source validation workspace path is required");
  }

  const seenTargets = new Set();
  for (const target of plan.targets) {
    if (!target || typeof target.package !== "string" || !Array.isArray(target.commands)) {
      throw new TypeError("Each source validation target requires package and commands");
    }
    if (seenTargets.has(target.package)) throw new Error(`Duplicate source validation target: ${target.package}`);
    seenTargets.add(target.package);
    if (target.source?.package_directory !== undefined) {
      safeRelativePath(target.source.package_directory, "package_directory");
    }
    if (target.source?.repository !== undefined && !isValidRepository(target.source.repository)) {
      throw new TypeError(`Invalid source repository for ${target.package}`);
    }
    for (const command of target.commands) validateCommand(command, target.package);
  }

  const solutionSha256 = createHash("sha256").update(JSON.stringify(solution)).digest("hex");
  const workspace = resolve(workspaceDir);
  const workspaceInfo = await stat(workspace).catch(() => null);
  if (workspaceInfo) throw new Error("Source validation workspace already exists; choose a fresh path");
  await mkdir(dirname(workspace), { recursive: true });
  await mkdir(workspace);

  const selected = new Map(solution.selected.map((item) => [item.package, item.version]));
  const sources = new Map(snapshot.sources.map((item) => [item.package, item]));
  const targets = [];

  for (const target of [...plan.targets].sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : 0))) {
    if (!target || typeof target.package !== "string" || !selected.has(target.package)) {
      targets.push({ package: target?.package ?? null, status: "not_run", reason: "Package is not selected by the solver", commands: [] });
      continue;
    }
    const version = selected.get(target.package);
    const source = sources.get(target.package);
    const npmVersion = source?.npm?.versions?.find((item) => item.version === version);
    const context = target.source ?? {};
    const commit = npmVersion?.git_head;
    const match = npmVersion?.source_match?.git_head_match;
    if (!source || !npmVersion || !SHA_RE.test(commit ?? "") ||
        match?.status !== "matched" || match.commit_sha !== commit) {
      targets.push({
        package: target.package, version, status: "not_run",
        reason: "Exact npm gitHead-to-tag commit match is missing; source checkout was not attempted",
        source_commit: commit ?? null, commands: []
      });
      continue;
    }
    if (target.commands.length === 0) {
      targets.push({
        package: target.package, version, source_commit: commit,
        source_revision_match: true,
        source_checkout: "not_attempted",
        source_manifest_verified: null,
        status: "not_run",
        reason: "No source build/check commands are configured for this package",
        commands: []
      });
      continue;
    }
    const repository = source.repository;
    if (!repository || (context.repository && context.repository !== repository)) {
      throw new Error(`Source repository mapping does not match collected metadata for ${target.package}`);
    }
    const collectedPackageDirectory = source.package_directory ?? ".";
    if (context.package_directory && context.package_directory !== collectedPackageDirectory) {
      throw new Error(`Source package-directory mapping does not match collected metadata for ${target.package}`);
    }
    const packageDirectory = safeRelativePath(collectedPackageDirectory, "package_directory");
    const targetRoot = join(workspace, "sources", target.package.replace(/^@/, "").replaceAll("/", "__"));
    await mkdir(join(workspace, "sources"), { recursive: true });
    const checkout = await checkoutExactCommit(repository, commit, targetRoot);
    if (checkout.status !== "passed") {
      targets.push({
        package: target.package, version, source_commit: commit,
        status: "failed", reason: checkout.message ?? "Exact source checkout failed",
        checkout_commands: checkout.results, commands: []
      });
      continue;
    }
    const packageRoot = resolve(targetRoot, packageDirectory);
    if (!isWithin(targetRoot, packageRoot)) throw new Error("Package directory escapes source checkout");
    const physicalPackageRoot = await realpath(packageRoot).catch(() => null);
    if (!physicalPackageRoot || !isWithin(targetRoot, physicalPackageRoot)) {
      throw new Error("Package directory resolves outside the source checkout");
    }
    const manifestPath = join(physicalPackageRoot, "package.json");
    const physicalManifestPath = await realpath(manifestPath).catch(() => null);
    if (!physicalManifestPath || !isWithin(targetRoot, physicalManifestPath)) {
      throw new Error("Package manifest resolves outside the source checkout");
    }
    let manifest;
    try { manifest = JSON.parse(await readFile(physicalManifestPath, "utf8")); }
    catch { manifest = null; }
    if (!manifest || manifest.name !== target.package || manifest.version !== version) {
      targets.push({
        package: target.package, version, source_commit: commit,
        status: "failed",
        reason: "Source package manifest identity does not match selected package/version",
        checkout_commands: checkout.results, commands: []
      });
      continue;
    }

    const commands = [];
    for (const command of target.commands ?? []) {
      const result = await runPlanCommand(command, targetRoot, target.package);
      commands.push(result);
      if (result.status !== "passed") break;
    }
    const failed = commands.some((item) => ["failed", "timed_out", "rejected"].includes(item.status));
    const incomplete = commands.length !== (target.commands ?? []).length ||
      commands.some((item) => item.status === "not_run");
    const status = (target.commands ?? []).length === 0 ? "not_run" : failed ? "failed" : incomplete ? "partial" : "passed";
    targets.push({
      package: target.package, version, repository, package_directory: packageDirectory,
      source_commit: commit, source_manifest_verified: true,
      checkout_commands: checkout.results, commands, status,
      evidence_scope: target.evidence_scope ?? "source-command-check"
    });
  }

  const ran = targets.some((item) => item.commands.length > 0);
  const failed = targets.some((item) => item.status === "failed");
  const incomplete = targets.some((item) => item.status !== "passed");
  return {
    schema_version: 1,
    status: failed ? "failed" : !ran ? "not_run" : incomplete ? "partial" : "source_checks_passed",
    validator: "exact-gitHead-source-checkout",
    solution_sha256: solutionSha256,
    snapshot_collected_at: snapshot.collected_at ?? null,
    workspace,
    warning: "Not a sandbox: explicitly configured commands execute with the current user's permissions.",
    selected: solution.selected.map((item) => ({ package: item.package, version: item.version })),
    targets,
    summary: {
      total: targets.length,
      passed: targets.filter((item) => item.status === "passed").length,
      failed: targets.filter((item) => item.status === "failed").length,
      not_run: targets.filter((item) => item.status === "not_run").length,
      partial: targets.filter((item) => item.status === "partial").length
    }
  };
}
