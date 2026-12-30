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
  assert.deepEqual(result.skipped, []);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].status, "platform_incompatible");
  assert.equal(result.unresolved[0].package, "platform-addon");
});

test("keeps an optional platform skip when a different required range fails", async () => {
  const result = await resolveExternalInstallTree({
    selected: [{ package: "consumer", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "consumer", version: "1.0.0" },
        dependency: { name: "platform-addon", range: "^1.0.0", kind: "optional" }
      },
      {
        from: { package: "consumer", version: "1.0.0" },
        dependency: { name: "platform-addon", range: "^2.0.0", kind: "runtime" }
      }
    ]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: fetchMetadata({
      versions: {
        "1.0.0": {
          os: ["darwin"],
          dist: {
            tarball: "https://registry.npmjs.org/platform-addon/-/platform-addon-1.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        },
        "2.0.0": {
          os: ["darwin"],
          dist: {
            tarball: "https://registry.npmjs.org/platform-addon/-/platform-addon-2.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    })
  });

  assert.equal(result.status, "partial");
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].range, "^2.0.0");
  assert.equal(result.unresolved[0].status, "platform_incompatible");
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].range, "^1.0.0");
  assert.equal(result.skipped[0].status, "optional_platform_incompatible");
});

test("accepts npm any selectors when the host libc is unknown", async () => {
  const result = await resolveExternalInstallTree({
    selected: [{ package: "consumer", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "platform-addon", range: "^1.0.0", kind: "runtime" }
    }]
  }, {
    platform: "linux",
    arch: "x64",
    libc: null,
    fetchImpl: fetchMetadata({
      versions: {
        "1.0.0": {
          os: ["any"],
          cpu: "any",
          libc: ["any"],
          dist: {
            tarball: "https://registry.npmjs.org/platform-addon/-/platform-addon-1.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    })
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.equal(result.instances.length, 1);
  assert.equal(result.instances[0].package, "platform-addon");
  assert.deepEqual(result.unresolved, []);
});
