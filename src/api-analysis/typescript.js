import { relative, resolve, sep } from "node:path";
import { readFile, stat } from "node:fs/promises";

function isWithin(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path === "" || (!path.startsWith("..") && !path.startsWith(sep));
}

function flattenMessage(ts, diagnostic) {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
}

function diagnosticRecord(ts, diagnostic, consumer, consumerRoot, providerRoots) {
  const file = diagnostic.file?.fileName ?? null;
  const provider = file
    ? providerRoots.find((item) => isWithin(item.path, file))?.package ?? null
    : null;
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
  return [...new Set(found)].sort();
}

function providerForPath(file, providers) {
  return providers.find((provider) => isWithin(provider.path, file))?.package ?? null;
}

export async function analyzeTypeScriptProjects({ solution, artifacts, plan, typescript: suppliedTs } = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("TypeScript analysis requires a constraints_satisfied solver result");
  }
  if (!artifacts || artifacts.status !== "artifacts_acquired" || !Array.isArray(artifacts.packages)) {
    throw new TypeError("TypeScript analysis requires verified acquired artifacts");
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
        references: []
      };
    }
  }

  const selected = new Map(solution.selected.map((item) => [item.package, item.version]));
  const artifactByName = new Map(artifacts.packages.map((item) => [item.package, item]));
  const providerRoots = artifacts.packages.map((item) => ({
    package: item.package,
    path: resolve(item.path)
  })).sort((a, b) => a.package < b.package ? -1 : a.package > b.package ? 1 : 0);

  const diagnostics = [];
  const projects = [];
  const references = [];
  let incomplete = false;

  for (const consumer of [...plan.consumers].sort((a, b) =>
    a.package < b.package ? -1 : a.package > b.package ? 1 : 0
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
    for (const projectPath of [...consumer.typescript_projects].sort()) {
      if (typeof projectPath !== "string" || projectPath.length === 0) {
        throw new TypeError("typescript_projects entries must be non-empty relative paths");
      }
      const configPath = resolve(consumerRoot, projectPath);
      if (!isWithin(consumerRoot, configPath)) {
        throw new Error(`TypeScript project path escapes consumer artifact: ${projectPath}`);
      }
      let fileInfo;
      try {
        fileInfo = await stat(configPath);
      } catch {
        incomplete = true;
        projects.push({
          consumer_package: consumer.package,
          project: projectPath,
          status: "not_run",
          reason: "TypeScript project configuration was not found"
        });
        continue;
      }
      if (!fileInfo.isFile()) {
        incomplete = true;
        projects.push({
          consumer_package: consumer.package,
          project: projectPath,
          status: "not_run",
          reason: "TypeScript project configuration path is not a file"
        });
        continue;
      }

      const configRead = ts.readConfigFile(configPath, ts.sys.readFile);
      if (configRead.error) {
        diagnostics.push(diagnosticRecord(ts, configRead.error, consumer.package, consumerRoot, providerRoots));
        projects.push({ consumer_package: consumer.package, project: projectPath, status: "failed" });
        continue;
      }
      const parsed = ts.parseJsonConfigFileContent(
        configRead.config,
        ts.sys,
        resolve(configPath, ".."),
        { noEmit: true },
        configPath
      );
      const configErrors = [...parsed.errors];
      if (configErrors.length > 0) {
        diagnostics.push(...configErrors.map((item) =>
          diagnosticRecord(ts, item, consumer.package, consumerRoot, providerRoots)
        ));
        projects.push({ consumer_package: consumer.package, project: projectPath, status: "failed" });
        continue;
      }
      if (parsed.fileNames.length === 0) {
        incomplete = true;
        projects.push({
          consumer_package: consumer.package,
          project: projectPath,
          status: "partial",
          reason: "TypeScript project contains no source files"
        });
        continue;
      }

      const host = ts.createCompilerHost(parsed.options);
      const program = ts.createProgram({
        rootNames: parsed.fileNames,
        options: parsed.options,
        projectReferences: parsed.projectReferences,
        host
      });
      const projectDiagnostics = ts.getPreEmitDiagnostics(program);
      diagnostics.push(...projectDiagnostics.map((item) =>
        diagnosticRecord(ts, item, consumer.package, consumerRoot, providerRoots)
      ));

      for (const sourceFile of program.getSourceFiles()) {
        if (!isWithin(consumerRoot, sourceFile.fileName) || sourceFile.isDeclarationFile) continue;
        for (const moduleSpecifier of collectModuleSpecifiers(ts, sourceFile)) {
          const resolution = ts.resolveModuleName(
            moduleSpecifier,
            sourceFile.fileName,
            parsed.options,
            host
          ).resolvedModule;
          const resolvedFile = resolution?.resolvedFileName ?? null;
          references.push({
            consumer_package: consumer.package,
            consumer_version: selected.get(consumer.package),
            file: relative(consumerRoot, sourceFile.fileName).split(sep).join("/"),
            module: moduleSpecifier,
            provider_package: resolvedFile ? providerForPath(resolvedFile, providerRoots) : null,
            resolved_file: resolvedFile
          });
        }
      }

      const hasErrors = projectDiagnostics.some((item) =>
        item.category === ts.DiagnosticCategory.Error
      );
      projects.push({
        consumer_package: consumer.package,
        consumer_version: selected.get(consumer.package),
        project: projectPath,
        source_files: parsed.fileNames.length,
        diagnostics: projectDiagnostics.length,
        status: hasErrors ? "failed" : "passed"
      });
    }
  }

  diagnostics.sort((a, b) =>
    (a.consumer_package ?? "").localeCompare(b.consumer_package ?? "") ||
    (a.file ?? "").localeCompare(b.file ?? "") ||
    (a.code ?? "").localeCompare(b.code ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.message.localeCompare(b.message)
  );
  references.sort((a, b) =>
    a.consumer_package.localeCompare(b.consumer_package) ||
    a.file.localeCompare(b.file) ||
    a.module.localeCompare(b.module)
  );
  projects.sort((a, b) =>
    a.consumer_package.localeCompare(b.consumer_package) ||
    (a.project ?? "").localeCompare(b.project ?? "")
  );

  const hasErrors = diagnostics.some((item) => item.severity === "error");
  const hasProjects = projects.some((item) => item.status === "passed" || item.status === "failed");
  const status = hasErrors ? "failed" : incomplete || !hasProjects ? (hasProjects ? "partial" : "not_run") : "static_api_passed";
  return {
    schema_version: 1,
    status,
    frontend: "typescript",
    frontend_version: ts.version,
    selected: solution.selected.map((item) => ({ package: item.package, version: item.version })),
    projects,
    references,
    diagnostics
  };
}
