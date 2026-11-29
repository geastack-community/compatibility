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
- supplies a small inherited environment (`PATH` and platform temporary/system variables) plus explicit per-command string overrides;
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

The `cwd` is relative to the package artifact root and defaults to `.`. Absolute paths and paths resolving outside the artifact root are rejected. `timeout_ms` is optional and must be between 1 and 600000. The optional `env` object contains explicit string overrides.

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

## Initial GeaStack plan

The initial plan names the five selected first-party packages: compiler, core, engine, Gea plugin, and node compatibility. Their command lists are empty for now. The published npm artifacts used by the static API stage are not sufficient evidence to infer the original source build commands, compiler versions, target triples, generated-source steps, or platform flags. Running guessed npm scripts would also execute package-controlled code.

Therefore the initial plan intentionally reports `not_run`. The next setup task is to establish, for each package, the exact source revision corresponding to the published artifact and a reproducible build context. Prefer:

1. source commit identity tied to the published artifact (or explicitly record that the relation is unknown);
2. the repository's documented local build command and lockfile;
3. exact compiler/build-tool versions;
4. target triple, standard library/sysroot, macros, include paths, and relevant flags for native builds;
5. explicit generated-source prerequisites and expected outputs.

For C/C++, prefer a captured `compile_commands.json` and invoke Clang/compiler commands with their original arguments. For TypeScript, use the package's actual build tsconfig and pinned TypeScript toolchain. Do not equate the TypeScript declaration smoke check with a production build.

## Evidence boundaries

Build validation is not link validation. A future link stage should record the exact object/static/shared libraries, linker executable, target, flags, and unresolved symbols. Runtime tests should be a separate stage with explicit test commands and environment/target context.

The project must preserve the distinction between `constraints_satisfied`, `static_api_passed`, `build_passed`, link evidence, and test evidence. No earlier stage should be promoted based on a later stage that was not run.
