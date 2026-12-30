import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

function packageSegments(name) {
  if (typeof name !== "string" || !/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) {
    throw new TypeError(`Invalid npm package name: ${name}`);
  }
  const segments = name.split("/");
  if (segments.some((part) => part === "." || part === "..")) {
    throw new TypeError(`Invalid npm package path: ${name}`);
  }
  return segments;
}

function validateRelativePath(path, label) {
  if (typeof path !== "string" || path.length === 0 || isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) || path.includes("\\") ||
    path.split("/").includes("..")) {
    throw new TypeError(`${label} must be a canonical relative path without traversal`);
  }
  if (path.split("/").includes("node_modules")) {
    throw new TypeError(`${label} must not overwrite acquired node_modules packages`);
  }
  const target = resolve("/integration-workspace", path);
  if (!isWithin("/integration-workspace", target)) {
    throw new TypeError(`${label} escapes the integration workspace: ${path}`);
  }
  return path;
}

function safeEnvironment(overrides = {}, inheritedKeys = []) {
  const env = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME"]) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  if (!Array.isArray(inheritedKeys) || inheritedKeys.some((key) =>
    typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
  )) {
    throw new TypeError("Integration command inherit_env must be an array of valid environment variable names");
  }
  for (const key of inheritedKeys) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string") {
      throw new TypeError("Integration command environment must contain valid string key/value pairs");
    }
    env[key] = value;
  }
  return env;
}

async function copyPackage(item, nodeModulesRoot, artifactRoot, label, workspaceRoot = null) {
  const segments = packageSegments(item.package);
  const source = resolve(item.path);
  const physicalSource = await realpath(source);
  if (artifactRoot && !isWithin(artifactRoot, physicalSource)) {
    throw new Error(`${label} artifact path escapes the artifact root: ${item.package}`);
  }
  const info = await stat(physicalSource);
  if (!info.isDirectory()) throw new Error(`${label} artifact is not a directory: ${item.package}`);
  const manifest = JSON.parse(await readFile(join(physicalSource, "package.json"), "utf8"));
  if (manifest.name !== item.package || manifest.version !== item.version) {
    throw new Error(`${label} artifact manifest identity mismatch for ${item.package}@${item.version}`);
  }
  let destination;
  if (item.install_path !== undefined) {
    const installSegments = item.install_path.split("/");
    if (!workspaceRoot || installSegments[0] !== "node_modules" ||
      installSegments.length < 2 ||
      installSegments.some((part) => !part || part === "." || part === ".." || part.includes(String.fromCharCode(92))) ||
      installSegments.slice(-segments.length).join("/") !== segments.join("/")) {
      throw new Error(`${label} artifact has an invalid install path: ${item.install_path}`);
    }
    destination = join(workspaceRoot, ...installSegments);
  } else {
    destination = join(nodeModulesRoot, ...segments);
  }
  await mkdir(dirname(destination), { recursive: true });
  const existing = await stat(destination).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(`${label} install path is occupied by a non-directory: ${item.install_path ?? item.package}`);
    }
    let existingManifest = null;
    try {
      existingManifest = JSON.parse(await readFile(join(destination, "package.json"), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    if (label !== "External" && existingManifest?.name === item.package && existingManifest?.version === item.version) {
      return { package: item.package, version: item.version, path: destination, reused: true };
    }
    // A parent package archive may contain a bundled node_modules tree. The
    // solver's exact resolved instance takes precedence at its install path.
    await rm(destination, { recursive: true, force: true });
  }
  await cp(physicalSource, destination, { recursive: true, errorOnExist: true, force: false });
  return { package: item.package, version: item.version, path: destination, reused: false };
}

async function materializeWorkspace({ artifacts, plan, workspaceDir }) {
  const workspace = resolve(workspaceDir);
  if (workspace === resolve("/") || workspace === resolve(".")) {
    throw new Error("Refusing an unsafe integration workspace path");
  }
  try {
    await stat(workspace);
    throw new Error(`Integration workspace already exists; choose a new --workspace path: ${workspace}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(workspace, { recursive: true });
  const nodeModulesRoot = join(workspace, "node_modules");
  await mkdir(nodeModulesRoot, { recursive: true });

  const internal = [];
  for (const item of [...artifacts.packages].sort((a, b) => compareText(a.package, b.package))) {
    internal.push(await copyPackage(item, nodeModulesRoot, resolve(artifacts.output_root), "Internal"));
  }
  const external = [];
  if (Array.isArray(artifacts.external_install_tree_packages)) {
    const treeRoot = resolve(artifacts.external_install_tree_root);
    for (const item of [...artifacts.external_install_tree_packages].sort((a, b) =>
      compareText(a.install_path, b.install_path)
    )) {
      external.push(await copyPackage(item, nodeModulesRoot, treeRoot, "External", workspace));
    }
  } else {
    for (const item of [...(artifacts.external_packages ?? [])].sort((a, b) => compareText(a.package, b.package))) {
      external.push(await copyPackage(item, nodeModulesRoot, resolve(artifacts.output_root, "_external"), "External"));
    }
  }

  const files = plan.files ?? {};
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new TypeError("Integration plan files must be a path-to-content object");
  }
  for (const [path, content] of Object.entries(files).sort(([a], [b]) => compareText(a, b))) {
    validateRelativePath(path, "Integration file path");
    if (typeof content !== "string") throw new TypeError(`Integration file content must be a string: ${path}`);
    const destination = resolve(workspace, path);
    if (!isWithin(workspace, destination)) throw new Error(`Integration file escapes workspace: ${path}`);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content, { flag: "wx" });
  }
  return { workspace, internal, external };
}

async function runTypeScriptProject(ts, workspace, projectPath) {
  validateRelativePath(projectPath, "TypeScript project path");
  const configPath = resolve(workspace, projectPath);
  if (!isWithin(workspace, configPath)) throw new Error(`TypeScript project escapes workspace: ${projectPath}`);
  const configInfo = await stat(configPath).catch(() => null);
  if (!configInfo?.isFile()) {
    return { project: projectPath, status: "not_run", diagnostics: [], reason: "TypeScript project config was not found" };
  }
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    return { project: projectPath, status: "failed", diagnostics: [formatDiagnostic(ts, config.error)] };
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath), {}, configPath);
  if (parsed.fileNames.length === 0 && parsed.errors.length === 0) {
    return { project: projectPath, status: "not_run", diagnostics: [], reason: "TypeScript project has no source files" };
  }
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    projectReferences: parsed.projectReferences
  });
  const diagnostics = [
    ...parsed.errors,
    ...ts.getPreEmitDiagnostics(program)
  ];
  const emit = program.emit();
  diagnostics.push(...emit.diagnostics);
  const records = diagnostics.map((item) => formatDiagnostic(ts, item));
  const failed = diagnostics.some((item) => item.category === ts.DiagnosticCategory.Error) ||
    emit.emitSkipped;
  return {
    project: projectPath,
    status: failed ? "failed" : "passed",
    source_files: parsed.fileNames.length,
    emitted: !emit.emitSkipped,
    diagnostics: records
  };
}

function formatDiagnostic(ts, diagnostic) {
  const location = diagnostic.file && diagnostic.start !== undefined
    ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
    : null;
  return {
    code: `TS${diagnostic.code}`,
    severity: diagnostic.category === ts.DiagnosticCategory.Error ? "error" : "warning",
    file: diagnostic.file?.fileName ?? null,
    line: location ? location.line + 1 : null,
    column: location ? location.character + 1 : null,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
  };
}

async function runRuntimeCommand(command, workspace, index) {
  if (!command || typeof command !== "object" ||
    typeof command.executable !== "string" || command.executable.length === 0 ||
    !Array.isArray(command.args) || command.args.some((arg) => typeof arg !== "string")) {
    throw new TypeError("Each runtime command requires an executable and string args");
  }
  const timeout = command.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new RangeError(`Runtime command timeout must be between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  const cwdPath = command.cwd ?? ".";
  validateRelativePath(cwdPath, "Runtime command cwd");
  const requestedCwd = resolve(workspace, cwdPath);
  const physicalWorkspace = await realpath(workspace);
  const cwd = await realpath(requestedCwd).catch(() => requestedCwd);
  if (!isWithin(physicalWorkspace, cwd)) {
    return { index, executable: command.executable, args: command.args, status: "rejected", message: "Runtime command cwd escapes the integration workspace" };
  }
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) {
    return { index, executable: command.executable, args: command.args, status: "not_run", message: "Runtime command cwd does not exist" };
  }
  const executable = command.executable === "node" ? process.execPath : command.executable;
  const record = {
    index, executable: command.executable, args: command.args,
    cwd: (relative(workspace, cwd) || ".").split(sep).join("/"),
    timeout_ms: timeout,
    inherited_env_keys: command.inherit_env ?? []
  };
  try {
    const result = await execFile(executable, command.args, {
      cwd, env: safeEnvironment(command.env, command.inherit_env), timeout,
      maxBuffer: MAX_BUFFER_BYTES, windowsHide: true, shell: false, encoding: "utf8"
    });
    return { ...record, status: "passed", exit_code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      ...record,
      status: error.code === "ETIMEDOUT" ? "timed_out" : "failed",
      exit_code: Number.isInteger(error.code) ? error.code : null,
      stdout: typeof error.stdout === "string" ? error.stdout : "",
      stderr: typeof error.stderr === "string" ? error.stderr : "",
      message: error.code === "ETIMEDOUT" ? `Runtime command exceeded its ${timeout} ms timeout` : error.message
    };
  }
}

/**
 * Builds a generated consumer project against integrity-verified npm artifacts.
 * The workspace is populated without npm install or lifecycle scripts. Runtime
 * commands are explicit argv and are not sandboxed: imported package code runs
 * with the current user's permissions.
 */
export async function validateIntegration({ solution, artifacts, plan, workspaceDir } = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("Integration validation requires a constraints_satisfied solver result");
  }
  if (!artifacts || artifacts.status !== "artifacts_acquired" ||
    !Array.isArray(artifacts.packages) || !artifacts.output_root) {
    throw new TypeError("Integration validation requires verified acquired artifacts");
  }
  if (!plan || plan.schema_version !== 1 ||
    !Array.isArray(plan.typescript_projects) || !Array.isArray(plan.runtime_commands)) {
    throw new TypeError("Integration plan must have schema_version 1, typescript_projects and runtime_commands arrays");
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
  const missing = solution.selected.filter((item) => artifactByName.get(item.package)?.version !== item.version);
  if (missing.length) {
    throw new Error(`Integration requires every selected internal artifact; missing: ${missing.map((item) => item.package).join(", ")}`);
  }

  const materialized = await materializeWorkspace({ artifacts, plan, workspaceDir });
  let ts;
  try {
    const loaded = await import("typescript");
    ts = loaded.default ?? loaded;
  } catch {
    return {
      schema_version: 1, status: "not_run", validator: "artifact-integration",
      reason: "TypeScript is not installed in the compatibility project",
      workspace: materialized.workspace, packages: [...materialized.internal, ...materialized.external],
      external_platform: artifacts.external_platform ?? null,
      skipped_optional_dependencies: artifacts.external_skipped ?? [],
      external_install_tree_instances: artifacts.external_install_tree_instances ?? [],
      external_install_tree_edges: artifacts.external_install_tree_edges ?? [],
      typescript_projects: [], runtime_commands: []
    };
  }

  const projects = [];
  for (const project of plan.typescript_projects) {
    projects.push(await runTypeScriptProject(ts, materialized.workspace, project));
    if (projects.at(-1).status !== "passed") break;
  }
  const typecheckFailed = projects.some((item) => item.status === "failed");
  const typecheckIncomplete = projects.length !== plan.typescript_projects.length ||
    projects.some((item) => item.status !== "passed");

  const runtimeCommands = [];
  if (!typecheckFailed && !typecheckIncomplete) {
    for (let index = 0; index < plan.runtime_commands.length; index += 1) {
      const result = await runRuntimeCommand(plan.runtime_commands[index], materialized.workspace, index);
      runtimeCommands.push(result);
      if (result.status !== "passed") break;
    }
  }
  const runtimeFailed = runtimeCommands.some((item) =>
    item.status === "failed" || item.status === "timed_out" || item.status === "rejected"
  );
  const runtimeIncomplete = runtimeCommands.length !== plan.runtime_commands.length ||
    runtimeCommands.some((item) => item.status !== "passed");
  const externalUnresolved = (artifacts.external_unresolved ?? []).length > 0;
  const failed = typecheckFailed || runtimeFailed;
  const incomplete = typecheckIncomplete || runtimeIncomplete || externalUnresolved;
  const ran = projects.length > 0 || runtimeCommands.length > 0;
  const status = failed ? "failed" : incomplete ? "partial" : !ran ? "not_run" : "integration_passed";
  return {
    schema_version: 1,
    status,
    validator: "artifact-integration",
    solution_sha256: solutionSha256,
    workspace: materialized.workspace,
    packages: [...materialized.internal, ...materialized.external],
    external_platform: artifacts.external_platform ?? null,
    skipped_optional_dependencies: artifacts.external_skipped ?? [],
    unresolved_external_dependencies: artifacts.external_unresolved ?? [],
    external_install_tree_instances: artifacts.external_install_tree_instances ?? [],
    external_install_tree_edges: artifacts.external_install_tree_edges ?? [],
    typescript_projects: projects,
    runtime_commands: runtimeCommands,
    summary: {
      internal_packages: materialized.internal.length,
      external_packages: materialized.external.length,
      typescript_passed: projects.filter((item) => item.status === "passed").length,
      typescript_failed: projects.filter((item) => item.status === "failed").length,
      runtime_passed: runtimeCommands.filter((item) => item.status === "passed").length,
      runtime_failed: runtimeCommands.filter((item) => ["failed", "timed_out", "rejected"].includes(item.status)).length
    }
  };
}
