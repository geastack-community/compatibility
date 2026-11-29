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
