import { satisfiesRange, sortVersions } from "../semver.js";

const REGISTRY = "https://registry.npmjs.org/";

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validPackageName(name) {
  return typeof name === "string" &&
    /^(?:@[a-z0-9._~-]+\\/)?[a-z0-9._~-]+$/i.test(name) &&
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
  for (const item of solution.external_dependencies ?? []) {
    const dependency = item.dependency;
    if (!dependency || !validPackageName(dependency.name) ||
      typeof dependency.range !== "string" || dependency.range.length === 0) continue;
    addConstraint(constraints, dependency.name, dependency.range, item.from, dependency.kind);
  }

  const metadataCache = new Map();
  const selected = new Map();
  const unresolved = new Map();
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
      const candidates = sortVersions(versions).reverse().filter((version) =>
        required.every((item) => satisfiesRange(version, item.range) === true)
      );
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
