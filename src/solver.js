import { parseRange, satisfiesRange, sortVersions } from "./semver.js";

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function edgeKey(edge) {
  return [
    edge.from.package,
    edge.from.version,
    edge.dependency.name,
    edge.dependency.kind,
    edge.dependency.range
  ].join("\u0000");
}

function cloneState(state) {
  return {
    assignments: new Map(state.assignments),
    constraints: new Map([...state.constraints].map(([name, items]) => [name, [...items]])),
    processed: new Set(state.processed),
    external: [...state.external],
    excluded: [...state.excluded]
  };
}

function candidateVersions(pkg, constraints) {
  return sortVersions(pkg.versions.map((item) => item.version))
    .reverse()
    .filter((version) => constraints.every((constraint) =>
      satisfiesRange(version, constraint.range) === true
    ));
}

function constraintRecord(from, dependency) {
  return {
    from: { package: from.package, version: from.version },
    kind: dependency.kind,
    range: dependency.range
  };
}

function addConstraint(state, packageName, constraint) {
  const items = state.constraints.get(packageName) ?? [];
  if (!items.some((item) =>
    item.from.package === constraint.from.package &&
    item.from.version === constraint.from.version &&
    item.kind === constraint.kind &&
    item.range === constraint.range
  )) {
    items.push(constraint);
    items.sort((a, b) =>
      compareText(a.from.package, b.from.package) ||
      compareText(a.from.version, b.from.version) ||
      compareText(a.kind, b.kind) ||
      compareText(a.range, b.range)
    );
    state.constraints.set(packageName, items);
  }
}

function diagnostic(code, packageName, constraints, extra = {}) {
  return {
    code,
    package: packageName,
    constraints: constraints.map((item) => ({ ...item, from: { ...item.from } })),
    ...extra
  };
}

function propagate(state, packageByName, edgesBySource, kinds) {
  let changed = true;
  while (changed) {
    changed = false;

    for (const [packageName, version] of state.assignments) {
      const constraints = state.constraints.get(packageName) ?? [];
      if (!constraints.every((item) => satisfiesRange(version, item.range) === true)) {
        return {
          conflict: diagnostic("constraint_conflict", packageName, constraints, {
            selected_version: version
          })
        };
      }

      const sourceKey = packageName + "\u0000" + version;
      for (const edge of edgesBySource.get(sourceKey) ?? []) {
        const key = edgeKey(edge);
        if (state.processed.has(key)) continue;

        // Optional peer dependencies constrain the solution only when the peer
        // package is independently selected or required by another dependency.
        // Leave the edge unprocessed so a later search assignment can activate it.
        if (kinds.has("peer") &&
          edge.dependency.kind === "peer" &&
          edge.dependency.optional === true &&
          !state.assignments.has(edge.dependency.name) &&
          !state.constraints.has(edge.dependency.name)) {
          continue;
        }

        state.processed.add(key);
        changed = true;

        if (!kinds.has(edge.dependency.kind)) {
          state.excluded.push({
            from: { ...edge.from },
            dependency: { ...edge.dependency },
            reason: "dependency_kind_not_enabled",
            resolution_type: edge.resolution.type
          });
          continue;
        }

        if (edge.resolution.type === "external") {
          state.external.push({
            from: { ...edge.from },
            dependency: { ...edge.dependency },
            status: "not_analyzed",
            next_stage: "external_npm_resolution",
            analysis_scope: "source_dependency_graph"
          });
          continue;
        }

        if (edge.resolution.status === "unsupported_range" || parseRange(edge.dependency.range) === null) {
          return {
            conflict: diagnostic("unsupported_range", edge.dependency.name, [
              constraintRecord(edge.from, edge.dependency)
            ], { range: edge.dependency.range })
          };
        }

        if (!packageByName.has(edge.dependency.name)) {
          return {
            conflict: diagnostic("missing_internal_package", edge.dependency.name, [
              constraintRecord(edge.from, edge.dependency)
            ])
          };
        }

        addConstraint(state, edge.dependency.name, constraintRecord(edge.from, edge.dependency));
      }
    }

    for (const [packageName, version] of state.assignments) {
      const constraints = state.constraints.get(packageName) ?? [];
      if (!constraints.every((item) => satisfiesRange(version, item.range) === true)) {
        return {
          conflict: diagnostic("constraint_conflict", packageName, constraints, {
            selected_version: version
          })
        };
      }
    }
  }

  let next = null;
  let nextCandidates = null;
  for (const [packageName, constraints] of state.constraints) {
    if (state.assignments.has(packageName)) continue;
    const pkg = packageByName.get(packageName);
    const candidates = candidateVersions(pkg, constraints);
    if (candidates.length === 0) {
      const parsed = constraints.every((item) => parseRange(item.range) !== null);
      return {
        conflict: diagnostic(
          parsed ? "no_matching_version" : "unsupported_range",
          packageName,
          constraints,
          { available_versions: sortVersions(pkg.versions.map((item) => item.version)).reverse() }
        )
      };
    }
    if (nextCandidates === null || candidates.length < nextCandidates.length ||
      (candidates.length === nextCandidates.length && compareText(packageName, next) < 0)) {
      next = packageName;
      nextCandidates = candidates;
    }
  }

  return { next, candidates: nextCandidates ?? [] };
}

/**
 * Find a dependency-consistent package set.
 *
 * This checks npm version-range constraints only. It does not validate source/API,
 * artifact provenance, builds, linking, or runtime behavior.
 */
export function solveDependencyGraph(graph, options = {}) {
  if (!graph || !Array.isArray(graph.packages) || !Array.isArray(graph.edges)) {
    throw new TypeError("Input must be a dependency graph with packages and edges arrays");
  }

  const roots = options.roots;
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new TypeError("At least one root constraint is required");
  }

  const includeOptional = options.includeOptional === true;
  const includeDevelopment = options.includeDevelopment === true;
  const includePeer = options.includePeer !== false;
  const maxSearchNodes = options.maxSearchNodes ?? 100000;
  if (!Number.isInteger(maxSearchNodes) || maxSearchNodes < 1) {
    throw new TypeError("maxSearchNodes must be a positive integer");
  }

  const packageByName = new Map();
  for (const pkg of graph.packages) {
    if (packageByName.has(pkg.name)) {
      throw new Error(`Duplicate package in dependency graph: ${pkg.name}`);
    }
    packageByName.set(pkg.name, pkg);
  }

  const edgesBySource = new Map();
  for (const edge of graph.edges) {
    const key = edge.from.package + "\u0000" + edge.from.version;
    const items = edgesBySource.get(key) ?? [];
    items.push(edge);
    edgesBySource.set(key, items);
  }

  const kinds = new Set(["runtime"]);
  if (includePeer) kinds.add("peer");
  if (includeOptional) kinds.add("optional");
  if (includeDevelopment) kinds.add("development");

  const initial = {
    assignments: new Map(),
    constraints: new Map(),
    processed: new Set(),
    external: [],
    excluded: []
  };

  for (const root of roots) {
    if (!root || typeof root.package !== "string" || typeof root.range !== "string") {
      throw new TypeError("Each root must contain package and range strings");
    }
    if (!packageByName.has(root.package)) {
      throw new Error(`Unknown root package: ${root.package}`);
    }
    if (parseRange(root.range) === null) {
      throw new Error(`Unsupported root range for ${root.package}: ${root.range}`);
    }
    addConstraint(initial, root.package, {
      from: { package: "$root", version: "1" },
      kind: "root",
      range: root.range
    });
  }

  let searchNodes = 0;
  let backtracks = 0;
  let bestConflict = null;
  let limitReached = false;

  function visit(state) {
    if (searchNodes >= maxSearchNodes) {
      limitReached = true;
      return null;
    }
    searchNodes += 1;

    const result = propagate(state, packageByName, edgesBySource, kinds);
    if (result.conflict) {
      bestConflict ??= result.conflict;
      return null;
    }
    if (result.next === null) return state;

    for (const version of result.candidates) {
      const branch = cloneState(state);
      branch.assignments.set(result.next, version);
      const solution = visit(branch);
      if (solution) return solution;
      backtracks += 1;
      if (limitReached) return null;
    }
    return null;
  }

  const solution = visit(initial);
  if (!solution) {
    return {
      schema_version: 1,
      status: limitReached ? "search_limit_reached" : "unsatisfiable",
      roots: roots.map((root) => ({ ...root })),
      policy: {
        dependency_kinds: [...kinds].sort(compareText),
        optional_included: includeOptional,
        development_included: includeDevelopment,
        peer_included: includePeer
      },
      diagnostics: bestConflict ? [bestConflict] : [],
      search: { nodes: searchNodes, backtracks, max_nodes: maxSearchNodes }
    };
  }

  const selected = [...solution.assignments.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([name, version]) => {
      const pkg = packageByName.get(name);
      const record = pkg.versions.find((item) => item.version === version);
      return {
        package: name,
        version,
        source_match: record?.source_match ?? null,
        source_tags: record?.source_tags ?? [],
        dist: record?.dist ?? null,
        constraints: (solution.constraints.get(name) ?? []).map((item) => ({
          from: { ...item.from },
          kind: item.kind,
          range: item.range
        }))
      };
    });

  const uniqueExternal = new Map();
  for (const item of solution.external) {
    uniqueExternal.set(edgeKey({
      from: item.from,
      dependency: item.dependency
    }), item);
  }

  return {
    schema_version: 1,
    status: "constraints_satisfied",
    roots: roots.map((root) => ({ ...root })),
    policy: {
      dependency_kinds: [...kinds].sort(compareText),
      optional_included: includeOptional,
      development_included: includeDevelopment,
      peer_included: includePeer
    },
    selected,
    external_dependencies: [...uniqueExternal.values()],
    excluded_dependencies: solution.excluded,
    search: { nodes: searchNodes, backtracks, max_nodes: maxSearchNodes }
  };
}
