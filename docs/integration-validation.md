# Artifact integration validation

## Purpose

Artifact Integration Build checks the selected npm package set as a consumer would use it. It is separate from source reproducibility: it does not rebuild the original GeaStack repositories or claim native C++ compilation/link success.

The validator creates a dedicated consumer workspace, copies the exact SHA-2 integrity-verified internal and external npm artifacts into its `node_modules`, writes only the fixture files declared in the integration plan, then runs the configured TypeScript projects and explicit runtime smoke commands.

## Safety and reproducibility

- No `npm install`, package lifecycle script, package build script, or package test script is run.
- Internal and external package files are copied from the acquired artifact tree; the source artifact tree is not used as the consumer's writable `node_modules`.
- TypeScript projects are compiled through the compatibility tool's installed TypeScript Compiler API.
- Runtime commands use explicit executable/argv records, `shell: false`, a small environment allowlist, a 120-second default timeout (600-second maximum), and a 4 MiB output cap.
- The workspace must not already exist. Choose a new `--workspace` path for each run.
- **This is not a sandbox.** TypeScript declaration processing and runtime imports can load package-controlled code. Runtime commands and imported packages run with the current user's permissions. Only validate packages you trust; use a separately isolated environment for untrusted artifacts.

## Plan format

A plan has `schema_version: 1`, a `files` object mapping safe relative paths to literal file contents, a `typescript_projects` array of workspace-relative tsconfig paths, and a `runtime_commands` array. Commands have an executable and string argv; `node` resolves to the current Node executable. They run from the workspace root unless a relative `cwd` is supplied.

All selected internal artifacts and all verified external artifacts are copied into the consumer's `node_modules`. External `optionalDependencies` are selected for the acquisition host's OS, CPU, and detectable libc; incompatible optional packages are omitted and recorded in `skipped_optional_dependencies`. The report includes `external_platform` so the host-specific closure is explicit. This is not cross-target dependency selection. The validator rejects missing/mismatched selected internal artifacts and artifact paths outside their declared artifact roots.

## Initial GeaStack integration fixture

The initial fixture checks:
- public type imports for `@geastack/core`, `@geastack/engine`, `@geastack/compiler`, and `@geastack/geatsc-plugin-gea` in four independent TypeScript projects. Each project uses strict checking with `skipLibCheck: false`, so declaration errors are not suppressed. Package-local ambient globals are isolated rather than merged into one synthetic project;
- runtime module loading for `@geastack/compiler`, the Gea plugin factory, and `@geastack/node-compat`.

Core and engine native C++ sources are not compiled or linked by this fixture. Their published TypeScript declaration surfaces are checked, while native target integration remains a later, target-specific stage. The runtime smoke check does not prove that a complete Gea app can render or that a native binary works.

## CLI

```sh
npm run validate-integration -- \
  --solution data/solutions/latest-engine.json \
  --artifacts data/artifacts/latest-engine-external-v2.json \
  --plan config/integration-validation.json \
  --workspace data/integration-validation/latest-engine-v1 \
  --output data/integration-validation/latest-engine-v1.json
```

The workspace is retained for inspection. Do not reuse an existing workspace path; choose a new path for each run.

## Evidence statuses

- `integration_passed`: every configured TypeScript project and runtime command passed, with no unresolved external packages.
- `partial`: at least one configured stage was not run/incomplete, or external dependencies remain unresolved.
- `failed`: a TypeScript error or runtime command failure occurred.
- `not_run`: no integration check was executed.

An integration pass is consumer-level evidence for the fixture only. It does not imply source reproducibility, native compilation, linking, ABI compatibility, or runtime behavior on a target device.
