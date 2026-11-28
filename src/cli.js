#!/usr/bin/env node
import { collectSources, readSources, writeSnapshot } from "./collector.js";

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

async function main() {
  const command = process.argv[2];
  if (command !== "collect") {
    console.error("Usage: npm run collect -- [--config config/sources.json] [--output data/snapshots/latest.json]");
    process.exitCode = 2;
    return;
  }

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

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
