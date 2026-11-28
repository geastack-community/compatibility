# Dependency graph

## Purpose

The graph builder converts a Source Collector snapshot into a package/version graph. It does not choose a single global package set and does not certify compatibility. Its job is to make dependency constraints explicit so a later candidate solver can reason over them without enumerating every possible version combination.

## Input and output

Input is the JSON snapshot written by `npm run collect` (schema version 2). The graph output contains:

- one package record per configured npm package, including source role, repository identity, package directory, and npm dist-tags;
- each published npm version, publication timestamp, tarball URL/integrity/shasum, and source-match evidence;
- matched source tag names, commit SHAs, and tagged manifest versions when the snapshot contains that evidence;
- directed dependency edges from a specific package version to a named dependency and requested range;
- for dependencies that are also configured GeaStack packages, the versions currently present in the snapshot that satisfy the range.

The graph preserves the input snapshot timestamp. Its own `generated_at` is informational and will naturally differ between runs.

## Dependency kinds

Edges retain their original npm metadata category:

| Input field | Edge kind | Meaning |
| --- | --- | --- |
| `dependencies` | `runtime` | Runtime dependency |
| `optionalDependencies` | `optional` | Optional runtime dependency |
| `peerDependencies` | `peer` | Host/environment compatibility constraint |
| `devDependencies` | `development` | Build/test-time dependency, not automatically a consumer install constraint |

No category is silently merged into another. If the same package occurs in multiple fields, separate edges are retained. The edge-level `optional` boolean is true for every `optionalDependencies` entry and for peer dependencies marked optional in `peerDependenciesMeta`; it is false for ordinary runtime and development dependencies and required peers.

## Resolution statuses

- `satisfied`: at least one version of a configured target package in the input snapshot satisfies the range.
- `no_matching_version`: the range was understood, but no available target version satisfies it.
- `unsupported_range`: the range uses syntax this implementation does not understand; it is not treated as an incompatibility.
- `external / not_analyzed`: the dependency is not one of the configured GeaStack packages. It remains visible but is outside this graph's internal resolution scope.

A range with no matching source tag can still be satisfied by a published npm version. Source availability and semver constraint satisfaction are independent facts. The graph carries source-match evidence and matched tag commit identities on version records but never uses source availability to remove a version from the dependency candidate set.

## Semver support

The built-in, dependency-free range evaluator supports standard three-part semantic versions, prereleases, build metadata, comparator sets, OR ranges, caret and tilde ranges, wildcard/partial versions, and hyphen ranges. Prereleases are excluded unless a comparator in the same range set explicitly mentions a prerelease with the same major/minor/patch tuple, following npm semver's prerelease gating rule.

Non-semver protocols and selectors (for example `workspace:`, git URLs, file paths, npm aliases, and dist-tag names) are reported as `unsupported_range` for internal packages. They are not guessed or coerced. External dependencies remain `not_analyzed` regardless of their range syntax.

## Limits and next stage

This graph remains a direct-edge inventory; it does not choose a global version set. The [constraint solver](constraint-solver.md) consumes this graph to compute a dependency-consistent set using transitive constraint propagation and backtracking. The graph records optional peer metadata from `peerDependenciesMeta`; the solver uses it to avoid requiring an optional peer unless that package is independently selected or required elsewhere. Platform-specific optional-installation behavior is not modeled. Neither stage validates source/API, build, link, or runtime behavior.

## Run locally

```sh
npm run graph -- --input data/snapshots/latest.json --output data/graphs/latest.json
```

The output is deterministic apart from `generated_at`. No hosted CI is required.
