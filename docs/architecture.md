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

The important comparison is consumer-to-provider compatibility:

1. Parse each consumer in its actual compilation context.
2. Identify references/includes that cross package boundaries.
3. Resolve those references against the selected provider version.
4. Check declarations, definitions, types, namespaces, templates, inheritance, enums, macros, and relevant conditional-compilation branches.
5. Report unresolved or incompatible references with source locations and confidence.

Use libclang/Clang tooling as the semantic C/C++ analysis foundation where compile commands and toolchain support are available. Tree-sitter can provide fast syntax-level indexing or fallback parsing. Universal Ctags is useful for symbol indexing, but is not sufficient for semantic compatibility decisions.

Do not compare every exported symbol pair indiscriminately. Unused API changes should not automatically invalidate a set. Conversely, do not assume that only public APIs matter: if a package consumes an internal header or implementation detail, that dependency must be represented.

### 5. Integration validation

For each selected target profile, attempt the real package build/link/test workflow. Preserve the exact:
- package versions and lockfile;
- source tag/commit SHA;
- published artifact integrity;
- operating system and architecture;
- compiler/linker and versions;
- relevant build flags, macros, include paths, and generated configuration;
- commands and test results.

A missing CI run is not a pass. Local runs can produce evidence too, provided their environment is recorded.

### 6. Incremental analysis

Cache results by immutable inputs. When a package version changes:
- identify changed files and API fingerprints;
- find consumers of affected declarations/references;
- reanalyze the affected dependency slice;
- invalidate only results whose inputs changed.

A complete candidate set still needs global consistency checks. Pairwise compatibility alone does not prove that a larger transitive set is compatible.

## Suggested implementation boundaries

Keep collection, dependency solving, static analysis, validation, and registry storage as separate modules with stable JSON interchange formats. This allows early stages to be implemented and tested locally without requiring a working hosted CI system or the complete Clang toolchain.
