import test from "node:test";
import assert from "node:assert/strict";
import { resolveExternalInstallTree } from "../src/api-analysis/external-install-tree.js";

function make(name, version, extra = {}) {
  return {
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) +
        "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  };
}

const platform = { platform: "linux", arch: "x64", libc: "glibc" };

test("does not install an absent optional peer dependency", async () => {
  const requested = [];
  const packuments = {
    plugin: { versions: {
      "1.0.0": make("plugin", "1.0.0", {
        peerDependencies: { "peer-lib": "^1.0.0" },
        peerDependenciesMeta: { "peer-lib": { optional: true } }
      })
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "host", version: "1.0.0" },
      dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
    }]
  }, {
    ...platform,
    fetchImpl: async (url) => {
      const name = decodeURIComponent(new URL(url).pathname.slice(1));
      requested.push(name);
      return { ok: true, json: async () => packuments[name] };
    }
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(requested, ["plugin"]);
  assert.equal(result.instances.some((item) => item.package === "peer-lib"), false);
  assert.ok(result.skipped.some((item) =>
    item.package === "peer-lib" && item.status === "optional_peer_not_provided"
  ));
});

test("uses an already selected internal package for an optional peer dependency", async () => {
  const packuments = {
    plugin: { versions: {
      "1.0.0": make("plugin", "1.0.0", {
        peerDependencies: { "peer-lib": "^1.0.0" },
        peerDependenciesMeta: { "peer-lib": { optional: true } }
      })
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [
      { package: "host", version: "1.0.0" },
      { package: "peer-lib", version: "1.4.0" }
    ],
    external_dependencies: [{
      from: { package: "host", version: "1.0.0" },
      dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
    }]
  }, {
    ...platform,
    fetchImpl: async (url) => {
      const name = decodeURIComponent(new URL(url).pathname.slice(1));
      return { ok: true, json: async () => packuments[name] };
    }
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.deepEqual(result.unresolved, []);
  const edge = result.edges.find((item) =>
    item.parent_package === "plugin" && item.dependency.name === "peer-lib"
  );
  assert.equal(edge.resolution, "internal_anchor");
  assert.equal(edge.target_package, "peer-lib");
  assert.equal(edge.target_version, "1.4.0");
  assert.equal(edge.target_install_path, "node_modules/peer-lib");
});
