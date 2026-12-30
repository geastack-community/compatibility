import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { stat } from "node:fs/promises";

function isWithin(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function flattenMessage(ts, diagnostic) {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
}

function diagnosticRecord(ts, diagnostic, consumer, consumerRoot, providerRoots) {
  const file = diagnostic.file?.fileName ?? null;
  const matchedProvider = file
    ? providerRoots.find((item) => item.paths.some((root) => isWithin(root, file)))?.package ?? null
    : null;
  const provider = matchedProvider === consumer ? null : matchedProvider;
  const position = file && diagnostic.start !== undefined
    ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
    : null;
  return {
    code: `TS${diagnostic.code}`,
    severity: diagnostic.category === ts.DiagnosticCategory.Error ? "error" : "warning",
    consumer_package: consumer,
    provider_package: provider,
    file: file ? (isWithin(consumerRoot, file)
      ? relative(consumerRoot, file).split(sep).join("/")
      : file) : null,
    line: position ? position.line + 1 : null,
    column: position ? position.character + 1 : null,
    message: flattenMessage(ts, diagnostic)
  };
}

function collectModuleSpecifiers(ts, sourceFile) {
  const found = [];
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) {
      found.push(node.moduleReference.expression.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)) {
      found.push(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return [...new Set(found)].sort(compareText);
}

function providerForPath(file, providers, consumerPackage) {
  const matched = providers.find((provider) =>
    provider.paths.some((root) => isWithin(root, file))
  )?.package ?? null;
  return matched === consumerPackage ? null : matched;
}

function projectSortKey(project) {
  return typeof project === "string" ? project : JSON.stringify(project);
}

async function makeProject(ts, consumerRoot, projectSpec) {
  if (typeof projectSpec === "string") {
    const configPath = resolve(consumerRoot, projectSpec);
    if (!isWithin(consumerRoot, configPath)) {
      throw new Error(`TypeScript project path escapes consumer artifact: ${projectSpec}`);
    }
    const info = await stat(configPath).catch(() => null);
    if (!info?.isFile()) return { missing: true, project: projectSpec };
    const configRead = ts.readConfigFile(configPath, ts.sys.readFile);
    if (configRead.error) return { errors: [configRead.error], project: projectSpec };
    const parsed = ts.parseJsonConfigFileContent(
      configRead.config,
      ts.sys,
      resolve(configPath, ".."),
      { noEmit: true },
      configPath
    );
    return {
      project: projectSpec,
      errors: parsed.errors,
      rootNames: parsed.fileNames,
      options: { ...parsed.options, noEmit: true },
      projectReferences: parsed.projectReferences
    };
  }

  if (!projectSpec || typeof projectSpec !== "object" ||
    !Array.isArray(projectSpec.entrypoints) || projectSpec.entrypoints.length === 0) {
    throw new TypeError("A TypeScript project must be a tsconfig path or an entrypoints object");
  }
  const rootNames = [];
  for (const entry of projectSpec.entrypoints) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new TypeError("TypeScript entrypoints must be non-empty relative paths");
    }
    const file = resolve(consumerRoot, entry);
    if (!isWithin(consumerRoot, file)) {
      throw new Error(`TypeScript entrypoint escapes consumer artifact: ${entry}`);
    }
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) {
      return { missing: true, project: projectSortKey(projectSpec), missingEntry: entry };
    }
    rootNames.push(file);
  }
  const converted = ts.convertCompilerOptionsFromJson(
    projectSpec.compiler_options ?? {},
    consumerRoot
  );
  return {
    project: projectSortKey(projectSpec),
    errors: converted.errors,
    rootNames,
    options: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: false,
      ...converted.options,
      noEmit: true
    },
    projectReferences: undefined
  };
}

export async function analyzeTypeScriptProjects({ solution, artifacts, plan, typescript: suppliedTs } = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("TypeScript analysis requires a constraints_satisfied solver result");
  }
  if (!artifacts || artifacts.status !== "artifacts_acquired" || !Array.isArray(artifacts.packages)) {
    throw new TypeError("TypeScript analysis requires verified acquired artifacts");
  }
  if (artifacts.external_resolver === "install-tree" ||
    Array.isArray(artifacts.external_install_tree_packages)) {
    throw new TypeError("TypeScript API analysis does not support install-tree external artifacts; use the flat external resolver");
  }
  if (!plan || plan.schema_version !== 1 || !Array.isArray(plan.consumers)) {
    throw new TypeError("Analysis plan must have schema_version 1 and a consumers array");
  }

  let ts = suppliedTs;
  if (!ts) {
    try {
      ts = await import("typescript");
      ts = ts.default ?? ts;
    } catch {
      return {
        schema_version: 1,
        status: "not_run",
        frontend: "typescript",
        reason: "TypeScript is not installed; install project devDependencies before analysis",
        diagnostics: [],
        projects: [],
        references: [],
        external_modules_not_analyzed: []
      };
    }
  }

  const solutionSha256 = createHash("sha256").update(JSON.stringify(solution)).digest("hex");
  if (artifacts.solution_sha256 && artifacts.solution_sha256 !== solutionSha256) {
    throw new Error("Artifact manifest was created from a different solver result");
  }
  const selected = new Map(solution.selected.map((item) => [item.package, item.version]));
  const selectedNames = [...selected.keys()];
  for (const artifact of artifacts.packages) {
    if (selected.get(artifact.package) !== artifact.version) {
      throw new Error(`Artifact manifest contains an unselected or mismatched package: ${artifact.package}@${artifact.version}`);
    }
  }
  const artifactByName = new Map(artifacts.packages.map((item) => [item.package, item]));
  const providerRoots = artifacts.packages.map((item) => ({
    package: item.package,
    paths: [
      resolve(item.path),
      ...(artifacts.output_root
        ? [resolve(artifacts.output_root, "node_modules", ...item.package.split("/"))]
        : [])
    ]
  })).sort((a, b) => compareText(a.package, b.package));
  const externalRoots = (artifacts.external_packages ?? []).map((item) => ({
    package: item.package,
    version: item.version,
    paths: [
      resolve(item.path),
      ...(artifacts.output_root
        ? [resolve(artifacts.output_root, "node_modules", ...item.package.split("/"))]
        : [])
    ]
  })).sort((a, b) => compareText(a.package, b.package));

  const missingSelectedArtifacts = solution.selected.filter((item) =>
    artifactByName.get(item.package)?.version !== item.version
  );
  const diagnostics = [
    ...missingSelectedArtifacts.map((item) => ({
      code: "API_SELECTED_ARTIFACT_NOT_ACQUIRED",
      severity: "warning",
      consumer_package: item.package,
      provider_package: null,
      file: null,
      line: null,
      column: null,
      message: `Selected artifact ${item.package}@${item.version} was not acquired`
    })),
    ...(artifacts.external_unresolved ?? []).map((item) => ({
      code: "API_EXTERNAL_ARTIFACT_NOT_ACQUIRED",
      severity: "warning",
      consumer_package: item.constraints?.[0]?.from?.package ?? null,
      provider_package: item.package,
      file: null,
      line: null,
      column: null,
      message: `External npm artifact ${item.package} could not be verified: ${item.status}`
    }))
  ];
  const projects = [];
  const references = [];
  const externalModules = new Set();
  let incomplete = missingSelectedArtifacts.length > 0 || (artifacts.external_unresolved ?? []).length > 0;

  for (const consumer of [...plan.consumers].sort((a, b) =>
    compareText(a?.package ?? "", b?.package ?? "")
  )) {
    if (!consumer || typeof consumer.package !== "string" ||
      !Array.isArray(consumer.typescript_projects)) {
      throw new TypeError("Each consumer requires package and typescript_projects");
    }
    if (!selected.has(consumer.package)) {
      diagnostics.push({
        code: "API_CONSUMER_NOT_SELECTED",
        severity: "error",
        consumer_package: consumer.package,
        provider_package: null,
        file: null,
        line: null,
        column: null,
        message: "Consumer is not present in the supplied solver result"
      });
      continue;
    }
    const artifact = artifactByName.get(consumer.package);
    if (!artifact || artifact.version !== selected.get(consumer.package)) {
      incomplete = true;
      projects.push({
        consumer_package: consumer.package,
        status: "not_run",
        reason: "Verified artifact for the selected consumer version is missing"
      });
      continue;
    }

    const consumerRoot = resolve(artifact.path);
    for (const projectSpec of [...consumer.typescript_projects].sort((a, b) =>
      compareText(projectSortKey(a), projectSortKey(b))
    )) {
      const prepared = await makeProject(ts, consumerRoot, projectSpec);
      if (prepared.missing) {
        incomplete = true;
        projects.push({
          consumer_package: consumer.package,
          project: prepared.project,
          status: "not_run",
          reason: prepared.missingEntry
            ? `TypeScript entrypoint was not found: ${prepared.missingEntry}`
            : "TypeScript project configuration was not found"
        });
        continue;
      }
      if (prepared.errors?.length) {
        diagnostics.push(...prepared.errors.map((item) =>
          diagnosticRecord(ts, item, consumer.package, consumerRoot, providerRoots)
        ));
        projects.push({ consumer_package: consumer.package, project: prepared.project, status: "failed" });
        continue;
      }
      if (prepared.rootNames.length === 0) {
        incomplete = true;
        projects.push({
          consumer_package: consumer.package,
          project: prepared.project,
          status: "partial",
          reason: "TypeScript project contains no source files"
        });
        continue;
      }

      const host = ts.createCompilerHost(prepared.options);
      const program = ts.createProgram({
        rootNames: prepared.rootNames,
        options: prepared.options,
        projectReferences: prepared.projectReferences,
        host
      });
      const diagnosticsStart = diagnostics.length;
      const projectDiagnostics = ts.getPreEmitDiagnostics(program);
      for (const item of projectDiagnostics) {
        const record = diagnosticRecord(ts, item, consumer.package, consumerRoot, providerRoots);
        if (record.code === "TS2307") {
          const match = /Cannot find module ['"](.+?)['"]/.exec(record.message);
          const moduleName = match?.[1] ?? null;
          const isSelectedInternal = moduleName && selectedNames.some((name) =>
            moduleName === name || moduleName.startsWith(`${name}/`)
          );
          if (moduleName && !isSelectedInternal &&
            !moduleName.startsWith(".") && !moduleName.startsWith("/")) {
            record.code = "API_EXTERNAL_MODULE_NOT_ANALYZED";
            record.severity = "warning";
            record.module = moduleName;
            externalModules.add(moduleName);
            incomplete = true;
          }
        }
        diagnostics.push(record);
      }

      for (const sourceFile of program.getSourceFiles()) {
        if (!isWithin(consumerRoot, sourceFile.fileName)) continue;
        for (const moduleSpecifier of collectModuleSpecifiers(ts, sourceFile)) {
          const resolution = ts.resolveModuleName(
            moduleSpecifier,
            sourceFile.fileName,
            prepared.options,
            host
          ).resolvedModule;
          const resolvedFile = resolution?.resolvedFileName ?? null;
          const providerPackage = resolvedFile ? providerForPath(resolvedFile, providerRoots, consumer.package) : null;
          const consumerLocal = resolvedFile ? isWithin(consumerRoot, resolvedFile) : false;
          const selectedProviderName = selectedNames.find((name) =>
            moduleSpecifier === name || moduleSpecifier.startsWith(`${name}/`)
          ) ?? null;
          const selectedInternal = selectedProviderName !== null;
          const unresolvedExternal = !resolvedFile && !selectedInternal &&
            !moduleSpecifier.startsWith(".") && !moduleSpecifier.startsWith("/");
          const externalProvider = resolvedFile ? externalRoots.find((item) => item.paths.some((root) => isWithin(root, resolvedFile))) ?? null : null;
          const verifiedExternal = externalProvider !== null;
          const resolvedExternal = resolvedFile && !consumerLocal && !providerPackage && !verifiedExternal && !selectedInternal;
          const escapedInternal = resolvedFile && selectedInternal && !providerPackage &&
            (selectedProviderName !== consumer.package || !consumerLocal);
          const escapedRelative = resolvedFile && !consumerLocal && !providerPackage &&
            (moduleSpecifier.startsWith(".") || moduleSpecifier.startsWith("/"));

          if (unresolvedExternal || resolvedExternal) {
            externalModules.add(moduleSpecifier);
            incomplete = true;
            const alreadyReported = diagnostics.some((item) =>
              item.consumer_package === consumer.package &&
              item.code === "API_EXTERNAL_MODULE_NOT_ANALYZED" &&
              item.module === moduleSpecifier
            );
            if (!alreadyReported) {
              diagnostics.push({
                code: "API_EXTERNAL_MODULE_NOT_ANALYZED",
                severity: "warning",
                consumer_package: consumer.package,
                provider_package: null,
                file: relative(consumerRoot, sourceFile.fileName).split(sep).join("/"),
                line: null,
                column: null,
                module: moduleSpecifier,
                message: "Module is outside the selected package artifacts and was not verified"
              });
            }
          } else if (escapedInternal || escapedRelative) {
            diagnostics.push({
              code: escapedInternal ? "API_INTERNAL_RESOLUTION_OUTSIDE_ARTIFACTS" : "API_CONSUMER_IMPORT_ESCAPES_ARTIFACT",
              severity: "error",
              consumer_package: consumer.package,
              provider_package: selectedInternal ? moduleSpecifier.split("/").slice(0, moduleSpecifier.startsWith("@") ? 2 : 1).join("/") : null,
              file: relative(consumerRoot, sourceFile.fileName).split(sep).join("/"),
              line: null,
              column: null,
              module: moduleSpecifier,
              message: "Module resolved outside the consumer and selected provider artifact roots"
            });
          }

          references.push({
            consumer_package: consumer.package,
            consumer_version: selected.get(consumer.package),
            file: relative(consumerRoot, sourceFile.fileName).split(sep).join("/"),
            module: moduleSpecifier,
            provider_package: providerPackage,
            external_provider_package: externalProvider?.package ?? null,
            external_provider_version: externalProvider?.version ?? null,
            resolved_file: resolvedFile,
            resolution_status: !resolvedFile ? "not_resolved" :
              providerPackage || consumerLocal ? "resolved" :
              verifiedExternal ? "external_verified" : "external_not_verified"
          });
        }
      }

      const projectRecords = diagnostics.slice(diagnosticsStart);
      const hasErrors = projectRecords.some((item) => item.severity === "error");
      const hasUnanalyzedExternal = projectRecords.some((item) =>
        item.code === "API_EXTERNAL_MODULE_NOT_ANALYZED"
      );
      projects.push({
        consumer_package: consumer.package,
        consumer_version: selected.get(consumer.package),
        project: prepared.project,
        source_files: prepared.rootNames.length,
        diagnostics: projectRecords.length,
        status: hasErrors ? "failed" : hasUnanalyzedExternal ? "partial" : "passed"
      });
    }
  }

  diagnostics.sort((a, b) =>
    compareText(a.consumer_package ?? "", b.consumer_package ?? "") ||
    compareText(a.file ?? "", b.file ?? "") ||
    compareText(a.code ?? "", b.code ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    compareText(a.message, b.message)
  );
  references.sort((a, b) =>
    compareText(a.consumer_package, b.consumer_package) ||
    compareText(a.file, b.file) ||
    compareText(a.module, b.module)
  );
  projects.sort((a, b) =>
    compareText(a.consumer_package, b.consumer_package) ||
    compareText(a.project ?? "", b.project ?? "")
  );

  const hasErrors = diagnostics.some((item) => item.severity === "error");
  const hasProjects = projects.some((item) => item.status === "passed" || item.status === "failed" || item.status === "partial");
  const status = hasErrors ? "failed" : incomplete || !hasProjects
    ? (hasProjects ? "partial" : "not_run")
    : "static_api_passed";
  return {
    schema_version: 1,
    status,
    frontend: "typescript",
    frontend_version: ts.version,
    solution_sha256: solutionSha256,
    selected: solution.selected.map((item) => ({ package: item.package, version: item.version })),
    artifacts: artifacts.packages.map((item) => ({
      package: item.package,
      version: item.version,
      integrity: item.integrity,
      verified_integrity: item.verified_integrity
    })),
    external_artifacts: (artifacts.external_packages ?? []).map((item) => ({
      package: item.package,
      version: item.version,
      integrity: item.integrity,
      verified_integrity: item.verified_integrity
    })),
    external_artifacts_unresolved: artifacts.external_unresolved ?? [],
    projects,
    references,
    external_modules_not_analyzed: [...externalModules].sort(compareText),
    diagnostics
  };
}
