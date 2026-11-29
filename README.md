# GeaStack Compatibility

A community-maintained compatibility registry and analysis toolkit for GeaStack packages.

The goal is to identify **known-compatible package version sets**, not merely list the latest version of each package independently.

> This is an independent community project. It is not an official GeaStack compatibility guarantee.

## Why this exists

GeaStack packages can evolve together. Updating one package at a time may produce a version combination whose dependencies resolve but whose C/C++ APIs no longer agree. A useful compatibility record therefore needs to describe a complete package set and the evidence collected for that exact set.

## Project approach

The analyzer is designed as a staged pipeline:

1. **Collect sources** — discover Git tags/releases and published package artifacts.
2. **Build dependency constraints** — extract package dependencies and version ranges.
3. **Solve dependency constraints** — use propagation and backtracking to select a dependency-consistent candidate set without enumerating the Cartesian product of every package version.
4. **Check API consistency** — analyze the APIs actually consumed across package boundaries.
5. **Validate integrations** — build, link, and run tests where an execution environment is available.
6. **Publish evidence** — record exact versions, source commits, artifact identities, targets, toolchains, and validation outcomes.

Static analysis is a filter, not a substitute for building and running software. A candidate must never be labelled fully verified merely because dependency or API checks passed.

## Collection cadence

The intended inventory refresh cadence is weekly. Each run should collect the current Git tags/releases and all published npm versions, while compatibility checks should focus on the latest release set and selected historical versions rather than the full Cartesian product. Historical inventory snapshots are retained locally so changes can be compared over time.

The first collector is local-first and does not require GitHub Actions. See [Source collection](docs/source-collector.md) for setup and operation.

## CI availability

The project must remain useful without hosted CI. Collection, solving, and static analysis should be runnable locally. Integration validation should also have a documented local entry point. Hosted automation can be added later; it is not a prerequisite for development or for recording manually-run evidence.

## Initial scope

The source inventory covers first-party publishable GeaStack packages across the framework, compiler, tooling, and platform repositories. Analysis should still proceed incrementally, beginning with `geastack/core` and its direct consumers before expanding to the full package graph. The maintained source list is in [config/sources.json](config/sources.json); its discovery policy and manifest survey are documented in [Initial source survey](docs/initial-source-survey.md).

## Documentation

- [Architecture](docs/architecture.md)
- [Evidence model](docs/evidence-model.md)
- [Initial source survey](docs/initial-source-survey.md)
- [Source collection](docs/source-collector.md)
- [Dependency graph](docs/dependency-graph.md)
- [Dependency constraint solver](docs/constraint-solver.md)
- [Static API analysis](docs/api-analysis.md)
- [Build validation](docs/build-validation.md)
- [Artifact integration validation](docs/integration-validation.md)

## Status

Initial scaffolding, local source collector, dependency graph builder, and first constraint solver are implemented. The first local API-analysis slice acquires exact npm artifacts with SHA-2 integrity verification and checks configured TypeScript projects/declaration entrypoints. An artifact-integration runner now materializes verified npm packages into a dedicated consumer workspace, compiles the configured TypeScript fixture, and runs explicit runtime import smoke checks without invoking npm lifecycle scripts. A separate explicit-command build runner is available; its initial GeaStack targets intentionally remain `not_run` until exact npm `gitHead` source revisions and reproducible build contexts are established. The source collector now retains npm `gitHead` metadata; the selected five package versions all correlate to their exact tag commits. The five source build contexts now record lockfiles, compiler versions, build-script side effects, and consumer-build blockers. A separate `validate-source-builds` stage checks exact `gitHead` source commits in disposable checkouts and runs explicit TypeScript/architecture checks without npm lifecycle scripts. C/C++ semantic API analysis, source-checkout acquisition, and link/runtime validation remain future work. No package set is currently certified by this repository.
