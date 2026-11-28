import test from "node:test";
import assert from "node:assert/strict";
import { buildDependencyGraph } from "../src/dependency-graph.js";
import { compareVersions, parseRange, satisfiesRange, sortVersions } from "../src/semver.js";

test("compares semantic versions including prereleases and ignores build metadata", () => {
  assert.equal(compareVersions("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0+build.1", "1.0.0+build.2"), 0);
  assert.deepEqual(sortVersions(["1.0.0", "1.0.0-beta.1", "0.9.9"]), [
    "0.9.9", "1.0.0-beta.1", "1.0.0"
  ]);
});

test("supports common npm semver range forms and prerelease gating", () => {
  assert.equal(satisfiesRange("1.8.0", "^1.2.0"), true);
  assert.equal(satisfiesRange("2.0.0", "^1.2.0"), false);
  assert.equal(satisfiesRange("0.2.9", "^0.2.3"), true);
  assert.equal(satisfiesRange("0.3.0", "^0.2.3"), false);
  assert.equal(satisfiesRange("1.2.9", "~1.2.0"), true);
  assert.equal(satisfiesRange("1.3.0", "~1.2.0"), false);
  assert.equal(satisfiesRange("1.4.0", "1.x"), true);
  assert.equal(satisfiesRange("2.0.0", "1.x"), false);
  assert.equal(satisfiesRange("2.0.0", "1.2.0 || ^2.0.0"), true);
  assert.equal(satisfiesRange("1.3.0", "1.2.0 - 1.3.0"), true);
  assert.equal(satisfiesRange("1.2.3+build.2", "1.2.3+build.1"), true);
  assert.equal(satisfiesRange("1.3.0-beta.1", ">=1.3.0-beta.1 <1.4.0"), true);
  assert.equal(satisfiesRange("1.3.0-beta.1", "^1.2.0"), false);
  assert.equal(satisfiesRange("0.1.21-uart.1", "0.1.21-uart.1"), true);
  assert.equal(satisfiesRange("0.1.21-uart.2", "0.1.21-uart.1"), false);
  assert.equal(satisfiesRange("1.3.0", "workspace:^1.0.0"), null);
  assert.ok(parseRange(">=1.0.0 <2.0.0"));
});

test("builds deterministic typed edges and distinguishes internal from external packages", () => {
  const snapshot = {
    schema_version: 2,
    collected_at: "2026-11-28T00:00:00.000Z",
    sources: [
      {
        id: "core",
        package: "@geastack/core",
        repository: "geastack/core",
        package_directory: "packages/core",
        role: "initial-root",
        npm: { dist_tags: { latest: "2.0.0" }, versions: [
          { version: "1.0.0", dist: { integrity: "sha512-core" } },
          { version: "2.0.0", dist: { integrity: "sha512-core2" } }
        ] }
      },
      {
        id: "engine",
        package: "@geastack/engine",
        repository: "geastack/core",
        package_directory: "packages/engine",
        tags: [{
          name: "@geastack/engine@1.0.0",
          commit_sha: "engine-commit",
          package_manifest: { version: "1.0.0" }
        }],
        npm: { versions: [{
          version: "1.0.0",
          dependencies: { "@geastack/core": "^1.0.0", "left-pad": "^1.0.0" },
          optional_dependencies: { "@geastack/core": "^2.0.0" },
          peer_dependencies: { "@geastack/core": ">=1.0.0 <2.0.0" },
          dev_dependencies: { "@geastack/core": "workspace:*" },
          dist: { integrity: "sha512-engine" },
          source_match: { package_tag_match: { status: "matched", tag: "@geastack/engine@1.0.0" } }
        }] }
      }
    ]
  };

  const graph = buildDependencyGraph(snapshot);
  assert.equal(graph.packages.length, 2);
  assert.equal(graph.packages.find((item) => item.name === "@geastack/core").dist_tags.latest, "2.0.0");
  assert.equal(graph.packages.find((item) => item.name === "@geastack/core").role, "initial-root");
  assert.equal(graph.edges.length, 5);
  assert.deepEqual(
    graph.edges.filter((edge) => edge.dependency.name === "@geastack/core" && edge.dependency.kind === "runtime")[0].resolution,
    { type: "internal", status: "satisfied", candidates: ["1.0.0"] }
  );
  assert.deepEqual(
    graph.edges.find((edge) => edge.dependency.name === "@geastack/core" && edge.dependency.kind === "optional").resolution,
    { type: "internal", status: "satisfied", candidates: ["2.0.0"] }
  );
  assert.equal(
    graph.edges.find((edge) => edge.dependency.name === "@geastack/core" && edge.dependency.kind === "optional").dependency.optional,
    true
  );
  assert.equal(
    graph.edges.find((edge) => edge.dependency.name === "@geastack/core" && edge.dependency.kind === "peer").dependency.optional,
    false
  );
  assert.deepEqual(
    graph.edges.find((edge) => edge.dependency.name === "left-pad").resolution,
    { type: "external", status: "not_analyzed" }
  );
  assert.equal(
    graph.edges.find((edge) => edge.dependency.kind === "development").resolution.status,
    "unsupported_range"
  );
  assert.equal(graph.packages.find((item) => item.name === "@geastack/engine").versions[0].dist.integrity, "sha512-engine");
  assert.equal(graph.packages.find((item) => item.name === "@geastack/engine").versions[0].source_match.package_tag_match.status, "matched");
  assert.deepEqual(
    graph.packages.find((item) => item.name === "@geastack/engine").versions[0].source_tags,
    [{ name: "@geastack/engine@1.0.0", commit_sha: "engine-commit", package_manifest_version: "1.0.0" }]
  );
});

test("keeps unmatched source tags separate from dependency resolution", () => {
  const graph = buildDependencyGraph({
    sources: [
      {
        package: "a",
        npm: { versions: [{
          version: "1.0.0",
          dependencies: { b: "^1.0.0" },
          source_match: { package_tag_match: { status: "unmatched" } }
        }] }
      },
      {
        package: "b",
        npm: { versions: [{
          version: "1.0.0",
          source_match: { package_tag_match: { status: "unmatched" } }
        }] }
      }
    ]
  });
  assert.equal(graph.packages[0].versions[0].source_match.package_tag_match.status, "unmatched");
  assert.equal(graph.packages.length, 2);
  assert.deepEqual(graph.edges[0].resolution, {
    type: "internal", status: "satisfied", candidates: ["1.0.0"]
  });
});

test("reports an understood range with no available matching version", () => {
  const graph = buildDependencyGraph({
    sources: [
      { package: "a", npm: { versions: [{ version: "1.0.0", dependencies: { b: "^1.0.0" } }] } },
      { package: "b", npm: { versions: [{ version: "2.0.0" }] } }
    ]
  });
  assert.equal(graph.edges[0].resolution.status, "no_matching_version");
  assert.deepEqual(graph.edges[0].resolution.candidates, []);
});

test("rejects duplicate package sources rather than merging their version inventories", () => {
  assert.throws(() => buildDependencyGraph({
    sources: [{ package: "same", npm: { versions: [] } }, { package: "same", npm: { versions: [] } }]
  }), /Duplicate configured package/);
});
