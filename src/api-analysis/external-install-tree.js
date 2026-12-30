import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { satisfiesRange, sortVersions } from "../semver.js";
import { validateArchiveEntries, verifyTarballIntegrity } from "./artifact-security.js";

const execFile = promisify(execFileCallback);
const REGISTRY_HOST = "registry.npmjs.org";

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validPackageName(name) {
  return typeof name === "string" &&
    /^(?:@[a-z0-9._~-]+\/[a-z0-9._~-]+|[a-z0-9._~-]+)$/i.test(name) &&
    !name.split("/").some((part) => part === "." || part === "..");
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

function normalizePlatform(options) {
  const os = options.platform ?? process.platform;
  const cpu = options.arch ?? process.arch;
  let libc = options.libc;
  if (libc === undefined && os === "linux") {
    try {
      if (process.report?.getReport?.().header?.glibcVersionRuntime) libc = "glibc";
    } catch {
      // An unknown libc must remain unknown.
    }
  }
  return { os, cpu, libc: libc ?? null };
}

function packageInstallPath(name) {
  if (!validPackageName(name)) throw new TypeError("Invalid npm package name: " + name);
  return posix.join("node_modules", name);
}

function lookupPaths(parentInstallPath, dependencyName) {
  const paths = [];
  let packagePath = posix.normalize(parentInstallPath);
  while (packagePath && packagePath !== ".") {
    paths.push(posix.join(packagePath, "node_modules", dependencyName));
    const marker = packagePath.lastIndexOf("/node_modules/");
    if (marker < 0) break;
    packagePath = packagePath.slice(0, marker);
  }
  paths.push(packageInstallPath(dependencyName));
  return [...new Set(paths.map((path) => posix.normalize(path)))];
}

function makeInstanceId(installPath, name, version) {
  return "sha256:" + createHash("sha256")
    .update(JSON.stringify([installPath, name, version]))
    .digest("hex");
}

/**
 * Resolve external npm dependencies as a deterministic nested install tree.
 * This is an experimental resolver: it models runtime, optional, and required
 * peer dependencies, but does not reproduce npm Arborist's hoisting strategy.
 */
export async function resolveExternalInstallTree(solution, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("A Fetch API implementation is required");
  const platform = normalizePlatform(options);
  const metadataCache = new Map();
  const instances = new Map();
  const edges = [];
  const unresolved = [];
  const skipped = [];
  const pending = [];
  const peerPending = [];

  const internal = new Map((solution.selected ?? []).map((item) => [
    item.package,
    { package: item.package, version: item.version, install_path: packageInstallPath(item.package) }
  ]));
  const internalByPath = new Map([...internal.values()].map((item) => [item.install_path, item]));

  async function packument(name) {
    if (!metadataCache.has(name)) {
      const url = new URL(encodeURIComponent(name), "https://registry.npmjs.org/");
      metadataCache.set(name, (async () => {
        const response = await fetchImpl(url, {
          headers: { accept: "application/vnd.npm.install-v1+json" }
        });
        if (!response.ok) throw new Error("npm metadata request failed for " + name + ": HTTP " + response.status);
        return response.json();
      })());
    }
    return metadataCache.get(name);
  }

  function enqueue(parent, dependency, source) {
    if (!dependency || !validPackageName(dependency.name) ||
      typeof dependency.range !== "string" || dependency.range.length === 0) {
      unresolved.push({
        package: dependency?.name ?? "<unknown>",
        status: "unsupported_dependency_specifier",
        from: source
      });
      return;
    }
    const queue = dependency.kind === "peer" ? peerPending : pending;
    queue.push({
      parent_install_path: parent.install_path,
      parent_instance_id: parent.instance_id ?? null,
      parent_package: parent.package,
      parent_version: parent.version,
      dependency: { ...dependency },
      source
    });
  }

  for (const item of solution.external_dependencies ?? []) {
    const dependency = item.dependency;
    const parent = internal.get(item.from?.package) ?? {
      package: item.from?.package ?? "<root>",
      version: item.from?.version ?? null,
      install_path: "."
    };
    enqueue(parent, dependency, item.from ?? null);
  }

  async function processQueue(queue) {
    while (queue.length > 0) {
      queue.sort((a, b) =>
        compareText(a.parent_install_path, b.parent_install_path) ||
        compareText(a.dependency.name, b.dependency.name) ||
        compareText(a.dependency.range, b.dependency.range) ||
        compareText(a.dependency.kind, b.dependency.kind)
      );
      const request = queue.shift();
      const { name, range, kind } = request.dependency;
      const lookupCandidates = lookupPaths(request.parent_install_path, name);
      // A peer is supplied by the package's parent scope. Do not accept a copy
      // installed inside the requesting package's own node_modules directory.
      const candidates = kind === "peer" ? lookupCandidates.slice(1) : lookupCandidates;

      // Peer requests that resolve through the same Node lookup path share one
      // provider. Resolve them as a set so a broad range cannot lock the scope
      // to a version that violates a sibling's narrower range.
      const requests = [request];
      if (queue === peerPending) {
        for (let index = queue.length - 1; index >= 0; index -= 1) {
          const candidateRequest = queue[index];
          if (candidateRequest.dependency.name !== name) continue;
          const candidatePaths = lookupPaths(
            candidateRequest.parent_install_path,
            candidateRequest.dependency.name
          ).slice(1);
          if (JSON.stringify(candidatePaths) !== JSON.stringify(candidates)) continue;
          requests.push(candidateRequest);
          queue.splice(index, 1);
        }
      }

      const existingPath = candidates.find((installPath) =>
        instances.has(installPath) || internalByPath.has(installPath)
      );
      const available = existingPath ? instances.get(existingPath) : null;
      const internalProvider = existingPath ? internalByPath.get(existingPath) : null;
      const existingVersion = available?.version ?? internalProvider?.version;

      if (kind !== "peer" && typeof existingVersion === "string" &&
        satisfiesRange(existingVersion, range) === true) {
        if (available && !available.dependency_kinds.includes(kind)) {
          available.dependency_kinds.push(kind);
          available.dependency_kinds.sort(compareText);
        }
        edges.push({
          parent_instance_id: request.parent_instance_id,
          parent_package: request.parent_package,
          parent_version: request.parent_version,
          dependency: { name, range, kind },
          target_instance_id: available?.instance_id ?? null,
          target_package: available?.package ?? internalProvider.package,
          target_version: available?.version ?? internalProvider.version,
          target_install_path: available?.install_path ?? internalProvider.install_path,
          resolution: internalProvider ? "internal_anchor" : "ancestor_reuse"
        });
        continue;
      }

      if (kind === "peer" && typeof existingVersion === "string") {
        for (const peerRequest of requests) {
          const peerRange = peerRequest.dependency.range;
          if (satisfiesRange(existingVersion, peerRange) === true) {
            if (available && !available.dependency_kinds.includes("peer")) {
              available.dependency_kinds.push("peer");
              available.dependency_kinds.sort(compareText);
            }
            edges.push({
              parent_instance_id: peerRequest.parent_instance_id,
              parent_package: peerRequest.parent_package,
              parent_version: peerRequest.parent_version,
              dependency: { ...peerRequest.dependency },
              target_instance_id: available?.instance_id ?? null,
              target_package: available?.package ?? internalProvider.package,
              target_version: available?.version ?? internalProvider.version,
              target_install_path: available?.install_path ?? internalProvider.install_path,
              resolution: internalProvider ? "internal_anchor" : "ancestor_reuse"
            });
          } else {
            unresolved.push({
              package: name,
              status: "incompatible_peer_provider",
              range: peerRange,
              selected_version: existingVersion,
              from: peerRequest.source,
              searched_paths: candidates
            });
          }
        }
        continue;
      }

      if (kind === "peer" && requests.every((peerRequest) =>
        peerRequest.dependency.optional === true
      )) {
        for (const peerRequest of requests) {
          skipped.push({
            package: name,
            status: "optional_peer_not_provided",
            range: peerRequest.dependency.range,
            from: peerRequest.source
          });
        }
        continue;
      }

      const installPath = candidates[0];
      const occupied = instances.get(installPath);
      const occupiedInternal = internalByPath.get(installPath);
      if (occupied || occupiedInternal) {
        for (const peerRequest of requests) {
          unresolved.push({
            package: name,
            status: "install_path_version_conflict",
            range: peerRequest.dependency.range,
            selected_version: occupied?.version ?? occupiedInternal.version,
            install_path: installPath,
            from: peerRequest.source
          });
        }
        continue;
      }

      try {
        const metadata = await packument(name);
        const rangeCandidates = sortVersions(Object.keys(metadata.versions ?? {}))
          .reverse()
          .filter((version) => {
            const manifest = metadata.versions[version];
            return requests.every((peerRequest) =>
              satisfiesRange(version, peerRequest.dependency.range) === true
            ) &&
              typeof manifest?.dist?.tarball === "string" &&
              typeof manifest?.dist?.integrity === "string";
          });
        const compatible = rangeCandidates.filter((version) =>
          manifestSupportsPlatform(metadata.versions[version], platform)
        );
        const version = compatible[0];

        if (!version) {
          for (const failedRequest of requests) {
            if (rangeCandidates.length > 0 && failedRequest.dependency.kind === "optional") {
              skipped.push({
                package: name,
                status: "optional_platform_incompatible",
                platform,
                available_versions: rangeCandidates,
                range: failedRequest.dependency.range,
                from: failedRequest.source
              });
            } else {
              unresolved.push({
                package: name,
                status: rangeCandidates.length > 0 ? "platform_incompatible" : "no_matching_verified_version",
                platform,
                range: failedRequest.dependency.range,
                available_versions: rangeCandidates,
                from: failedRequest.source
              });
            }
          }
          continue;
        }

        const manifest = metadata.versions[version];
        const repeatedAncestor = [...instances.values()].find((candidate) =>
          candidate.package === name &&
          candidate.version === version &&
          request.parent_install_path.startsWith(candidate.install_path + "/")
        );
        if (repeatedAncestor) {
          for (const failedRequest of requests) {
            unresolved.push({
              package: name,
              status: "repeating_dependency_cycle",
              version,
              ancestor_install_path: repeatedAncestor.install_path,
              from: failedRequest.source
            });
          }
          continue;
        }
        const instance = {
          instance_id: makeInstanceId(installPath, name, version),
          package: name,
          version,
          install_path: installPath,
          dist: { tarball: manifest.dist.tarball, integrity: manifest.dist.integrity },
          dependencies: manifest.dependencies ?? {},
          optional_dependencies: manifest.optionalDependencies ?? {},
          peer_dependencies: manifest.peerDependencies ?? {},
          peer_dependencies_meta: manifest.peerDependenciesMeta ?? {},
          dependency_kinds: [kind],
          platform: { os: manifest.os ?? null, cpu: manifest.cpu ?? null, libc: manifest.libc ?? null }
        };
        instances.set(installPath, instance);
        for (const peerRequest of requests) {
          edges.push({
            parent_instance_id: peerRequest.parent_instance_id,
            parent_package: peerRequest.parent_package,
            parent_version: peerRequest.parent_version,
            dependency: { ...peerRequest.dependency },
            target_instance_id: instance.instance_id,
            target_package: instance.package,
            target_version: instance.version,
            target_install_path: installPath,
            resolution: "installed"
          });
        }

        const childParent = {
          package: instance.package,
          version: instance.version,
          install_path: instance.install_path,
          instance_id: instance.instance_id
        };
        for (const [childName, childRange] of Object.entries(instance.dependencies)) {
          enqueue(childParent, { name: childName, range: childRange, kind: "runtime" }, {
            package: instance.package, version: instance.version
          });
        }
        for (const [childName, childRange] of Object.entries(instance.optional_dependencies)) {
          enqueue(childParent, { name: childName, range: childRange, kind: "optional" }, {
            package: instance.package, version: instance.version
          });
        }
        for (const [childName, childRange] of Object.entries(instance.peer_dependencies)) {
          enqueue(childParent, {
            name: childName,
            range: childRange,
            kind: "peer",
            optional: instance.peer_dependencies_meta?.[childName]?.optional === true
          }, {
            package: instance.package, version: instance.version
          });
        }
      } catch (error) {
        for (const peerRequest of requests) {
          unresolved.push({
            package: name,
            status: "metadata_unavailable",
            message: error instanceof Error ? error.message : String(error),
            range: peerRequest.dependency.range,
            from: peerRequest.source
          });
        }
      }
    }
  }

  // Installing a peer provider can enqueue its own runtime and optional
  // dependencies. Drain both queues until those transitive requests are done.
  while (pending.length > 0 || peerPending.length > 0) {
    await processQueue(pending);
    await processQueue(peerPending);
  }

  // A package is only optional when every request from the same parent
  // instance is optional. If a runtime request also failed, keep the required
  // failure as the authoritative diagnostic instead of reporting a skip.
  const requiredSources = new Set(unresolved
    .filter((item) => item.from)
    .map((item) => JSON.stringify([
      item.package, item.range ?? null, item.from.package, item.from.version
    ])));
  const effectiveSkipped = skipped.filter((item) =>
    !item.from || !requiredSources.has(JSON.stringify([
      item.package, item.range ?? null, item.from.package, item.from.version
    ]))
  );

  return {
    schema_version: 1,
    status: unresolved.length === 0 ? "constraints_satisfied" : "partial",
    platform,
    instances: [...instances.values()].sort((a, b) =>
      compareText(a.install_path, b.install_path) ||
      compareText(a.package, b.package) ||
      compareText(a.version, b.version)
    ),
    edges: edges.sort((a, b) =>
      compareText(a.target_install_path, b.target_install_path) ||
      compareText(a.parent_package ?? "", b.parent_package ?? "") ||
      compareText(a.dependency.name, b.dependency.name)
    ),
    unresolved: unresolved.sort((a, b) =>
      compareText(a.package, b.package) || compareText(a.status, b.status)
    ),
    skipped: effectiveSkipped.sort((a, b) => compareText(a.package, b.package))
  };
}


/**
 * Acquire every resolved install-tree instance into a path-preserving artifact
 * root. No lifecycle scripts are executed.
 */
export async function acquireExternalInstallTreeArtifacts(solution, options = {}) {
  const outputRoot = resolve(options.outputDir ?? "data/artifacts/latest");
  const treeRoot = join(outputRoot, "_external-tree");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const resolved = await resolveExternalInstallTree(solution, options);
  const acquired = [];
  const failures = [...resolved.unresolved];

  for (const selected of resolved.instances) {
    let url;
    try {
      url = new URL(selected.dist.tarball);
      if (url.protocol !== "https:" || url.hostname !== REGISTRY_HOST || url.username || url.password) {
        throw new Error("Only HTTPS tarballs hosted by registry.npmjs.org are accepted");
      }
      const response = await fetchImpl(url, { redirect: "follow" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const finalUrl = new URL(response.url || url);
      if (finalUrl.protocol !== "https:" || finalUrl.hostname !== REGISTRY_HOST) {
        throw new Error("Tarball redirect left registry.npmjs.org");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const verified = verifyTarballIntegrity(bytes, selected.dist.integrity);
      const stagingRoot = join(outputRoot, ".external-tree-acquire");
      await mkdir(stagingRoot, { recursive: true });
      const staging = await mkdtemp(join(stagingRoot, "instance-"));
      try {
        const archive = join(staging, "package.tgz");
        const extracted = join(staging, "package");
        await mkdir(extracted);
        await writeFile(archive, bytes, { flag: "wx" });
        const listed = await execFile("tar", ["-tzf", archive], { maxBuffer: 16 *  1024 * 1024 });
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
        if (manifest.name !== selected.package || manifest.version !== selected.version) {
          throw new Error("Tarball manifest identity mismatch for " + selected.package + "@" + selected.version);
        }
        if (!manifestSupportsPlatform(manifest, resolved.platform)) {
          throw new Error("Tarball manifest does not support the selected host platform");
        }
        const target = join(treeRoot, ...selected.install_path.split("/"));
        await mkdir(dirname(target), { recursive: true });
        await rm(target, { recursive: true, force: true });
        await rename(extracted, target);
        acquired.push({
          package: selected.package,
          version: selected.version,
          instance_id: selected.instance_id,
          install_path: selected.install_path,
          path: target,
          integrity: selected.dist.integrity,
          verified_integrity: verified,
          tarball_url: url.href,
          manifest_name: manifest.name,
          manifest_version: manifest.version,
          dependency_kind: "external",
          platform: resolved.platform
        });
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (selected.dependency_kinds?.length > 0 &&
        selected.dependency_kinds.every((kind) => kind === "optional") &&
        message === "Tarball manifest does not support the selected host platform") {
        resolved.skipped.push({
          package: selected.package,
          version: selected.version,
          instance_id: selected.instance_id,
          install_path: selected.install_path,
          status: "optional_platform_incompatible",
          platform: resolved.platform,
          dependency_kinds: selected.dependency_kinds,
          message
        });
      } else {
        failures.push({
          package: selected.package,
          version: selected.version,
          instance_id: selected.instance_id,
          install_path: selected.install_path,
          status: "acquisition_failed",
          message
        });
      }
    }
  }

  // Keep only instances reachable from successfully acquired root requests.
  // An optional parent can be rejected by its verified archive even when its
  // registry manifest admitted the host; its otherwise orphaned subtree must
  // not affect the published artifact inventory or failure status.
  const acquiredIds = new Set(acquired.map((item) => item.instance_id));
  const rootInstanceIds = new Set(resolved.edges
    .filter((edge) => edge.parent_instance_id === null && edge.target_instance_id)
    .map((edge) => edge.target_instance_id));
  const reachableIds = new Set();
  const queue = resolved.edges
    .filter((edge) => edge.parent_instance_id === null && edge.target_instance_id &&
      acquiredIds.has(edge.target_instance_id))
    .map((edge) => edge.target_instance_id);
  while (queue.length > 0) {
    const instanceId = queue.shift();
    if (reachableIds.has(instanceId)) continue;
    reachableIds.add(instanceId);
    for (const edge of resolved.edges) {
      if (edge.parent_instance_id === instanceId && edge.target_instance_id &&
        acquiredIds.has(edge.target_instance_id)) {
        queue.push(edge.target_instance_id);
      }
    }
  }
  const allParentKeys = new Set(resolved.instances.map((item) =>
    JSON.stringify([item.package, item.version])
  ));
  const reachableParentKeys = new Set(resolved.instances
    .filter((item) => reachableIds.has(item.instance_id))
    .map((item) => JSON.stringify([item.package, item.version])));
  const retainedFailures = failures.filter((item) => {
    if (item.instance_id) {
      return rootInstanceIds.has(item.instance_id) || reachableIds.has(item.instance_id);
    }
    if (item.from) {
      const key = JSON.stringify([item.from.package, item.from.version]);
      if (allParentKeys.has(key)) return reachableParentKeys.has(key);
    }
    return true;
  });
  const retainedSkipped = resolved.skipped.filter((item) => {
    if (!item.from) return true;
    const key = JSON.stringify([item.from.package, item.from.version]);
    return !allParentKeys.has(key) || reachableParentKeys.has(key);
  });
  const retainedInstances = resolved.instances.filter((item) => reachableIds.has(item.instance_id));
  const retainedEdges = resolved.edges.filter((edge) =>
    (!edge.parent_instance_id || reachableIds.has(edge.parent_instance_id)) &&
    (!edge.target_instance_id || reachableIds.has(edge.target_instance_id))
  );
  const retainedAcquired = acquired.filter((item) => reachableIds.has(item.instance_id));

  return {
    schema_version: 1,
    status: retainedFailures.length === 0 ? "artifacts_acquired" : "partial",
    output_root: outputRoot,
    external_install_tree_root: treeRoot,
    external_platform: resolved.platform,
    instances: retainedInstances,
    edges: retainedEdges,
    external_install_tree_packages: retainedAcquired,
    external_unresolved: retainedFailures,
    external_skipped: retainedSkipped
  };
}
