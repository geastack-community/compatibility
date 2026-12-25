import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { createRequire } from "node:module";
import { resolveExternalInstallTree } from "../src/api-analysis/external-install-tree.js";

test("materialized nested install trees follow Node's real ancestor resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-node-install-tree-"));
  try {
    const make = (name, version, extra = {}) => ({
      ...extra,
      dist: {
        tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
        integrity: "sha512-YWJj"
      }
    });
    const packuments = {
      shared: { versions: {
        "1.0.0": make("shared", "1.0.0", { dependencies: { helper: "^1.0.0" } }),
        "2.0.0": make("shared", "2.0.0", { dependencies: { helper: "^1.0.0" } })
      } },
      helper: { versions: {
        "1.5.0": make("helper", "1.5.0"),
        "2.5.0": make("helper", "2.5.0")
      } }
    };
    const solution = {
      selected: [
        { package: "a-parent", version: "1.0.0" },
        { package: "b-parent", version: "1.0.0" }
      ],
      external_dependencies: [
        { from: { package: "a-parent", version: "1.0.0" }, dependency: { name: "shared", range: "^1.0.0", kind: "runtime" } },
        { from: { package: "a-parent", version: "1.0.0" }, dependency: { name: "helper", range: "^1.0.0", kind: "runtime" } },
        { from: { package: "b-parent", version: "1.0.0" }, dependency: { name: "shared", range: "^2.0.0", kind: "runtime" } },
        { from: { package: "b-parent", version: "1.0.0" }, dependency: { name: "helper", range: "^2.0.0", kind: "runtime" } }
      ]
    };
    const result = await resolveExternalInstallTree(solution, {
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

    for (const parent of ["a-parent", "b-parent"]) {
      await mkdir(join(root, "node_modules", parent), { recursive: true });
      await writeFile(join(root, "node_modules", parent, "index.js"), "module.exports = {};");
    }
    for (const instance of result.instances) {
      const packageDir = join(root, ...instance.install_path.split("/"));
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "package.json"), JSON.stringify({
        name: instance.package,
        version: instance.version,
        main: "index.js"
      }));
      await writeFile(join(packageDir, "index.js"), `module.exports = ${JSON.stringify(instance.version)};`);
    }

    const resolveFrom = (relativeFile, name) =>
      createRequire(isAbsolute(relativeFile) ? relativeFile : join(root, relativeFile)).resolve(name);
    const loadFrom = (relativeFile, name) =>
      createRequire(isAbsolute(relativeFile) ? relativeFile : join(root, relativeFile))(name);

    assert.equal(loadFrom("node_modules/a-parent/index.js", "shared"), "1.0.0");
    assert.equal(loadFrom("node_modules/b-parent/index.js", "shared"), "2.0.0");

    const sharedOne = resolveFrom("node_modules/a-parent/index.js", "shared");
    const sharedTwo = resolveFrom("node_modules/b-parent/index.js", "shared");
    assert.equal(loadFrom(sharedOne, "helper"), "1.5.0");
    assert.equal(loadFrom(sharedTwo, "helper"), "1.5.0");
    assert.equal(loadFrom("node_modules/b-parent/index.js", "helper"), "2.5.0");

    assert.equal(sharedOne.split(sep).slice(-4).join("/"), "a-parent/node_modules/shared/index.js");
    assert.equal(sharedTwo.split(sep).slice(-4).join("/"), "b-parent/node_modules/shared/index.js");
    assert.equal(resolveFrom(sharedOne, "helper").split(sep).slice(-4).join("/"), "a-parent/node_modules/helper/index.js");
    assert.equal(resolveFrom(sharedTwo, "helper").split(sep).slice(-4).join("/"), "shared/node_modules/helper/index.js");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
