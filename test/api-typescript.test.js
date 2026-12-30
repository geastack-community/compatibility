import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { analyzeTypeScriptProjects } from "../src/api-analysis/typescript.js";

async function fixture(providerDeclaration) {
  const root = await mkdtemp(join(tmpdir(), "geastack-api-ts-"));
  const provider = join(root, "artifacts", "@scope", "provider");
  const consumer = join(root, "artifacts", "@scope", "consumer");
  const providerLink = join(root, "artifacts", "node_modules", "@scope", "provider");
  await mkdir(provider, { recursive: true });
  await mkdir(consumer, { recursive: true });
  await mkdir(join(root, "artifacts", "node_modules", "@scope"), { recursive: true });
  await symlink(provider, providerLink, process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(provider, "package.json"), JSON.stringify({
    name: "@scope/provider",
    version: "1.0.0",
    type: "module",
    types: "./index.d.ts",
    exports: { ".": { types: "./index.d.ts", default: "./index.js" } }
  }));
  await writeFile(join(provider, "index.d.ts"), providerDeclaration);
  await writeFile(join(consumer, "package.json"), JSON.stringify({
    name: "@scope/consumer",
    version: "1.0.0",
    type: "module",
    types: "./index.d.ts"
  }));
  await writeFile(join(consumer, "index.d.ts"),
    'import type { Thing } from "@scope/provider";\nexport declare const value: Thing;\n');

  return {
    root,
    solution: {
      status: "constraints_satisfied",
      selected: [
        { package: "@scope/consumer", version: "1.0.0" },
        { package: "@scope/provider", version: "1.0.0" }
      ]
    },
    artifacts: {
      status: "artifacts_acquired",
      output_root: join(root, "artifacts"),
      packages: [
        { package: "@scope/consumer", version: "1.0.0", path: consumer },
        { package: "@scope/provider", version: "1.0.0", path: provider }
      ]
    },
    plan: {
      schema_version: 1,
      consumers: [{
        package: "@scope/consumer",
        typescript_projects: [{ entrypoints: ["index.d.ts"] }]
      }]
    }
  };
}

test("passes when consumer declaration imports an API exported by the selected provider", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "static_api_passed");
    assert.equal(result.projects[0].status, "passed");
    assert.equal(result.references.length, 1);
    assert.equal(result.references[0].module, "@scope/provider");
    assert.equal(result.references[0].provider_package, "@scope/provider");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("fails when consumer references an export missing from the selected provider", async () => {
  const input = await fixture("export interface Other { id: string }\n");
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "failed");
    assert.ok(result.diagnostics.some((item) => item.code === "TS2305"));
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("reports not_run when a required TypeScript project is absent", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  input.plan.consumers[0].typescript_projects = ["tsconfig.json"];
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "not_run");
    assert.equal(result.projects[0].status, "not_run");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("reports unresolved third-party modules as partial rather than an internal API failure", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  await writeFile(join(input.artifacts.packages[0].path, "index.d.ts"),
    'import type { External } from "external-package";\nexport declare const value: External;\n');
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "partial");
    assert.equal(result.projects[0].status, "partial");
    assert.deepEqual(result.external_modules_not_analyzed, ["external-package"]);
    assert.ok(result.diagnostics.some((item) =>
      item.code === "API_EXTERNAL_MODULE_NOT_ANALYZED" && item.severity === "warning"
    ));
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("rejects artifacts that do not belong to the selected solver result", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  input.artifacts.packages[1].version = "2.0.0";
  try {
    await assert.rejects(
      analyzeTypeScriptProjects({ ...input, typescript: ts }),
      /unselected or mismatched package/
    );
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("does not trust third-party packages merely because the host can resolve them", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  const externalRoot = join(input.root, "artifacts", "node_modules", "external-package");
  await mkdir(externalRoot, { recursive: true });
  await writeFile(join(externalRoot, "package.json"), JSON.stringify({
    name: "external-package",
    version: "1.0.0",
    types: "./index.d.ts"
  }));
  await writeFile(join(externalRoot, "index.d.ts"), "export interface External { value: string }\n");
  await writeFile(join(input.artifacts.packages[0].path, "index.d.ts"),
    'import type { External } from "external-package";\nexport declare const value: External;\n');
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "partial");
    assert.equal(result.references[0].resolution_status, "external_not_verified");
    assert.deepEqual(result.external_modules_not_analyzed, ["external-package"]);
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("rejects tsconfig path aliases that shadow a selected internal provider artifact", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  const consumerRoot = input.artifacts.packages[0].path;
  await writeFile(join(consumerRoot, "stub.d.ts"), "export interface Thing { id: number }\n");
  input.plan.consumers[0].typescript_projects = [{
    entrypoints: ["index.d.ts"],
    compiler_options: {
      baseUrl: ".",
      paths: { "@scope/provider": ["./stub.d.ts"] }
    }
  }];
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "failed");
    assert.ok(result.diagnostics.some((item) =>
      item.code === "API_INTERNAL_RESOLUTION_OUTSIDE_ARTIFACTS"
    ));
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("uses the configured standard library set for custom platform globals", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  await writeFile(join(input.artifacts.packages[0].path, "index.d.ts"),
    'declare global { interface Navigator { geolocation: "Gea" } }\nexport {};\n');
  input.plan.consumers[0].typescript_projects = [{
    entrypoints: ["index.d.ts"],
    compiler_options: { lib: ["ES2022"], types: [], skipLibCheck: false }
  }];
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.projects[0].status, "passed");
    assert.equal(result.status, "static_api_passed");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("supports extensionless declaration imports under bundler resolution", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  await writeFile(join(input.artifacts.packages[0].path, "local.d.ts"),
    "export interface Local { value: string }\n");
  await writeFile(join(input.artifacts.packages[0].path, "index.d.ts"),
    'export type { Local } from "./local";\n');
  input.plan.consumers[0].typescript_projects = [{
    entrypoints: ["index.d.ts"],
    compiler_options: { module: "ESNext", moduleResolution: "Bundler", skipLibCheck: false }
  }];
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.projects[0].status, "passed");
    assert.equal(result.status, "static_api_passed");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("resolves TSX implementation imports when JSX is explicitly configured", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  await writeFile(join(input.artifacts.packages[0].path, "View.tsx"),
    'export const View = () => null;\n');
  await writeFile(join(input.artifacts.packages[0].path, "index.d.ts"),
    'export { View } from "./View";\n');
  input.plan.consumers[0].typescript_projects = [{
    entrypoints: ["index.d.ts"],
    compiler_options: {
      module: "ESNext",
      moduleResolution: "Bundler",
      jsx: "preserve",
      skipLibCheck: false
    }
  }];
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.projects[0].status, "passed");
    assert.equal(result.status, "static_api_passed");
    assert.ok(!result.diagnostics.some((item) => item.code === "TS6142"));
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});


test("checks imports resolved from integrity-verified external artifacts", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  const externalRoot = join(input.root, "artifacts", "_external", "external-package");
  const externalLink = join(input.root, "artifacts", "node_modules", "external-package");
  await mkdir(externalRoot, { recursive: true });
  await writeFile(join(externalRoot, "package.json"), JSON.stringify({
    name: "external-package",
    version: "2.0.0",
    types: "./index.d.ts"
  }));
  await writeFile(join(externalRoot, "index.d.ts"), "export interface External { value: string }\n");
  await symlink(externalRoot, externalLink, process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(input.artifacts.packages[0].path, "index.d.ts"),
    'import type { External } from "external-package";\nexport declare const value: External;\n');
  input.artifacts.external_packages = [{
    package: "external-package",
    version: "2.0.0",
    path: externalRoot,
    integrity: "sha512-verified",
    verified_integrity: { algorithm: "sha512", digest: "verified" }
  }];
  try {
    const result = await analyzeTypeScriptProjects({ ...input, typescript: ts });
    assert.equal(result.status, "static_api_passed");
    assert.equal(result.references[0].resolution_status, "external_verified");
    assert.equal(result.external_artifacts[0].package, "external-package");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("rejects install-tree manifests until static analysis supports their external roots", async () => {
  const input = await fixture("export interface Thing { id: string }\n");
  input.artifacts.external_resolver = "install-tree";
  input.artifacts.external_install_tree_packages = [];
  try {
    await assert.rejects(
      analyzeTypeScriptProjects({ ...input, typescript: ts }),
      /does not support install-tree external artifacts/
    );
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});
