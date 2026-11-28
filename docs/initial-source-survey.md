# Initial source survey

This is a snapshot of package manifests read from the default branches during the initial repository setup. It is **not** a release compatibility matrix and must not be used as proof that these versions are published or mutually compatible.

## Repository layout

- `geastack/core` is a monorepo. Its root does not contain the package manifest for `@geastack/core`.
- `@geastack/core` lives at `packages/core`.
- `@geastack/engine`, `@geastack/elements`, `@geastack/geaos`, `@geastack/host`, and `@geastack/geatsc-plugin-gea` are also package directories inside `geastack/core`.
- `geastack/windows` publishes `@geastack/windows` from `packages/geastack-windows`; its repository-root package is a private repository wrapper.
- `geastack/apple` publishes `@geastack/apple` from `packages/geastack-apple`; its repository-root package is a private repository wrapper.
- `geastack/cli` has its package manifest at the repository root.

## Manifest versions observed on default branches

| Package | Repository path | Manifest version |
|---|---|---:|
| `@geastack/core` | `geastack/core:packages/core` | `0.1.67` |
| `@geastack/engine` | `geastack/core:packages/engine` | `0.1.34` |
| `@geastack/elements` | `geastack/core:packages/elements` | `0.1.7` |
| `@geastack/geaos` | `geastack/core:packages/geaos` | `0.1.4` |
| `@geastack/host` | `geastack/core:packages/host` | `0.1.26` |
| `@geastack/geatsc-plugin-gea` | `geastack/core:packages/geatsc-plugin-gea` | `0.1.30` |
| `@geastack/windows` | `geastack/windows:packages/geastack-windows` | `0.1.12` |
| `@geastack/apple` | `geastack/apple:packages/geastack-apple` | `0.2.31` |
| `@geastack/cli` | `geastack/cli:.` | `0.1.128` |

## Selected declared dependency ranges

The following ranges were present in the inspected manifests:

- `@geastack/engine` → `@geastack/core ^0.1.67`
- `@geastack/elements` → `@geastack/core ^0.1.40`
- `@geastack/windows` → `@geastack/core ^0.1.57`, `@geastack/engine ^0.1.26`, `@geastack/elements ^0.1.5`, `@geastack/geaos ^0.1.3`, `@geastack/geatsc-plugin-gea ^0.1.19`, `@geastack/host ^0.1.19`, and additional platform/compiler packages.
- `@geastack/apple` → `@geastack/core ^0.1.64`, `@geastack/engine ^0.1.31`, `@geastack/elements ^0.1.7`, `@geastack/geaos ^0.1.3`, `@geastack/geatsc-plugin-gea ^0.1.28`, `@geastack/host ^0.1.25`, and additional platform/compiler packages.
- `@geastack/cli` → `@geastack/simulator ^0.1.18` and `@geastack/targets ^0.1.125`; its starter dependency metadata also refers to `@geastack/core ^0.1.58` and `@geastack/apple ^0.2.28`.

## Next collection requirements

Before treating these as candidate release versions, the collector must independently retrieve:

1. Git tags and their commit SHAs for each source repository;
2. package manifests at each relevant tag (using the package subdirectory where applicable);
3. published npm versions and tarball integrity values;
4. the mapping between a Git tag and the actual published artifact.

The default-branch values above are useful for understanding the current source layout and declared dependency graph only.
