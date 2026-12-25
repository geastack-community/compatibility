import test from "node:test";
import assert from "node:assert/strict";
import { resolveExternalInstallTree } from "../src/api-analysis/external-install-tree.js";

function metadata(os) {
  return {
    versions: {
      "1.0.0": {
        os,
        dist: {
          tarball: "https://registry.npmjs.org/platform-addon/-/platform-addon-1.0.0.tgz",
          integrity: "sha512-YWJj"
        }
      }
    }
  };
}

function fetchMetadata(value) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => value
  });
}

test("skips an optional-only dependency when no published version supports the host", async () => {
  const result = await resolveExternalInstallTree({
    selected: [{ package: "consumer", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "platform-addon", range: "^1.0.0", kind: "optional" }
    }]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: fetchMetadata(metadata(["darwin"]))
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.deepEqual(result.instances, []);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].status, "optional_platform_incompatible");
  assert.equal(result.skipped[0].package, "platform-addon");
});

test("does not skip a dependency that is also required at runtime", async () => {
  const result = await resolveExternalInstallTree({
    selected: [{ package: "consumer", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "consumer", version: "1.0.0" },
        dependency: { name: "platform-addon", range: "^1.0.0", kind: "optional" }
      },
      {
        from: { package: "consumer", version: "1.0.0" },
        dependency: { name: "platform-addon", range: "^1.0.0", kind: "runtime" }
      }
    ]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: fetchMetadata(metadata(["darwin"]))
  });

  assert.equal(result.status, "partial");
  assert.deepEqual(result.instances, []);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].status, "platform_incompatible");
  assert.equal(result.unresolved[0].package, "platform-addon");
});
