import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSelectedArtifacts,
  validateArchiveEntries,
  verifyTarballIntegrity
} from "../src/api-analysis/artifacts.js";

test("verifies npm SHA-512 SRI against exact tarball bytes", () => {
  const bytes = Buffer.from("verified npm package archive");
  const digest = createHash("sha512").update(bytes).digest("base64");
  assert.deepEqual(
    verifyTarballIntegrity(bytes, `sha512-${digest}`),
    { algorithm: "sha512", digest }
  );
  assert.throws(
    () => verifyTarballIntegrity(Buffer.from("different bytes"), `sha512-${digest}`),
    /integrity mismatch/
  );
});

test("rejects missing or unsupported integrity metadata", () => {
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), null), /no npm dist.integrity/);
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), "sha1-abc"), /no supported SHA-2/);
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), "sha512-invalid sha256-YWJj"), /Malformed sha512/);
});

test("accepts npm package archive paths and rejects traversal or non-package roots", () => {
  assert.equal(validateArchiveEntries("package/\npackage/package.json\npackage/index.js\n"), 3);
  assert.throws(() => validateArchiveEntries("package/../../outside"), /Unsafe path/);
  assert.throws(() => validateArchiveEntries("/etc/passwd"), /Unsafe absolute path/);
  assert.throws(() => validateArchiveEntries("other/package.json"), /Unsafe path/);
});

test("refuses tarball URLs outside the official HTTPS npm registry before fetching", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-artifact-test-"));
  const solution = {
    status: "constraints_satisfied",
    selected: [{
      package: "@scope/pkg",
      version: "1.0.0",
      dist: { tarball: "http://example.com/pkg.tgz", integrity: "sha512-YWJj" }
    }]
  };
  let fetched = false;
  try {
    await assert.rejects(
      acquireSelectedArtifacts(solution, {
        outputDir: root,
        fetchImpl: async () => { fetched = true; throw new Error("should not fetch"); }
      }),
      /Only HTTPS tarballs hosted by registry.npmjs.org/
    );
    assert.equal(fetched, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
