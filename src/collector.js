import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const GITHUB_API = "https://api.github.com";
const NPM_REGISTRY = "https://registry.npmjs.org";
const TAG_MANIFEST_CONCURRENCY = 8;

function encodePackageName(name) {
  return name.startsWith("@") ? name.replace("/", "%2f") : encodeURIComponent(name);
}

function parseLinkHeader(value) {
  if (!value) return null;
  for (const part of value.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

async function request(url, { headers = {}, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    headers: { "user-agent": "geastack-community-compatibility/0.1", ...headers },
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} for ${url}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function fetchJson(url, options) {
  const response = await request(url, {
    ...options,
    headers: { accept: "application/vnd.github+json", ...options?.headers }
  });
  return { data: await response.json(), next: parseLinkHeader(response.headers.get("link")) };
}

async function fetchText(url, options) {
  const response = await request(url, options);
  return response.text();
}

async function fetchAllPages(url, options) {
  const values = [];
  let next = url;
  while (next) {
    const page = await fetchJson(next, options);
    if (!Array.isArray(page.data)) throw new Error(`Expected an array response from ${next}`);
    values.push(...page.data);
    next = page.next;
  }
  return values;
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}

function githubHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function rawManifestUrl(repository, ref, directory) {
  const normalizedDirectory = directory === "." ? "" : directory.replace(/^\/+|\/+$/g, "");
  const path = normalizedDirectory ? `${normalizedDirectory}/package.json` : "package.json";
  return `https://raw.githubusercontent.com/${repository}/${encodeURIComponent(ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function normalizeManifest(manifest) {
  return {
    version: manifest.version ?? null,
    dependencies: manifest.dependencies ?? {},
    peer_dependencies: manifest.peerDependencies ?? {},
    optional_dependencies: manifest.optionalDependencies ?? {},
    dev_dependencies: manifest.devDependencies ?? {}
  };
}

function normalizeNpmVersion(manifest, version) {
  const item = manifest.versions?.[version];
  if (!item) return null;
  return {
    version,
    published_at: manifest.time?.[version] ?? null,
    dependencies: item.dependencies ?? {},
    peer_dependencies: item.peerDependencies ?? {},
    optional_dependencies: item.optionalDependencies ?? {},
    dev_dependencies: item.devDependencies ?? {},
    dist: {
      tarball: item.dist?.tarball ?? null,
      integrity: item.dist?.integrity ?? null,
      shasum: item.dist?.shasum ?? null
    }
  };
}

function matchNpmVersionsToTags(tags, versions) {
  const tagsByVersion = new Map();
  for (const tag of tags) {
    const version = tag.package_manifest?.version;
    if (!version) continue;
    const matches = tagsByVersion.get(version) ?? [];
    matches.push(tag.name);
    tagsByVersion.set(version, matches);
  }

  return versions.map((item) => {
    const matchingTags = tagsByVersion.get(item.version) ?? [];
    return {
      ...item,
      source_match: matchingTags.length === 1
        ? { status: "manifest_version_match", tag: matchingTags[0] }
        : matchingTags.length > 1
          ? { status: "ambiguous", tags: matchingTags }
          : { status: "unmatched" }
    };
  });
}

export async function collectSources({
  sources,
  token = process.env.GITHUB_TOKEN,
  fetchImpl = fetch,
  collectedAt = new Date().toISOString()
}) {
  if (!Array.isArray(sources)) throw new TypeError("sources must be an array");
  const authHeaders = githubHeaders(token);
  const repositoryCache = new Map();
  const output = [];

  for (const source of sources.filter((item) => item.enabled !== false)) {
    const repository = source.repository;
    let repositoryData = repositoryCache.get(repository);
    if (!repositoryData) {
      const [repositoryResponse, rawTags, releases] = await Promise.all([
        fetchJson(`${GITHUB_API}/repos/${repository}`, {
          fetchImpl,
          headers: authHeaders
        }),
        fetchAllPages(`${GITHUB_API}/repos/${repository}/tags?per_page=100`, {
          fetchImpl,
          headers: authHeaders
        }),
        fetchAllPages(`${GITHUB_API}/repos/${repository}/releases?per_page=100`, {
          fetchImpl,
          headers: authHeaders
        })
      ]);
      repositoryData = { info: repositoryResponse.data, tags: rawTags, releases };
      repositoryCache.set(repository, repositoryData);
    }

    const { info: repositoryInfo, tags: rawTags, releases } = repositoryData;
    const npmResponse = await fetchJson(`${NPM_REGISTRY}/${encodePackageName(source.package)}`, {
      fetchImpl,
      headers: { accept: "application/json" }
    });

    const packageDirectory = source.package_directory ?? ".";
    const releaseByTag = new Map(releases.map((release) => [release.tag_name, release]));
    const tags = await mapWithConcurrency(rawTags, TAG_MANIFEST_CONCURRENCY, async (tag) => {
      let packageManifest = null;
      let manifestError = null;
      try {
        packageManifest = normalizeManifest(JSON.parse(await fetchText(
          rawManifestUrl(repository, tag.name, packageDirectory),
          { fetchImpl }
        )));
      } catch (error) {
        if (error.status === 404) manifestError = "not_found";
        else throw error;
      }
      const release = releaseByTag.get(tag.name);
      return {
        name: tag.name,
        commit_sha: tag.commit?.sha ?? null,
        package_manifest: packageManifest,
        package_manifest_error: manifestError,
        release: release ? {
          name: release.name,
          published_at: release.published_at,
          prerelease: release.prerelease,
          draft: release.draft,
          html_url: release.html_url
        } : null
      };
    });

    const npm = npmResponse.data;
    const npmVersions = Object.keys(npm.versions ?? {})
      .sort()
      .map((version) => normalizeNpmVersion(npm, version))
      .filter(Boolean);

    let currentManifest = null;
    let currentManifestError = null;
    try {
      currentManifest = normalizeManifest(JSON.parse(await fetchText(
        rawManifestUrl(repository, repositoryInfo.default_branch, packageDirectory),
        { fetchImpl }
      )));
    } catch (error) {
      if (error.status === 404) currentManifestError = "not_found";
      else throw error;
    }

    output.push({
      id: source.id,
      package: source.package,
      repository,
      package_directory: packageDirectory,
      role: source.role ?? null,
      repository_default_branch: repositoryInfo.default_branch,
      tags,
      npm: {
        dist_tags: npm["dist-tags"] ?? {},
        versions: matchNpmVersionsToTags(tags, npmVersions)
      },
      source_manifest: currentManifest,
      source_manifest_error: currentManifestError
    });
  }

  output.sort((a, b) => a.package.localeCompare(b.package));
  return {
    schema_version: 2,
    collected_at: collectedAt,
    collector: { name: "geastack-community-compatibility", version: "0.2.0" },
    sources: output
  };
}

export async function writeSnapshot(snapshot, outputPath) {
  const destination = resolve(outputPath);
  const temporary = `${destination}.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  await rename(temporary, destination);
}

export async function readSources(configPath) {
  const config = JSON.parse(await readFile(resolve(configPath), "utf8"));
  if (!Array.isArray(config.repositories)) {
    throw new TypeError("config.repositories must be an array");
  }
  return config.repositories;
}
