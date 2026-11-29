# Architecture

## Design principles

- Analyze complete package sets, not isolated "latest" versions.
- Treat published package artifacts and Git source tags as separate inputs until their correspondence is verified.
- Use constraints to prune candidates before expensive analysis.
- Compare APIs that consumers actually use; do not reject a set merely because unrelated symbols differ.
- Keep target-specific compilation contexts explicit.
- Make every conclusion reproducible from immutable source and artifact identifiers.
- Distinguish "not checked" from "failed".

## Pipeline

### 1. Source and artifact collection

For each tracked repository/package, collect:

- repository URL and default branch;
- Git tags, tag commit SHA, and release metadata;
- package name and published versions;
- published artifact identity (for npm, tarball URL and integrity/hash);
- package manifests and build metadata.

A Git tag is not automatically equivalent to an npm package. Packaging may generate files, omit source files, run build steps, or publish content that differs from the tag tree. The collector must retain both identities and report whether the correspondence was established.

### 2. Dependency graph

Represent each package version as a node. Represent dependencies as directed, version-constrained edges.

Keep distinct:
- runtime dependencies;
- peer dependencies;
- optional dependencies;
- development/build dependencies;
- source-level includes or other cross-repository references discovered during analysis.

Do not assume package versions across repositories share a common version number or release cadence.

### 3. Candidate generation

Use a constraint solver (SAT/SMT or an equivalent constraint engine) to find package sets satisfying declared dependency ranges and project-level constraints.

Avoid generating the full Cartesian product. Prefer:
- known release cohorts when supported by release metadata;
- the newest eligible versions;
- versions around dependency/API changes;
- previously passing sets as regression baselines;
- incremental exploration when a package changes.

A solver result means only that the encoded constraints are satisfiable. It does not prove source, ABI, build, or runtime compatibility.

### 4. Static API analysis

The analysis is consumer-to-provider, not a wholesale comparison of exported symbol lists.

1. Acquire the exact selected npm artifacts and verify their integrity.
2. Identify the consumer source files and actual target/build contexts.
3. Resolve imports, package subpaths, and C/C++ includes to selected provider artifacts.
4. Check only references made by the consumer, including references to internal headers when they are actually consumed.
5. Report mismatches with source locations, package identities, frontend/toolchain versions, and target context.

GeaStack has multiple relevant language surfaces. Use the TypeScript compiler API/type checker for TypeScript imports and declarations. Use Clang semantic analysis for C and C++ translation units with their real compilation commands, include paths, macro definitions, language standard, and target triple. Do not use regex or a symbol indexer as the semantic authority.

Missing artifacts, source inputs, compile commands, or toolchains must result in `not_run` or `partial`, never an implicit pass. A successful static check does not establish ABI, linking, or runtime compatibility.

See [Static API analysis](api-analysis.md) for the input plan, artifact identity, frontends, report schema, and rollout.

### 5. Integration validation

For each selected target profile, attempt the real package build/link/test workflow. Preserve the exact:
- package versions and lockfile;
- source tag/commit SHA;
- published artifact integrity;
- operating system and architecture;
- compiler/linker and versions;
- relevant build flags, macros, include paths, and generated configuration;
- commands and test results.

The local `validate-builds` runner executes only explicitly configured commands against exact acquired package artifacts; it does not infer or run npm lifecycle scripts. It is not a sandbox, so configured build tools must be trusted. Targets without a reproducible source/build context remain `not_run`. Link validation and runtime tests are separate future evidence stages. A missing CI run is not a pass. Local runs can produce evidence too, provided their environment is recorded.

See [Build validation](build-validation.md) for the command plan, execution boundaries, result statuses, and initial GeaStack targets.

### 6. Incremental analysis

Cache results by immutable inputs. When a package version changes:
- identify changed files and API fingerprints;
- find consumers of affected declarations/references;
- reanalyze the affected dependency slice;
- invalidate only results whose inputs changed.

A complete candidate set still needs global consistency checks. Pairwise compatibility alone does not prove that a larger transitive set is compatible.

## Suggested implementation boundaries

Keep collection, graph building, solving, static analysis, integration validation, and registry storage as separate modules with stable JSON interchange formats. Each stage should be runnable locally and should preserve explicit evidence for its exact inputs. This allows early stages to be implemented and tested without hosted CI or a complete platform toolchain.


## Artifact integration validation

Artifact integration validation materializes the exact selected internal and verified external npm artifacts into a dedicated consumer workspace, then compiles declared TypeScript consumer projects and runs explicit runtime smoke commands. It does not run npm installation or lifecycle scripts. Its evidence is limited to the configured consumer fixture; native compilation/linking and source reproducibility remain separate stages. See [integration validation](integration-validation.md).
