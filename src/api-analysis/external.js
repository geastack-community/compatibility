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

function addConstraint(constraints, name, range, from, kind) {
  const items = constraints.get(name) ?? [];
  if (!items.some((item) => item.range === range &&
    item.from.package === from.package && item.from.version === from.version)) {
    items.push({ range, from: { ...from }, kind });
    items.sort((a, b) => compareText(a.range, b.range) ||
      compareText(a.from.package, b.from.package) ||
      compareText(a.from.version, b.from.version));
    constraints.set(name, items);
  }
}

/**
 * Resolve the runtime/required-peer closure of solver-reported external npm
 * dependencies. Resolution is conservative: one exact version must satisfy
 * every observed range for a package name. npm's nested multi-version install
 * strategy is intentionally not emulated in v1; conflicts remain unresolved.
 */
export async function resolveExternalPackages(solution, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("A Fetch API implementation is required");

  const constraints = new Map();
  const internal = new Map((solution.selected ?? []).map((item) => [item.package, item.version]));
  const unresolved = new Map();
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
        unresolved.set(dependency.name, {
          package: dependency.name,
          status: "selected_internal_version_conflict",
          selected_version: internal.get(dependency.name),
          constraints: [{ range: dependency.range, from: item.from }]
        });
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
        if (!response.ok) throw new Error(`npm metadata request failed for ${name}: HTTP ${response.status}`);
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
      if (!required.every((item) => satisfiesRange(existing.version, item.range) === true)) {
        unresolved.set(name, {
          package: name,
          status: "conflicting_ranges",
          constraints: required
        });
      }
      continue;
    }
    try {
      const metadata = await packument(name);
      const versions = Object.keys(metadata.versions ?? {});
      const candidates = sortVersions(versions).reverse().filter((version) => {
        const candidate = metadata.versions[version];
        return required.every((item) => satisfiesRange(version, item.range) === true) &&
          typeof candidate?.dist?.tarball === "string" &&
          typeof candidate?.dist?.integrity === "string";
      });
      const version = candidates[0];
      const manifest = version ? metadata.versions[version] : null;
      if (!version || !manifest?.dist?.tarball || !manifest?.dist?.integrity) {
        unresolved.set(name, {
          package: name,
          status: "no_matching_verified_version",
          constraints: required
        });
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
        peer_dependencies: manifest.peerDependencies ?? {},
        peer_dependencies_meta: manifest.peerDependenciesMeta ?? {},
        resolved_from: required
      };
      selected.set(name, record);

      const childDependencies = [
        ...Object.entries(record.dependencies).map(([child, range]) => [child, range, "runtime"]),
        ...Object.entries(record.peer_dependencies)
          .filter(([child]) => record.peer_dependencies_meta[child]?.optional !== true)
          .map(([child, range]) => [child, range, "peer"])
      ];
      for (const [child, range, kind] of childDependencies) {
        if (!validPackageName(child) || typeof range !== "string") continue;
        if (internal.has(child)) {
          if (satisfiesRange(internal.get(child), range) !== true) {
            unresolved.set(child, {
              package: child,
              status: "selected_internal_version_conflict",
              selected_version: internal.get(child),
              constraints: [{ range, from: { package: name, version } }]
            });
          }
          continue;
        }
        const before = constraints.get(child)?.length ?? 0;
        addConstraint(constraints, child, range, { package: name, version }, kind);
        const after = constraints.get(child)?.length ?? 0;
        if (after > before && !selected.has(child)) pending.add(child);
        else if (after > before && selected.has(child) &&
          !constraints.get(child).every((item) => satisfiesRange(selected.get(child).version, item.range) === true)) {
          unresolved.set(child, {
            package: child,
            status: "conflicting_ranges",
            constraints: constraints.get(child)
          });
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
    packages: [...selected.values()].sort((a, b) => compareText(a.package, b.package)),
    unresolved: [...unresolved.values()].sort((a, b) => compareText(a.package, b.package))
  };
}

export async function acquireExternalArtifacts(solution, options = {}) {
  const outputRoot = resolve(options.outputDir);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const resolved = await resolveExternalPackages(solution, { fetchImpl });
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
      validateArchiveEntries(listed.stdout);
      const verbose = await execFile("tar", ["-tvzf", archive], { maxBuffer: 16777216 });
      for (const line of verbose.stdout.split(/\r?\n/).filter(Boolean)) {
        if (line[0] !== "-" && line[0] !== "d") throw new Error("Unsupported link or special file in npm tarball: " + line);
      }
      await execFile("tar", ["-xzf", archive, "-C", extracted, "--strip-components=1", "--no-same-owner", "--no-same-permissions"], { maxBuffer: 16777216 });
      const manifest = JSON.parse(await readFile(join(extracted, "package.json"), "utf8"));
      if (manifest.name !== selected.package || manifest.version !== selected.version) {
        throw new Error("Tarball manifest identity mismatch for " + selected.package + "@" + selected.version);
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
        manifest_version: manifest.version, dependency_kind: "external"
      });
    } catch (error) {
      failures.push({ package: selected.package, status: "extraction_failed", message: error.message });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  return {
    packages: acquired,
    unresolved: failures.sort((a, b) => compareText(a.package, b.package))
  };
}

function packageSegments(name) {
  if (!validPackageName(name)) throw new TypeError("Invalid npm package name: " + name);
  return name.split("/");
}
