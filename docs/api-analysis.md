# Static API analysis

## Goal

Check whether the APIs that a selected consumer package version actually uses are provided by the selected dependency package versions.

This stage follows dependency constraint solving. It must not compare every symbol in two packages or treat every API change as a compatibility failure. An unused provider API removal is not evidence that a particular consumer breaks; a consumer reference to a removed or incompatible declaration is.

The result is evidence for one exact package set and target profile. It is not a general compatibility guarantee.

## Findings from the current GeaStack package inventory

The first-party packages expose more than one API surface:

- `@geastack/core` publishes TypeScript declarations/runtime entry points and C/C++ headers under `include/`, alongside C/C++ implementation files.
- `@geastack/engine` publishes TypeScript component declarations/implementations and C++ implementation files.
- `@geastack/geatsc-plugin-gea` publishes generated TypeScript JavaScript and declaration files under `dist/`.
- `@geastack/compiler` is primarily TypeScript and ships its compiled `dist/` surface plus selected C++ runtime headers/sources.
- `@geastack/node-compat` publishes JavaScript/TypeScript-oriented plugin and runtime files.

Therefore one parser cannot represent the whole GeaStack API surface. The analyzer needs language-specific frontends that emit a common finding format.

## Scope for v1

### Included

1. TypeScript module and declaration compatibility.
2. C and C++ source-level API compatibility for configured translation units.
3. Package export-map and subpath resolution.
4. Target-specific preprocessing/compilation context.
5. Diagnostics that point to the consumer reference and the provider declaration or missing export.
6. Explicit `not_run` / `partial` results when required source, artifact, or toolchain inputs are unavailable.

### Not claimed by v1

- Binary ABI compatibility across compiler versions, standard libraries, architectures, or build flags.
- Runtime semantic equivalence.
- Thread-safety, performance, ownership, or behavioral guarantees.
- Compatibility for source files or targets not included in the analysis plan.
- Proof that an npm tarball came from a particular Git tag merely because versions match.

ABI and runtime checks belong to later integration-validation stages.

## Input identity and artifact acquisition

The analyzer must consume the exact selected package versions from a solver result. It must not silently substitute a repository default branch or the newest npm version.

For each selected package, acquire the published npm tarball for the exact version and require a supported SHA-2 SRI value from npm metadata. The implementation prefers SHA-512, verifies bytes before extraction, rejects malformed stronger integrity tokens, archive path traversal, links and special files, checks the extracted manifest name/version, and creates a local node_modules view without running package scripts. External npm packages are stored under a separate `_external/` tree and recorded separately from solver-selected GeaStack packages. Their runtime dependencies, required peer dependencies, and host-compatible `optionalDependencies` are recursively resolved. Optional packages are selected against the acquisition host's OS, CPU, and (when detectable) libc using the package manifest's `os`, `cpu`, and `libc` fields. Platform-incompatible optional packages are recorded as skipped rather than unresolved; the selected host platform and skipped package records are preserved in the artifact manifest. Optional peer dependencies remain uninstalled, matching npm's optional-peer semantics. The v1 resolver requires one version to satisfy all observed ranges for a package name; it does not emulate npm nested multi-version installation, so conflicting ranges remain explicitly unresolved and keep the result partial. The experimental nested install-tree resolver is currently intended for integration validation only; static API analysis rejects install-tree manifests until it can consume their per-instance external roots and provenance correctly. Preserve:

- package name and version;
- tarball URL and npm integrity/hash;
- solver result SHA-256 identity;
- extraction path and package export metadata;
- analyzer/tool versions and configuration hashes.

The collector's Git tag and commit evidence remains useful source provenance, but a tag is not a substitute for the published artifact. Each acquisition generation is immutable after publication; old generations are retained until an operator can safely prune them after checking all manifests and active consumers. If the tarball cannot be acquired or verified, report that limitation and do not label the artifact-based API check as passed.

Consumer analysis also needs the consumer's source translation units. Prefer the exact source package contents associated with the selected artifact when they are shipped. If build inputs are not shipped, use a separately acquired source checkout only when its relation to the selected package artifact is explicitly recorded. An unmatched or ambiguous tag must not be silently treated as the selected package source.

## Frontends

### TypeScript

The TypeScript frontend uses the TypeScript compiler API/type checker rather than regular expressions or a handwritten declaration parser. It accepts either a package-local tsconfig.json or explicit declaration/source entrypoints with compiler options. External npm dependencies are resolved from the solver-reported ranges, acquired as exact versions from the official registry, and verified independently from selected GeaStack artifacts.

- Resolve imports using the selected package's `exports`, `types`, `typesVersions`, and supported package subpaths.
- Use the consumer's actual `tsconfig.json` options, especially `module`, `moduleResolution`, `lib`, `types`, `paths`, `conditions`, and JSX settings. Do not impose one global module or ambient-library environment on every package.
- Use `moduleResolution: "Bundler"` only for declaration surfaces intended for bundler-based consumers; it permits extensionless relative imports and still honors package `exports`. Use `NodeNext` when validating Node.js ESM consumers, because it deliberately rejects extensionless ESM imports.
- Model custom platform declarations explicitly. The Gea engine artifact's `@geastack/core` declarations define Gea-specific browser-like globals (including `Navigator` members) and canvas contracts. Including TypeScript's default `lib.dom.d.ts` creates duplicate/incompatible ambient declarations unrelated to the selected package graph. The engine plan therefore uses `lib: ["ES2022"]` and `types: []`, while keeping `skipLibCheck: false`; this avoids importing the host DOM model rather than suppressing declaration checking.
- Type-check consumer references against the selected provider declarations.
- Include re-exports and declaration-only entry points.
- Do not count provider declarations that are not reachable through the package's declared public entry points as public API unless the consumer explicitly imports an allowed package subpath.
- Keep unresolved external packages distinct from GeaStack internal package references. Unresolved third-party imports are reported as API_EXTERNAL_MODULE_NOT_ANALYZED warnings and make the result partial, not an internal API failure. A third-party module that happens to resolve from the host environment is still unverified unless it belongs to the consumer artifact or a selected provider artifact. A tsconfig path alias must not shadow a selected internal package with a local stub.

A missing export, unresolved module/subpath, incompatible type, or changed callable/member signature used by a consumer is a finding. An unused declaration difference is not.

### C and C++

Use Clang semantic analysis with the real compilation context.

- Prefer `compile_commands.json` generated by the package's supported build system.
- Preserve compiler executable, language standard, target triple, sysroot, include paths, macro definitions/undefinitions, forced includes, and relevant flags.
- Analyze actual consumer translation units, including the headers they include.
- Resolve included files to the selected provider package artifact and record the owning package.
- Use Clang AST/source locations for semantic references and diagnostics.
- Treat `UsingShadowDecl` as a reference to its canonical `target` declaration; do not inventory the using-alias itself as an independent provider symbol.
- Record C++ base-class specifiers as inheritance dependencies, including access and virtual-inheritance metadata. Do not attribute a base type to a provider by its printed type name alone; without a stable declaration identity it remains unresolved.
- Follow semantic declaration references nested inside Clang `TemplateArgument` type nodes (for example, a `RecordType` nested under a `PointerType`) and preserve the referenced type node's printed type. This captures provider type arguments when Clang exposes a declaration ID; do not infer ownership from the outer specialization's printed type when no declaration identity is present.
- Resolve Clang `ConceptReference` nodes through their declaration ID to the corresponding `ConceptDecl`. This captures named concepts used in template constraints when the AST dump includes the reference node. Function-template calls continue to resolve through their instantiated `FunctionDecl` references and stable mangled identities; do not synthesize a specialization identity from its display name or printed type. Clang's JSON traversal may instead emit only a `ConceptSpecializationExpr` and its implicit specialization declaration, without the named concept's declaration ID. In that shape, retain an unresolved reference so the consumer API comparison cannot silently pass. The same conservative handling applies to constrained template parameters and trailing requires-clauses; do not infer the concept owner from the constraint's boolean type, source spelling, or template arguments.
- Traverse the requirement subtrees of `RequiresExpr` explicitly: type requirements, simple requirements, compound requirements (including immediately declared return-type constraints), and nested requirements. Resolve declaration-backed type nodes and expression references within those subtrees using their declaration IDs. A requirement's printed source text or satisfaction flag is not a substitute for semantic references; if Clang does not emit a declaration identity, leave ownership unresolved rather than inferring it.
- Treat conditional-compilation branches as distinct target/configuration contexts; do not assume one build covers all macros or platforms.
- Resolve cross-translation-unit references only through stable Clang mangled identities. Do not infer template-specialization or overload identity from a name and printed type alone; references without a stable identity remain unresolved or uncomparable.
- Check all declarations sharing a mangled identity for ownership and signature conflicts, including references already resolved by a local AST declaration ID. A conflicting declaration in another translation unit makes the reference ambiguous rather than allowing the local resolution to hide the conflict.

#### GeaStack integration candidate and current blocker

The first concrete native package pair is `@geastack/core` consuming `@geastack/host`'s C++ interfaces. In the public `geastack/core` repository, the host package ships implementation files under `packages/host/host/` and headers under `packages/host/include/`; its package manifest declares `@geastack/core` as a dependency. The repository's `packages/core/test/run-rtc-tests.sh` exercises these interfaces with C++20 and the host/core include directories, and defaults `CXX` to `clang++`.

That test driver invokes the compiler directly rather than producing a `compile_commands.json`. It also lives in the source repository: `packages/core/test/` is not part of the published `@geastack/core` package file set. Therefore it must not be presented as an artifact-contained consumer or copied into an artifact without provenance. A real integration run needs an explicit source-checkout identity (repository, commit, package subdirectory and manifest version), a captured compilation database, filtering to consumer-owned translation units, and include-path remapping so provider headers resolve from the exact acquired npm artifact rather than an unrelated working-tree copy. Until that source-checkout provenance path exists, the starter Clang plan remains empty rather than claiming an artifact-backed result.

A translation unit that compiles against the selected provider headers is evidence that the references in that translation unit are source-compatible under that exact context. It does not establish ABI or link compatibility. Missing compile commands, unsupported compiler flags, or unavailable target toolchains produce `not_run` or `partial`, not a pass.

Tree-sitter may later provide fast syntax indexing or fallback inventory, and Universal Ctags may help symbol navigation. Neither is sufficient to declare semantic compatibility.

## Analysis plan

The analyzer should receive an explicit plan rather than guessing which files represent a package's public API.

A plan identifies:

- selected package set and solver output;
- consumer package;
- source/artifact root for that consumer;
- TypeScript projects to check;
- C/C++ compilation database(s);
- target profile(s);
- package-to-artifact mappings and include ownership rules;
- ignored/generated paths, with reasons.

The initial GeaStack plan should start with `@geastack/engine`, `@geastack/geatsc-plugin-gea`, and `@geastack/compiler` as consumers of their selected internal dependencies. Expand only after the first results demonstrate that the required build contexts can be reproduced.

Do not infer all consumers from dependency declarations alone. Source imports/includes are the evidence of actual API use; package manifests are used to resolve package identity and versions.

## Common result format

Each analysis run should record:

- `schema_version`;
- `status`: `static_api_passed`, `failed`, `partial`, or `not_run`;
- exact selected package versions and artifact integrity values;
- consumer package and target profile;
- frontend and toolchain versions;
- input configuration hashes;
- analyzed files and skipped files with reasons;
- diagnostics sorted deterministically.

Each diagnostic should contain:

- stable diagnostic code and severity;
- consumer package/version and source location;
- provider package/version, when known;
- referenced module, include, symbol, or declaration;
- concise expected/actual information;
- frontend and target context.

The top-level status is `static_api_passed` only when every required analysis in the declared plan ran successfully and found no blocking mismatch. If any required target or file was skipped, the result cannot be promoted to a complete pass. A non-blocking warning may coexist with a pass only when its scope and policy are explicit.

## CLI and module boundary

Keep this stage separate from collection, graph building, and solving:

- `src/api-analysis/artifacts.js` — exact npm tarball acquisition, SHA-2 integrity verification, safe extraction, and local package links.
- `src/api-analysis/typescript.js` — TypeScript compiler API frontend and normalized diagnostics.
- Future `src/api-analysis/clang.js` — Clang frontend for C/C++ translation units.
- `npm run acquire-artifacts` — local artifact acquisition entry point.
- `npm run analyze-api` — local TypeScript analysis entry point.

The CLI must fail clearly when a required tool is missing. It must never silently downgrade a semantic check to regex matching.

## Incremental analysis and caching

Cache a frontend result only when all relevant inputs match:

- consumer and provider artifact integrity;
- consumer source identity;
- compilation database or TypeScript configuration hash;
- compiler/frontend version;
- target triple, macros, include paths, and other compilation options;
- analyzer version and policy configuration.

When a provider changes, reanalyze consumers that actually reference changed declarations or headers. When a consumer changes, invalidate that consumer's result. Keep complete-set validation separate from pairwise cached results.

## Rollout

1. Validate artifact acquisition and TypeScript checks against real GeaStack package tarballs and consumer plans.
2. Add source-checkout identity support when implementation sources are not included in published artifacts.
3. Extend external dependency resolution to npm-compatible nested multi-version layouts and platform-conditional optional dependencies; the current v1 resolver conservatively reports conflicting ranges as unresolved.
4. Implement Clang checks using real compilation databases for C/C++ consumers.
5. Add regression fixtures for removed exports, incompatible types/signatures, missing headers, macro-dependent declarations, and unused API changes.
6. Record static evidence separately from build/link/test evidence and expand the package/target matrix only when local commands and toolchains are reproducible.

## Safety of conclusions

A clean API analysis means only that the analyzed consumer references resolved under the recorded frontend and target contexts. It does not prove that all package consumers, platform variants, ABI boundaries, builds, links, or runtime behaviors are compatible.

## Implemented local workflow

Install the TypeScript development dependency:

~~~sh
npm install
~~~

Acquire exact packages selected by the solver. Each run is written to a fresh immutable generation under the requested output directory; the artifact manifest points to the completed generation and previous generations remain available to existing readers. The command verifies the npm dist.integrity value and does not execute package lifecycle scripts:

~~~sh
npm run acquire-artifacts -- \
  --solution data/solutions/latest-engine.json \
  --output data/artifacts/latest-engine \
  --manifest-output data/artifacts/latest-engine.json
~~~

The repository test command is intentionally scoped to `test/*.test.js`; downloaded package artifacts under `data/artifacts/` are inputs, not test-discovery roots. The engine TypeScript project also sets `jsx: "preserve"` because its declaration entrypoint resolves component imports to published `.tsx` implementation files. This enables TypeScript to inspect those imports without selecting a JSX runtime transform.

The repository includes an initial plan at `config/api-analysis.json`. It checks the published declaration entrypoints for:

- `@geastack/engine` — `components/index.d.ts` (bundler resolution; ES2022 standard library only, because the selected Gea runtime declarations provide their own platform globals)
- `@geastack/geatsc-plugin-gea` — `dist/index.d.ts`
- `@geastack/compiler` — `dist/compiler.d.ts`

This is deliberately a declaration-surface smoke check, not a claim that every implementation source file or consumer integration has been checked. External artifacts are recorded separately from selected GeaStack artifacts; imports resolved from their verified roots are marked `external_verified`. Any dependency that cannot be resolved to one exact version, downloaded, integrity-checked, or safely extracted remains unverified and makes the result `partial`.

To run the initial plan against a solver result:

~~~sh
npm run analyze-api -- \
  --solution data/solutions/latest-engine.json \
  --artifacts data/artifacts/latest-engine.json \
  --plan config/api-analysis.json \
  --output data/api-analysis/latest-engine.json
~~~

A project can also point at a package-local tsconfig:

~~~json
{
  "schema_version": 1,
  "consumers": [
    {
      "package": "@geastack/engine",
      "typescript_projects": ["tsconfig.json"]
    }
  ]
}
~~~

Or check selected published declaration entrypoints directly when a package does not ship its build configuration:

~~~json
{
  "schema_version": 1,
  "consumers": [
    {
      "package": "@geastack/engine",
      "typescript_projects": [
        {
          "entrypoints": ["dist/index.d.ts"],
          "compiler_options": {
            "module": "NodeNext",
            "moduleResolution": "NodeNext"
          }
        }
      ]
    }
  ]
}
~~~

The declaration path above is illustrative. Use the actual types, typings, or exports declaration path from the extracted package.json. Artifact acquisition creates a local node_modules view of the selected package set so TypeScript can resolve internal package imports. External npm packages are acquired separately from the solver-selected GeaStack packages. Only packages resolved to those integrity-verified external artifact roots count as `external_verified`. Host-installed packages outside the recorded artifact roots remain unverified. Optional peer dependencies are not installed. Host-compatible `optionalDependencies` are acquired using the acquisition host's OS/CPU/libc metadata; incompatible optional packages are recorded under `external_skipped` and surfaced by integration reports. This is host-platform selection, not cross-compilation target selection. Any unresolved external dependency remains visible in the artifact manifest and keeps the analysis partial. Platform-incompatible optional dependencies are visible separately and do not by themselves make the result partial.

Run the TypeScript frontend:

~~~sh
npm run analyze-api -- \
  --solution data/solutions/latest-engine.json \
  --artifacts data/artifacts/latest-engine.json \
  --plan config/api-analysis.json \
  --output data/api-analysis/latest-engine.json
~~~

The first implementation validates configured TypeScript projects and declaration entrypoints from the exact published artifacts. It does not yet acquire a separate Git source checkout when consumer implementation sources are absent from the npm tarball, and it does not implement C/C++ analysis. Missing project inputs produce not_run or partial; unresolved external dependencies produce partial; internal missing exports and type errors produce failed.

### Initial real-artifact run: interpretation

The first local run against the solver-selected set (`@geastack/engine@0.1.33`, `@geastack/core@0.1.66`, `@geastack/compiler@1.0.69`, `@geastack/geatsc-plugin-gea@0.1.28`) exposed configuration/environment mismatches as well as one unresolved external module:

- The engine declaration entrypoint uses extensionless relative imports. The first plan incorrectly forced NodeNext resolution, which reports TS2834/TS2835. The corrected plan models the engine's bundler-oriented declaration surface with `module: ESNext` and `moduleResolution: Bundler`. This is not a claim of Node.js ESM declaration compatibility; a separate NodeNext profile would intentionally retain those findings until the package declarations are Node-compatible.
- The core artifact declares Gea platform globals that overlap TypeScript's built-in DOM library. Loading both environments produced TS6200/TS2430 and apparent TS2717 conflicts for `Navigator.mediaDevices` and `Navigator.geolocation`. The engine plan now uses `lib: ["ES2022"]` and `types: []` so the custom Gea declarations are checked without merging the unrelated default DOM globals. `skipLibCheck` remains false, so genuine declaration errors are not blanket-suppressed.
- The compiler declaration graph imports the package-private `#typescript` specifier, which resolves to the compatibility repository's installed TypeScript package rather than one of the selected npm artifacts. This remains explicitly unverified and makes the compiler project/top-level result partial. It is not evidence that `dist/semantics/package-sources.d.ts` itself is outside the compiler tarball; that file is the importer. The missing artifact is the external TypeScript dependency.

The local rerun is required to confirm whether the engine's TS2717 and DOM-related diagnostics disappear under the corrected target context. A clean result under this plan is still only a bundler/Gea-runtime declaration-surface check.

~~~
npm run acquire-artifacts -- --solution <file> --output <directory>
npm run analyze-api -- --solution <file> --artifacts <file> --plan <file> --output <file>
~~~


### Clang C/C++ frontend

The initial Clang frontend is available through:

```sh
npm run analyze-clang -- \
  --solution data/solutions/latest-engine.json \
  --artifacts data/artifacts/latest-engine.json \
  --plan config/clang-analysis.json \
  --output data/api-analysis/clang-latest.json
```

The plan uses paths relative to each selected consumer artifact. Each configured compilation database, working directory, and source file must resolve inside that artifact after symlink resolution; lexical path checks alone are not sufficient. The frontend prefers the `arguments` array from `compile_commands.json`; it accepts the `command` string as a fallback. It retains the compiler arguments, target, language standard, include paths, macros, forced includes, and other semantic flags while removing output/dependency-generation switches and adding `-fsyntax-only`. The compiler executable recorded in the compilation database is used unless `--clang` or a per-database `compiler` override is supplied.

Example plan:

```json
{
  "schema_version": 1,
  "consumers": [
    {
      "package": "@geastack/engine",
      "compilation_databases": [
        {
          "path": "build/compile_commands.json",
          "directory": "."
        }
      ]
    }
  ]
}
```

A database must be generated for the exact source tree and target profile being analyzed. Do not reuse a compilation database generated from another checkout or build configuration. The frontend performs syntax/semantic compilation of configured translation units. Set `extract_ast: true` on a compilation-database entry to run a second Clang invocation with `-Xclang -ast-dump=json`; the result contains a conservative declaration inventory and references whose target declarations Clang exposes in the same translation unit. Provider ownership is assigned only when a declaration location falls under a selected package artifact root. References whose target cannot be mapped remain explicitly unresolved. The analyzer merges extracted translation units into a conservative reference graph. Cross-translation-unit edges are resolved only when Clang provides a stable mangled symbol identity; same-translation-unit declaration IDs are used for local resolution. Unmangled references remain unresolved rather than being guessed from names or types, and conflicting provider ownership is marked ambiguous. The graph feeds a `consumer_required_api` inventory: this records only provider symbols actually referenced by the analyzed consumers, their observed Clang declaration kind/type, and the consumer locations. If separate translation units report conflicting signatures for the same provider symbol, the inventory retains the first observed signature only as provisional evidence and marks the conflicting observation `uncomparable`; the comparison therefore cannot report a clean compatibility result. It is not the provider's complete public API and does not classify declarations as public or private. The exported `compareClangConsumerApiSurfaces(previous, current)` helper compares inventories from equivalent consumer/target profiles and reports removed symbols, changed observed signatures, and additions. It requires a prior inventory as a baseline; a single run cannot establish API compatibility against an earlier provider version. References that resolve to a provider but lack a stable symbol identity are listed as `uncomparable`, not falsely marked unresolved. This comparison is source/API evidence only, not an ABI or link compatibility verdict. Compiler diagnostics are normalized into the common finding shape, and missing databases, missing source files, unavailable compilers, AST parse failures, or timeouts remain `not_run`/partial rather than being treated as success. A nonzero compiler exit is a failed check.

Use `--clang` to select a Clang-compatible compiler executable and `--timeout-ms` to set the per-invocation timeout. AST extraction is opt-in because it performs a second compiler invocation and may produce large output. The compiler must support the flags emitted by the configured build system. MSVC-specific command lines may require a clang-cl profile; the frontend does not silently translate arbitrary compiler flags.

The AST report also embeds a comparison profile in its `consumer_required_api` inventory. It records the selected consumer package versions, normalized compilation-database fingerprints, the compiler executables recorded by those databases, and any explicit compiler override. The raw database SHA-256 is still retained separately in the report. The profile fingerprint rewrites paths inside selected package artifacts to package-relative identities, so a fresh immutable artifact-acquisition directory does not by itself make an otherwise identical build profile incomparable; external toolchain and SDK paths remain part of the identity. The compiler executable path is recorded, but its version is not probed; use the same compiler toolchain version when producing both reports. Clang's JSON AST dump is an implementation-oriented representation rather than a stable interchange schema, so pin the Clang release/build as part of that requirement and revalidate fixtures when upgrading it. Provider versions are intentionally not part of this identity because comparing provider versions is the purpose of the baseline check. A comparison is rejected as `incomparable` when these profiles differ; do not force comparisons across different consumers, compile configurations, or target contexts.

Save a complete report from the earlier provider version as the baseline, then compare it with a report generated using the newer provider artifacts and the same consumer/target profile:

~~~sh
npm run compare-clang-api -- \
  --baseline data/api-analysis/clang-baseline.json \
  --current data/api-analysis/clang-current.json \
  --output data/api-analysis/clang-comparison.json
~~~

The command requires complete AST extraction in both reports. It returns `failed` when a required symbol is removed or its observed declaration signature changes, `compatible` only when no such change exists and both inventories have zero unresolved and uncomparable references, and `inconclusive` when unresolved or uncomparable references remain. A profile mismatch returns `incomparable`. An added required symbol is informational. These outcomes are evidence about the analyzed consumer-required source API only; they do not establish ABI, linking, or runtime compatibility.

The starter `config/clang-analysis.json` intentionally has no consumers configured. Add a consumer only after its exact source artifact and reproducible compilation database are available. An empty plan cannot produce a passing result.
