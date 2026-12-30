import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateIntegration } from "../src/integration-validation.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "geastack-integration-validation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactRoot = join(root, "artifacts");
  const packageRoot = join(artifactRoot, "example-package");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({
    name: "example-package", version: "1.2.3", types: "./index.d.ts", exports: {
      ".": { "types": "./index.d.ts", "import": "./index.js" }
    }
  }));
  await writeFile(join(packageRoot, "index.d.ts"), "export interface Value { id: string }\n");
  await writeFile(join(packageRoot, "index.js"), "export const value = { id: 'integration-ok' };\n");
  const solution = {
    status: "constraints_satisfied",
    selected: [{ package: "example-package", version: "1.2.3" }]
  };
  const artifacts = {
    status: "artifacts_acquired",
    solution_sha256: undefined,
    output_root: artifactRoot,
    packages: [{ package: "example-package", version: "1.2.3", path: packageRoot }],
    external_packages: [],
    external_unresolved: []
  };
  return { root, solution, artifacts };
}

test("builds a consumer TypeScript project and imports exact npm artifacts", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const workspace = join(root, "workspace");
  const result = await validateIntegration({
    solution, artifacts, workspaceDir: workspace,
    plan: {
      schema_version: 1,
      files: {
        "package.json": JSON.stringify({ private: true, type: "module" }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext",
            strict: true, skipLibCheck: false, types: [], rootDir: "src",
            outDir: "dist", noEmitOnError: true
          },
          include: ["src/**/*.ts"]
        }),
        "src/index.ts": 'import type { Value } from "example-package";\nexport type Result = Value;\n',
        "src/runtime.mjs": 'import assert from "node:assert/strict";\nimport { value } from "example-package";\nassert.equal(value.id, "integration-ok");\n'
      },
      typescript_projects: ["tsconfig.json"],
      runtime_commands: [{ executable: "node", args: ["src/runtime.mjs"] }]
    }
  });
  assert.equal(result.status, "integration_passed");
  assert.equal(result.typescript_projects[0].status, "passed");
  assert.equal(result.runtime_commands[0].status, "passed");
});

test("reports unresolved external artifacts as partial integration evidence even when no checks are configured", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  artifacts.external_unresolved = [{ package: "missing-peer", status: "not_found" }];
  const result = await validateIntegration({
    solution, artifacts, workspaceDir: join(root, "workspace"),
    plan: { schema_version: 1, files: {}, typescript_projects: [], runtime_commands: [] }
  });
  assert.equal(result.status, "partial");
});

test("rejects a workspace path that already exists", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await assert.rejects(
    validateIntegration({
      solution, artifacts, workspaceDir: workspace,
      plan: { schema_version: 1, files: {}, typescript_projects: [], runtime_commands: [] }
    }),
    /already exists/
  );
});

test("rejects a selected package artifact path outside the artifact root", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const outside = join(root, "outside");
  await mkdir(outside);
  artifacts.packages[0].path = outside;
  await assert.rejects(
    validateIntegration({
      solution, artifacts, workspaceDir: join(root, "workspace"),
      plan: { schema_version: 1, files: {}, typescript_projects: [], runtime_commands: [] }
    }),
    /escapes the artifact root/
  );
});

test("rejects fixture files that could overwrite acquired package artifacts", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  await assert.rejects(
    validateIntegration({
      solution, artifacts, workspaceDir: join(root, "workspace"),
      plan: {
        schema_version: 1,
        files: { "node_modules/example-package/index.js": "export {};" },
        typescript_projects: [],
        runtime_commands: []
      }
    }),
    /must not overwrite acquired node_modules/
  );
});

test("rejects fixture path traversal", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  await assert.rejects(
    validateIntegration({
      solution, artifacts, workspaceDir: join(root, "workspace"),
      plan: {
        schema_version: 1,
        files: { "../outside.txt": "unsafe" },
        typescript_projects: [],
        runtime_commands: []
      }
    }),
    /canonical relative path/
  );
});


test("inherits only explicitly allowlisted runtime toolchain environment variables", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const key = "COMPATIBILITY_TEST_TOOLCHAIN_ENV";
  const unlistedKey = "COMPATIBILITY_TEST_UNLISTED_ENV";
  const previous = process.env[key];
  const previousUnlisted = process.env[unlistedKey];
  process.env[key] = "toolchain-present";
  process.env[unlistedKey] = "must-not-leak";
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    if (previousUnlisted === undefined) delete process.env[unlistedKey];
    else process.env[unlistedKey] = previousUnlisted;
  });

  const result = await validateIntegration({
    solution, artifacts, workspaceDir: join(root, "workspace"),
    plan: {
      schema_version: 1,
      files: {},
      typescript_projects: [],
      runtime_commands: [{
        executable: "node",
        args: ["-e", "process.stdout.write(JSON.stringify([process.env.COMPATIBILITY_TEST_TOOLCHAIN_ENV, process.env.COMPATIBILITY_TEST_UNLISTED_ENV]))"],
        inherit_env: [key]
      }]
    }
  });

  assert.equal(result.status, "integration_passed");
  assert.deepEqual(JSON.parse(result.runtime_commands[0].stdout), ["toolchain-present", null]);
  assert.deepEqual(result.runtime_commands[0].inherited_env_keys, [key]);
});

test("rejects invalid inherited runtime environment names", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const result = await validateIntegration({
    solution, artifacts, workspaceDir: join(root, "workspace"),
    plan: {
      schema_version: 1,
      files: {},
      typescript_projects: [],
      runtime_commands: [{
        executable: "node",
        args: ["-e", "process.exit(0)"],
        inherit_env: ["PATH;node -e unsafe"]
      }]
    }
  });
  assert.equal(result.runtime_commands[0].status, "failed");
  assert.match(result.runtime_commands[0].message, /inherit_env/);
});


test("preserves host platform and skipped optional dependency evidence in integration reports", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  artifacts.external_platform = { os: "linux", cpu: "x64", libc: "glibc" };
  artifacts.external_skipped = [{
    package: "@rolldown/binding-darwin-arm64",
    status: "optional_platform_incompatible"
  }];
  const result = await validateIntegration({
    solution,
    artifacts,
    workspaceDir: join(root, "workspace"),
    plan: { schema_version: 1, files: {}, typescript_projects: [], runtime_commands: [] }
  });
  assert.deepEqual(result.external_platform, artifacts.external_platform);
  assert.deepEqual(result.skipped_optional_dependencies, artifacts.external_skipped);
});


test("materializes nested external install paths without flattening package instances", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const treeRoot = join(artifacts.output_root, "_external-tree");
  const nestedRoot = join(treeRoot, "node_modules", "example-package", "node_modules", "nested-dep");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(join(nestedRoot, "package.json"), JSON.stringify({
    name: "nested-dep", version: "2.0.0", type: "module", exports: "./index.js"
  }));
  await writeFile(join(nestedRoot, "index.js"), "export const marker = 'nested-instance';\n");
  await writeFile(join(artifacts.packages[0].path, "package.json"), JSON.stringify({
    name: "example-package", version: "1.2.3", type: "module",
    dependencies: { "nested-dep": "^2.0.0" }
  }));
  await writeFile(join(artifacts.packages[0].path, "index.js"),
    "import { marker } from 'nested-dep'; export { marker };\n");

  artifacts.external_install_tree_root = treeRoot;
  artifacts.external_install_tree_packages = [{
    package: "nested-dep",
    version: "2.0.0",
    install_path: "node_modules/example-package/node_modules/nested-dep",
    path: nestedRoot
  }];

  const result = await validateIntegration({
    solution, artifacts, workspaceDir: join(root, "workspace"),
    plan: {
      schema_version: 1,
      files: {
        "package.json": JSON.stringify({ private: true, type: "module" }),
        "src/runtime.mjs": "import assert from 'node:assert/strict'; import { marker } from 'example-package'; assert.equal(marker, 'nested-instance');\n"
      },
      typescript_projects: [],
      runtime_commands: [{ executable: "node", args: ["src/runtime.mjs"] }]
    }
  });

  assert.equal(result.status, "integration_passed");
  assert.equal(result.runtime_commands[0].status, "passed");
  assert.ok(result.packages.some((item) =>
    item.path.endsWith(join("node_modules", "example-package", "node_modules", "nested-dep"))
  ));
});


test("resolved install-tree packages replace conflicting bundled package copies", async (t) => {
  const { root, solution, artifacts } = await fixture(t);
  const bundled = join(artifacts.packages[0].path, "node_modules", "nested-dep");
  await mkdir(bundled, { recursive: true });
  await writeFile(join(bundled, "package.json"), JSON.stringify({
    name: "nested-dep", version: "1.0.0", type: "module", exports: "./index.js"
  }));
  await writeFile(join(bundled, "index.js"), "export const version = '1.0.0';\n");
  await writeFile(join(artifacts.packages[0].path, "package.json"), JSON.stringify({
    name: "example-package", version: "1.2.3", type: "module", exports: "./index.js"
  }));
  await writeFile(join(artifacts.packages[0].path, "index.js"),
    "import { version } from 'nested-dep'; export { version };\n");

  const treeRoot = join(artifacts.output_root, "_external-tree");
  const resolved = join(treeRoot, "node_modules", "example-package", "node_modules", "nested-dep");
  await mkdir(resolved, { recursive: true });
  await writeFile(join(resolved, "package.json"), JSON.stringify({
    name: "nested-dep", version: "1.0.0", type: "module", exports: "./index.js"
  }));
  await writeFile(join(resolved, "index.js"), "export const version = 'verified-1.0.0';\n");
  artifacts.external_install_tree_root = treeRoot;
  artifacts.external_install_tree_packages = [{
    package: "nested-dep", version: "1.0.0",
    install_path: "node_modules/example-package/node_modules/nested-dep",
    path: resolved
  }];

  const result = await validateIntegration({
    solution, artifacts, workspaceDir: join(root, "bundled-workspace"),
    plan: {
      schema_version: 1,
      files: {
        "package.json": JSON.stringify({ private: true, type: "module" }),
        "src/runtime.mjs": "import assert from 'node:assert/strict'; import { version } from 'example-package'; assert.equal(version, 'verified-1.0.0');\n"
      },
      typescript_projects: [],
      runtime_commands: [{ executable: "node", args: ["src/runtime.mjs"] }]
    }
  });
  assert.equal(result.status, "integration_passed");
  assert.equal(result.runtime_commands[0].status, "passed");
});
