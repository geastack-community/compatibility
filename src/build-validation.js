import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { resolve, relative, sep, isAbsolute } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";

const execFile = promisify(execFileCallback);
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isWithin(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function safeEnvironment(overrides = {}) {
  const env = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string") {
      throw new TypeError("Build command environment must contain valid string key/value pairs");
    }
    env[key] = value;
  }
  return env;
}

function validateCommand(command, targetName) {
  if (!command || typeof command !== "object" ||
    typeof command.executable !== "string" || command.executable.length === 0 ||
    !Array.isArray(command.args) || command.args.some((arg) => typeof arg !== "string")) {
    throw new TypeError(`Build target ${targetName} contains an invalid command; executable and string args are required`);
  }
  const timeout = command.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new RangeError(`Build command timeout must be between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  if (command.cwd !== undefined && (typeof command.cwd !== "string" || isAbsolute(command.cwd))) {
    throw new TypeError("Build command cwd must be a relative path inside its package artifact");
  }
  return { timeout };
}

async function runCommand(command, packageRoot, targetName, index) {
  const { timeout } = validateCommand(command, targetName);
  const physicalRoot = await realpath(packageRoot).catch(() => resolve(packageRoot));
  const requestedCwd = resolve(physicalRoot, command.cwd ?? ".");
  if (!isWithin(physicalRoot, requestedCwd)) {
    return {
      index, executable: command.executable, args: command.args,
      status: "rejected", exit_code: null,
      message: "Build command working directory escapes the package artifact"
    };
  }
  const cwd = await realpath(requestedCwd).catch(() => requestedCwd);
  if (!isWithin(physicalRoot, cwd)) {
    return {
      index, executable: command.executable, args: command.args,
      status: "rejected", exit_code: null,
      message: "Build command working directory resolves outside the package artifact"
    };
  }
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) {
    return {
      index, executable: command.executable, args: command.args,
      cwd: (relative(packageRoot, cwd) || ".").split(sep).join("/"),
      status: "not_run", exit_code: null,
      message: "Build command working directory does not exist"
    };
  }

  const options = {
    cwd,
    env: safeEnvironment(command.env),
    timeout,
    maxBuffer: MAX_BUFFER_BYTES,
    windowsHide: true,
    shell: false,
    encoding: "utf8"
  };
  const record = {
    index,
    executable: command.executable,
    args: command.args,
    cwd: (relative(packageRoot, cwd) || ".").split(sep).join("/"),
    timeout_ms: timeout
  };
  try {
    const result = await execFile(command.executable, command.args, options);
    return {
      ...record,
      status: "passed",
      exit_code: 0,
      stdout: result.stdout,
      stderr: result.stderr
    };
  } catch (error) {
    const output = {
      ...record,
      status: error.code === "ETIMEDOUT" ? "timed_out" : "failed",
      exit_code: Number.isInteger(error.code) ? error.code : null,
      stdout: typeof error.stdout === "string" ? error.stdout : "",
      stderr: typeof error.stderr === "string" ? error.stderr : "",
      message: error.code === "ETIMEDOUT"
        ? `Build command exceeded its ${timeout} ms timeout`
        : error.message
    };
    return output;
  }
}

/**
 * Execute only explicitly configured build commands against exact acquired
 * package artifacts. Commands are passed as argv (never through a shell),
 * run from package-local working directories, and receive a small environment.
 * This is a build check, not a sandbox: configured compiler/build executables
 * and their invoked toolchains still run with the current user's permissions.
 */
export async function validateBuilds({ solution, artifacts, plan } = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("Build validation requires a constraints_satisfied solver result");
  }
  if (!artifacts || artifacts.status !== "artifacts_acquired" || !Array.isArray(artifacts.packages)) {
    throw new TypeError("Build validation requires verified acquired artifacts");
  }
  if (!plan || plan.schema_version !== 1 || !Array.isArray(plan.targets)) {
    throw new TypeError("Build plan must have schema_version 1 and a targets array");
  }

  const solutionSha256 = createHash("sha256").update(JSON.stringify(solution)).digest("hex");
  if (artifacts.solution_sha256 && artifacts.solution_sha256 !== solutionSha256) {
    throw new Error("Artifact manifest was created from a different solver result");
  }
  const selected = new Map(solution.selected.map((item) => [item.package, item.version]));
  const artifactByName = new Map(artifacts.packages.map((item) => [item.package, item]));
  for (const item of artifacts.packages) {
    if (selected.get(item.package) !== item.version) {
      throw new Error(`Artifact manifest contains an unselected or mismatched package: ${item.package}@${item.version}`);
    }
  }

  const targets = [];
  for (const target of [...plan.targets].sort((a, b) =>
    compareText(a?.package ?? "", b?.package ?? "")
  )) {
    if (!target || typeof target.package !== "string" || !Array.isArray(target.commands)) {
      throw new TypeError("Each build target requires package and commands");
    }
    if (!selected.has(target.package)) {
      targets.push({
        package: target.package, status: "not_run",
        reason: "Build target package is not present in the solver result",
        commands: []
      });
      continue;
    }
    const artifact = artifactByName.get(target.package);
    if (!artifact || artifact.version !== selected.get(target.package)) {
      targets.push({
        package: target.package, version: selected.get(target.package),
        status: "not_run",
        reason: "Verified artifact for the selected package version is missing",
        commands: []
      });
      continue;
    }
    const packageRoot = resolve(artifact.path);
    const packageInfo = await stat(packageRoot).catch(() => null);
    if (!packageInfo?.isDirectory()) {
      targets.push({
        package: target.package, version: artifact.version,
        status: "not_run", reason: "Package artifact directory is unavailable",
        commands: []
      });
      continue;
    }
    if (target.commands.length === 0) {
      targets.push({
        package: target.package, version: artifact.version,
        status: "not_run",
        reason: target.reason ?? "No explicit build command is configured for this package",
        commands: []
      });
      continue;
    }
    const commands = [];
    for (let index = 0; index < target.commands.length; index += 1) {
      const result = await runCommand(target.commands[index], packageRoot, target.package, index);
      commands.push(result);
      if (result.status !== "passed") break;
    }
    const failed = commands.some((item) =>
      item.status === "failed" || item.status === "timed_out" || item.status === "rejected"
    );
    const incomplete = commands.length !== target.commands.length ||
      commands.some((item) => item.status === "not_run");
    targets.push({
      package: target.package,
      version: artifact.version,
      status: failed ? "failed" : incomplete ? "partial" : "passed",
      commands
    });
  }

  const ran = targets.some((target) => target.commands.length > 0);
  const failed = targets.some((target) => target.status === "failed");
  const incomplete = targets.some((target) => target.status !== "passed");
  const status = failed ? "failed" : !ran ? "not_run" : incomplete ? "partial" : "build_passed";
  return {
    schema_version: 1,
    status,
    validator: "explicit-command",
    solution_sha256: solutionSha256,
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
