import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExternalInstallTree } from "../src/api-analysis/external-install-tree.js";

test("resolves mutually dependent peer providers through the shared parent scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-peer-cycle-"));
  try {
    const make = (name, version, extra = {}) => ({
      name,
      version,
      ...extra,
      dist: {
        tarball: "https://registry.npmjs.org/" + name + "/-/package-" + version + ".tgz",
        integrity: "sha512-YWJj"
      }
    });
    const packuments = {
      "plugin-a": { versions: {
        "1.0.0": make("plugin-a", "1.0.0", {
          peerDependencies: { "plugin-b": "^1.0.0" }
        })
      } },
      "plugin-b": { versions: {
        "1.0.0": make("plugin-b", "1.0.0", {
          peerDependencies: { "plugin-a": "^1.0.0" }
        })
      } }
    };
    const result = await resolveExternalInstallTree({
      selected: [{ package: "host", version: "1.0.0" }],
      external_dependencies: [{
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-a", range: "^1.0.0", kind: "runtime" }
      }]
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
    assert.deepEqual(result.unresolved, []);
    const pluginA = result.instances.find((item) => item.package === "plugin-a");
    const pluginB = result.instances.find((item) => item.package === "plugin-b");
    assert.equal(pluginA.install_path, "node_modules/host/node_modules/plugin-a");
    assert.equal(pluginB.install_path, "node_modules/host/node_modules/plugin-b");

    for (const instance of result.instances) {
      const directory = join(root, ...instance.install_path.split("/"));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "package.json"), JSON.stringify({
        name: instance.package,
        version: instance.version,
        main: "index.js"
      }));
      await writeFile(join(directory, "index.js"),
        "module.exports = " + JSON.stringify(instance.package) + ";");
    }

    const requireA = createRequire(join(
      root, "node_modules/host/node_modules/plugin-a/index.js"
    ));
    const requireB = createRequire(join(
      root, "node_modules/host/node_modules/plugin-b/index.js"
    ));
    assert.equal(requireA("plugin-b"), "plugin-b");
    assert.equal(requireB("plugin-a"), "plugin-a");
    assert.equal(requireA.resolve("plugin-b"), join(
      root, "node_modules/host/node_modules/plugin-b/index.js"
    ));
    assert.equal(requireB.resolve("plugin-a"), join(
      root, "node_modules/host/node_modules/plugin-a/index.js"
    ));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports an alternating-version dependency cycle instead of expanding forever", async () => {
  const make = (name, version, dependencies = {}) => ({
    dependencies,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    alpha: { versions: {
      "1.0.0": make("alpha", "1.0.0", { beta: "1.0.0" }),
      "2.0.0": make("alpha", "2.0.0", { beta: "2.0.0" })
    } },
    beta: { versions: {
      "1.0.0": make("beta", "1.0.0", { alpha: "2.0.0" }),
      "2.0.0": make("beta", "2.0.0", { alpha: "1.0.0" })
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "root", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "root", version: "1.0.0" },
      dependency: { name: "alpha", range: "1.0.0", kind: "runtime" }
    }]
  }, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });

  assert.equal(result.status, "partial");
  assert.equal(result.instances.length, 4);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].status, "repeating_dependency_cycle");
  assert.equal(result.unresolved[0].package, "alpha");
});
