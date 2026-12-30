import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { acquireExternalArtifacts, acquireExternalInstallTreeArtifacts } from "./external.js";
import { validateArchiveEntries, verifyTarballIntegrity } from "./artifact-security.js";
export { validateArchiveEntries, verifyTarballIntegrity } from "./artifact-security.js";

const execFile = promisify(execFileCallback);
const REGISTRY_HOST = "registry.npmjs.org";

function packageSegments(name) {
  if (typeof name !== "string" || !/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) {
    throw new TypeError("Invalid npm package name: " + name);
  }
  const segments = name.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new TypeError("Invalid npm package path: " + name);
  }
  return segments;
}

function validateTarballUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Selected package has an invalid npm tarball URL");
  }
  if (url.protocol !== "https:" || url.hostname !== REGISTRY_HOST ||
    url.username || url.password) {
    throw new Error("Only HTTPS tarballs hosted by registry.npmjs.org are accepted");
  }
  return url;
}

function validateManifest(manifest, selected) {
  if (manifest?.name !== selected.package || manifest?.version !== selected.version) {
    throw new Error(
      "Tarball manifest identity mismatch: expected " + selected.package + "@" + selected.version +
      ", received " + (manifest?.name ?? "<missing>") + "@" + (manifest?.version ?? "<missing>")
    );
  }
}

export async function acquireSelectedArtifacts(solution, options = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("Artifact acquisition requires a constraints_satisfied solver result");
  }
  if (solution.selected.length === 0) throw new TypeError("Solver result contains no selected packages");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("A Fetch API implementation is required");
  const outputBase = resolve(options.outputDir ?? "data/artifacts/latest");
  // Every acquisition is published under a fresh immutable generation. The
  // manifest can then switch to the new root without invalidating readers of
  // the previous manifest or exposing partially refreshed package contents.
  const outputRoot = join(outputBase, "generations", randomUUID());
  await mkdir(outputRoot, { recursive: true });

  const packages = [];
  for (const selected of [...solution.selected].sort((a, b) =>
    a.package < b.package ? -1 : a.package > b.package ? 1 : 0
  )) {
    const segments = packageSegments(selected.package);
    if (typeof selected.version !== "string" || !selected.dist?.tarball || !selected.dist?.integrity) {
      throw new Error("Missing exact tarball metadata for " + selected.package + "@" + selected.version);
    }
    const url = validateTarballUrl(selected.dist.tarball);
    const response = await fetchImpl(url, { redirect: "follow" });
    if (!response.ok) throw new Error("Tarball download failed for " + selected.package + "@" + selected.version + ": HTTP " + response.status);
    const finalUrl = new URL(response.url || url);
    if (finalUrl.protocol !== "https:" || finalUrl.hostname !== REGISTRY_HOST) {
      throw new Error("Tarball redirect left registry.npmjs.org for " + selected.package + "@" + selected.version);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const verified = verifyTarballIntegrity(bytes, selected.dist.integrity);

    const target = join(outputRoot, ...segments);
    const relative = target.slice(outputRoot.length);
    if (relative.startsWith(sep + "..") || relative === sep) {
      throw new Error("Unsafe artifact output path for " + selected.package);
    }
    const staging = await mkdtemp(join(outputRoot, ".acquire-"));
    try {
      const archive = join(staging, "package.tgz");
      const extracted = join(staging, "package");
      await mkdir(extracted);
      await writeFile(archive, bytes, { flag: "wx" });
      const listed = await execFile("tar", ["-tzf", archive], { maxBuffer: 16 * 1024 * 1024 });
      const verbose = await execFile("tar", ["-tvzf", archive], { maxBuffer: 16 * 1024 * 1024 });
      validateArchiveEntries(listed.stdout, verbose.stdout);
      for (const line of verbose.stdout.split(/\r?\n/).filter(Boolean)) {
        if (line[0] !== "-" && line[0] !== "d") {
          throw new Error("Unsupported link or special file in npm tarball: " + line);
        }
      }
      await execFile("tar", [
        "-xzf", archive, "-C", extracted, "--strip-components=1",
        "--no-same-owner", "--no-same-permissions"
      ], { maxBuffer: 16 * 1024 * 1024 });
      const manifest = JSON.parse(await readFile(join(extracted, "package.json"), "utf8"));
      validateManifest(manifest, selected);
      await mkdir(join(target, ".."), { recursive: true });
      await rename(extracted, target);
      packages.push({
        package: selected.package,
        version: selected.version,
        path: target,
        integrity: selected.dist.integrity,
        verified_integrity: verified,
        tarball_url: url.href,
        manifest_name: manifest.name,
        manifest_version: manifest.version
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  // Create a local node_modules view so TypeScript can resolve the selected
  // package set exactly as a consumer project would, without running install scripts.
  for (const item of packages) {
    const segments = packageSegments(item.package);
    const link = join(outputRoot, "node_modules", ...segments);
    await mkdir(join(link, ".."), { recursive: true });
    await symlink(item.path, link, process.platform === "win32" ? "junction" : "dir");
  }

  const externalOptions = {
    outputDir: outputRoot,
    fetchImpl,
    platform: options.platform,
    arch: options.arch,
    libc: options.libc
  };
  const useInstallTree = options.externalResolver === "install-tree";
  const external = useInstallTree
    ? await acquireExternalInstallTreeArtifacts(solution, externalOptions)
    : await acquireExternalArtifacts(solution, externalOptions);

  return {
    schema_version: 1,
    status: "artifacts_acquired",
    solution_sha256: createHash("sha256").update(JSON.stringify(solution)).digest("hex"),
    output_root: outputRoot,
    external_platform: external.platform ?? external.external_platform,
    external_resolver: useInstallTree ? "install-tree" : "flat",
    packages,
    external_packages: useInstallTree ? [] : external.packages,
    external_install_tree_root: useInstallTree ? external.external_install_tree_root : undefined,
    external_install_tree_packages: useInstallTree ? external.external_install_tree_packages : undefined,
    external_install_tree_instances: useInstallTree ? external.instances : undefined,
    external_install_tree_edges: useInstallTree ? external.edges : undefined,
    external_unresolved: useInstallTree ? external.external_unresolved : external.unresolved,
    external_skipped: useInstallTree ? external.external_skipped : external.skipped
  };
}
