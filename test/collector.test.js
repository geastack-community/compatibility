import test from "node:test";
import assert from "node:assert/strict";
import { collectSources } from "../src/collector.js";

function response(data, headers = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => data,
    text: async () => typeof data === "string" ? data : JSON.stringify(data)
  };
}

test("collects tags, release metadata, npm versions and source manifest", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/repos/example/project")) {
      return response({ default_branch: "main" });
    }
    if (url.includes("/tags?")) {
      return response([{ name: "v1.0.0", commit: { sha: "abc123" } }]);
    }
    if (url.includes("/releases?")) {
      return response([{
        tag_name: "v1.0.0",
        name: "1.0.0",
        published_at: "2026-01-01T00:00:00Z",
        prerelease: false,
        draft: false,
        html_url: "https://github.com/example/project/releases/tag/v1.0.0"
      }]);
    }
    if (url === "https://registry.npmjs.org/%40example%2fproject") {
      return response({
        "dist-tags": { latest: "1.0.0" },
        time: { "1.0.0": "2026-01-01T00:00:00Z" },
        versions: {
          "1.0.0": {
            dependencies: { peer: "^2.0.0" },
            peerDependencies: { host: "^1.0.0" },
            dist: {
              tarball: "https://registry.npmjs.org/example/-/project-1.0.0.tgz",
              integrity: "sha512-example",
              shasum: "deadbeef"
            }
          }
        }
      });
    }
    if (url.includes("raw.githubusercontent.com")) {
      return response(JSON.stringify({
        version: "1.0.0",
        dependencies: { peer: "^2.0.0" }
      }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const snapshot = await collectSources({
    sources: [{
      id: "sample",
      repository: "example/project",
      package: "@example/project",
      package_directory: "packages/project",
      enabled: true
    }],
    fetchImpl,
    collectedAt: "2026-01-02T00:00:00.000Z"
  });

  assert.equal(snapshot.sources.length, 1);
  assert.equal(snapshot.sources[0].tags[0].commit_sha, "abc123");
  assert.equal(snapshot.sources[0].tags[0].release.name, "1.0.0");
  assert.equal(snapshot.sources[0].npm.versions[0].dist.integrity, "sha512-example");
  assert.deepEqual(snapshot.sources[0].npm.versions[0].peer_dependencies, { host: "^1.0.0" });
  assert.equal(snapshot.sources[0].source_manifest.version, "1.0.0");
  assert.ok(calls.some((url) => url.includes("/tags?")));
});

test("does not fail collection when a source manifest is absent", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/repos/example/project")) return response({ default_branch: "main" });
    if (url.includes("/tags?") || url.includes("/releases?")) return response([]);
    if (url.includes("registry.npmjs.org")) return response({
      "dist-tags": {},
      versions: {},
      time: {}
    });
    if (url.includes("raw.githubusercontent.com")) {
      return { ok: false, status: 404 };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const snapshot = await collectSources({
    sources: [{
      id: "sample",
      repository: "example/project",
      package: "sample",
      package_directory: "."
    }],
    fetchImpl,
    collectedAt: "2026-01-02T00:00:00.000Z"
  });
  assert.equal(snapshot.sources[0].source_manifest, null);
  assert.equal(snapshot.sources[0].source_manifest_error, "not_found");
});
