#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { collectSources, readSources, writeSnapshot } from "./collector.js";
import { buildDependencyGraph } from "./dependency-graph.js";
import { solveDependencyGraph } from "./solver.js";

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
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
  const snapshot = JSON.parse(await readFile(inputPath, "utf8"));
  const result = buildDependencyGraph(snapshot);
  await writeSnapshot(result, outputPath);
  console.log(`Built graph for ${result.packages.length} packages and ${result.edges.length} dependency edges.`);
  console.log(`Graph: ${outputPath}`);
}

async function solve() {
  const inputPath = argument("--input", "data/graphs/latest.json");
  const outputPath = argument("--output", "data/solutions/latest.json");
  const roots = parseRoots(argument("--roots", ""));
  const graph = JSON.parse(await readFile(inputPath, "utf8"));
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
    console.log(`External dependencies not analyzed: ${result.external_dependencies.length}`);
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

async function main() {
  const command = process.argv[2];
  if (command === "collect") return collect();
  if (command === "graph") return graph();
  if (command === "solve") return solve();
  console.error("Usage: npm run collect -- [--config config/sources.json] [--output data/snapshots/latest.json]");
  console.error("   or: npm run graph -- [--input data/snapshots/latest.json] [--output data/graphs/latest.json]");
  console.error("   or: npm run solve -- --roots <package[@range],...> [--input data/graphs/latest.json]");
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
