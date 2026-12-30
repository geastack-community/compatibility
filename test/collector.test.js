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
      return response([{ name: "v1.0.0", commit: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }]);
    }
    if (url.includes("/releases?")) {
      return response([{
        tag_name: "v1.0.0",
        name: "1.0.0",
        published_at: "2026-01-01T00:00:00Z",
        prerelease: false,
        draft: false,
        html_url: "https://github.com/example/project/releases/tag/v1.0.0"
      }, {
        tag_name: "release-without-tag",
        name: "Unmatched release",
        published_at: "2026-01-02T00:00:00Z",
        prerelease: false,
        draft: false,
        html_url: "https://github.com/example/project/releases/tag/release-without-tag"
      }]);
    }
    if (url === "https://registry.npmjs.org/@example%2fproject") {
      return response({
        "dist-tags": { latest: "1.0.0" },
        time: { "1.0.0": "2026-01-01T00:00:00Z" },
        versions: {
          "1.0.0": {
            gitHead: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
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
  assert.equal(snapshot.sources[0].tags[0].commit_sha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(snapshot.sources[0].tags[0].release.name, "1.0.0");
  assert.equal(snapshot.sources[0].repository_release_count, 2);
  assert.deepEqual(snapshot.sources[0].unmatched_releases.map((release) => release.tag_name), ["release-without-tag"]);
  assert.equal(snapshot.sources[0].tags[0].package_manifest.version, "1.0.0");
  assert.deepEqual(snapshot.sources[0].npm.versions[0].source_match, {
    package_tag_match: { status: "matched", tag: "v1.0.0" },
    manifest_version_match: { status: "matched", tag: "v1.0.0" },
    git_head_match: { status: "matched", tag: "v1.0.0", commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  });
  assert.equal(snapshot.sources[0].npm.versions[0].git_head, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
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


test("paginates tags and leaves ambiguous or unmatched npm versions explicit", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/repos/example/monorepo")) return response({ default_branch: "main" });
    if (url.endsWith("/tags?per_page=100")) {
      return response(
        [{ name: "example-package@1.0.0", commit: { sha: "sha-one" } }],
        { link: '<https://api.github.com/repos/example/monorepo/tags?per_page=100&page=2>; rel="next"' }
      );
    }
    if (url.endsWith("/tags?per_page=100&page=2")) {
      return response([
        { name: "example-package@2.0.0", commit: { sha: "sha-two" } },
        { name: "example-package@2.0.0+build.1", commit: { sha: "sha-alias" } },
        { name: "other-package@2.0.0", commit: { sha: "sha-other" } }
      ]);
    }
    if (url.includes("/releases?")) return response([]);
    if (url === "https://registry.npmjs.org/example-package") {
      return response({
        "dist-tags": { latest: "2.0.0" },
        time: {},
        versions: {
          "2.0.0": { dist: { integrity: "sha512-two" } },
          "3.0.0": { dist: { integrity: "sha512-three" } }
        }
      });
    }
    if (url.includes("raw.githubusercontent.com")) {
      if (url.includes("example-package%401.0.0")) return response(JSON.stringify({ version: "1.0.0" }));
      if (url.includes("example-package%402.0.0") || url.includes("example-package%402.0.0%2Bbuild.1")) return response(JSON.stringify({ version: "2.0.0" }));
      if (url.includes("other-package%402.0.0")) return response(JSON.stringify({ version: "2.0.0" }));
      if (url.endsWith("/main/packages/example/package.json")) return response(JSON.stringify({ version: "3.0.0" }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const snapshot = await collectSources({
    sources: [{
      id: "mono",
      repository: "example/monorepo",
      package: "example-package",
      package_directory: "packages/example"
    }],
    fetchImpl,
    collectedAt: "2026-01-03T00:00:00.000Z"
  });

  const source = snapshot.sources[0];
  assert.equal(source.tags.length, 4);
  assert.deepEqual(source.npm.versions[0].source_match, {
    package_tag_match: { status: "matched", tag: "example-package@2.0.0" },
    manifest_version_match: {
      status: "ambiguous",
      tags: ["example-package@2.0.0", "example-package@2.0.0+build.1"]
    },
    git_head_match: { status: "unavailable" }
  });
  assert.deepEqual(source.npm.versions[1].source_match, {
    package_tag_match: { status: "unmatched" },
    manifest_version_match: { status: "unmatched" },
    git_head_match: { status: "unavailable" }
  });
  assert.equal(source.tags.find((tag) => tag.name === "other-package@2.0.0").package_tag_version, null);
  assert.equal(source.tags[0].package_manifest.version, "1.0.0");
});


test("reuses repository tag and release inventories for monorepo packages", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/repos/example/monorepo")) return response({ default_branch: "main" });
    if (url.includes("/tags?")) return response([{ name: "v1.0.0", commit: { sha: "commit-one" } }]);
    if (url.includes("/releases?")) return response([]);
    if (url === "https://registry.npmjs.org/package-a") {
      return response({ "dist-tags": {}, versions: { "1.0.0": { dist: {} } } });
    }
    if (url === "https://registry.npmjs.org/package-b") {
      return response({ "dist-tags": {}, versions: { "1.0.0": { dist: {} } } });
    }
    if (url.includes("raw.githubusercontent.com")) {
      if (url.endsWith("/main/packages/a/package.json")) {
        return response(JSON.stringify({ name: "package-a", version: "1.0.0" }));
      }
      if (url.endsWith("/main/packages/b/package.json")) {
        return response(JSON.stringify({ name: "package-b", version: "1.0.0" }));
      }
      if (url.includes("/packages/a/")) {
        return response(JSON.stringify({ name: "package-a", version: "1.0.0" }));
      }
      if (url.includes("/packages/b/")) {
        // The shared repository tag belongs to package-a's 1.0.0 release,
        // not package-b's package version at the same commit.
        return response(JSON.stringify({ name: "package-b", version: "0.9.0" }));
      }
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const snapshot = await collectSources({
    sources: [
      { id: "a", repository: "example/monorepo", package: "package-a", package_directory: "packages/a" },
      { id: "b", repository: "example/monorepo", package: "package-b", package_directory: "packages/b" }
    ],
    fetchImpl,
    collectedAt: "2026-01-04T00:00:00.000Z"
  });

  assert.equal(snapshot.sources.length, 2);
  assert.equal(snapshot.sources[0].tags[0].package_tag_version, "1.0.0");
  assert.equal(snapshot.sources[1].tags[0].package_tag_version, null);
  assert.equal(calls.filter((url) => url.includes("/tags?")).length, 1);
  assert.equal(calls.filter((url) => url.includes("/releases?")).length, 1);
});

test("does not send GitHub API credentials to raw content requests", async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), headers: init.headers ?? {} });
    if (url.endsWith("/repos/example/project")) return response({ default_branch: "main" });
    if (url.includes("/tags?")) {
      return response([{ name: "v1.0.0", commit: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }]);
    }
    if (url.includes("/releases?")) return response([]);
    if (url === "https://registry.npmjs.org/sample") {
      return response({ "dist-tags": {}, versions: { "1.0.0": { dist: {} } } });
    }
    if (url.includes("raw.githubusercontent.com")) {
      return response(JSON.stringify({ name: "sample", version: "1.0.0" }));
    }
    throw new Error("Unexpected URL: " + url);
  };
  await collectSources({
    sources: [{ id: "sample", repository: "example/project", package: "sample" }],
    token: "api-only-secret",
    fetchImpl,
    collectedAt: "2026-01-05T00:00:00.000Z"
  });
  const apiRequests = requests.filter((item) => item.url.startsWith("https://api.github.com/"));
  const rawRequests = requests.filter((item) => item.url.startsWith("https://raw.githubusercontent.com/"));
  assert.ok(apiRequests.length > 0);
  assert.ok(rawRequests.length > 0);
  assert.ok(apiRequests.every((item) => item.headers.authorization === "Bearer api-only-secret"));
  assert.ok(rawRequests.every((item) => item.headers.authorization === undefined));
});
