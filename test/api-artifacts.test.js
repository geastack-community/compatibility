import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSelectedArtifacts,
  validateArchiveEntries,
  verifyTarballIntegrity
} from "../src/api-analysis/artifacts.js";
import { acquireExternalArtifacts, resolveExternalPackages, acquireExternalInstallTreeArtifacts } from "../src/api-analysis/external.js";

const execFile = promisify(execFileCallback);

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
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), "sha512-YWJj"), /Malformed sha512 digest length/);
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), "sha384-YWJj"), /Malformed sha384 digest length/);
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), "sha256-YWJj"), /Malformed sha256 digest length/);
  assert.throws(() => verifyTarballIntegrity(Buffer.from("x"), "sha512-!!!!"), /Malformed sha512/);
});

test("accepts standard and monorepo npm archive roots while rejecting unsafe paths", () => {
  assert.equal(validateArchiveEntries("package/\npackage/package.json\npackage/index.js\n"), 3);
  assert.equal(validateArchiveEntries("node v22.20/\nnode v22.20/index.d.ts\n"), 2);
  assert.equal(validateArchiveEntries("react/\nreact/index.d.ts\n"), 2);
  assert.equal(validateArchiveEntries(
    "package\npackage/package.json\n",
    "drwxr-xr-x root/root 0 2026-12-30 package/\n-rw-r--r-- root/root 10 2026-12-30 package/package.json\n"
  ), 2);
  assert.throws(() => validateArchiveEntries(
    "package\npackage/package.json\n",
    "-rw-r--r-- root/root 10 2026-12-30 package\n-rw-r--r-- root/root 10 2026-12-30 package/package.json\n"
  ), /Unsafe archive root entry/);
  assert.throws(() => validateArchiveEntries("package/../../outside"), /Unsafe path/);
  assert.throws(() => validateArchiveEntries("/etc/passwd"), /Unsafe absolute path/);
  assert.throws(() => validateArchiveEntries("package/package.json\nother/index.d.ts"), /Multiple top-level roots/);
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

test("downloads, verifies, extracts, and links an exact npm package artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-artifact-integration-"));
  try {
    const packageRoot = join(root, "package");
    const outputRoot = join(root, "artifacts");
    const archive = join(root, "pkg.tgz");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "@scope/pkg",
      version: "1.0.0",
      types: "./index.d.ts"
    }));
    await writeFile(join(packageRoot, "index.d.ts"), "export interface Value { id: string }\n");
    await execFile("tar", ["-czf", archive, "-C", root, "package"]);
    const bytes = await readFile(archive);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const tarballUrl = "https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz";
    const solution = {
      status: "constraints_satisfied",
      selected: [{
        package: "@scope/pkg",
        version: "1.0.0",
        dist: { tarball: tarballUrl, integrity }
      }]
    };

    const result = await acquireSelectedArtifacts(solution, {
      outputDir: outputRoot,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: tarballUrl,
        arrayBuffer: async () => bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        )
      })
    });

    assert.equal(result.status, "artifacts_acquired");
    assert.equal(result.solution_sha256, createHash("sha256").update(JSON.stringify(solution)).digest("hex"));
    assert.equal(result.packages[0].verified_integrity.algorithm, "sha512");
    assert.equal(JSON.parse(await readFile(join(result.output_root, "@scope", "pkg", "package.json"), "utf8")).version, "1.0.0");
    assert.equal(
      await realpath(join(result.output_root, "node_modules", "@scope", "pkg")),
      await realpath(join(result.output_root, "@scope", "pkg"))
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("resolves exact external npm versions and their required transitive dependencies", async () => {
  const packuments = {
    "external-package": {
      versions: {
        "1.0.0": { dist: { tarball: "https://registry.npmjs.org/external-package/-/external-package-1.0.0.tgz", integrity: "sha512-YWJj" } },
        "1.4.0": {
          dependencies: { "transitive-package": "^2.0.0" },
          dist: { tarball: "https://registry.npmjs.org/external-package/-/external-package-1.4.0.tgz", integrity: "sha512-YWJj" }
        }
      }
    },
    "transitive-package": {
      versions: {
        "2.0.0": { dist: { tarball: "https://registry.npmjs.org/transitive-package/-/transitive-package-2.0.0.tgz", integrity: "sha512-YWJj" } },
        "2.5.0": { dist: { tarball: "https://registry.npmjs.org/transitive-package/-/transitive-package-2.5.0.tgz", integrity: "sha512-YWJj" } }
      }
    }
  };
  const solution = {
    external_dependencies: [{
      from: { package: "@geastack/compiler", version: "1.0.69" },
      dependency: { name: "external-package", range: "^1.2.0", kind: "runtime" }
    }]
  };
  const result = await resolveExternalPackages(solution, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.deepEqual(result.packages.map((item) => [item.package, item.version]), [
    ["external-package", "1.4.0"],
    ["transitive-package", "2.5.0"]
  ]);
  assert.deepEqual(result.unresolved, []);
});

test("keeps conflicting external npm ranges explicitly unresolved", async () => {
  const solution = {
    external_dependencies: [
      { from: { package: "a", version: "1.0.0" }, dependency: { name: "external-package", range: "^1.0.0", kind: "runtime" } },
      { from: { package: "b", version: "1.0.0" }, dependency: { name: "external-package", range: "^2.0.0", kind: "runtime" } }
    ]
  };
  const result = await resolveExternalPackages(solution, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        versions: {
          "1.5.0": { dist: { tarball: "https://registry.npmjs.org/external-package/-/external-package-1.5.0.tgz", integrity: "sha512-YWJj" } },
          "2.5.0": { dist: { tarball: "https://registry.npmjs.org/external-package/-/external-package-2.5.0.tgz", integrity: "sha512-YWJj" } }
        }
      })
    })
  });
  assert.equal(result.packages.length, 0);
  assert.equal(result.unresolved[0].status, "no_matching_verified_version");
});


test("downloads and verifies external npm artifacts into a separate artifact tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-external-artifact-"));
  try {
    const packageRoot = join(root, "package");
    const archive = join(root, "external.tgz");
    const outputRoot = join(root, "artifacts");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "external-package",
      version: "1.2.0",
      types: "./index.d.ts"
    }));
    await writeFile(join(packageRoot, "index.d.ts"), "export interface External { id: string }\n");
    await execFile("tar", ["-czf", archive, "-C", root, "package"]);
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const tarball = "https://registry.npmjs.org/external-package/-/external-package-1.2.0.tgz";
    const solution = {
      external_dependencies: [{
        from: { package: "@geastack/compiler", version: "1.0.69" },
        dependency: { name: "external-package", range: "^1.0.0", kind: "runtime" }
      }]
    };
    const result = await acquireExternalArtifacts(solution, {
      outputDir: outputRoot,
      fetchImpl: async (url) => {
        if (String(url).includes("/-/")) {
          return {
            ok: true,
            status: 200,
            url: tarball,
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          };
        }
        return {
          ok: true,
          json: async () => ({
            versions: {
              "1.2.0": { dist: { tarball, integrity } }
            }
          })
        };
      }
    });
    assert.equal(result.unresolved.length, 0);
    assert.equal(result.packages[0].version, "1.2.0");
    assert.equal(result.packages[0].verified_integrity.algorithm, "sha512");
    assert.equal(
      await realpath(join(outputRoot, "node_modules", "external-package")),
      await realpath(join(outputRoot, "_external", "external-package"))
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("resolves only optional dependencies compatible with the selected host platform", async () => {
  const packuments = {
    rolldown: {
      versions: {
        "1.3.4": {
          optionalDependencies: {
            "host-binding": "1.3.4",
            "other-os-binding": "1.3.4",
            "other-cpu-binding": "1.3.4"
          },
          dist: {
            tarball: "https://registry.npmjs.org/rolldown/-/rolldown-1.3.4.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    },
    "host-binding": {
      versions: {
        "1.3.4": {
          os: ["linux"],
          cpu: ["x64"],
          libc: ["glibc"],
          dist: {
            tarball: "https://registry.npmjs.org/host-binding/-/host-binding-1.3.4.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    },
    "other-os-binding": {
      versions: {
        "1.3.4": {
          os: ["darwin"],
          cpu: ["arm64"],
          dist: {
            tarball: "https://registry.npmjs.org/other-os-binding/-/other-os-binding-1.3.4.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    },
    "other-cpu-binding": {
      versions: {
        "1.3.4": {
          os: ["linux"],
          cpu: ["arm64"],
          dist: {
            tarball: "https://registry.npmjs.org/other-cpu-binding/-/other-cpu-binding-1.3.4.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    }
  };
  const solution = {
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "rolldown", range: "1.3.4", kind: "runtime" }
    }]
  };
  const result = await resolveExternalPackages(solution, {
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });

  assert.deepEqual(result.platform, { os: "linux", cpu: "x64", libc: "glibc" });
  assert.deepEqual(result.packages.map((item) => item.package), ["host-binding", "rolldown"]);
  assert.deepEqual(result.skipped.map((item) => [item.package, item.status]), [
    ["other-cpu-binding", "optional_platform_incompatible"],
    ["other-os-binding", "optional_platform_incompatible"]
  ]);
  assert.deepEqual(result.unresolved, []);
});

test("honors negated npm os and cpu selectors for optional dependencies", async () => {
  const packuments = {
    "portable-package": {
      versions: {
        "1.0.0": {
          optionalDependencies: { "excluded-binding": "1.0.0" },
          dist: {
            tarball: "https://registry.npmjs.org/portable-package/-/portable-package-1.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    },
    "excluded-binding": {
      versions: {
        "1.0.0": {
          os: ["!linux"],
          cpu: ["!x64"],
          dist: {
            tarball: "https://registry.npmjs.org/excluded-binding/-/excluded-binding-1.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    }
  };
  const solution = {
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "portable-package", range: "1.0.0", kind: "runtime" }
    }]
  };
  const result = await resolveExternalPackages(solution, {
    platform: "linux",
    arch: "x64",
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages[0].package, "portable-package");
  assert.equal(result.skipped[0].package, "excluded-binding");
});


test("keeps libc-specific optional dependencies eligible when host libc is unknown", async () => {
  const packuments = {
    "portable-package": {
      versions: {
        "1.0.0": {
          optionalDependencies: { "glibc-binding": "1.0.0" },
          dist: {
            tarball: "https://registry.npmjs.org/portable-package/-/portable-package-1.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    },
    "glibc-binding": {
      versions: {
        "1.0.0": {
          os: ["linux"],
          cpu: ["x64"],
          libc: ["glibc"],
          dist: {
            tarball: "https://registry.npmjs.org/glibc-binding/-/glibc-binding-1.0.0.tgz",
            integrity: "sha512-YWJj"
          }
        }
      }
    }
  };
  const solution = {
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "portable-package", range: "1.0.0", kind: "runtime" }
    }]
  };
  const result = await resolveExternalPackages(solution, {
    platform: "linux",
    arch: "x64",
    libc: null,
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });

  assert.deepEqual(result.platform, { os: "linux", cpu: "x64", libc: null });
  assert.deepEqual(result.packages.map((item) => item.package), ["glibc-binding", "portable-package"]);
  assert.deepEqual(result.skipped, []);

  const knownMusl = await resolveExternalPackages(solution, {
    platform: "linux",
    arch: "x64",
    libc: "musl",
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.deepEqual(knownMusl.packages.map((item) => item.package), ["portable-package"]);
  assert.equal(knownMusl.skipped[0].status, "optional_platform_incompatible");
});



test("reselects an external package when a later parent adds a compatible exact constraint", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-parent": { versions: { "1.0.0": make("a-parent", "1.0.0", { dependencies: { debug: "^4.3.1" } }) } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", { dependencies: { debug: "4.4.0" } }) } },
    debug: { versions: {
      "4.4.0": make("debug", "4.4.0"),
      "4.4.3": make("debug", "4.4.3")
    } }
  };
  const result = await resolveExternalPackages({
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-parent", range: "1.0.0", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
    ]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "debug")?.version, "4.4.0");
  assert.deepEqual(result.unresolved, []);
});

test("records a tarball-only platform mismatch as a skipped optional dependency", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-optional-platform-"));
  try {
    const packageRoot = join(root, "package");
    const archive = join(root, "optional.tgz");
    const outputRoot = join(root, "artifacts");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "optional-binding", version: "1.0.0", os: ["linux"], cpu: ["x64"], libc: ["musl"]
    }));
    await writeFile(join(packageRoot, "index.js"), "export {}\\n");
    await execFile("tar", ["-czf", archive, "-C", root, "package"]);
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const tarball = "https://registry.npmjs.org/optional-binding/-/optional-binding-1.0.0.tgz";
    const result = await acquireExternalArtifacts({
      external_dependencies: [{
        from: { package: "parent", version: "1.0.0" },
        dependency: { name: "optional-binding", range: "1.0.0", kind: "optional" }
      }]
    }, {
      outputDir: outputRoot,
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      fetchImpl: async (url) => String(url).includes("/-/") ? ({
        ok: true, status: 200, url: tarball,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      }) : ({
        ok: true,
        json: async () => ({ versions: { "1.0.0": { dist: { tarball, integrity } } } })
      })
    });
    assert.equal(result.packages.length, 0);
    assert.equal(result.unresolved.length, 0);
    assert.equal(result.skipped[0].package, "optional-binding");
    assert.equal(result.skipped[0].status, "optional_platform_incompatible");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("expands dependencies from a replacement external package version", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-parent": { versions: { "1.0.0": make("a-parent", "1.0.0", {
      dependencies: { switchable: "^1.0.0" }
    }) } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", {
      dependencies: { switchable: "1.0.0" }
    }) } },
    switchable: { versions: {
      "1.0.0": make("switchable", "1.0.0", { dependencies: { "new-transitive": "1.0.0" } }),
      "1.1.0": make("switchable", "1.1.0", { dependencies: { "old-transitive": "1.0.0" } })
    } },
    "old-transitive": { versions: { "1.0.0": make("old-transitive", "1.0.0") } },
    "new-transitive": { versions: { "1.0.0": make("new-transitive", "1.0.0") } }
  };
  const result = await resolveExternalPackages({
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-parent", range: "1.0.0", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
    ]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "switchable")?.version, "1.0.0");
  assert.ok(result.packages.some((item) => item.package === "new-transitive"));
  assert.ok(!result.packages.some((item) => item.package === "old-transitive"));
  assert.deepEqual(result.unresolved, []);
});


test("builds nested instances for conflicting external versions and reuses a compatible ancestor", async () => {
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
  const result = await (await import("../src/api-analysis/external-install-tree.js"))
    .resolveExternalInstallTree({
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
  assert.deepEqual(result.instances.map((item) => [item.package, item.version, item.install_path]), [
    ["helper", "1.5.0", "node_modules/a-parent/node_modules/helper"],
    ["shared", "1.0.0", "node_modules/a-parent/node_modules/shared"],
    ["helper", "2.5.0", "node_modules/b-parent/node_modules/helper"],
    ["shared", "2.0.0", "node_modules/b-parent/node_modules/shared"],
    ["helper", "1.5.0", "node_modules/b-parent/node_modules/shared/node_modules/helper"]
  ]);
  const sharedOne = result.instances.find((item) => item.package === "shared" && item.version === "1.0.0");
  const helperEdge = result.edges.find((item) => item.parent_instance_id === sharedOne.instance_id && item.dependency.name === "helper");
  assert.equal(helperEdge.resolution, "ancestor_reuse");
  assert.equal(helperEdge.target_install_path, "node_modules/a-parent/node_modules/helper");
  const sharedTwo = result.instances.find((item) => item.package === "shared" && item.version === "2.0.0");
  const nestedHelperEdge = result.edges.find((item) =>
    item.parent_instance_id === sharedTwo.instance_id && item.dependency.name === "helper"
  );
  assert.equal(nestedHelperEdge.resolution, "installed");
  assert.equal(nestedHelperEdge.target_install_path,
    "node_modules/b-parent/node_modules/shared/node_modules/helper");
  assert.deepEqual(result.unresolved, []);
});

test("terminates external dependency cycles through ancestor instance reuse", async () => {
  const make = (name, version, dependencies = {}) => ({
    dependencies,
    dist: {
      tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    alpha: { versions: { "1.0.0": make("alpha", "1.0.0", { beta: "1.0.0" }) } },
    beta: { versions: { "1.0.0": make("beta", "1.0.0", { alpha: "1.0.0" }) } }
  };
  const { resolveExternalInstallTree } = await import("../src/api-analysis/external-install-tree.js");
  const result = await resolveExternalInstallTree({
    selected: [{ package: "consumer", version: "1.0.0" }],
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "alpha", range: "1.0.0", kind: "runtime" }
    }]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.equal(result.instances.length, 2);
  assert.ok(result.edges.some((edge) => edge.dependency.name === "alpha" && edge.resolution === "ancestor_reuse"));
  assert.deepEqual(result.unresolved, []);
});


test("resolves required external peer dependencies from selected internal package anchors", async () => {
  const plugin = {
    peerDependencies: { "consumer-core": "^1.0.0" },
    dist: {
      tarball: "https://registry.npmjs.org/plugin/-/plugin-1.0.0.tgz",
      integrity: "sha512-YWJj"
    }
  };
  const { resolveExternalInstallTree } = await import("../src/api-analysis/external-install-tree.js");
  const result = await resolveExternalInstallTree({
    selected: [
      { package: "consumer", version: "1.0.0" },
      { package: "consumer-core", version: "1.4.0" }
    ],
    external_dependencies: [{
      from: { package: "consumer", version: "1.0.0" },
      dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
    }]
  }, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ versions: { "1.0.0": plugin } })
    })
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.equal(result.instances.length, 1);
  assert.ok(result.edges.some((edge) =>
    edge.dependency.name === "consumer-core" &&
    edge.resolution === "internal_anchor" &&
    edge.target_version === "1.4.0"
  ));
  assert.deepEqual(result.unresolved, []);
});


test("acquires nested external install tree artifacts with verified integrity", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-install-tree-acquire-"));
  try {
    const packageRoot = join(root, "package");
    const archive = join(root, "nested.tgz");
    const outputRoot = join(root, "artifacts");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "nested-dep", version: "2.0.0", type: "module"
    }));
    await writeFile(join(packageRoot, "index.js"), "export const marker = true;\n");
    await execFile("tar", ["-czf", archive, "-C", root, "package"]);
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const tarball = "https://registry.npmjs.org/nested-dep/-/nested-dep-2.0.0.tgz";
    const result = await acquireExternalInstallTreeArtifacts({
      selected: [{ package: "consumer", version: "1.0.0" }],
      external_dependencies: [{
        from: { package: "consumer", version: "1.0.0" },
        dependency: { name: "nested-dep", range: "^2.0.0", kind: "runtime" }
      }]
    }, {
      outputDir: outputRoot,
      fetchImpl: async (url) => String(url).includes("/-/") ? ({
        ok: true,
        status: 200,
        url: tarball,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      }) : ({
        ok: true,
        json: async () => ({
          versions: { "2.0.0": {
            dist: { tarball, integrity }
          } }
        })
      })
    });

    assert.equal(result.status, "artifacts_acquired");
    assert.equal(result.external_install_tree_packages.length, 1);
    assert.equal(result.external_install_tree_packages[0].install_path,
      "node_modules/consumer/node_modules/nested-dep");
    assert.equal(result.external_install_tree_packages[0].verified_integrity.algorithm, "sha512");
    assert.equal(JSON.parse(await readFile(join(
      outputRoot, "_external-tree", "node_modules", "consumer", "node_modules", "nested-dep", "package.json"
    ), "utf8")).version, "2.0.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("acquires transitive runtime dependencies of an automatically installed peer provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-peer-provider-acquire-"));
  try {
    const outputRoot = join(root, "artifacts");
    const packages = [
      {
        name: "plugin", version: "1.0.0",
        manifest: { peerDependencies: { "peer-lib": "^1.0.0" } }
      },
      {
        name: "peer-lib", version: "1.9.0",
        manifest: { dependencies: { "peer-helper": "^1.0.0" } }
      },
      { name: "peer-helper", version: "1.2.0", manifest: {} }
    ];
    const archives = new Map();
    const metadata = {};
    for (const item of packages) {
      const packageRoot = join(root, item.name);
      const archive = join(root, item.name + ".tgz");
      await mkdir(packageRoot);
      await writeFile(join(packageRoot, "package.json"), JSON.stringify({
        name: item.name, version: item.version, ...item.manifest
      }));
      await writeFile(join(packageRoot, "index.js"), "module.exports = " + JSON.stringify(item.version) + ";");
      await execFile("tar", ["-czf", archive, "-C", root, item.name]);
      const bytes = await readFile(archive);
      const tarball = "https://registry.npmjs.org/" + item.name + "/-/" +
        item.name + "-" + item.version + ".tgz";
      const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
      archives.set(tarball, bytes);
      metadata[item.name] = {
        versions: {
          [item.version]: {
            ...item.manifest,
            dist: { tarball, integrity }
          }
        }
      };
    }

    const result = await acquireExternalInstallTreeArtifacts({
      selected: [{ package: "host", version: "1.0.0" }],
      external_dependencies: [{
        from: { package: "host", version: "1.0.0" },
        dependency: { name: "plugin", range: "1.0.0", kind: "runtime" }
      }]
    }, {
      outputDir: outputRoot,
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      fetchImpl: async (url) => {
        const value = String(url);
        const bytes = archives.get(value);
        if (bytes) {
          return {
            ok: true,
            status: 200,
            url: value,
            arrayBuffer: async () => bytes.buffer.slice(
              bytes.byteOffset, bytes.byteOffset + bytes.byteLength
            )
          };
        }
        const name = decodeURIComponent(new URL(value).pathname.slice(1));
        return { ok: true, json: async () => metadata[name] };
      }
    });

    assert.equal(result.status, "artifacts_acquired");
    assert.deepEqual(result.external_unresolved, []);
    assert.deepEqual(
      result.external_install_tree_packages.map((item) => [item.package, item.version]),
      [["peer-lib", "1.9.0"], ["peer-helper", "1.2.0"], ["plugin", "1.0.0"]]
    );
    const peerHelperPath = join(
      outputRoot, "_external-tree", "node_modules", "host", "node_modules",
      "peer-lib", "node_modules", "peer-helper", "package.json"
    );
    assert.equal(JSON.parse(await readFile(peerHelperPath, "utf8")).version, "1.2.0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("acquireSelectedArtifacts can opt into the nested external install tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-artifact-tree-mode-"));
  try {
    const internalRoot = join(root, "internal");
    const externalRoot = join(root, "external");
    const internalArchive = join(root, "consumer.tgz");
    const externalArchive = join(root, "nested-dep.tgz");
    const outputRoot = join(root, "artifacts");
    await mkdir(internalRoot);
    await mkdir(externalRoot);
    await writeFile(join(internalRoot, "package.json"), JSON.stringify({
      name: "consumer", version: "1.0.0", type: "module"
    }));
    await writeFile(join(externalRoot, "package.json"), JSON.stringify({
      name: "nested-dep", version: "2.0.0", type: "module"
    }));
    await execFile("tar", ["-czf", internalArchive, "-C", root, "internal"]);
    await execFile("tar", ["-czf", externalArchive, "-C", root, "external"]);
    const internalBytes = await readFile(internalArchive);
    const externalBytes = await readFile(externalArchive);
    const internalIntegrity = "sha512-" + createHash("sha512").update(internalBytes).digest("base64");
    const externalIntegrity = "sha512-" + createHash("sha512").update(externalBytes).digest("base64");
    const internalUrl = "https://registry.npmjs.org/consumer/-/consumer-1.0.0.tgz";
    const externalUrl = "https://registry.npmjs.org/nested-dep/-/nested-dep-2.0.0.tgz";
    const solution = {
      status: "constraints_satisfied",
      selected: [{
        package: "consumer", version: "1.0.0",
        dist: { tarball: internalUrl, integrity: internalIntegrity }
      }],
      external_dependencies: [{
        from: { package: "consumer", version: "1.0.0" },
        dependency: { name: "nested-dep", range: "2.0.0", kind: "runtime" }
      }]
    };

    const result = await acquireSelectedArtifacts(solution, {
      outputDir: outputRoot,
      externalResolver: "install-tree",
      fetchImpl: async (url) => {
        const value = String(url);
        if (value.includes("/consumer/-/")) {
          return {
            ok: true, status: 200, url: internalUrl,
            arrayBuffer: async () => internalBytes.buffer.slice(internalBytes.byteOffset, internalBytes.byteOffset + internalBytes.byteLength)
          };
        }
        if (value.includes("/nested-dep/-/")) {
          return {
            ok: true, status: 200, url: externalUrl,
            arrayBuffer: async () => externalBytes.buffer.slice(externalBytes.byteOffset, externalBytes.byteOffset + externalBytes.byteLength)
          };
        }
        return {
          ok: true,
          json: async () => ({ versions: { "2.0.0": {
            dist: { tarball: externalUrl, integrity: externalIntegrity }
          } } })
        };
      }
    });

    assert.equal(result.status, "artifacts_acquired");
    assert.equal(result.external_packages.length, 0);
    assert.equal(result.external_install_tree_packages.length, 1);
    assert.equal(result.external_install_tree_edges.length, 1);
    assert.equal(result.external_install_tree_packages[0].install_path,
      "node_modules/consumer/node_modules/nested-dep");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves required peer constraints when a package also declares the same runtime dependency", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    parent: { versions: { "1.0.0": make("parent", "1.0.0", {
      dependencies: { child: "*" },
      peerDependencies: { child: "^1.0.0" }
    }) } },
    child: { versions: {
      "1.0.0": make("child", "1.0.0"),
      "2.0.0": make("child", "2.0.0")
    } }
  };
  const result = await resolveExternalPackages({
    external_dependencies: [{
      from: { package: "root", version: "1.0.0" },
      dependency: { name: "parent", range: "1.0.0", kind: "runtime" }
    }]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "child")?.version, "1.0.0");
  assert.deepEqual(result.unresolved, []);
});

test("retries a child after replacement removes its conflicting parent constraint", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-parent": { versions: {
      "1.0.0": make("a-parent", "1.0.0"),
      "2.0.0": make("a-parent", "2.0.0", { dependencies: { "b-shared": "2.0.0" } })
    } },
    "b-shared": { versions: { "1.0.0": make("b-shared", "1.0.0"), "2.0.0": make("b-shared", "2.0.0") } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", { dependencies: { "a-parent": "1.0.0" } }) } }
  };
  const result = await resolveExternalPackages({
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-parent", range: "*", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "b-shared", range: "1.0.0", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
    ]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "a-parent")?.version, "1.0.0");
  assert.equal(result.packages.find((item) => item.package === "b-shared")?.version, "1.0.0");
  assert.deepEqual(result.unresolved, []);
});

test("validates internal dependencies introduced by a replacement version", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-parent": { versions: {
      "1.0.0": make("a-parent", "1.0.0", { dependencies: { core: "^2.0.0" } }),
      "2.0.0": make("a-parent", "2.0.0")
    } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", { dependencies: { "a-parent": "1.0.0" } }) } }
  };
  const result = await resolveExternalPackages({
    selected: [{ package: "core", version: "1.0.0" }],
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-parent", range: "*", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
    ]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "a-parent")?.version, "1.0.0");
  assert.equal(result.unresolved.find((item) => item.package === "core")?.status, "selected_internal_version_conflict");
});

test("removes obsolete internal conflicts owned by a replaced package version", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-parent": { versions: {
      "1.0.0": make("a-parent", "1.0.0"),
      "2.0.0": make("a-parent", "2.0.0", { dependencies: { core: "^2.0.0" } })
    } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", { dependencies: { "a-parent": "1.0.0" } }) } }
  };
  const result = await resolveExternalPackages({
    selected: [{ package: "core", version: "1.0.0" }],
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-parent", range: "*", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
    ]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "a-parent")?.version, "1.0.0");
  assert.deepEqual(result.unresolved, []);
});

test("removes stale optional skips when the same dependency later becomes required", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-binding": { versions: { "1.0.0": make("a-binding", "1.0.0", { os: ["darwin"] }) } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", { dependencies: { "a-binding": "1.0.0" } }) } }
  };
  const result = await resolveExternalPackages({
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-binding", range: "1.0.0", kind: "optional" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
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
  assert.equal(result.unresolved.find((item) => item.package === "a-binding")?.status, "platform_incompatible");
  assert.deepEqual(result.skipped, []);
});

test("drops failures from an optional subtree rejected by its verified archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-optional-subtree-"));
  try {
    const packageRoot = join(root, "package");
    const archive = join(root, "parent.tgz");
    const outputRoot = join(root, "artifacts");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "optional-parent",
      version: "1.0.0",
      os: ["darwin"],
      dependencies: { "orphan-child": "1.0.0" }
    }));
    await writeFile(join(packageRoot, "index.js"), "module.exports = true;\n");
    await execFile("tar", ["-czf", archive, "-C", root, "package"]);
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const parentTarball = "https://registry.npmjs.org/optional-parent/-/optional-parent-1.0.0.tgz";
    const childTarball = "https://registry.npmjs.org/orphan-child/-/orphan-child-1.0.0.tgz";
    const result = await acquireExternalInstallTreeArtifacts({
      external_dependencies: [{
        from: { package: "root", version: "1.0.0" },
        dependency: { name: "optional-parent", range: "1.0.0", kind: "optional" }
      }]
    }, {
      outputDir: outputRoot,
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      fetchImpl: async (url) => {
        const value = String(url);
        if (value === parentTarball) {
          return {
            ok: true,
            status: 200,
            url: parentTarball,
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          };
        }
        if (value === childTarball) return { ok: false, status: 503 };
        if (value.endsWith("/optional-parent")) {
          return {
            ok: true,
            json: async () => ({ versions: { "1.0.0": {
              os: ["linux"],
              dependencies: { "orphan-child": "1.0.0" },
              dist: { tarball: parentTarball, integrity }
            } } })
          };
        }
        if (value.endsWith("/orphan-child")) {
          return {
            ok: true,
            json: async () => ({ versions: { "1.0.0": {
              dist: { tarball: childTarball, integrity: "sha512-YWJj" }
            } } })
          };
        }
        throw new Error("Unexpected URL: " + value);
      }
    });
    assert.equal(result.status, "artifacts_acquired");
    assert.deepEqual(result.external_install_tree_packages, []);
    assert.deepEqual(result.external_unresolved, []);
    assert.equal(result.external_skipped[0].package, "optional-parent");
    assert.deepEqual(result.instances, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prunes unreachable dependency cycles after a parent version is replaced", async () => {
  const make = (name, version, extra = {}) => ({
    ...extra,
    dist: {
      tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-YWJj"
    }
  });
  const packuments = {
    "a-parent": { versions: {
      "1.0.0": make("a-parent", "1.0.0"),
      "2.0.0": make("a-parent", "2.0.0", { dependencies: { "b-cycle": "1.0.0" } })
    } },
    "b-cycle": { versions: { "1.0.0": make("b-cycle", "1.0.0", { dependencies: { "c-cycle": "1.0.0" } }) } },
    "c-cycle": { versions: { "1.0.0": make("c-cycle", "1.0.0", { dependencies: { "b-cycle": "1.0.0" } }) } },
    "z-parent": { versions: { "1.0.0": make("z-parent", "1.0.0", { dependencies: { "a-parent": "1.0.0" } }) } }
  };
  const result = await resolveExternalPackages({
    external_dependencies: [
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "a-parent", range: "*", kind: "runtime" } },
      { from: { package: "root", version: "1.0.0" }, dependency: { name: "z-parent", range: "1.0.0", kind: "runtime" } }
    ]
  }, {
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => packuments[decodeURIComponent(new URL(url).pathname.slice(1))]
    })
  });
  assert.equal(result.packages.find((item) => item.package === "a-parent")?.version, "1.0.0");
  assert.ok(!result.packages.some((item) => item.package === "b-cycle" || item.package === "c-cycle"));
  assert.deepEqual(result.unresolved, []);
});

test("keeps previous artifact generations immutable across reacquisition", async () => {
  const root = await mkdtemp(join(tmpdir(), "geastack-artifact-generations-"));
  try {
    const packageRoot = join(root, "package");
    const archive = join(root, "package.tgz");
    const outputBase = join(root, "artifacts");
    await mkdir(packageRoot);
    const makeArchive = async (value) => {
      await writeFile(join(packageRoot, "package.json"), JSON.stringify({
        name: "generation-package", version: "1.0.0"
      }));
      await writeFile(join(packageRoot, "index.js"), "module.exports = " + JSON.stringify(value) + ";\n");
      await execFile("tar", ["-czf", archive, "-C", root, "package"]);
      const bytes = await readFile(archive);
      return {
        bytes,
        integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64")
      };
    };
    const first = await makeArchive("first-generation");
    const firstUrl = "https://registry.npmjs.org/generation-package/-/generation-package-1.0.0.tgz";
    const firstResult = await acquireSelectedArtifacts({
      status: "constraints_satisfied",
      selected: [{
        package: "generation-package", version: "1.0.0",
        dist: { tarball: firstUrl, integrity: first.integrity }
      }]
    }, {
      outputDir: outputBase,
      fetchImpl: async () => ({
        ok: true, status: 200, url: firstUrl,
        arrayBuffer: async () => first.bytes.buffer.slice(first.bytes.byteOffset, first.bytes.byteOffset + first.bytes.byteLength)
      })
    });
    const second = await makeArchive("second-generation");
    const secondResult = await acquireSelectedArtifacts({
      status: "constraints_satisfied",
      selected: [{
        package: "generation-package", version: "1.0.0",
        dist: { tarball: firstUrl, integrity: second.integrity }
      }]
    }, {
      outputDir: outputBase,
      fetchImpl: async () => ({
        ok: true, status: 200, url: firstUrl,
        arrayBuffer: async () => second.bytes.buffer.slice(second.bytes.byteOffset, second.bytes.byteOffset + second.bytes.byteLength)
      })
    });
    assert.notEqual(firstResult.output_root, secondResult.output_root);
    const firstContents = await readFile(join(firstResult.output_root, "generation-package", "index.js"), "utf8");
    const secondContents = await readFile(join(secondResult.output_root, "generation-package", "index.js"), "utf8");
    assert.match(firstContents, /first-generation/);
    assert.match(secondContents, /second-generation/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
