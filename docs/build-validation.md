# Build validation

## Purpose

Source build validation is a separate evidence stage after constraint solving, artifact acquisition, static API analysis, and consumer integration validation. It executes explicitly configured compiler/build-tool commands against exact selected package artifacts and records their exit status and output.

A successful static API check does not imply that a package can be built. Likewise, a successful build command proves only that the configured command completed for the recorded package and local toolchain context. It does not prove ABI compatibility, successful downstream linking, runtime correctness, or coverage of unconfigured targets.

## Safety and execution model

The validator deliberately does not infer or execute `scripts.build`, `preinstall`, `install`, `postinstall`, or other package lifecycle scripts from npm manifests.

Every command must be declared in `config/build-validation.json` (or another explicit plan supplied with `--plan`) as an executable plus an argument array. The implementation:

- invokes the executable directly with argv; it never uses a shell;
- runs with the package artifact as the default working directory;
- permits only relative working directories contained in the resolved package artifact;
- rejects working directories that escape through path traversal or symlinks;
- supplies a small inherited environment (`PATH`, home, and platform temporary/system variables), explicitly allowlisted inherited toolchain variables, and per-command string overrides;
- enforces a per-command timeout (default 120 seconds; maximum 600 seconds);
- caps captured stdout/stderr at 4 MiB;
- stops a target after its first non-passing command;
- verifies that the artifact manifest belongs to the exact solver result and that each target artifact version matches the selected version.

**This is not a sandbox.** A configured executable and any compiler plugins/build tools it launches run with the current user's permissions. Only add commands and toolchains that are trusted. For untrusted build scripts, use a separately isolated environment; this validator does not provide one.

## Plan format

A plan has `schema_version: 1` and a `targets` array. Each target names one solver-selected package and lists commands in execution order:

~~~json
{
  "schema_version": 1,
  "targets": [
    {
      "package": "@geastack/example",
      "commands": [
        {
          "executable": "tsc",
          "args": ["-p", "tsconfig.build.json", "--pretty", "false"],
          "cwd": ".",
          "timeout_ms": 120000,
          "env": {
            "NODE_OPTIONS": "--max-old-space-size=4096"
          }
        }
      ]
    }
  ]
}
~~~

All arguments are literal strings. Shell operators, pipes, redirects, and variable expansion are not interpreted. If a command needs several steps, declare them as separate command records. The next command runs only if the preceding command succeeds.

The `cwd` is relative to the package artifact root and defaults to `.`. Absolute paths and paths resolving outside the artifact root are rejected. `timeout_ms` is optional and must be between 1 and 600000. The optional `env` object contains explicit string overrides. The optional `inherit_env` array names host environment variables to pass through; values are never copied into the report. Use it only for specific toolchain variables required by a command.

A target with an empty `commands` array is intentionally `not_run`; this is preferable to guessing a build command from an npm package manifest.

## Result statuses

Top-level statuses:

- `build_passed`: at least one command ran and every configured target ran all its commands successfully.
- `failed`: at least one executed command exited unsuccessfully, timed out, or was rejected.
- `partial`: some commands ran, but at least one target was not run or did not complete its configured command sequence.
- `not_run`: no build command was executed.

Target statuses are `passed`, `failed`, `partial`, or `not_run`. Each command records its executable, argv, package-relative working directory, timeout, status, exit code, stdout, stderr, and error message where applicable.

A target can be marked `passed` only if every command configured for it completed successfully. The top-level result cannot be `build_passed` while any target remains `not_run` or `partial`.

## CLI

Run the plan against the same solver result and artifact manifest used by static API analysis:

~~~sh
npm run validate-builds -- \
  --solution data/solutions/latest-engine.json \
  --artifacts data/artifacts/latest-engine-external-v2.json \
  --plan config/build-validation.json \
  --output data/build-validation/latest-engine.json
~~~

Use a fresh output filename for each run. A failed build sets a non-zero process exit code. `partial` and `not_run` are recorded as evidence states, not build failures.

## Initial GeaStack source contexts

The initial five-package set is mapped in [config/source-build-contexts.json](../config/source-build-contexts.json). The repository/package-directory mappings are:

| Package | Source repository | Package directory | Build shape |
|---|---|---|---|
| `@geastack/compiler` | `geastack/compiler` | `.` | TypeScript package build |
| `@geastack/core` | `geastack/core` | `packages/core` | Consumer-driven native/runtime sources |
| `@geastack/engine` | `geastack/core` | `packages/engine` | Consumer-driven native/TSX sources |
| `@geastack/geatsc-plugin-gea` | `geastack/core` | `packages/geatsc-plugin-gea` | TypeScript package build |
| `@geastack/node-compat` | `geastack/node-compat` | `.` | Consumer application build driver |

The exact npm `gitHead` commits for the selected five-package set all matched their package-specific tag commits, and the package manifests at those commits declare the selected npm versions. The detailed findings are recorded in `config/source-build-contexts.json`.

The exact source manifests show that compiler and Gea plugin define explicit `build` scripts, but their build semantics differ. Compiler's `npm run build` begins with `npm run lint`, which runs Prettier with `--write` across the checkout, then runs architecture checks, TypeScript emit, executable-bit marking, and emitted build checks. It must not be run in a shared checkout. Its lockfile pins TypeScript 5.9.3, so a non-mutating compile-only check can be performed with the pinned `tsc -p tsconfig.json`, but that is not the full package build. Gea plugin has a package-local lockfile and a `build` script whose `prebuild` lifecycle runs the architecture ratchet before TypeScript emit; its install/build context is the package directory.

Core and Engine have no package-local build scripts or package-local lockfiles at the matched source commit. They ship runtime/TSX and C++ source files consumed by a GeaStack application build, so a meaningful build requires a consumer fixture, generated inputs, and target-specific compiler/linker settings. Node compatibility has a lockfile but no package `build` script: `scripts/build.mjs` is a driver for compiling a consumer application entrypoint. These distinctions mean one generic `npm run build` command for all five packages would be incorrect.

The collector now preserves npm's per-version `gitHead` value and reports whether it matches a package-specific tag commit whose package manifest declares that exact version. This is the preferred next source-revision correlation signal. It is not a build attestation, and missing/unmatched values remain unresolved. The npm tarball integrity remains the published artifact identity.

The build plan intentionally keeps commands empty and reports `not_run` until the exact selected versions' source revisions are correlated and their build contexts are complete. The required evidence is:

1. exact source commit for each selected npm version, preferably verified from `gitHead` plus the package manifest at that commit;
2. the repository's lockfile and exact Node/TypeScript/compiler versions;
3. for native consumers, target triple, sysroot, compiler/linker, libraries, macros, include paths, and flags;
4. generated-source prerequisites and expected outputs;
5. a clean disposable source checkout/worktree for commands that may mutate files.

For C/C++, prefer a captured `compile_commands.json` and preserve the original arguments. For TypeScript, use the source package's actual build tsconfig and pinned toolchain. Do not equate the TypeScript declaration smoke check with a production build.

## Evidence boundaries

Build validation is not link validation. A future link stage should record the exact object/static/shared libraries, linker executable, target, flags, and unresolved symbols. Runtime tests should be a separate stage with explicit test commands and environment/target context.

The project must preserve the distinction between `constraints_satisfied`, `static_api_passed`, `build_passed`, link evidence, and test evidence. No earlier stage should be promoted based on a later stage that was not run.


## Exact source checkout validation

Artifact build validation above runs commands against the verified npm tarball tree. It must not be confused with compiling the corresponding source repository revision.

The separate `validate-source-builds` stage uses `config/source-build-validation.json` and the collected source snapshot. A target is eligible only when:

1. the package/version is selected by the supplied solver result;
2. the exact npm version record has a full 40-character `git_head`;
3. `source_match.git_head_match` explicitly matches that SHA to a package tag commit;
4. the repository is resolved from the source context; and
5. the package manifest at the checked-out commit declares the selected package name and version.

For each target with explicit check commands, the validator initializes a new repository directory, fetches the exact commit from the collected repository mapping, checks it out detached, and verifies `git rev-parse HEAD`. It then verifies that the package directory and manifest remain inside the checkout and that the manifest name/version match the selected package. Targets without configured commands are recorded as `not_run` without cloning their source repository; their exact source revision match is recorded separately from package-manifest verification, which remains `null` because no checkout occurred. It never checks out a branch or modifies the user's existing source clone. The workspace must not already exist and is retained for inspection.

Commands are explicit executable/argv records. Their working directories must remain inside the source checkout. The initial plan runs `npm ci --ignore-scripts` followed by a TypeScript compile-only check for Compiler, and the architecture ratchet plus TypeScript compile-only check for Gea plugin. No package lifecycle scripts are run by npm installation. These checks are deliberately reported as source checks, not full package build evidence.

Core and Engine remain `not_run` in this exact source-checkout stage because its commands operate on source repositories, not on the complete consumer dependency closure. The separate exact-artifact WASM consumer stage above now supplies a real TSX consumer, C++ generation, and Emscripten compile/link path. Node compat remains `not_run` in the source-checkout stage because its build driver requires a real application entrypoint and the matching compiler/native context.

Run with a fresh workspace:

~~~sh
npm run validate-source-builds -- \\
  --solution data/solutions/latest-engine.json \\
  --snapshot data/snapshots/latest.json \\
  --plan config/source-build-validation.json \\
  --workspace data/source-validation/latest-engine-v1 \\
  --output data/source-validation/latest-engine-v1.json
~~~

The checkout and configured commands require network access and execute with the current user's permissions. This is not a sandbox. Only use trusted source repositories and explicitly reviewed commands. The report records exact commit identity, manifest verification, command argv, output, exit status, and evidence scope.


## Native consumer build: GeaStack WASM simulator

Core and Engine are consumer-built packages: their C/C++ sources are compiled as part of an application target rather than through standalone package build scripts. The WASM simulator is a reproducible consumer path for this stage. It runs the real Gea CLI's simulator build adapter, generates C++ from a small TSX app, compiles the generated and framework C/C++ translation units with Emscripten, links the WebAssembly module, and verifies the output's WASM magic bytes.

This is an artifact-consumer check, not a source-checkout build. It consumes only the exact npm tarballs acquired and integrity-verified for the solver result. The solver root is `@geastack/cli`, not just `@geastack/engine`, because the real build closure also requires the CLI, Simulator, Targets, Host, Elements, GeaOS, Compiler, and Gea plugin.

### Prerequisites

- Node.js compatible with the selected CLI package (the current CLI manifest requires Node.js >=22).
- Bash.
- An activated Emscripten SDK with both `emcc` and `em++` on `PATH`.
- The environment variables needed by the active Emscripten SDK. The plan explicitly inherits only `HOME`, `EMSDK`, `EM_CONFIG`, `EMSDK_NODE`, `EMSDK_PYTHON`, `PYTHON`, and `JAVA_HOME`, in addition to the validator's normal `PATH` and temporary/system variables.

Activate Emscripten in the same shell before running the validation:

~~~sh
source /path/to/emsdk/emsdk_env.sh
emcc --version
em++ --version
~~~

The plan limits the native compile pool to two jobs by setting `GEA_WEB_JOBS=2`. Increase it only when the available memory permits.

### Run

First solve the complete CLI dependency closure from the latest collected snapshot:

~~~sh
npm run solve -- \\
  --roots @geastack/cli@^0.1.128 \\
  --input data/graphs/latest.json \\
  --output data/solutions/latest-wasm.json
~~~

Acquire and verify every selected internal and external npm artifact:

~~~sh
npm run acquire-artifacts -- \\
  --solution data/solutions/latest-wasm.json \\
  --output data/artifacts/latest-wasm
~~~

Then run the consumer build fixture:

~~~sh
npm run validate-integration -- \\
  --solution data/solutions/latest-wasm.json \\
  --artifacts data/artifacts/latest-wasm.json \\
  --plan config/native-consumer-validation.json \\
  --workspace data/integration-validation/latest-wasm-v1 \\
  --output data/integration-validation/latest-wasm-v1.json
~~~

Use a fresh workspace for every run. The workspace is retained for inspection. No `npm install` or package lifecycle scripts are executed by artifact acquisition or workspace materialization.

### Evidence scope

A passing result means the selected exact npm artifacts supported the configured TSX consumer's Gea C++ generation and Emscripten compilation/link step, and the output was recognized as a WebAssembly module. It does not prove ESP32 firmware compilation, board flashing, browser execution, app behavior, or the correctness of unconfigured targets. The WASM build uses the simulator's embedded-renderer path and the default `esp32-s3-touch-amoled-2.06` C++ board profile.

**This is not a sandbox.** The Gea CLI, compiler, compiler plugins, simulator build scripts, Emscripten, and any child processes execute with the current user's permissions. Only run artifacts and toolchains you trust.
