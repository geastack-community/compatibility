import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { resolveExternalInstallTree } from "../src/api-analysis/external-install-tree.js";

const execFile = promisify(execFileCallback);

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


test("reports an incompatible nearest peer provider without shadow-installing it", async () => {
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
        dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "peer-lib", range: "1.5.0", kind: "runtime" }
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

  assert.equal(result.status, "partial");
  assert.equal(result.instances.filter((item) => item.package === "peer-lib").length, 1);
  const peer = result.instances.find((item) => item.package === "peer-lib");
  assert.equal(peer.version, "1.5.0");
  assert.equal(peer.install_path, "node_modules/host/node_modules/peer-lib");
  assert.equal(result.unresolved.some((item) =>
    item.status === "incompatible_peer_provider" &&
    item.package === "peer-lib" &&
    item.selected_version === "1.5.0"
  ), true);
});

test("auto-installs a missing required peer in the nearest parent scope", async () => {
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
        peerDependencies: { "peer-lib": "^2.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "2.4.0": make("peer-lib", "2.4.0")
    } }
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
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });

  assert.equal(result.status, "constraints_satisfied");
  const plugin = result.instances.find((item) => item.package === "plugin");
  const peer = result.instances.find((item) => item.package === "peer-lib");
  assert.equal(plugin.install_path, "node_modules/host/node_modules/plugin");
  assert.equal(peer.install_path, "node_modules/host/node_modules/peer-lib");
  const peerEdge = result.edges.find((edge) =>
    edge.parent_package === "plugin" && edge.dependency.kind === "peer"
  );
  assert.equal(peerEdge.resolution, "installed");
  assert.equal(peerEdge.target_instance_id, peer.instance_id);
  assert.equal(peerEdge.target_package, "peer-lib");
  assert.equal(peerEdge.target_version, "2.4.0");
  assert.equal(peerEdge.target_install_path, peer.install_path);
  assert.deepEqual(result.unresolved, []);
});


test("auto-installs a missing nested peer beside its owning parent package", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    container: { versions: {
      "1.0.0": make("container", "1.0.0", {
        dependencies: { plugin: "1.0.0" }
      })
    } },
    plugin: { versions: {
      "1.0.0": make("plugin", "1.0.0", {
        peerDependencies: { "peer-lib": "^2.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "2.4.0": make("peer-lib", "2.4.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "host", version: "1.0.0" },
      dependency: { name: "container", range: "1.0.0", kind: "runtime" }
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
  const container = result.instances.find((item) => item.package === "container");
  const plugin = result.instances.find((item) => item.package === "plugin");
  const peer = result.instances.find((item) => item.package === "peer-lib");
  assert.equal(container.install_path, "node_modules/host/node_modules/container");
  assert.equal(plugin.install_path,
    "node_modules/host/node_modules/container/node_modules/plugin");
  assert.equal(peer.install_path,
    "node_modules/host/node_modules/container/node_modules/peer-lib");
  const peerEdge = result.edges.find((edge) =>
    edge.parent_package === "plugin" && edge.dependency.kind === "peer"
  );
  assert.equal(peerEdge.resolution, "installed");
  assert.equal(peerEdge.target_install_path, peer.install_path);
  assert.deepEqual(result.unresolved, []);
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

test("resolves peers from the nearest ancestor scope in a nested install tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-nested-peer-scope-"));
  try {
    const make = (name, version, extra = {}) => ({
      ...extra,
      dist: {
        tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
        integrity: "sha512-YWJj"
      }
    });
    const packuments = {
      container: { versions: {
        "1.0.0": make("container", "1.0.0", {
          dependencies: { plugin: "1.0.0", "peer-lib": "^2.0.0" }
        })
      } },
      plugin: { versions: {
        "1.0.0": make("plugin", "1.0.0", {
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
          dependency: { name: "container", range: "1.0.0", kind: "runtime" }
        },
        {
          from: { package: "host", version: "1.0.0" },
          dependency: { name: "peer-lib", range: "1.5.0", kind: "runtime" }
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
    const container = result.instances.find((item) => item.package === "container");
    const plugin = result.instances.find((item) => item.package === "plugin");
    const localPeer = result.instances.find((item) =>
      item.package === "peer-lib" && item.version === "2.4.0"
    );
    const rootPeer = result.instances.find((item) =>
      item.package === "peer-lib" && item.version === "1.5.0"
    );
    assert.equal(container.install_path, "node_modules/host/node_modules/container");
    assert.equal(plugin.install_path,
      "node_modules/host/node_modules/container/node_modules/plugin");
    assert.equal(localPeer.install_path,
      "node_modules/host/node_modules/container/node_modules/peer-lib");
    assert.equal(rootPeer.install_path, "node_modules/host/node_modules/peer-lib");

    const peerEdge = result.edges.find((edge) =>
      edge.parent_package === "plugin" && edge.dependency.kind === "peer"
    );
    assert.equal(peerEdge.resolution, "ancestor_reuse");
    assert.equal(peerEdge.target_install_path, localPeer.install_path);

    for (const instance of result.instances) {
      const packageDir = join(root, ...instance.install_path.split("/"));
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "package.json"), JSON.stringify({
        name: instance.package,
        version: instance.version,
        main: "index.js"
      }));
      const source = instance.package === "plugin"
        ? "module.exports = require('peer-lib');"
        : "module.exports = " + JSON.stringify(instance.version) + ";";
      await writeFile(join(packageDir, "index.js"), source);
    }

    const pluginRequire = createRequire(join(
      root,
      "node_modules/host/node_modules/container/node_modules/plugin/index.js"
    ));
    assert.equal(pluginRequire("peer-lib"), "2.4.0");
    assert.equal(pluginRequire.resolve("peer-lib"), join(
      root,
      "node_modules/host/node_modules/container/node_modules/peer-lib/index.js"
    ));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("materialized external peers resolve selected internal package anchors in Node.js", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-internal-peer-anchor-"));
  try {
    const pluginManifest = {
      peerDependencies: { "consumer-core": "^1.0.0" },
      dist: {
        tarball: "https://registry.npmjs.org/plugin/-/plugin-1.0.0.tgz",
        integrity: "sha512-YWJj"
      }
    };
    const result = await resolveExternalInstallTree({
      selected: [
        { package: "host", version: "1.0.0" },
        { package: "consumer-core", version: "1.4.0" }
      ],
      external_dependencies: [{
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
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
    const plugin = result.instances.find((item) => item.package === "plugin");
    const peerEdge = result.edges.find((edge) =>
      edge.parent_package === "plugin" && edge.dependency.kind === "peer"
    );
    assert.equal(peerEdge.resolution, "internal_anchor");
    assert.equal(peerEdge.target_install_path, "node_modules/consumer-core");

    const internalDir = join(root, "node_modules/consumer-core");
    const pluginDir = join(root, ...plugin.install_path.split("/"));
    await mkdir(internalDir, { recursive: true });
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(internalDir, "package.json"), JSON.stringify({
      name: "consumer-core", version: "1.4.0", main: "index.js"
    }));
    await writeFile(join(internalDir, "index.js"), "module.exports = 'internal-core@1.4.0';");
    await writeFile(join(pluginDir, "package.json"), JSON.stringify({
      name: "plugin", version: "1.0.0", main: "index.js"
    }));
    await writeFile(join(pluginDir, "index.js"), "module.exports = require('consumer-core');");

    const pluginRequire = createRequire(join(pluginDir, "index.js"));
    assert.equal(pluginRequire("consumer-core"), "internal-core@1.4.0");
    assert.equal(pluginRequire.resolve("consumer-core"), join(internalDir, "index.js"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("matches npm warning-mode lookup with an incompatible ancestor peer provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-npm-peer-placement-"));
  const packagesDir = join(root, "packages");
  const tarballsDir = join(root, "tarballs");
  const installDir = join(root, "consumer");
  await mkdir(packagesDir, { recursive: true });
  await mkdir(tarballsDir, { recursive: true });
  await mkdir(installDir, { recursive: true });

  const run = async (args, cwd) => {
    try {
      return await execFile("npm", args, {
        cwd,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, npm_config_update_notifier: "false" }
      });
    } catch (error) {
      assert.fail("npm " + args.join(" ") + " failed: " +
        (error.stderr || error.message));
    }
  };
  const pack = async (name, version, manifest, main = "module.exports = " + JSON.stringify(version) + ";") => {
    const directory = join(packagesDir, name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({
      name, version, main: "index.js", ...manifest
    }, null, 2));
    await writeFile(join(directory, "index.js"), main);
    const result = await run(["pack", "--json", "--pack-destination", tarballsDir], directory);
    const packedResult = JSON.parse(result.stdout);
    const packed = Array.isArray(packedResult) ? packedResult[0] : Object.values(packedResult)[0];
    return join(tarballsDir, packed.filename);
  };

  try {
    const peerV1 = await pack("peer-lib-v1", "1.5.0", { name: "peer-lib" });
    const peerV2 = await pack("peer-lib-v2", "2.4.0", { name: "peer-lib" });
    const plugin = await pack("plugin", "1.0.0", {
      peerDependencies: { "peer-lib": "^2.0.0" }
    }, "module.exports = require('peer-lib');");
    const container = await pack("container", "1.0.0", {
      dependencies: {
        plugin: "file:" + plugin,
        "peer-lib": "file:" + peerV2
      }
    });
    const host = await pack("host", "1.0.0", {
      dependencies: {
        container: "file:" + container,
        "peer-lib": "file:" + peerV1
      }
    });

    await writeFile(join(installDir, "package.json"), JSON.stringify({
      name: "npm-peer-placement-fixture",
      version: "1.0.0",
      private: true,
      dependencies: { host: "file:" + host }
    }, null, 2));
    await run([
      "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--package-lock=false"
    ], installDir);

    const pluginEntry = join(
      installDir, "node_modules/host/node_modules/container/node_modules/plugin/index.js"
    );
    const pluginRequire = createRequire(pluginEntry);
    assert.equal(pluginRequire("peer-lib"), "1.5.0");
    assert.equal(pluginRequire.resolve("peer-lib"), join(
      installDir,
      "node_modules/peer-lib/index.js"
    ));
    assert.equal(createRequire(join(
      installDir, "node_modules/host/index.js"
    )).resolve("peer-lib"), join(
      installDir, "node_modules/peer-lib/index.js"
    ));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});



test("npm does not auto-install an optional peer provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-npm-optional-peer-"));
  const packageDir = join(root, "packages");
  const tarballsDir = join(root, "tarballs");
  const installDir = join(root, "consumer");
  await mkdir(packageDir, { recursive: true });
  await mkdir(tarballsDir, { recursive: true });
  await mkdir(installDir, { recursive: true });

  try {
    const pluginDir = join(packageDir, "plugin");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), JSON.stringify({
      name: "plugin",
      version: "1.0.0",
      main: "index.js",
      peerDependencies: { "optional-peer": "^1.0.0" },
      peerDependenciesMeta: { "optional-peer": { optional: true } }
    }, null, 2));
    await writeFile(join(pluginDir, "index.js"), "module.exports = 'plugin';");
    const packed = await execFile("npm", [
      "pack", "--json", "--pack-destination", tarballsDir
    ], {
      cwd: pluginDir,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, npm_config_update_notifier: "false" }
    });
    const pluginTarball = join(tarballsDir, JSON.parse(packed.stdout)[0].filename);

    await writeFile(join(installDir, "package.json"), JSON.stringify({
      name: "npm-optional-peer-fixture",
      version: "1.0.0",
      private: true,
      dependencies: { plugin: "file:" + pluginTarball }
    }, null, 2));

    await execFile("npm", [
      "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--package-lock=false"
    ], {
      cwd: installDir,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, npm_config_update_notifier: "false" }
    });

    const pluginEntry = join(installDir, "node_modules/plugin/index.js");
    const pluginRequire = createRequire(pluginEntry);
    assert.equal(pluginRequire("plugin"), "plugin");
    assert.throws(() => pluginRequire.resolve("optional-peer"), {
      code: "MODULE_NOT_FOUND"
    });
    await assert.rejects(
      import("node:fs/promises").then(({ access }) =>
        access(join(installDir, "node_modules/optional-peer"))
      ),
      { code: "ENOENT" }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("npm auto-installs a missing required peer from the configured registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-npm-auto-peer-"));
  const packagesDir = join(root, "packages");
  const tarballsDir = join(root, "tarballs");
  const installDir = join(root, "consumer");
  await mkdir(packagesDir, { recursive: true });
  await mkdir(tarballsDir, { recursive: true });
  await mkdir(installDir, { recursive: true });
  let server;

  const pack = async (name, version, manifest = {}) => {
    const directory = join(packagesDir, name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({
      name, version, main: "index.js", ...manifest
    }, null, 2));
    await writeFile(join(directory, "index.js"), "module.exports = " + JSON.stringify(version) + ";");
    const result = await execFile("npm", [
      "pack", "--json", "--pack-destination", tarballsDir
    ], {
      cwd: directory,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, npm_config_update_notifier: "false" }
    });
    return join(tarballsDir, JSON.parse(result.stdout)[0].filename);
  };

  try {
    const peerTarball = await pack("peer-lib", "2.4.0");
    const peerBytes = await readFile(peerTarball);
    const integrity = "sha512-" + createHash("sha512").update(peerBytes).digest("base64");
    const pluginTarball = await pack("plugin", "1.0.0", {
      peerDependencies: { "peer-lib": "^2.0.0" }
    });

    server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/peer-lib") {
        const base = "http://127.0.0.1:" + server.address().port;
        response.writeHead(200, { "content-type": "application/vnd.npm.install-v1+json" });
        response.end(JSON.stringify({
          name: "peer-lib",
          "dist-tags": { latest: "2.4.0" },
          versions: {
            "2.4.0": {
              name: "peer-lib",
              version: "2.4.0",
              dist: {
                tarball: base + "/peer-lib/-/peer-lib-2.4.0.tgz",
                integrity
              }
            }
          }
        }));
        return;
      }
      if (request.method === "GET" && request.url === "/peer-lib/-/peer-lib-2.4.0.tgz") {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(peerBytes);
        return;
      }
      response.writeHead(404);
      response.end("not found");
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const registry = "http://127.0.0.1:" + server.address().port;

    await writeFile(join(installDir, "package.json"), JSON.stringify({
      name: "npm-auto-peer-fixture",
      version: "1.0.0",
      private: true,
      dependencies: { plugin: "file:" + pluginTarball }
    }, null, 2));
    await execFile("npm", [
      "install", "--registry=" + registry, "--ignore-scripts", "--no-audit",
      "--no-fund", "--package-lock=false"
    ], {
      cwd: installDir,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, npm_config_update_notifier: "false" }
    });

    const pluginEntry = join(installDir, "node_modules/plugin/index.js");
    const pluginRequire = createRequire(pluginEntry);
    assert.equal(pluginRequire("peer-lib"), "2.4.0");
    assert.equal(pluginRequire.resolve("peer-lib"), join(
      installDir, "node_modules/peer-lib/index.js"
    ));
  } finally {
    if (server?.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("npm strict peer mode rejects an incompatible direct provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-npm-peer-conflict-"));
  const packagesDir = join(root, "packages");
  const tarballsDir = join(root, "tarballs");
  const installDir = join(root, "consumer");
  await mkdir(packagesDir, { recursive: true });
  await mkdir(tarballsDir, { recursive: true });
  await mkdir(installDir, { recursive: true });

  const pack = async (name, version, manifest) => {
    const directory = join(packagesDir, name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({
      name, version, ...manifest
    }, null, 2));
    await writeFile(join(directory, "index.js"), "module.exports = " + JSON.stringify(version) + ";");
    const result = await execFile("npm", [
      "pack", "--json", "--pack-destination", tarballsDir
    ], {
      cwd: directory,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, npm_config_update_notifier: "false" }
    });
    return join(tarballsDir, JSON.parse(result.stdout)[0].filename);
  };

  try {
    const peerV1 = await pack("peer-lib-v1", "1.5.0", { name: "peer-lib" });
    const plugin = await pack("plugin", "1.0.0", {
      name: "plugin",
      peerDependencies: { "peer-lib": "^2.0.0" }
    });
    const host = await pack("host", "1.0.0", {
      name: "host",
      dependencies: {
        plugin: "file:" + plugin,
        "peer-lib": "file:" + peerV1
      }
    });
    await writeFile(join(installDir, "package.json"), JSON.stringify({
      name: "npm-peer-conflict-fixture",
      version: "1.0.0",
      private: true,
      dependencies: { host: "file:" + host }
    }, null, 2));

    await assert.rejects(
      execFile("npm", [
        "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
        "--package-lock=false", "--strict-peer-deps"
      ], {
        cwd: installDir,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, npm_config_update_notifier: "false" }
      }),
      (error) => {
        const output = String(error.stderr || error.stdout || error.message);
        assert.match(output, /ERESOLVE|peer dependency/i);
        return true;
      }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("resolves the narrowest peer range before a broad sibling peer range", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "plugin-broad": { versions: {
      "1.0.0": make("plugin-broad", "1.0.0", {
        peerDependencies: { "peer-lib": "*" }
      })
    } },
    "plugin-narrow": { versions: {
      "1.0.0": make("plugin-narrow", "1.0.0", {
        peerDependencies: { "peer-lib": "^1.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "1.9.0": make("peer-lib", "1.9.0"),
      "2.4.0": make("peer-lib", "2.4.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-broad", range: "1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-narrow", range: "1.0.0", kind: "runtime" }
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
  const peer = result.instances.find((item) => item.package === "peer-lib");
  assert.equal(peer.version, "1.9.0");
  assert.equal(peer.install_path, "node_modules/host/node_modules/peer-lib");
  assert.equal(result.unresolved.length, 0);
});


test("selects one peer version satisfying every sibling request in a shared scope", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "plugin-minimum": { versions: {
      "1.0.0": make("plugin-minimum", "1.0.0", {
        peerDependencies: { "peer-lib": ">=1.0.0" }
      })
    } },
    "plugin-major": { versions: {
      "1.0.0": make("plugin-major", "1.0.0", {
        peerDependencies: { "peer-lib": "^1.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "1.9.0": make("peer-lib", "1.9.0"),
      "2.4.0": make("peer-lib", "2.4.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-minimum", range: "1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-major", range: "1.0.0", kind: "runtime" }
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
  const peers = result.instances.filter((item) => item.package === "peer-lib");
  assert.equal(peers.length, 1);
  assert.equal(peers[0].version, "1.9.0");
  const peerEdges = result.edges.filter((edge) =>
    edge.dependency.name === "peer-lib" && edge.dependency.kind === "peer"
  );
  assert.equal(peerEdges.length, 2);
  assert.deepEqual(
    new Set(peerEdges.map((edge) => edge.target_install_path)),
    new Set(["node_modules/host/node_modules/peer-lib"])
  );
});


test("reports every sibling peer constraint when their ranges have no common version", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "plugin-v1": { versions: {
      "1.0.0": make("plugin-v1", "1.0.0", {
        peerDependencies: { "peer-lib": "^1.0.0" }
      })
    } },
    "plugin-v2": { versions: {
      "1.0.0": make("plugin-v2", "1.0.0", {
        peerDependencies: { "peer-lib": "^2.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "1.9.0": make("peer-lib", "1.9.0"),
      "2.4.0": make("peer-lib", "2.4.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-v1", range: "1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-v2", range: "1.0.0", kind: "runtime" }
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

  assert.equal(result.status, "partial");
  assert.equal(result.instances.some((item) => item.package === "peer-lib"), false);
  assert.equal(result.unresolved.length, 2);
  assert.deepEqual(
    new Set(result.unresolved.map((item) => item.range)),
    new Set(["^1.0.0", "^2.0.0"])
  );
  assert.ok(result.unresolved.every((item) => item.status === "no_matching_verified_version"));
});

test("checks each sibling peer range against an existing shared provider", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "plugin-v1": { versions: {
      "1.0.0": make("plugin-v1", "1.0.0", {
        peerDependencies: { "peer-lib": "^1.0.0" }
      })
    } },
    "plugin-v2": { versions: {
      "1.0.0": make("plugin-v2", "1.0.0", {
        peerDependencies: { "peer-lib": "^2.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "1.9.0": make("peer-lib", "1.9.0"),
      "2.4.0": make("peer-lib", "2.4.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-v1", range: "1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin-v2", range: "1.0.0", kind: "runtime" }
      },
      {
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "peer-lib", range: "1.9.0", kind: "runtime" }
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

  assert.equal(result.status, "partial");
  const provider = result.instances.find((item) => item.package === "peer-lib");
  assert.equal(provider.version, "1.9.0");
  assert.equal(provider.install_path, "node_modules/host/node_modules/peer-lib");
  const resolvedPeerEdges = result.edges.filter((edge) =>
    edge.dependency.name === "peer-lib" && edge.dependency.kind === "peer"
  );
  assert.equal(resolvedPeerEdges.length, 1);
  assert.equal(resolvedPeerEdges[0].parent_package, "plugin-v1");
  assert.equal(resolvedPeerEdges[0].target_install_path, provider.install_path);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].status, "incompatible_peer_provider");
  assert.equal(result.unresolved[0].range, "^2.0.0");
  assert.equal(result.unresolved[0].selected_version, "1.9.0");
  assert.equal(result.instances.filter((item) => item.package === "peer-lib").length, 1);
});

test("keeps peer providers isolated across independent nested parent scopes", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-independent-peer-scopes-"));
  try {
    const make = (name, version, extra = {}) => ({
      ...extra,
      dist: {
        tarball: "https://registry.npmjs.org/" + encodeURIComponent(name) + "/-/package-" + version + ".tgz",
        integrity: "sha512-YWJj"
      }
    });
    const packuments = {
      "left-container": { versions: {
        "1.0.0": make("left-container", "1.0.0", {
          dependencies: { "left-plugin": "1.0.0" }
        })
      } },
      "right-container": { versions: {
        "1.0.0": make("right-container", "1.0.0", {
          dependencies: { "right-plugin": "1.0.0" }
        })
      } },
      "left-plugin": { versions: {
        "1.0.0": make("left-plugin", "1.0.0", {
          peerDependencies: { "peer-lib": "^1.0.0" }
        })
      } },
      "right-plugin": { versions: {
        "1.0.0": make("right-plugin", "1.0.0", {
          peerDependencies: { "peer-lib": "^2.0.0" }
        })
      } },
      "peer-lib": { versions: {
        "1.9.0": make("peer-lib", "1.9.0"),
        "2.4.0": make("peer-lib", "2.4.0")
      } }
    };
    const result = await resolveExternalInstallTree({
      selected: [{ package: "host", version: "1.0.0" }],
      external_dependencies: [
        {
          from: { package: "host", version: "1.0.0" },
          dependency: { name: "left-container", range: "1.0.0", kind: "runtime" }
        },
        {
          from: { package: "host", version: "1.0.0" },
          dependency: { name: "right-container", range: "1.0.0", kind: "runtime" }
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
    assert.deepEqual(result.unresolved, []);
    const leftPeer = result.instances.find((item) =>
      item.package === "peer-lib" && item.version === "1.9.0"
    );
    const rightPeer = result.instances.find((item) =>
      item.package === "peer-lib" && item.version === "2.4.0"
    );
    assert.equal(leftPeer.install_path,
      "node_modules/host/node_modules/left-container/node_modules/peer-lib");
    assert.equal(rightPeer.install_path,
      "node_modules/host/node_modules/right-container/node_modules/peer-lib");

    for (const instance of result.instances) {
      const packageDir = join(root, ...instance.install_path.split("/"));
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "package.json"), JSON.stringify({
        name: instance.package,
        version: instance.version,
        main: "index.js"
      }));
      const source = instance.package.endsWith("-plugin")
        ? "module.exports = require('peer-lib');"
        : "module.exports = " + JSON.stringify(instance.version) + ";";
      await writeFile(join(packageDir, "index.js"), source);
    }

    const leftRequire = createRequire(join(
      root,
      "node_modules/host/node_modules/left-container/node_modules/left-plugin/index.js"
    ));
    const rightRequire = createRequire(join(
      root,
      "node_modules/host/node_modules/right-container/node_modules/right-plugin/index.js"
    ));
    assert.equal(leftRequire("peer-lib"), "1.9.0");
    assert.equal(rightRequire("peer-lib"), "2.4.0");
    assert.equal(leftRequire.resolve("peer-lib"), join(
      root,
      "node_modules/host/node_modules/left-container/node_modules/peer-lib/index.js"
    ));
    assert.equal(rightRequire.resolve("peer-lib"), join(
      root,
      "node_modules/host/node_modules/right-container/node_modules/peer-lib/index.js"
    ));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves runtime dependencies introduced by an installed peer provider", async () => {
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
        peerDependencies: { "peer-lib": "^1.0.0" }
      })
    } },
    "peer-lib": { versions: {
      "1.9.0": make("peer-lib", "1.9.0", {
        dependencies: { "peer-helper": "^1.0.0" }
      })
    } },
    "peer-helper": { versions: {
      "1.2.0": make("peer-helper", "1.2.0")
    } }
  };
  const result = await resolveExternalInstallTree({
    selected: [{ package: "host", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "host", version: "1.0.0" },
      dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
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
  const peer = result.instances.find((item) => item.package === "peer-lib");
  const helper = result.instances.find((item) => item.package === "peer-helper");
  assert.equal(peer.install_path, "node_modules/host/node_modules/peer-lib");
  assert.equal(helper.version, "1.2.0");
  assert.equal(helper.install_path,
    "node_modules/host/node_modules/peer-lib/node_modules/peer-helper");
  const helperEdge = result.edges.find((edge) =>
    edge.parent_package === "peer-lib" && edge.dependency.name === "peer-helper"
  );
  assert.equal(helperEdge.dependency.kind, "runtime");
  assert.equal(helperEdge.target_install_path, helper.install_path);
});


test("npm reuses an already installed provider for an optional peer", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-npm-optional-peer-present-"));
  const packageDir = join(root, "packages");
  const tarballsDir = join(root, "tarballs");
  const installDir = join(root, "consumer");
  await mkdir(packageDir, { recursive: true });
  await mkdir(tarballsDir, { recursive: true });
  await mkdir(installDir, { recursive: true });

  try {
    const optionalPeerDir = join(packageDir, "optional-peer");
    await mkdir(optionalPeerDir, { recursive: true });
    await writeFile(join(optionalPeerDir, "package.json"), JSON.stringify({
      name: "optional-peer",
      version: "1.4.0",
      main: "index.js"
    }, null, 2));
    await writeFile(join(optionalPeerDir, "index.js"), "module.exports = 'optional-peer-1.4.0';");

    const pluginDir = join(packageDir, "plugin");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "package.json"), JSON.stringify({
      name: "plugin",
      version: "1.0.0",
      main: "index.js",
      peerDependencies: { "optional-peer": "^1.0.0" },
      peerDependenciesMeta: { "optional-peer": { optional: true } }
    }, null, 2));
    await writeFile(join(pluginDir, "index.js"), "module.exports = require('optional-peer');");

    const pack = async (cwd) => {
      const packed = await execFile("npm", [
        "pack", "--json", "--pack-destination", tarballsDir
      ], {
        cwd,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, npm_config_update_notifier: "false" }
      });
      return join(tarballsDir, JSON.parse(packed.stdout)[0].filename);
    };
    const optionalPeerTarball = await pack(optionalPeerDir);
    const pluginTarball = await pack(pluginDir);

    await writeFile(join(installDir, "package.json"), JSON.stringify({
      name: "npm-optional-peer-present-fixture",
      version: "1.0.0",
      private: true,
      dependencies: {
        plugin: "file:" + pluginTarball,
        "optional-peer": "file:" + optionalPeerTarball
      }
    }, null, 2));

    await execFile("npm", [
      "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--package-lock=false"
    ], {
      cwd: installDir,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, npm_config_update_notifier: "false" }
    });

    const pluginEntry = join(installDir, "node_modules/plugin/index.js");
    const pluginRequire = createRequire(pluginEntry);
    assert.equal(pluginRequire("plugin"), "optional-peer-1.4.0");
    assert.equal(pluginRequire.resolve("optional-peer"), join(
      installDir, "node_modules/optional-peer/index.js"
    ));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
