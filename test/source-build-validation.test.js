import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateSourceBuilds } from "../src/source-build-validation.js";

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "geastack-source-validation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commit = "5b2ba01725bf95d5072c0f9f9b200a6f7a90c5f7";
  const solution = {
    status: "constraints_satisfied",
    selected: [{ package: "@geastack/compiler", version: "1.0.69" }]
  };
  const snapshot = {
    collected_at: "2026-11-29T00:00:00.000Z",
    sources: [{
      package: "@geastack/compiler",
      repository: "geastack/compiler",
      package_directory: ".",
      npm: { versions: [{
        version: "1.0.69",
        git_head: commit,
        source_match: { git_head_match: { status: "matched", commit_sha: commit } }
      }] }
    }]
  };
  const plan = {
    schema_version: 1,
    targets: [{
      package: "@geastack/compiler",
      source: { repository: "geastack/compiler", package_directory: "." },
      evidence_scope: "typescript-compile-only",
      commands: []
    }]
  };
  return {
    solution, snapshot, plan,
    workspaceDir: join(root, "workspace"),
    ...overrides
  };
}

test("does not attempt a source checkout without a matched exact gitHead", async (t) => {
  const input = await fixture(t);
  input.snapshot.sources[0].npm.versions[0].source_match.git_head_match.status = "unmatched";
  const result = await validateSourceBuilds(input);
  assert.equal(result.status, "not_run");
  assert.equal(result.targets[0].status, "not_run");
  assert.match(result.targets[0].reason, /gitHead-to-tag commit match/);
});

test("rejects a source workspace that already exists", async (t) => {
  const input = await fixture(t);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(input.workspaceDir);
  await assert.rejects(validateSourceBuilds(input), /workspace already exists/);
});

test("rejects unsafe source package paths before attempting network access", async (t) => {
  const input = await fixture(t);
  input.plan.targets[0].source.package_directory = "../outside";
  await assert.rejects(validateSourceBuilds(input), /safe relative POSIX path/);
});

test("requires full commit SHAs for source checkout", async (t) => {
  const input = await fixture(t);
  input.snapshot.sources[0].npm.versions[0].git_head = "abc123";
  await assert.doesNotReject(async () => {
    const result = await validateSourceBuilds(input);
    assert.equal(result.targets[0].status, "not_run");
  });
});

test("reports matched source revision separately from an unattempted checkout", async (t) => {
  const input = await fixture(t);
  input.plan.targets[0].commands = [];
  const result = await validateSourceBuilds(input);
  assert.equal(result.targets[0].status, "not_run");
  assert.equal(result.targets[0].source_revision_match, true);
  assert.equal(result.targets[0].source_checkout, "not_attempted");
  assert.equal(result.targets[0].source_manifest_verified, null);
});
