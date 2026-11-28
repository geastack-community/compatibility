import { parseRange, satisfiesRange, sortVersions } from "./semver.js";

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

const DEPENDENCY_KINDS = [
  ["dependencies", "runtime"],
  ["optional_dependencies", "optional"],
  ["peer_dependencies", "peer"],
  ["dev_dependencies", "development"]
];

function dependencyEntries(version) {
  const entries = [];
  for (const [field, kind] of DEPENDENCY_KINDS) {
    const dependencies = version[field] ?? {};
    if (typeof dependencies !== "object" || Array.isArray(dependencies)) {
      throw new TypeError(`Expected ${field} to be an object for version ${version.version}`);
    }
    for (const [name, range] of Object.entries(dependencies)) {
      if (typeof range !== "string") {
        throw new TypeError(`Expected a string range for ${name}@${version.version}`);
      }
      entries.push({
        name,
        range,
        kind,
        optional: kind === "optional" || (kind === "peer" && version.peer_dependencies_meta?.[name]?.optional === true)
      });
    }
  }
  return entries.sort((a, b) =>
    compareText(a.name, b.name) ||
    compareText(a.kind, b.kind) ||
    compareText(a.range, b.range)
  );
}

function sourceMatch(value) {
  return value?.source_match ?? null;
}

function sourceTagsForVersion(source, version) {
  const evidence = sourceMatch(version) ?? {};
  const names = new Set();
  for (const match of [evidence.package_tag_match, evidence.manifest_version_match]) {
    if (match?.status === "matched" && match.tag) names.add(match.tag);
    if (match?.status === "ambiguous" && Array.isArray(match.tags)) {
      for (const name of match.tags) names.add(name);
    }
  }
  return [...names].sort().map((name) => {
    const tag = (source.tags ?? []).find((item) => item.name === name);
    return {
      name,
      commit_sha: tag?.commit_sha ?? null,
      package_manifest_version: tag?.package_manifest?.version ?? null
    };
  });
}

export function buildDependencyGraph(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.sources)) {
    throw new TypeError("Input must be a source collector snapshot with a sources array");
  }

  const sourceByPackage = new Map();
  for (const source of snapshot.sources) {
    if (!source?.package || typeof source.package !== "string") {
      throw new TypeError("Every source must have a package name");
    }
    if (sourceByPackage.has(source.package)) {
      throw new Error(`Duplicate configured package: ${source.package}`);
    }
    sourceByPackage.set(source.package, source);
  }

  const packages = [...sourceByPackage.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([name, source]) => {
      const versions = (source.npm?.versions ?? []).map((item) => ({
        version: item.version,
        published_at: item.published_at ?? null,
        dist: item.dist ?? { tarball: null, integrity: null, shasum: null },
        source_match: sourceMatch(item),
        source_tags: sourceTagsForVersion(source, item)
      }));
      return {
        name,
        source_id: source.id ?? null,
        repository: source.repository ?? null,
        package_directory: source.package_directory ?? null,
        role: source.role ?? null,
        dist_tags: source.npm?.dist_tags ?? {},
        versions: sortVersions(versions.map((item) => item.version))
          .map((version) => versions.find((item) => item.version === version))
      };
    });

  const edges = [];
  for (const [packageName, source] of sourceByPackage) {
    const versions = source.npm?.versions ?? [];
    for (const version of versions) {
      const from = { package: packageName, version: version.version };
      for (const dependency of dependencyEntries(version)) {
        const targetSource = sourceByPackage.get(dependency.name);
        if (!targetSource) {
          edges.push({
            from,
            dependency,
            resolution: { type: "external", status: "not_analyzed" }
          });
          continue;
        }

        const candidates = (targetSource.npm?.versions ?? [])
          .map((candidate) => candidate.version)
          .filter((candidateVersion) => satisfiesRange(candidateVersion, dependency.range) === true);
        const rangeSupported = parseRange(dependency.range) !== null;

        edges.push({
          from,
          dependency,
          resolution: {
            type: "internal",
            status: !rangeSupported
              ? "unsupported_range"
              : candidates.length > 0
                ? "satisfied"
                : "no_matching_version",
            candidates: sortVersions(candidates)
          }
        });
      }
    }
  }

  edges.sort((a, b) =>
    compareText(a.from.package, b.from.package) ||
    compareText(a.from.version, b.from.version) ||
    compareText(a.dependency.name, b.dependency.name) ||
    compareText(a.dependency.kind, b.dependency.kind) ||
    compareText(a.dependency.range, b.dependency.range)
  );

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    source_snapshot: {
      schema_version: snapshot.schema_version ?? null,
      collected_at: snapshot.collected_at ?? null
    },
    packages,
    edges
  };
}
