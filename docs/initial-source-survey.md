# Initial source survey

This is a snapshot of package manifests read from the default branches during the initial repository setup and subsequent inventory expansion. It is **not** a release compatibility matrix and must not be used as proof that these versions are published or mutually compatible.

## Inventory policy

The source inventory targets first-party GeaStack packages that have a publishable package manifest. It does not attempt to register every repository in the `geastack` organization.

Included:
- public package manifests with a first-party `@geastack/*` package name, plus first-party unscoped packages such as the CLI scaffolder;
- packages inside monorepos, each represented by its own package directory;
- platform, compiler, runtime, tooling, renderer, and integration packages.

Excluded:
- private applications and internal-only packages;
- examples, demos, tutorials, benchmarks, and documentation repositories;
- third-party forks or vendored projects that are not published as GeaStack packages.

The inventory is a maintained seed list, not a claim that every package ever published by GeaStack has already been discovered. The collector's npm Registry results remain the source of truth for published versions. A non-private manifest on a default branch alone does not prove that its current manifest version has been published.

## Repository layout and package manifests

Manifest versions below were observed on the respective default branches during the inventory audit. They are source metadata only.

| Package | Repository path | Manifest version |
|---|---|---:|
| `@geastack/core` | `geastack/core:packages/core` | `0.1.67` |
| `@geastack/chips` | `geastack/core:packages/chips` | `0.1.8` |
| `@geastack/engine` | `geastack/core:packages/engine` | `0.1.34` |
| `@geastack/elements` | `geastack/core:packages/elements` | `0.1.7` |
| `@geastack/geaos` | `geastack/core:packages/geaos` | `0.1.4` |
| `@geastack/host` | `geastack/core:packages/host` | `0.1.26` |
| `@geastack/geatsc-plugin-gea` | `geastack/core:packages/geatsc-plugin-gea` | `0.1.30` |
| `@geastack/cli` | `geastack/cli:.` | `0.1.128` |
| `create-geastack` | `geastack/cli:packages/create-geastack` | `0.1.36` |
| `@geastack/targets` | `geastack/targets:.` | `0.1.125` |
| `@geastack/simulator` | `geastack/simulator:.` | `0.1.18` |
| `@geastack/compiler` | `geastack/compiler:.` | `1.0.69` |
| `@geastack/node-compat` | `geastack/node-compat:.` | `1.0.24` |
| `@geastack/html-renderer` | `geastack/html-renderer:.` | `0.0.10` |
| `@geastack/native-webgl-angle` | `geastack/native-webgl-angle:.` | `0.1.26` |
| `@geastack/gea3d` | `geastack/gea3d:.` | `0.1.4` |
| `@geastack/debugger` | `geastack/debugger:.` | `0.1.1` |
| `@geastack/parallel` | `geastack/parallel:.` | `1.0.3` |
| `@geastack/linux` | `geastack/linux:.` | `0.1.9` |
| `@geastack/android` | `geastack/android:.` | `0.1.2` |
| `@geastack/windows` | `geastack/windows:packages/geastack-windows` | `0.1.12` |
| `@geastack/geatsc-plugin-windows-native` | `geastack/windows:packages/geatsc-plugin-windows-native` | `0.1.4` |
| `@geastack/vite-plugin-windows-native` | `geastack/windows:packages/vite-plugin-windows-native` | `0.1.2` |
| `@geastack/apple` | `geastack/apple:packages/geastack-apple` | `0.2.31` |
| `@geastack/geatsc-plugin-apple-native` | `geastack/apple:packages/geatsc-plugin-apple-native` | `0.1.4` |
| `@geastack/vite-plugin-apple-native` | `geastack/apple:packages/vite-plugin-apple-native` | `0.1.4` |
| `@geastack/apple-swiftui` | `geastack/apple:packages/geajs-apple-swiftui` | `0.1.5` |

The `geastack/core` monorepo contains the core, chips, engine, elements, geaos, host, and Gea plugin packages. Its `packages/daily` manifest is private and is intentionally excluded.

The `geastack/cli` repository contains `@geastack/cli` at its root and the unscoped `create-geastack` package in `packages/create-geastack`. The official package overview has used the scoped spelling `@geastack/create-geastack`, but the repository manifest currently declares `name: "create-geastack"`; collection follows the manifest name so the discrepancy remains visible instead of silently querying the wrong npm package.

The `geastack/windows` repository publishes the Windows runtime and native/Vite plugin packages from subdirectories; its repository-root manifest is a private wrapper.

The `geastack/apple` repository publishes the Apple runtime and native/Vite/SwiftUI integration packages from subdirectories; its repository-root manifest is a private wrapper.

## Selected declared dependency ranges

The following ranges were present in the inspected manifests:

- `@geastack/engine` → `@geastack/core ^0.1.67`
- `@geastack/elements` → `@geastack/core ^0.1.40`
- `@geastack/compiler` → `@geastack/node-compat ^1.0.16`, `typescript ^5.9.3`; its optional peer dependencies include Apple/native integration packages.
- `@geastack/targets` → `@geastack/chips ^0.1.8`, compiler, core, elements, engine, geaos, Gea plugin, and host.
- `@geastack/simulator` → core, elements, engine, geaos, and host.
- `@geastack/windows` → core, engine, elements, geaos, Gea plugin, host, and additional platform/compiler packages.
- `@geastack/apple` → core, engine, elements, geaos, Gea plugin, host, and additional platform/compiler packages.
- `@geastack/native-webgl-angle` → Apple runtime; peer dependencies include compiler and Three.js.
- `@geastack/linux` → compiler, core, engine, Gea plugin, and sharp.
- `@geastack/cli` → simulator and targets; starter metadata also refers to core and Apple.

These are manifest declarations, not evidence that all dependency combinations build or run successfully.

## Collection and matching requirements

The collector must independently retrieve:

1. Git tags and their commit SHAs for each source repository;
2. package manifests at each relevant tag, using package subdirectories where applicable;
3. published npm versions and tarball integrity values;
4. the mapping between a Git tag and the actual published artifact.

A monorepo can contain multiple package sources. A generic repository tag must not be attributed to every package in that repository; package-specific tags and tagged package manifests must provide unambiguous evidence.

The default-branch values above are useful for understanding the source layout and declared dependency graph only. They do not establish npm publication, source-to-tarball provenance, API compatibility, build success, or runtime compatibility.
