import { satisfiesRange, sortVersions } from "../semver.js";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { validateArchiveEntries, verifyTarballIntegrity } from "./artifact-security.js";

const execFile = promisify(execFileCallback);
const REGISTRY = "https://registry.npmjs.org/";

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validPackageName(name) {
  return typeof name === "string" &&
    /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name) &&
    !name.split("/").some((part) => part === "." || part === "..");
}

function normalizePlatform(options = {}) {
  const os = options.platform ?? process.platform;
  const cpu = options.arch ?? process.arch;
  let libc = options.libc;
  if (libc === undefined && os === "linux") {
    try {
      if (process.report?.getReport?.().header?.glibcVersionRuntime) libc = "glibc";
    } catch {
      // Keep libc unknown; do not infer musl from missing glibc metadata.
    }
  }
  return { os, cpu, libc: libc ?? null };
}

function matchesPlatformField(value, current) {
  if (value === undefined || value === null) return true;
  const entries = (Array.isArray(value) ? value : [value])
    .filter((item) => typeof item === "string" && item.length > 0);
  if (entries.length === 0) return true;
  if (entries.includes("any") && (typeof current !== "string" || current.length === 0)) return true;
  if (typeof current !== "string" || current.length === 0) return false;
  const excluded = entries.filter((item) => item.startsWith("!")).map((item) => item.slice(1));
  if (excluded.includes(current)) return false;
  const included = entries.filter((item) => !item.startsWith("!"));
  return included.length === 0 || included.includes("any") || included.includes(current);
}

function manifestSupportsPlatform(manifest, platform) {
  return matchesPlatformField(manifest?.os, platform.os) &&
    matchesPlatformField(manifest?.cpu, platform.cpu) &&
    (platform.libc === null || matchesPlatformField(manifest?.libc, platform.libc));
}

function childDependencies(record) {
  const dependencies = new Map();
  for (const [name, range] of Object.entries(record.dependencies ?? {})) {
    dependencies.set(name, { range, kind: "runtime" });
  }
  for (const [name, range] of Object.entries(record.optional_dependencies ?? {})) {
    dependencies.set(name, { range, kind: "optional" });
  }
  const peers = [];
  for (const [name, range] of Object.entries(record.peer_dependencies ?? {})) {
    if (record.peer_dependencies_meta?.[name]?.optional !== true) {
      peers.push([name, { range, kind: "peer" }]);
    }
  }
  return [...dependencies.entries(), ...peers];
}

function removeConstraintsFromParent(constraints, parent, version) {
  const orphaned = [];
  for (const [name, items] of constraints) {
    const remaining = items.filter((item) =>
      item.from.package !== parent || item.from.version !== version
    );
    if (remaining.length === items.length) continue;
    if (remaining.length === 0) {
      constraints.delete(name);
    } else {
      constraints.set(name, remaining);
    }
    orphaned.push(name);
  }
  return orphaned;
}

function pruneOrphanedPackages(names, constraints, selected, unresolved, skipped, pending, internal) {
  const selectedNames = new Set(selected.keys());
  const isRootConstraint = (item) =>
    item.from.package === "<root>" ||
    internal.get(item.from.package) === item.from.version ||
    !selectedNames.has(item.from.package);
  const queue = [];
  for (const [name, items] of constraints) {
    if (items.some(isRootConstraint)) queue.push(name);
  }

  const reachable = new Set();
  while (queue.length > 0) {
    const name = queue.shift();
    if (reachable.has(name)) continue;
    reachable.add(name);
    const record = selected.get(name);
    if (!record) continue;
    for (const [child] of childDependencies(record)) {
      const childConstraints = constraints.get(child) ?? [];
      if (childConstraints.some((item) =>
        item.from.package === name && item.from.version === record.version
      )) {
        queue.push(child);
      }
    }
  }

  for (const name of selected.keys()) {
    if (reachable.has(name)) continue;
    selected.delete(name);
    pending.delete(name);
    unresolved.delete(name);
    skipped.delete(name);
  }
  for (const [name, items] of constraints) {
    const remaining = items.filter((item) =>
      isRootConstraint(item) || reachable.has(item.from.package)
    );
    if (remaining.length === 0) {
      constraints.delete(name);
      pending.delete(name);
      unresolved.delete(name);
      skipped.delete(name);
    } else {
      constraints.set(name, remaining);
    }
  }
}

function addConstraint(constraints, name, range, from, kind) {
  const items = constraints.get(name) ?? [];
  if (!items.some((item) => item.range === range &&
    item.from.package === from.package && item.from.version === from.version &&
    item.kind === kind)) {
    items.push({ range, from: { ...from }, kind });
    items.sort((a, b) => compareText(a.range, b.range) ||
      compareText(a.from.package, b.from.package) ||
      compareText(a.from.version, b.from.version) ||
      compareText(a.kind, b.kind));
    constraints.set(name, items);
  }
}

/**
 * Resolve runtime, required-peer, and host-compatible optional npm dependencies.
 * One exact version must satisfy every observed range for a package name. This
 * does not emulate npm's nested multi-version installation strategy.
 *
 * Optional dependencies are selected only when their published manifest allows
 * the requested host OS/CPU/libc. Platform-incompatible optional packages are
 * recorded as skipped rather than treated as missing required dependencies.
 */
export async function resolveExternalPackages(solution, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("A Fetch API implementation is required");

  const platform = normalizePlatform(options);
  const constraints = new Map();
  const internal = new Map((solution.selected ?? []).map((item) => [item.package, item.version]));
  const unresolved = new Map();
  const skipped = new Map();

  for (const item of solution.external_dependencies ?? []) {
    const dependency = item.dependency;
    if (!dependency || !validPackageName(dependency.name) ||
      typeof dependency.range !== "string" || dependency.range.length === 0) {
      const name = typeof dependency?.name === "string" ? dependency.name : "<unknown>";
      unresolved.set(name, {
        package: name,
        status: "unsupported_dependency_specifier",
        from: item.from ?? null,
        dependency: dependency ?? null
      });
      continue;
    }
    if (internal.has(dependency.name)) {
      if (satisfiesRange(internal.get(dependency.name), dependency.range) !== true) {
        const record = {
          package: dependency.name,
          status: "selected_internal_version_conflict",
          selected_version: internal.get(dependency.name),
          constraints: [{ range: dependency.range, from: item.from }]
        };
        if (dependency.kind === "optional") {
          skipped.set(dependency.name, { ...record, status: "optional_internal_version_conflict" });
        } else {
          unresolved.set(dependency.name, record);
        }
      }
      continue;
    }
    addConstraint(constraints, dependency.name, dependency.range, item.from, dependency.kind);
  }

  const metadataCache = new Map();
  const selected = new Map();
  const pending = new Set(constraints.keys());

  async function packument(name) {
    if (!metadataCache.has(name)) {
      const url = new URL(encodeURIComponent(name), REGISTRY);
      metadataCache.set(name, (async () => {
        const response = await fetchImpl(url, { headers: { accept: "application/vnd.npm.install-v1+json" } });
        if (!response.ok) throw new Error("npm metadata request failed for " + name + ": HTTP " + response.status);
        return response.json();
      })());
    }
    return metadataCache.get(name);
  }

  while (pending.size > 0) {
    const name = [...pending].sort(compareText)[0];
    pending.delete(name);
    const required = constraints.get(name) ?? [];
    const existing = selected.get(name);
    if (existing) {
      existing.resolved_from = required;
      if (!required.every((item) => satisfiesRange(existing.version, item.range) === true)) {
        // A package may be selected before every parent has been visited.
        // Re-select it once newly discovered constraints arrive instead of
        // reporting a conflict against a version chosen from an incomplete set.
        try {
          const metadata = await packument(name);
          const candidates = sortVersions(Object.keys(metadata.versions ?? {})).reverse().filter((candidate) => {
            const manifest = metadata.versions[candidate];
            return required.every((item) => satisfiesRange(candidate, item.range) === true) &&
              manifestSupportsPlatform(manifest, platform) &&
              typeof manifest?.dist?.tarball === "string" &&
              typeof manifest?.dist?.integrity === "string";
          });
          const replacementVersion = candidates[0];
          if (replacementVersion) {
            const manifest = metadata.versions[replacementVersion];
            const affected = removeConstraintsFromParent(constraints, name, existing.version);
            for (const child of affected) {
              if (constraints.has(child)) pending.add(child);
            }
            pruneOrphanedPackages(affected, constraints, selected, unresolved, skipped, pending, internal);
            for (const [child, issue] of unresolved) {
              if (issue.status === "selected_internal_version_conflict" &&
                issue.from?.package === name && issue.from?.version === existing.version) {
                unresolved.delete(child);
              }
            }

            const replacement = {
              ...existing,
              version: replacementVersion,
              dist: { tarball: manifest.dist.tarball, integrity: manifest.dist.integrity },
              dependencies: manifest.dependencies ?? {},
              optional_dependencies: manifest.optionalDependencies ?? {},
              peer_dependencies: manifest.peerDependencies ?? {},
              peer_dependencies_meta: manifest.peerDependenciesMeta ?? {},
              platform: { os: manifest.os ?? null, cpu: manifest.cpu ?? null, libc: manifest.libc ?? null },
              resolved_from: required
            };
            selected.set(name, replacement);
            unresolved.delete(name);

            // A replacement can have a different dependency set. Expand the
            // replacement's edges as well; otherwise the selected package
            // graph would describe the old version while artifacts contain
            // the new one.
            for (const [child, dependency] of childDependencies(replacement)) {
              const { range, kind } = dependency;
              if (!validPackageName(child) || typeof range !== "string") continue;
              if (internal.has(child)) {
                if (satisfiesRange(internal.get(child), range) !== true) {
                  const conflict = {
                    package: child,
                    status: "selected_internal_version_conflict",
                    selected_version: internal.get(child),
                    from: { package: name, version: replacementVersion },
                    constraints: [{ range, from: { package: name, version: replacementVersion } }]
                  };
                  if (kind === "optional") {
                    skipped.set(child, { ...conflict, status: "optional_internal_version_conflict" });
                  } else {
                    unresolved.set(child, conflict);
                    skipped.delete(child);
                  }
                }
                continue;
              }
              const before = constraints.get(child)?.length ?? 0;
              addConstraint(constraints, child, range, { package: name, version: replacementVersion }, kind);
              const after = constraints.get(child)?.length ?? 0;
              if (after > before) {
                pending.add(child);
                unresolved.delete(child);
              }
            }
          } else {
            skipped.delete(name);
            unresolved.set(name, { package: name, status: "conflicting_ranges", constraints: required });
          }
        } catch (error) {
          unresolved.set(name, {
            package: name, status: "metadata_unavailable",
            message: error instanceof Error ? error.message : String(error),
            constraints: required
          });
        }
      } else {
        unresolved.delete(name);
        skipped.delete(name);
      }
      continue;
    }

    try {
      const metadata = await packument(name);
      const versions = Object.keys(metadata.versions ?? {});
      const rangeCandidates = sortVersions(versions).reverse().filter((version) => {
        const candidate = metadata.versions[version];
        return required.every((item) => satisfiesRange(version, item.range) === true) &&
          typeof candidate?.dist?.tarball === "string" &&
          typeof candidate?.dist?.integrity === "string";
      });
      const candidates = rangeCandidates.filter((version) =>
        manifestSupportsPlatform(metadata.versions[version], platform)
      );
      const version = candidates[0];
      const manifest = version ? metadata.versions[version] : null;

      if (!version || !manifest?.dist?.tarball || !manifest?.dist?.integrity) {
        if (rangeCandidates.length > 0 && required.every((item) => item.kind === "optional")) {
          skipped.set(name, {
            package: name,
            status: "optional_platform_incompatible",
            platform,
            available_versions: rangeCandidates,
            constraints: required
          });
        } else if (rangeCandidates.length > 0) {
          skipped.delete(name);
          unresolved.set(name, {
            package: name,
            status: "platform_incompatible",
            platform,
            available_versions: rangeCandidates,
            constraints: required
          });
        } else {
          skipped.delete(name);
          unresolved.set(name, {
            package: name,
            status: "no_matching_verified_version",
            constraints: required
          });
        }
        continue;
      }

      const record = {
        package: name,
        version,
        dist: {
          tarball: manifest.dist.tarball,
          integrity: manifest.dist.integrity
        },
        dependencies: manifest.dependencies ?? {},
        optional_dependencies: manifest.optionalDependencies ?? {},
        peer_dependencies: manifest.peerDependencies ?? {},
        peer_dependencies_meta: manifest.peerDependenciesMeta ?? {},
        platform: {
          os: manifest.os ?? null,
          cpu: manifest.cpu ?? null,
          libc: manifest.libc ?? null
        },
        resolved_from: required
      };
      selected.set(name, record);
      unresolved.delete(name);
      skipped.delete(name);

      for (const [child, dependency] of childDependencies(record)) {
        const { range, kind } = dependency;
        if (!validPackageName(child) || typeof range !== "string") continue;
        if (internal.has(child)) {
          if (satisfiesRange(internal.get(child), range) !== true) {
            const conflict = {
              package: child,
              status: "selected_internal_version_conflict",
              selected_version: internal.get(child),
              from: { package: name, version },
              constraints: [{ range, from: { package: name, version } }]
            };
            if (kind === "optional") {
              skipped.set(child, { ...conflict, status: "optional_internal_version_conflict" });
            } else {
              unresolved.set(child, conflict);
              skipped.delete(child);
            }
          }
          continue;
        }
        const before = constraints.get(child)?.length ?? 0;
        addConstraint(constraints, child, range, { package: name, version }, kind);
        const after = constraints.get(child)?.length ?? 0;
        if (after > before && selected.has(child)) {
          selected.get(child).resolved_from = constraints.get(child);
        }
        if (after > before && !selected.has(child)) {
          pending.add(child);
        } else if (after > before && selected.has(child) &&
          !constraints.get(child).every((item) => satisfiesRange(selected.get(child).version, item.range) === true)) {
          // A newly discovered parent constraint can invalidate an earlier
          // selection. Re-queue the package so it is resolved against the
          // complete constraint set instead of prematurely marking it failed.
          pending.add(child);
          unresolved.delete(child);
        }
      }
    } catch (error) {
      unresolved.set(name, {
        package: name,
        status: "metadata_unavailable",
        message: error instanceof Error ? error.message : String(error),
        constraints: required
      });
    }
  }

  return {
    platform,
    packages: [...selected.values()].sort((a, b) => compareText(a.package, b.package)),
    unresolved: [...unresolved.values()].sort((a, b) => compareText(a.package, b.package)),
    skipped: [...skipped.values()].sort((a, b) => compareText(a.package, b.package))
  };
}

export async function acquireExternalArtifacts(solution, options = {}) {
  const outputRoot = resolve(options.outputDir);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const resolved = await resolveExternalPackages(solution, {
    fetchImpl,
    platform: options.platform,
    arch: options.arch,
    libc: options.libc
  });
  const acquired = [];
  const failures = [...resolved.unresolved];
  for (const selected of resolved.packages) {
    const segments = packageSegments(selected.package);
    let url;
    let response;
    try {
      url = new URL(selected.dist.tarball);
      if (url.protocol !== "https:" || url.hostname !== "registry.npmjs.org" || url.username || url.password) {
        throw new Error("Only HTTPS tarballs hosted by registry.npmjs.org are accepted");
      }
      response = await fetchImpl(url, { redirect: "follow" });
    } catch (error) {
      failures.push({ package: selected.package, status: "download_failed", message: error.message });
      continue;
    }
    if (!response.ok) {
      failures.push({ package: selected.package, status: "download_failed", message: "HTTP " + response.status });
      continue;
    }
    const finalUrl = new URL(response.url || url);
    if (finalUrl.protocol !== "https:" || finalUrl.hostname !== "registry.npmjs.org") {
      failures.push({ package: selected.package, status: "redirect_rejected" });
      continue;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    let verified;
    try {
      verified = verifyTarballIntegrity(bytes, selected.dist.integrity);
    } catch (error) {
      failures.push({ package: selected.package, status: "integrity_failed", message: error.message });
      continue;
    }
    const target = join(outputRoot, "_external", ...segments);
    const stagingRoot = join(outputRoot, ".external-acquire");
    await mkdir(stagingRoot, { recursive: true });
    const staging = await mkdtemp(join(stagingRoot, "package-"));
    try {
      const archive = join(staging, "package.tgz");
      const extracted = join(staging, "package");
      await mkdir(extracted);
      await writeFile(archive, bytes, { flag: "wx" });
      const listed = await execFile("tar", ["-tzf", archive], { maxBuffer: 16777216 });
      const verbose = await execFile("tar", ["-tvzf", archive], { maxBuffer: 16777216 });
      validateArchiveEntries(listed.stdout, verbose.stdout);
      for (const line of verbose.stdout.split(/\r?\n/).filter(Boolean)) {
        if (line[0] !== "-" && line[0] !== "d") throw new Error("Unsupported link or special file in npm tarball: " + line);
      }
      await execFile("tar", ["-xzf", archive, "-C", extracted, "--strip-components=1", "--no-same-owner", "--no-same-permissions"], { maxBuffer: 16777216 });
      const manifest = JSON.parse(await readFile(join(extracted, "package.json"), "utf8"));
      if (manifest.name !== selected.package || manifest.version !== selected.version) {
        throw new Error("Tarball manifest identity mismatch for " + selected.package + "@" + selected.version);
      }
      if (!manifestSupportsPlatform(manifest, resolved.platform)) {
        throw new Error("Downloaded optional package manifest does not support the selected host platform: " + selected.package);
      }
      await mkdir(join(target, ".."), { recursive: true });
      await rm(target, { recursive: true, force: true });
      await rename(extracted, target);
      const link = join(outputRoot, "node_modules", ...segments);
      await mkdir(join(link, ".."), { recursive: true });
      await rm(link, { recursive: true, force: true });
      await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
      acquired.push({
        package: selected.package, version: selected.version, path: target,
        integrity: selected.dist.integrity, verified_integrity: verified,
        tarball_url: url.href, manifest_name: manifest.name,
        manifest_version: manifest.version, dependency_kind: "external",
        platform: resolved.platform
      });
    } catch (error) {
      const optionalOnly = selected.resolved_from?.length > 0 &&
        selected.resolved_from.every((constraint) => constraint.kind === "optional");
      if (optionalOnly && /does not support the selected host platform/.test(error.message)) {
        resolved.skipped.push({
          package: selected.package,
          status: "optional_platform_incompatible",
          platform: resolved.platform,
          available_versions: [selected.version],
          constraints: selected.resolved_from
        });
      } else {
        failures.push({ package: selected.package, status: "extraction_failed", message: error.message });
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  return {
    platform: resolved.platform,
    packages: acquired,
    unresolved: failures.sort((a, b) => compareText(a.package, b.package)),
    skipped: resolved.skipped
  };
}

function packageSegments(name) {
  if (!validPackageName(name)) throw new TypeError("Invalid npm package name: " + name);
  return name.split("/");
}

export { resolveExternalInstallTree, acquireExternalInstallTreeArtifacts } from "./external-install-tree.js";
