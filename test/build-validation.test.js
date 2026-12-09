import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateBuilds } from "../src/build-validation.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "geastack-build-validation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "pkg");
  await mkdir(packageRoot);
  const solution = {
    status: "constraints_satisfied",
    selected: [{ package: "@geastack/example", version: "1.2.3" }]
  };
  const artifacts = {
    status: "artifacts_acquired",
    solution_sha256: undefined,
    packages: [{ package: "@geastack/example", version: "1.2.3", path: packageRoot }]
  };
  return { packageRoot, solution, artifacts };
}

test("runs explicit build argv without a shell and records successful output", async (t) => {
  const { packageRoot, solution, artifacts } = await fixture(t);
  const result = await validateBuilds({
    solution, artifacts,
    plan: {
      schema_version: 1,
      targets: [{
        package: "@geastack/example",
        commands: [{
          executable: process.execPath,
          args: ["-e", "process.stdout.write('build-ok')"]
        }]
      }]
    }
  });
  assert.equal(result.status, "build_passed");
  assert.equal(result.targets[0].status, "passed");
  assert.equal(result.targets[0].commands[0].stdout, "build-ok");
  assert.equal(result.targets[0].commands[0].cwd, ".");
  assert.equal(result.summary.passed, 1);
  assert.ok(packageRoot);
});

test("reports a non-zero build command as failed", async (t) => {
  const { solution, artifacts } = await fixture(t);
  const result = await validateBuilds({
    solution, artifacts,
    plan: {
      schema_version: 1,
      targets: [{
        package: "@geastack/example",
        commands: [{
          executable: process.execPath,
          args: ["-e", "process.stderr.write('compile-error'); process.exit(7)"]
        }]
      }]
    }
  });
  assert.equal(result.status, "failed");
  assert.equal(result.targets[0].status, "failed");
  assert.match(result.targets[0].commands[0].stderr, /compile-error/);
});

test("does not claim a pass when no build command is configured", async (t) => {
  const { solution, artifacts } = await fixture(t);
  const result = await validateBuilds({
    solution, artifacts,
    plan: { schema_version: 1, targets: [{ package: "@geastack/example", commands: [] }] }
  });
  assert.equal(result.status, "not_run");
  assert.equal(result.targets[0].status, "not_run");
});

test("rejects build working directories that escape package artifacts", async (t) => {
  const { solution, artifacts } = await fixture(t);
  const result = await validateBuilds({
    solution, artifacts,
    plan: {
      schema_version: 1,
      targets: [{
        package: "@geastack/example",
        commands: [{
          executable: process.execPath,
          args: ["-e", "process.exit(0)"],
          cwd: "../"
        }]
      }]
    }
  });
  assert.equal(result.status, "failed");
  assert.equal(result.targets[0].commands[0].status, "rejected");
});

test("rejects a working-directory symlink that resolves outside the package artifact", async (t) => {
  const { packageRoot, solution, artifacts } = await fixture(t);
  const outside = join(packageRoot, "..", "outside");
  await mkdir(outside);
  await symlink(outside, join(packageRoot, "escape"), "dir");
  const result = await validateBuilds({
    solution, artifacts,
    plan: {
      schema_version: 1,
      targets: [{
        package: "@geastack/example",
        commands: [{
          executable: process.execPath,
          args: ["-e", "process.exit(0)"],
          cwd: "escape"
        }]
      }]
    }
  });
  assert.equal(result.status, "failed");
  assert.equal(result.targets[0].commands[0].status, "rejected");
});

test("rejects artifact manifests bound to a different solver result", async (t) => {
  const { solution, artifacts } = await fixture(t);
  artifacts.solution_sha256 = "not-the-solver-hash";
  await assert.rejects(
    validateBuilds({
      solution, artifacts,
      plan: { schema_version: 1, targets: [] }
    }),
    /different solver result/
  );
});
