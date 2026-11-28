# Compatibility evidence model

Compatibility is not a single boolean. Every package set must carry evidence describing exactly what was checked.

## Evidence levels

| Level | Meaning | Does not establish |
|---|---|---|
| `constraints_satisfied` | Declared package/version constraints resolve for the selected set | API, build, or runtime compatibility |
| `static_api_passed` | Configured source/API checks found no known consumer/provider mismatch | Complete compiler, linker, ABI, or runtime correctness |
| `build_passed` | The recorded target configuration built and linked successfully | Runtime behavior on other targets |
| `tests_passed` | The recorded test suite passed in the recorded environment | Untested platforms, configurations, or behaviors |
| `failed` | A specific check failed; retain the stage and diagnostic | That every other package set is incompatible |
| `not_run` | The stage was not executed | Any positive or negative compatibility conclusion |

## Required identity

A result should identify:

- every package name and exact version;
- source repository, tag, and commit SHA where available;
- published artifact URL and integrity/hash where applicable;
- lockfile or resolved dependency graph;
- target OS, architecture, and build profile;
- compiler/toolchain and relevant versions;
- check stage, command, timestamp, and result;
- logs or stable references to diagnostics.

## Status wording

Use wording such as:

- **Constraint-valid** — dependency constraints were satisfied.
- **Static-checked** — static API checks passed.
- **Build-verified (target)** — build/link passed for the named target.
- **Test-verified (target)** — the named test suite passed for the named target.

Avoid an unqualified "compatible" label. A result verified on Linux with one compiler must not imply verification on Windows, macOS, or Web.

## CI and manually-run checks

Hosted CI is optional. A developer may run the same documented validation command locally and submit the resulting evidence. The system should record provenance and should not silently treat a missing workflow run as success.
