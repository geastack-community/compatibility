# Dependency constraint solver

## Purpose

The solver selects one published npm version for each package reachable from the requested roots, subject to the selected dependency-kind policy. It uses constraint propagation and backtracking; it does not construct the Cartesian product of all package versions.

A successful result has status `constraints_satisfied`. This means only that the selected versions satisfy the modeled SemVer constraints in the supplied graph. It is not an API, ABI, build, link, or runtime compatibility guarantee.

## Run

```sh
npm run solve -- --input data/graphs/latest.json \
  --roots '@geastack/engine@0.1.34' \
  --output data/solutions/engine-0.1.34.json
```

A root may be a package name (select the newest version that permits a solution) or a package followed by `@` and a SemVer range. For example:

- `@geastack/engine` — any published engine version; newest candidates are tried first.
- `@geastack/engine@0.1.34` — exactly version 0.1.34.
- `@geastack/engine@^0.1.30` — versions satisfying that range.

Multiple roots are comma-separated. The solver requires at least one root.

## Dependency-kind policy

By default, the solver treats these as hard internal constraints:

- `runtime` — always included;
- `peer` — included when the peer is required by the selected package set. A peer marked optional in `peerDependenciesMeta` is enforced only if that package is independently selected or required elsewhere.

Optional and development edges are preserved but excluded by default:

- `--include-optional` adds `optional` edges as constraints;
- `--include-development` adds `development` edges for build/test-oriented solving.

Enabling either category makes its selected internal edges hard constraints for that solve. Optional peer dependencies are a separate case: they are enforced only when the peer package is independently selected or required elsewhere. If peer constraints are disabled with `--no-peer`, optional peers are recorded as excluded.

External dependencies in enabled dependency kinds remain in `external_dependencies` with `status: "not_analyzed"`, `analysis_scope: "source_dependency_graph"`, and `next_stage: "external_npm_resolution"`. This is an explicit handoff marker: the source-package solver does not select or validate third-party npm versions. The subsequent external npm resolver evaluates the declared ranges, selects compatible versions, acquires tarballs, and verifies integrity. Therefore this status is not an unresolved-package failure; inspect the artifact-acquisition report for `external_unresolved` and `external_skipped` to determine whether npm resolution succeeded. External dependencies in disabled kinds are retained in `excluded_dependencies`, with `resolution_type: "external"` and reason `dependency_kind_not_enabled`. Thus `external_dependencies` counts only external edges in the active solver scope; no external package is claimed to be resolved by the solver itself.

## Search behavior

- Candidate versions are tried newest-first.
- Constraint propagation adds dependencies of each selected package version and narrows candidate domains.
- The next unresolved package is chosen by the smallest remaining candidate domain (MRV).
- If a branch has no candidate, the solver backtracks and tries the next version.
- `--max-search-nodes` limits search effort (default: 100000).
- The result includes selected package versions, source-tag/commit evidence, tarball metadata, incoming constraints, external dependencies, excluded dependency kinds, and search counts.

The solver recalculates constraints from the package/version graph. A graph edge's precomputed `no_matching_version` status is useful inventory evidence, but the solver does not treat it as an immutable verdict; it evaluates the current package version inventory again.

## Diagnostics

An unsatisfiable result includes a structured diagnostic such as:

```json
{
  "code": "no_matching_version",
  "package": "@geastack/core",
  "constraints": [
    {
      "from": {
        "package": "@geastack/engine",
        "version": "0.1.34"
      },
      "kind": "runtime",
      "range": "^0.1.67"
    }
  ]
}
```

This describes a missing version-range candidate in the collected npm inventory. It does not prove a source/API defect. Unsupported ranges are reported separately and are not guessed.

## Current known example

In the 2026-11-28 snapshot, `@geastack/engine@0.1.34` declares `@geastack/core@^0.1.67`, while the latest published `@geastack/core` version reported for that snapshot is `0.1.66`. Pinning engine 0.1.34 therefore produces `no_matching_version` for core. If a later snapshot contains core 0.1.67 or newer within the range, the same root constraint can become solvable.

## Limits

- The SemVer evaluator supports the documented subset in [Dependency graph](dependency-graph.md); unsupported syntax fails explicitly.
- The internal solver still selects one version per internal package name. External npm packages are resolved in a separate post-solve stage. The flat resolver selects one version per package name; the experimental `install-tree` resolver supports nested instances and Node-style ancestor lookup but does not reproduce npm Arborist's complete hoisting strategy.
- External optional dependencies are selected for the acquisition host's OS/CPU/libc and incompatible optional packages are recorded as skipped. The install-tree resolver is opt-in with `--external-resolver install-tree`; the flat resolver remains the default until cross-platform and baseline comparisons are complete. See [External npm install tree](external-install-tree.md).
- No source/API compatibility, tarball-to-tag provenance, ABI, build, link, or runtime validation is performed.
- A successful solve is a dependency-consistent candidate set, not a verified compatibility set.
