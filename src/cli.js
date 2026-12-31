#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { collectSources, readSources, writeSnapshot } from "./collector.js";
import { buildDependencyGraph } from "./dependency-graph.js";
import { solveDependencyGraph } from "./solver.js";
import { acquireSelectedArtifacts } from "./api-analysis/artifacts.js";
import { analyzeTypeScriptProjects } from "./api-analysis/typescript.js";
import { analyzeClangProjects } from "./api-analysis/clang.js";
import { compareClangConsumerApiSurfaces } from "./api-analysis/clang-api.js";
import { validateBuilds } from "./build-validation.js";
import { validateSourceBuilds } from "./source-build-validation.js";
import { validateIntegration } from "./integration-validation.js";

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

async function readJson(path, label) {
  if (!path) throw new Error(`Missing required ${label} path`);
  return JSON.parse(await readFile(path, "utf8"));
}

function parseRoots(value) {
  if (!value) throw new Error("Missing required --roots option");
  return value.split(",").map((spec) => {
    const separator = spec.lastIndexOf("@");
    if (separator > 0) {
      return {
        package: spec.slice(0, separator),
        range: spec.slice(separator + 1)
      };
    }
    return { package: spec, range: "*" };
  });
}

async function collect() {
  const configPath = argument("--config", "config/sources.json");
  const outputPath = argument("--output", "data/snapshots/latest.json");
  const sources = await readSources(configPath);
  const snapshot = await collectSources({ sources });
  await writeSnapshot(snapshot, outputPath);
  const archiveDate = snapshot.collected_at.slice(0, 10);
  const archivePath = `data/snapshots/${archiveDate}.json`;
  if (archivePath !== outputPath) await writeSnapshot(snapshot, archivePath);
  console.log(`Collected ${snapshot.sources.length} package sources.`);
  console.log(`Latest snapshot: ${outputPath}`);
  if (archivePath !== outputPath) console.log(`Archived snapshot: ${archivePath}`);
  console.log("Source manifests are collected from the current default branch and each available Git tag.");
  console.log("npm-to-tag matching reports package-tag names and package manifest versions as separate evidence.");
  console.log("Source matches do not prove npm tarball provenance.");
}

async function graph() {
  const inputPath = argument("--input", "data/snapshots/latest.json");
  const outputPath = argument("--output", "data/graphs/latest.json");
  const snapshot = await readJson(inputPath, "graph input");
  const result = buildDependencyGraph(snapshot);
  await writeSnapshot(result, outputPath);
  console.log(`Built graph for ${result.packages.length} packages and ${result.edges.length} dependency edges.`);
  console.log(`Graph: ${outputPath}`);
}

async function solve() {
  const inputPath = argument("--input", "data/graphs/latest.json");
  const outputPath = argument("--output", "data/solutions/latest.json");
  const roots = parseRoots(argument("--roots", ""));
  const graph = await readJson(inputPath, "solver input");
  const result = solveDependencyGraph(graph, {
    roots,
    includeOptional: hasFlag("--include-optional"),
    includeDevelopment: hasFlag("--include-development"),
    includePeer: !hasFlag("--no-peer"),
    maxSearchNodes: Number(argument("--max-search-nodes", "100000"))
  });
  await writeSnapshot(result, outputPath);
  console.log(`Solver status: ${result.status}`);
  console.log(`Solution: ${outputPath}`);
  if (result.status === "constraints_satisfied") {
    console.log(`Selected ${result.selected.length} package versions.`);
    console.log(`External dependencies deferred to npm resolution: ${result.external_dependencies.length}`);
    console.log(`Search nodes: ${result.search.nodes}; backtracks: ${result.search.backtracks}`);
  } else {
    for (const item of result.diagnostics ?? []) {
      console.error(`${item.code}: ${item.package}`);
      for (const constraint of item.constraints ?? []) {
        console.error(`  ${constraint.from.package}@${constraint.from.version} requires ${item.package}@${constraint.range} (${constraint.kind})`);
      }
    }
    process.exitCode = 1;
  }
}

async function acquireArtifacts() {
  const solutionPath = argument("--solution", "data/solutions/latest.json");
  const outputPath = argument("--output", "data/artifacts/latest");
  const manifestPath = argument("--manifest-output", `${outputPath}.json`);
  const solution = await readJson(solutionPath, "solver solution");
  const resolver = argument("--external-resolver", "flat");
  if (!["flat", "install-tree"].includes(resolver)) {
    throw new Error("--external-resolver must be flat or install-tree");
  }
  const libc = argument("--libc", undefined);
  if (libc !== undefined && !["glibc", "musl"].includes(libc)) {
    throw new Error("--libc must be glibc or musl");
  }
  const result = await acquireSelectedArtifacts(solution, {
    outputDir: outputPath,
    externalResolver: resolver === "install-tree" ? "install-tree" : undefined,
    libc
  });
  await writeSnapshot(result, manifestPath);
  console.log(`Artifact acquisition status: ${result.status}`);
  console.log(`External resolver: ${resolver}`);
  console.log(`Verified internal packages: ${result.packages.length}`);
  console.log(`Verified external packages: ${result.external_install_tree_packages?.length ?? result.external_packages?.length ?? 0}`);
  console.log(`External host platform: ${JSON.stringify(result.external_platform ?? null)}`);
  console.log(`Skipped platform-specific optional packages: ${result.external_skipped?.length ?? 0}`);
  const unresolvedExternal = result.external_unresolved ?? [];
  console.log(`Unresolved external packages: ${unresolvedExternal.length}`);
  for (const item of unresolvedExternal) {
    console.error(`  ${item.package ?? "<unknown>"}: ${item.status ?? "unresolved"}${item.message ? " — " + item.message : ""}`);
  }
  console.log(`Artifact root: ${result.output_root}`);
  console.log(`Artifact manifest: ${manifestPath}`);
}

async function analyzeApi() {
  const solutionPath = argument("--solution", "data/solutions/latest.json");
  const artifactsPath = argument("--artifacts", "data/artifacts/latest.json");
  const planPath = argument("--plan", "config/api-analysis.json");
  const outputPath = argument("--output", "data/api-analysis/latest.json");
  const [solution, artifacts, plan] = await Promise.all([
    readJson(solutionPath, "solver solution"),
    readJson(artifactsPath, "artifact manifest"),
    readJson(planPath, "API analysis plan")
  ]);
  const result = await analyzeTypeScriptProjects({ solution, artifacts, plan });
  await writeSnapshot(result, outputPath);
  console.log(`TypeScript API analysis status: ${result.status}`);
  console.log(`Projects: ${result.projects.length}; references: ${result.references.length}; diagnostics: ${result.diagnostics.length}`);
  console.log(`Report: ${outputPath}`);
  for (const item of result.diagnostics) {
    console.log(`${item.severity} ${item.code}: ${item.consumer_package} ${item.file ?? ""} ${item.message}`);
  }
  if (result.status === "failed") process.exitCode = 1;
}


async function analyzeClang() {
  const solutionPath = argument("--solution", "data/solutions/latest-engine.json");
  const artifactsPath = argument("--artifacts", "data/artifacts/latest-engine.json");
  const planPath = argument("--plan", "config/clang-analysis.json");
  const outputPath = argument("--output", "data/api-analysis/clang-latest.json");
  const [solution, artifacts, plan] = await Promise.all([
    readJson(solutionPath, "solver solution"),
    readJson(artifactsPath, "artifact manifest"),
    readJson(planPath, "Clang analysis plan")
  ]);
  const result = await analyzeClangProjects({
    solution, artifacts, plan,
    clang: argument("--clang", undefined),
    timeoutMs: Number(argument("--timeout-ms", "120000"))
  });
  await writeSnapshot(result, outputPath);
  console.log(`Clang API analysis status: ${result.status}`);
  console.log(`Translation units: ${result.summary.total}; executed: ${result.summary.executed}; passed: ${result.summary.passed}; failed: ${result.summary.failed}; not_run: ${result.summary.not_run}`);
  console.log(`Report: ${outputPath}`);
  for (const item of result.diagnostics) {
    console.log(`${item.severity} ${item.code}: ${item.consumer_package} ${item.file ?? ""}${item.line ? `:${item.line}:${item.column}` : ""}: ${item.message}`);
  }
  if (result.status === "failed") process.exitCode = 1;
}

async function compareClangApi() {
  const baselinePath = argument("--baseline", "");
  const currentPath = argument("--current", "");
  const outputPath = argument("--output", "data/api-analysis/clang-comparison.json");
  const [baselineReport, currentReport] = await Promise.all([
    readJson(baselinePath, "Clang baseline report"),
    readJson(currentPath, "current Clang report")
  ]);
  if (baselineReport.ast?.status !== "extracted" || currentReport.ast?.status !== "extracted") {
    throw new Error("Both Clang reports must have complete AST extraction before comparison");
  }
  const result = compareClangConsumerApiSurfaces(baselineReport.ast.consumer_required_api, currentReport.ast.consumer_required_api);
  const report = { ...result, frontend: "clang", baseline: baselinePath, current: currentPath, baseline_solution_sha256: baselineReport.solution_sha256 ?? null, current_solution_sha256: currentReport.solution_sha256 ?? null };
  await writeSnapshot(report, outputPath);
  console.log(`Clang API comparison status: ${report.status}`);
  console.log(`Removed: ${report.summary.removed}; signature changed: ${report.summary.signature_changed}; added: ${report.summary.added}`);
  if (report.reason) console.log(`Reason: ${report.reason}`);
  console.log(`Report: ${outputPath}`);
  if (report.status !== "compatible") process.exitCode = 1;
}

async function validateBuild() {
  const solutionPath = argument("--solution", "data/solutions/latest.json");
  const artifactsPath = argument("--artifacts", "data/artifacts/latest.json");
  const planPath = argument("--plan", "config/build-validation.json");
  const outputPath = argument("--output", "data/build-validation/latest.json");
  const [solution, artifacts, plan] = await Promise.all([
    readJson(solutionPath, "solver solution"),
    readJson(artifactsPath, "artifact manifest"),
    readJson(planPath, "build validation plan")
  ]);
  const result = await validateBuilds({ solution, artifacts, plan });
  await writeSnapshot(result, outputPath);
  console.log(`Build validation status: ${result.status}`);
  console.log(`Targets: ${result.summary.total}; passed: ${result.summary.passed}; failed: ${result.summary.failed}; not_run: ${result.summary.not_run}; partial: ${result.summary.partial}`);
  console.log(`Report: ${outputPath}`);
  for (const target of result.targets) {
    console.log(`${target.status} ${target.package}: ${target.reason ?? ""}`);
    for (const command of target.commands) {
      console.log(`  ${command.status}: ${command.executable} ${command.args.join(" ")}`);
      if (command.message) console.log(`    ${command.message}`);
    }
  }
  if (result.status === "failed") process.exitCode = 1;
}


async function validateSourceBuild() {
  const solutionPath = argument("--solution", "data/solutions/latest-engine.json");
  const snapshotPath = argument("--snapshot", "data/snapshots/latest.json");
  const planPath = argument("--plan", "config/source-build-validation.json");
  const workspacePath = argument("--workspace", "data/source-validation/latest");
  const outputPath = argument("--output", "data/source-validation/latest.json");
  const [solution, snapshot, plan] = await Promise.all([
    readJson(solutionPath, "solver solution"),
    readJson(snapshotPath, "source snapshot"),
    readJson(planPath, "source build validation plan")
  ]);
  const result = await validateSourceBuilds({
    solution, snapshot, plan, workspaceDir: workspacePath
  });
  await writeSnapshot(result, outputPath);
  console.log(`Source validation status: ${result.status}`);
  console.log(`Targets: ${result.summary.total}; passed: ${result.summary.passed}; failed: ${result.summary.failed}; not_run: ${result.summary.not_run}; partial: ${result.summary.partial}`);
  console.log(`Workspace: ${result.workspace}`);
  console.log(`Report: ${outputPath}`);
  console.log(result.warning);
  for (const target of result.targets) {
    console.log(`${target.status} ${target.package}@${target.version ?? "?"}: ${target.reason ?? target.evidence_scope ?? ""}`);
    if (target.source_commit) {
      const manifestStatus = target.source_manifest_verified === true
        ? "yes"
        : target.source_manifest_verified === false ? "no" : "not checked";
      console.log(`  source commit: ${target.source_commit}; manifest verified: ${manifestStatus}`);
    }
    for (const checkout of target.checkout_commands ?? []) {
      console.log(`  checkout ${checkout.status}: ${checkout.executable} ${checkout.args.join(" ")}`);
      if (checkout.message) console.log(`    ${checkout.message}`);
    }
    for (const command of target.commands ?? []) {
      console.log(`  ${command.status}: ${command.executable} ${command.args?.join(" ") ?? ""}`);
      if (command.message) console.log(`    ${command.message}`);
      if (command.stderr) console.log(command.stderr);
    }
  }
  if (result.status === "failed") process.exitCode = 1;
}

async function validateIntegrationArtifacts() {
  const solutionPath = argument("--solution", "data/solutions/latest.json");
  const artifactsPath = argument("--artifacts", "data/artifacts/latest.json");
  const planPath = argument("--plan", "config/integration-validation.json");
  const workspacePath = argument("--workspace", "data/integration-validation/latest");
  const outputPath = argument("--output", "data/integration-validation/latest.json");
  const [solution, artifacts, plan] = await Promise.all([
    readJson(solutionPath, "solver solution"),
    readJson(artifactsPath, "artifact manifest"),
    readJson(planPath, "integration validation plan")
  ]);
  const result = await validateIntegration({
    solution, artifacts, plan, workspaceDir: workspacePath
  });
  await writeSnapshot(result, outputPath);
  console.log(`Artifact integration status: ${result.status}`);
  console.log(`Internal packages: ${result.summary?.internal_packages ?? result.packages?.length ?? 0}; external packages: ${result.summary?.external_packages ?? 0}`);
  console.log(`TypeScript projects passed: ${result.summary?.typescript_passed ?? 0}; runtime commands passed: ${result.summary?.runtime_passed ?? 0}`);
  console.log(`Workspace: ${result.workspace ?? "not created"}`);
  console.log(`Report: ${outputPath}`);
  for (const project of result.typescript_projects ?? []) {
    console.log(`${project.status} TypeScript ${project.project}`);
    for (const diagnostic of project.diagnostics ?? []) {
      console.log(`  ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.file ?? project.project}${diagnostic.line ? `:${diagnostic.line}:${diagnostic.column}` : ""}: ${diagnostic.message}`);
    }
  }
  for (const command of result.runtime_commands ?? []) {
    console.log(`${command.status} ${command.executable} ${command.args.join(" ")}`);
    if (command.message) console.log(`  ${command.message}`);
    if (command.stderr) console.log(command.stderr);
  }
  if (result.status === "failed") process.exitCode = 1;
}

async function main() {
  const command = process.argv[2];
  if (command === "collect") return collect();
  if (command === "graph") return graph();
  if (command === "solve") return solve();
  if (command === "acquire-artifacts") return acquireArtifacts();
  if (command === "analyze-api") return analyzeApi();
  if (command === "analyze-clang") return analyzeClang();
  if (command === "compare-clang-api") return compareClangApi();
  if (command === "validate-builds") return validateBuild();
  if (command === "validate-source-builds") return validateSourceBuild();
  if (command === "validate-integration") return validateIntegrationArtifacts();
  console.error("Usage:");
  console.error("  npm run collect -- [--config config/sources.json] [--output data/snapshots/latest.json]");
  console.error("  npm run graph -- [--input data/snapshots/latest.json] [--output data/graphs/latest.json]");
  console.error("  npm run solve -- --roots <package[@range],...> [--input data/graphs/latest.json]");
  console.error("  npm run acquire-artifacts -- --solution <file> --output <directory> [--external-resolver flat|install-tree] [--libc glibc|musl]");
  console.error("  npm run analyze-api -- --solution <file> --artifacts <file> --plan <file> --output <file>");
  console.error("  npm run analyze-clang -- --solution <file> --artifacts <file> --plan <file> --output <file> [--clang <executable>] [--timeout-ms <ms>]");
  console.error("  npm run compare-clang-api -- --baseline <report> --current <report> --output <file>");
  console.error("  npm run validate-builds -- --solution <file> --artifacts <file> --plan <file> --output <file>");
  console.error("  npm run validate-source-builds -- --solution <file> --snapshot <file> --plan <file> --workspace <dir> --output <file>");
  console.error("  npm run validate-integration -- --solution <file> --artifacts <file> --plan <file> --workspace <dir> --output <file>");
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
