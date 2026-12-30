# External npm install tree

## Why this is needed

The external resolver currently selects one version per package name. That is stricter than npm's installation model: two consumers can require incompatible versions of the same package and still be installable because Node resolves dependencies from the nearest ancestor `node_modules` directory.

A conflict between ranges is therefore not necessarily an unsatisfiable dependency set. It may only mean that the packages need separate installation instances.

## Implementation status

An experimental resolver is available as `resolveExternalInstallTree` from `src/api-analysis/external-install-tree.js` (also re-exported by `src/api-analysis/external.js`). It covers nested package instances, runtime and optional dependencies, required peer lookup after ordinary dependency expansion, internal package anchors, deterministic instance IDs, ancestor reuse, and cycle termination. `acquireExternalInstallTreeArtifacts` downloads and verifies each instance into its declared nested install path. The normal `acquireSelectedArtifacts` API exposes this as an opt-in mode: `acquireSelectedArtifacts(solution, { externalResolver: "install-tree" })`. The resulting artifact manifest carries `external_install_tree_packages`, `external_install_tree_root`, instance records, and dependency edges; integration materialization preserves those paths and includes the tree evidence in its report. The existing flat resolver remains the default acquisition path. The CLI can opt in with `npm run acquire-artifacts -- --external-resolver install-tree`; the manifest records the selected resolver. The Native WASM workflow explicitly exercises the install-tree resolver for its consumer validation.

## Target model

Separate a package's identity from its name:

- **Package identity**: `name@version`, the immutable published artifact identity.
- **Install instance**: one occurrence of that artifact at a concrete install path.
- **Dependency edge**: a request from one install instance (or an internal package anchor) to another instance, including the requested range and dependency kind.

An external package record will eventually include:

```json
{
  "instance_id": "sha256:<deterministic-id>",
  "package": "example",
  "version": "1.2.3",
  "install_path": "node_modules/@geastack/core/node_modules/example",
  "resolved_from": [
    {
      "parent_instance_id": null,
      "parent_package": "@geastack/core",
      "range": "^1.0.0",
      "kind": "runtime"
    }
  ]
}
```

The install path is relative to the artifact root and is the authoritative location. The same `package` may appear more than once when different parents need incompatible versions.

## Resolution rules

1. Treat each selected internal npm package as an already-installed anchor at `node_modules/<internal-name>`.
2. Resolve a runtime or optional dependency using Node's ancestor lookup order, starting from the requesting package's directory and walking upward through `node_modules` locations.
3. Reuse the nearest already-selected instance only when its version satisfies the new range.
4. If no ancestor instance satisfies the range, select a verified, platform-compatible version and install a new instance in the requesting package's own `node_modules` directory.
5. Reuse an identical instance at the same install path. Never overwrite an instance with a different version.
6. Expand dependencies per instance, not per package name. Track visited instance IDs so cycles terminate while allowing a nested second version when the ancestor version does not satisfy the range.
7. Resolve required peer dependencies from the requesting package's parent scope, not beneath the requesting package. Reuse a compatible ancestor provider; when no provider exists, auto-install the peer into the nearest parent scope (matching npm v7+ behavior). If an existing nearest provider is incompatible, report `incompatible_peer_provider` rather than silently accepting it.
8. Keep optional dependencies host-aware. A platform-incompatible optional dependency is recorded as skipped; a required dependency remains unresolved.
9. Preserve integrity verification, registry-host restrictions, safe archive extraction, and exact package name/version checks for every downloaded instance.

The initial implementation should prefer conservative nested placement over aggressive hoisting. This can create a larger tree than npm's optimal deduplicated tree, but it preserves Node resolution semantics and avoids making a global version choice that breaks another consumer. A local, offline npm CLI fixture now checks one important placement case: a host package has `peer-lib@1`, while a nested container installs `peer-lib@2` for a plugin's `^2` peer. The test resolves the installed host, container, and plugin through Node's actual lookup chain, then checks the plugin's peer provider. This is a behavioral comparison for those fixtures, not evidence of complete Arborist compatibility. A separate offline npm CLI fixture verifies that npm does not auto-install a peer marked optional in `peerDependenciesMeta`; the package remains absent and cannot be resolved from the plugin.

## Determinism

- Process dependency requests in a stable order.
- Select the newest eligible SemVer version when a new instance is required.
- Derive `instance_id` from a canonical tuple containing install path, package name, and version.
- Sort serialized instances and edges by install path, package name, and version.
- Record the host OS, CPU, and libc used for optional dependency decisions. Unknown libc is retained as `null` and is not treated as a known incompatibility; callers that have verified the host libc can pass `libc: "glibc"` or `libc: "musl"`, and the CLI exposes the same choice through `--libc glibc|musl`.

A lockfile-compatible exact placement strategy can be added later. The first goal is a deterministic, executable dependency tree, not byte-for-byte reproduction of npm's Arborist output.

## Integration and artifact layout

The artifact manifest must preserve every install instance. Acquisition extracts each instance into its declared install path and validates its manifest against the selected name and version. Integration validation copies those paths into the consumer workspace without flattening duplicate package names.

Internal packages remain at their existing root paths. External packages may be nested beneath internal or external package directories. TypeScript and Node then exercise the same package lookup paths as an ordinary consumer.

## Rollout and compatibility

1. [x] Introduce a new install-tree result alongside the existing flat resolver output; do not silently reinterpret old manifests.
2. [partial] Add deterministic unit fixtures for incompatible direct consumers, ancestor reuse, cycles, internal peer anchors, scoped package paths, nested peer-provider lookup, artifact integrity, nested integration, and optional dependency platform behavior. Offline and local-registry npm CLI fixtures now cover warning-mode retention of an incompatible ancestor provider, strict rejection of that conflict (`--strict-peer-deps`), omission of an optional peer provider, and automatic installation of a missing required peer. The resolver also stops an alternating-version dependency cycle with a `repeating_dependency_cycle` diagnostic instead of expanding nested instances indefinitely. Platform selectors containing the singleton `any` are accepted. This verifies limited peer and platform behavior, not npm's full Arborist placement strategy; other conflict topologies, deduplication, and lockfile parity remain unverified.
3. [x] Add opt-in artifact acquisition and integration materialization that preserve install paths.
4. [ ] Compare the new tree against the current GeaStack WASM consumer baseline. Keep the current flat resolver as the default until the new integration evidence is stable.
5. [ ] Version the artifact manifest schema when instance records become the default.

## Explicit non-goals for the first slice

- Reproducing every npm Arborist hoisting and peer-placement optimization.
- Installing lifecycle scripts.
- Supporting arbitrary git, file, URL, or npm alias dependency specifiers.
- Claiming that dependency-tree validity proves API, ABI, build, link, or runtime compatibility.
