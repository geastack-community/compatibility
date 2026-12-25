import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { resolveExternalInstallTree } from "../src/api-analysis/external-install-tree.js";

test("scoped packages resolve required peers from their parent installation scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-peer-scope-"));
  try {
    const artifact = (name, version, extra = {}) => ({
      ...extra,
      dist: {
        tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz",
        integrity: "sha512-YWJj"
      }
    });
    const packuments = {
      "@scope/plugin": { versions: {
        "1.0.0": artifact("@scope/plugin", "1.0.0", {
          peerDependencies: { "peer-lib": "^2.0.0" }
        })
      } },
      "peer-lib": { versions: {
        "2.4.0": artifact("peer-lib", "2.4.0")
      } }
    };
    const result = await resolveExternalInstallTree({
      selected: [{ package: "host", version: "1.0.0" }],
      external_dependencies: [
        {
          from: { package: "host", version: "1.0.0" },
          dependency: { name: "@scope/plugin", range: "^1.0.0", kind: "runtime" }
        },
        {
          from: { package: "host", version: "1.0.0" },
          dependency: { name: "peer-lib", range: "^2.0.0", kind: "runtime" }
        }
      ]
    }, {
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      fetchImpl: async (url) => ({
        ok: true,
        json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
      })
    });

    assert.equal(result.status, "constraints_satisfied");
    assert.equal(result.unresolved.length, 0);
    const plugin = result.instances.find((item) => item.package === "@scope/plugin");
    const peer = result.instances.find((item) => item.package === "peer-lib");
    assert.equal(plugin.install_path, "node_modules/host/node_modules/@scope/plugin");
    assert.equal(peer.install_path, "node_modules/host/node_modules/peer-lib");
    const peerEdge = result.edges.find((edge) =>
      edge.parent_package === "@scope/plugin" && edge.dependency.kind === "peer"
    );
    assert.equal(peerEdge.resolution, "ancestor_reuse");
    assert.equal(peerEdge.target_install_path, peer.install_path);

    await mkdir(join(root, "node_modules/host"), { recursive: true });
    await writeFile(join(root, "node_modules/host/index.js"), "module.exports = require('@scope/plugin');");
    for (const instance of result.instances) {
      const packageDir = join(root, ...instance.install_path.split("/"));
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "package.json"), JSON.stringify({
        name: instance.package,
        version: instance.version,
        main: "index.js"
      }));
      const source = instance.package === "@scope/plugin"
        ? "module.exports = require('peer-lib');"
        : "module.exports = " + JSON.stringify(instance.version) + ";";
      await writeFile(join(packageDir, "index.js"), source);
    }

    const hostRequire = createRequire(join(root, "node_modules/host/index.js"));
    assert.equal(hostRequire("@scope/plugin"), "2.4.0");
    assert.equal(hostRequire.resolve("@scope/plugin"), join(
      root, "node_modules/host/node_modules/@scope/plugin/index.js"
    ));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("peer lookup ignores a nearer copy inside the requesting package", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    plugin: { versions: {
      "1.0.0": make("plugin", "1.0.0", {
        dependencies: { "peer-lib": "^1.0.0" },
        peerDependencies: { "peer-lib": "^2.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "1.5.0": make("peer-lib", "1.5.0"),
      "2.4.0": make("peer-lib", "2.4.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin", range: "^1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "peer-lib", range: "^2.0.0", kind: "runtime" }
      }
    ]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });

  assert.equal(result.status, "constraints_satisfied");
  const peerEdge = result.edges.find((edge) =>
    edge.parent_package === "plugin" && edge.dependency.kind === "peer"
  );
  assert.equal(peerEdge.target_install_path, "node_modules/host/node_modules/peer-lib");
  assert.equal(peerEdge.resolution, "ancestor_reuse");
});

test("reports a missing peer provider after searching only parent scopes", async () => {
  const pluginManifest = {
    peerDependencies: { "peer-lib": "^2.0.0" },
    dist: {
      tarball: "https://registry.npmjs.org/plugin/-/plugin-1.0.0.tgz",
      integrity: "sha512-YWJj"
    }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "host", version: "1.0.0" },
      dependency: { name: "plugin", range: "^1.0.0", kind: "runtime" }
    }]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ versions: { "1.0.0": pluginManifest } })
    })
  });

  assert.equal(result.status, "partial");
  const missing = result.unresolved.find((item) =>
    item.package === "peer-lib" && item.status === "missing_peer_provider"
  );
  assert.ok(missing);
  assert.deepEqual(missing.searched_paths, [
    "node_modules/host/node_modules/peer-lib",
    "node_modules/peer-lib"
  ]);
  assert.equal(result.instances.some((item) =>
    item.install_path === "node_modules/host/node_modules/plugin/node_modules/peer-lib"
  ), false);
});

test("does not require an optional peer provider", async () => {
  const pluginManifest = {
    peerDependencies: { "peer-lib": "^2.0.0" },
    peerDependenciesMeta: { "peer-lib": { optional: true } },
    dist: {
      tarball: "https://registry.npmjs.org/plugin/-/plugin-1.0.0.tgz",
      integrity: "sha512-YWJj"
    }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "host", version: "1.0.0" },
      dependency: { name: "plugin", range: "^1.0.0", kind: "runtime" }
    }]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ versions: { "1.0.0": pluginManifest } })
    })
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.equal(result.unresolved.length, 0);
  assert.equal(result.edges.some((edge) => edge.dependency.kind === "peer"), false);
});
