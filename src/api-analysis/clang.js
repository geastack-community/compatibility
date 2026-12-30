import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { extractClangAst } from "./clang-ast.js";
import { buildClangReferenceGraph } from "./clang-graph.js";
import { buildClangConsumerApiSurface } from "./clang-api.js";
import { fingerprintCompilationDatabase } from "./clang-profile.js";

function within(root, file) {
  const value = relative(resolve(root), resolve(file));
  return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

async function realpathNearestExisting(path) {
  let current = resolve(path);
  while (true) {
    try {
      return await realpath(current);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

function sortText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseCommand(command) {
  // compile_commands.json normally provides argv. This fallback handles the
  // quoting conventions emitted by CMake/Ninja on POSIX and Windows.
  const tokens = [];
  const pattern = /"(?:\\\\.|[^"])*"|'(?:\\\\.|[^'])*'|[^\\s]+/g;
  for (const match of command.matchAll(pattern)) {
    const token = match[0];
    tokens.push(token[0] === '"' || token[0] === "'"
      ? token.slice(1, -1).replace(/\\\\(["'\\\\])/g, "$1")
      : token);
  }
  return tokens;
}

function normalizeArguments(entry) {
  if (Array.isArray(entry.arguments) && entry.arguments.length) {
    return [...entry.arguments];
  }
  if (typeof entry.command === "string" && entry.command.trim()) {
    return parseCommand(entry.command);
  }
  throw new TypeError("Compilation database entry requires arguments or command");
}

function syntaxOnlyArguments(args) {
  const output = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-o" || arg === "/Fo" || arg === "-MF" || arg === "-MT" ||
      arg === "-MQ" || arg === "-MJ") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-o") && arg.length > 2) continue;
    if (arg.startsWith("/Fo") && arg.length > 3) continue;
    if (["-c", "-S", "-E", "-M", "-MM", "-MD", "-MMD", "-MP"].includes(arg)) continue;
    if (arg === "-fcolor-diagnostics" || arg === "-fdiagnostics-color") continue;
    output.push(arg);
  }
  output.push("-fsyntax-only", "-fno-color-diagnostics");
  return output;
}

function parseDiagnostics(stderr, cwd, source) {
  const records = [];
  for (const line of stderr.split(/\r?\n/)) {
    const match = /^(.*?):(\d+):(\d+): (fatal error|error|warning|note): (.*)$/.exec(line);
    if (!match) continue;
    records.push({
      severity: match[4] === "error" || match[4] === "fatal error" ? "error" :
        match[4] === "warning" ? "warning" : "note",
      file: match[1] ? (isAbsolute(match[1]) ? match[1] : resolve(cwd, match[1])) : source,
      line: Number(match[2]),
      column: Number(match[3]),
      message: match[5]
    });
  }
  return records;
}
function ownerOf(file, packageRoots) {
  return packageRoots.find((item) => item.paths.some((root) => within(root, file)))?.package ?? null;
}

function runCompiler(executable, args, cwd, timeoutMs, maxStdoutBytes = Number.POSITIVE_INFINITY) {
  return new Promise((resolveResult) => {
    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let outputLimitExceeded = false;
    let stdoutBytes = 0;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (outputLimitExceeded) return;
      const value = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      stdoutBytes += Buffer.byteLength(value);
      if (stdoutBytes > maxStdoutBytes) {
        outputLimitExceeded = true;
        child.kill();
        return;
      }
      stdout += value;
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveResult({ code: null, stdout, stderr, error: error.message, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveResult({ code, signal, stdout, stderr, error: null, timedOut, outputLimitExceeded });
    });
  });
}

async function readCompilationDatabase(path) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Error(`Compilation database was not found: ${path}`);
  const text = await readFile(path, "utf8");
  let entries;
  try {
    entries = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid compilation database JSON: ${error.message}`);
  }
  if (!Array.isArray(entries)) throw new TypeError("compile_commands.json must contain an array");
  return { entries, sha256: createHash("sha256").update(text).digest("hex") };
}

export async function analyzeClangProjects({
  solution,
  artifacts,
  plan,
  clang: clangOverride,
  timeoutMs = 120000,
  astMaxBytes = 64 * 1024 * 1024,
  runCommand = runCompiler
} = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("Clang analysis requires a constraints_satisfied solver result");
  }
  if (!artifacts || artifacts.status !== "artifacts_acquired" || !Array.isArray(artifacts.packages)) {
    throw new TypeError("Clang analysis requires verified acquired artifacts");
  }
  if (!Number.isSafeInteger(astMaxBytes) || astMaxBytes < 1024 * 1024) {
    throw new RangeError("astMaxBytes must be a safe integer of at least 1 MiB");
  }
  if (!plan || plan.schema_version !== 1 || !Array.isArray(plan.consumers)) {
    throw new TypeError("Clang analysis plan must have schema_version 1 and a consumers array");
  }

  const selected = new Map(solution.selected.map((item) => [item.package, item.version]));
  const artifactByName = new Map(artifacts.packages.map((item) => [item.package, item]));
  for (const item of artifacts.packages) {
    if (selected.get(item.package) !== item.version) {
      throw new Error(`Artifact manifest contains an unselected or mismatched package: ${item.package}@${item.version}`);
    }
  }

  const packageRoots = artifacts.packages.map((item) => ({
    package: item.package,
    paths: [resolve(item.path)]
  })).sort((a, b) => sortText(a.package, b.package));
  const diagnostics = [];
  const translationUnits = [];
  const configurations = [];
  let incomplete = false;
  let executed = 0;
  let failed = false;
  const astTranslationUnits = [];
  let astExpected = 0;
  let astIncomplete = false;

  for (const consumer of [...plan.consumers].sort((a, b) =>
    sortText(a?.package ?? "", b?.package ?? "")
  )) {
    if (!consumer || typeof consumer.package !== "string" ||
      !Array.isArray(consumer.compilation_databases)) {
      throw new TypeError("Each Clang consumer requires package and compilation_databases");
    }
    if (!selected.has(consumer.package)) {
      if (consumer.compilation_databases.some((database) => database?.extract_ast === true)) {
        astIncomplete = true;
      }
      diagnostics.push({
        code: "CLANG_CONSUMER_NOT_SELECTED",
        severity: "error",
        consumer_package: consumer.package,
        provider_package: null,
        file: null,
        line: null,
        column: null,
        message: "Consumer is not present in the supplied solver result"
      });
      failed = true;
      continue;
    }
    const artifact = artifactByName.get(consumer.package);
    if (!artifact || artifact.version !== selected.get(consumer.package)) {
      incomplete = true;
      if (consumer.compilation_databases.some((database) => database?.extract_ast === true)) {
        astIncomplete = true;
      }
      translationUnits.push({
        consumer_package: consumer.package,
        status: "not_run",
        reason: "Verified artifact for the selected consumer version is missing"
      });
      continue;
    }

    for (const databaseSpec of consumer.compilation_databases) {
      if (!databaseSpec || typeof databaseSpec.path !== "string" ||
        typeof databaseSpec.directory !== "string") {
        throw new TypeError("Each compilation database requires path and directory");
      }
      const root = resolve(artifact.path);
      const rootReal = await realpath(root);
      const databasePath = resolve(root, databaseSpec.path);
      const directory = resolve(root, databaseSpec.directory);
      if (!within(root, databasePath) || !within(root, directory)) {
        throw new Error("Compilation database path and directory must remain inside the consumer artifact");
      }
      const [databaseAnchor, directoryReal] = await Promise.all([
        realpathNearestExisting(databasePath),
        realpath(directory).catch(() => null)
      ]);
      if (!databaseAnchor || !directoryReal || !within(rootReal, databaseAnchor) || !within(rootReal, directoryReal)) {
        throw new Error("Compilation database and working directory must resolve inside the consumer artifact");
      }
      const database = await readCompilationDatabase(databasePath).catch((error) => ({
        error: error.message
      }));
      if (database.error) {
        incomplete = true;
        if (databaseSpec.extract_ast === true) astIncomplete = true;
        translationUnits.push({
          consumer_package: consumer.package,
          compilation_database: databaseSpec.path,
          status: "not_run",
          reason: database.error
        });
        continue;
      }
      const databaseResults = [];
      if (databaseSpec.extract_ast === true && database.entries.length === 0) {
        astIncomplete = true;
      }
      for (const [index, entry] of database.entries.entries()) {
        if (!entry || typeof entry.file !== "string") {
          throw new TypeError(`Compilation database entry ${index} has no source file`);
        }
        const cwd = resolve(entry.directory ?? directory);
        const source = resolve(cwd, entry.file);
        const [cwdReal, sourceReal] = await Promise.all([
          realpath(cwd).catch(() => null),
          realpath(source).catch(() => null)
        ]);
        if (!within(root, cwd) || !cwdReal || !within(rootReal, cwdReal) ||
          !within(root, source) || !sourceReal || !within(rootReal, sourceReal)) {
          if (databaseSpec.extract_ast === true) astIncomplete = true;
          diagnostics.push({
            code: "CLANG_SOURCE_OUTSIDE_CONSUMER_ARTIFACT",
            severity: "error",
            consumer_package: consumer.package,
            provider_package: null,
            file: source,
            line: null,
            column: null,
            message: "Compilation database source file resolves outside the selected consumer artifact"
          });
          failed = true;
          continue;
        }
        if (databaseSpec.extract_ast === true) astExpected += 1;
        const sourceInfo = await stat(source).catch(() => null);
        if (!sourceInfo?.isFile()) {
          incomplete = true;
          databaseResults.push({
            consumer_package: consumer.package,
            source: relative(root, source).split(sep).join("/"),
            status: "not_run",
            reason: "Translation unit source file is missing"
          });
          if (databaseSpec.extract_ast === true) {
            astIncomplete = true;
            astTranslationUnits.push({
              consumer_package: consumer.package,
              source: relative(root, source).split(sep).join("/"),
              status: "not_run",
              reason: "Translation unit source file is missing"
            });
          }
          continue;
        }

        const args = normalizeArguments(entry);
        const executable = args.shift() || "clang++";
        const compiler = clangOverride ?? databaseSpec.compiler ?? executable;
        const result = await runCommand(compiler, syntaxOnlyArguments(args), cwd, timeoutMs);
        executed += 1;
        const parsed = parseDiagnostics(result.stderr, cwd, source);
        for (const item of parsed) {
          const provider = ownerOf(item.file, packageRoots);
          diagnostics.push({
            code: item.severity === "error" ? "CLANG_COMPILE_ERROR" :
              item.severity === "warning" ? "CLANG_COMPILE_WARNING" : "CLANG_NOTE",
            severity: item.severity,
            consumer_package: consumer.package,
            provider_package: provider === consumer.package ? null : provider,
            file: within(root, item.file)
              ? relative(root, item.file).split(sep).join("/")
              : item.file,
            line: item.line,
            column: item.column,
            message: item.message
          });
        }
        const status = result.error || result.timedOut ? "not_run" :
          result.code === 0 ? "passed" : "failed";
        if (status === "not_run") incomplete = true;
        if (status === "failed") failed = true;
        databaseResults.push({
          consumer_package: consumer.package,
          consumer_version: selected.get(consumer.package),
          compilation_database: databaseSpec.path,
          source: relative(root, source).split(sep).join("/"),
          compiler,
          compiler_exit_code: result.code,
          status,
          message: result.error ?? (result.timedOut ? `Compiler exceeded timeout of ${timeoutMs}ms` : null)
        });
        if (databaseSpec.extract_ast === true && status !== "passed") {
          astIncomplete = true;
          astTranslationUnits.push({
            consumer_package: consumer.package,
            source: relative(root, source).split(sep).join("/"),
            status: "not_run",
            reason: "AST extraction requires a successfully compiled translation unit"
          });
        }
        if (databaseSpec.extract_ast === true && status === "passed") {
          const astRun = await runCommand(
            compiler,
            [...syntaxOnlyArguments(args), "-Xclang", "-ast-dump=json"],
            cwd,
            timeoutMs,
            astMaxBytes
          );
          let extracted = null;
          let astError = astRun.outputLimitExceeded
            ? `AST dump exceeded output limit of ${astMaxBytes} bytes`
            : astRun.error ?? (astRun.timedOut
            ? `AST dump exceeded timeout of ${timeoutMs}ms`
            : astRun.code !== 0 ? `AST dump compiler exited with code ${astRun.code}` : null);
          if (!astError) {
            try {
              const tree = JSON.parse(astRun.stdout);
              extracted = extractClangAst(tree, {
                source,
                cwd,
                consumerPackage: consumer.package,
                packageRoots
              });
            } catch (error) {
              astError = `Could not parse Clang JSON AST: ${error.message}`;
            }
          }
          if (astError) {
            astIncomplete = true;
            astTranslationUnits.push({
              consumer_package: consumer.package,
              source: relative(root, source).split(sep).join("/"),
              status: "not_run",
              reason: astError
            });
          } else {
            astTranslationUnits.push({
              consumer_package: consumer.package,
              source: relative(root, source).split(sep).join("/"),
              status: "extracted",
              ...extracted
            });
          }
        }
      }
      configurations.push({
        consumer_package: consumer.package,
        compilation_database: databaseSpec.path,
        sha256: database.sha256,
        profile_sha256: fingerprintCompilationDatabase(database.entries, { consumerRoot: root, packageRoots }),
        compilers: [...new Set(databaseResults.map((item) => item.compiler).filter(Boolean))].sort(sortText),
        translation_units: databaseResults.length
      });
      translationUnits.push(...databaseResults);
    }
  }

  diagnostics.sort((a, b) =>
    sortText(a.consumer_package ?? "", b.consumer_package ?? "") ||
    sortText(a.file ?? "", b.file ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    sortText(a.code, b.code) ||
    sortText(a.message, b.message)
  );
  translationUnits.sort((a, b) =>
    sortText(a.consumer_package ?? "", b.consumer_package ?? "") ||
    sortText(a.compilation_database ?? "", b.compilation_database ?? "") ||
    sortText(a.source ?? "", b.source ?? "")
  );

  if (astIncomplete) incomplete = true;
  const astEnabled = plan.consumers.some((consumer) =>
    consumer.compilation_databases?.some((database) => database.extract_ast === true)
  );
  const referenceGraph = astEnabled ? buildClangReferenceGraph(astTranslationUnits) : null;
  const comparisonProfile = {
    consumers: [...new Set(plan.consumers.map((item) => item.package))].sort(sortText)
      .map((packageName) => ({ package: packageName, version: selected.get(packageName) ?? null })),
    compilation_databases: configurations.map((item) => ({
      consumer_package: item.consumer_package,
      compilation_database: item.compilation_database,
      profile_sha256: item.profile_sha256,
      compilers: item.compilers ?? []
    })).sort((a, b) => sortText(a.consumer_package, b.consumer_package) || sortText(a.compilation_database, b.compilation_database)),
    compiler_override: clangOverride ?? null
  };
  const consumerApiSurface = referenceGraph
    ? buildClangConsumerApiSurface(referenceGraph, { profile: comparisonProfile })
    : null;
  const status = failed ? "failed" : incomplete || executed === 0 ? "partial" : "static_api_passed";
  return {
    schema_version: 1,
    status,
    frontend: "clang",
    compiler: clangOverride ?? "compile_commands.json executable",
    solution_sha256: createHash("sha256").update(JSON.stringify(solution)).digest("hex"),
    selected: solution.selected.map((item) => ({ package: item.package, version: item.version })),
    configurations,
    translation_units: translationUnits,
    diagnostics,
    ast: astEnabled ? {
      status: astIncomplete || astExpected === 0 || astTranslationUnits.length !== astExpected
        ? "partial"
        : "extracted",
      translation_units: astTranslationUnits,
      reference_graph: referenceGraph,
      consumer_required_api: consumerApiSurface,
      summary: {
        expected: astExpected,
        translation_units: astTranslationUnits.length,
        extracted: astTranslationUnits.filter((item) => item.status === "extracted").length,
        not_run: astTranslationUnits.filter((item) => item.status === "not_run").length,
        declarations: astTranslationUnits.reduce((sum, item) => sum + (item.summary?.declarations ?? 0), 0),
        references: astTranslationUnits.reduce((sum, item) => sum + (item.summary?.references ?? 0), 0)
      }
    } : null,
    summary: {
      total: translationUnits.length,
      executed,
      passed: translationUnits.filter((item) => item.status === "passed").length,
      failed: translationUnits.filter((item) => item.status === "failed").length,
      not_run: translationUnits.filter((item) => item.status === "not_run").length
    }
  };
}
