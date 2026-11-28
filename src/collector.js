import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const GITHUB_API = "https://api.github.com";
const NPM_REGISTRY = "https://registry.npmjs.org";

function encodePackageName(name) {
  return name.startsWith("@") ? name.replace("/", "%2f") : encodeURIComponent(name);
}

function parseLinkHeader(value) {
  if (!value) return null;
  for (const part of value.split(",")) {
    const match = part.match(/<([^>]+)>;\\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

async function request(url, { headers = {}, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    headers: {
      "user-agent": "geastack-community-compatibility/0.1",
      ...headers
    },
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

function githubHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function rawManifestUrl(repository, ref, directory) {
  const path = directory === "." ? "package.json" : `${directory.replace(/^\\/+|\\/+$/g, "")}/package.json`;
  return `https://raw.githubusercontent.com/${repository}/${encodeURIComponent(ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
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
    let repositoryInfo = repositoryCache.get(repository);
    if (!repositoryInfo) {
      const response = await fetchJson(`${GITHUB_API}/repos/${repository}`, {
        fetchImpl,
        headers: authHeaders
      });
      repositoryInfo = response.data;
      repositoryCache.set(repository, repositoryInfo);
    }

    const [tags, releases, npmResponse] = await Promise.all([
      fetchAllPages(`${GITHUB_API}/repos/${repository}/tags?per_page=100`, {
        fetchImpl,
        headers: authHeaders
      }),
      fetchAllPages(`${GITHUB_API}/repos/${repository}/releases?per_page=100`, {
        fetchImpl,
        headers: authHeaders
      }),
      fetchJson(`${NPM_REGISTRY}/${encodePackageName(source.package)}`, {
        fetchImpl,
        headers: { accept: "application/vnd.npm.install-v1+json" }
      })
    ]);

    const npm = npmResponse.data;
    const releaseByTag = new Map(releases.map((release) => [release.tag_name, release]));
    const sourceRef = repositoryInfo.default_branch;
    let sourceManifest = null;
    let sourceManifestError = null;
    try {
      sourceManifest = JSON.parse(await fetchText(
        rawManifestUrl(repository, sourceRef, source.package_directory ?? "."),
        { fetchImpl }
      ));
    } catch (error) {
      sourceManifestError = error.status === 404 ? "not_found" : error.message;
    }

    output.push({
      id: source.id,
      package: source.package,
      repository,
      package_directory: source.package_directory ?? ".",
      role: source.role ?? null,
      repository_default_branch: sourceRef,
      tags: tags.map((tag) => ({
        name: tag.name,
        commit_sha: tag.commit?.sha ?? null,
        release: releaseByTag.has(tag.name)
          ? {
              name: releaseByTag.get(tag.name).name,
              published_at: releaseByTag.get(tag.name).published_at,
              prerelease: releaseByTag.get(tag.name).prerelease,
              draft: releaseByTag.get(tag.name).draft,
              html_url: releaseByTag.get(tag.name).html_url
            }
          : null
      })),
      npm: {
        dist_tags: npm["dist-tags"] ?? {},
        versions: Object.keys(npm.versions ?? {})
          .sort()
          .map((version) => normalizeNpmVersion(npm, version))
          .filter(Boolean)
      },
      source_manifest: sourceManifest ? {
        version: sourceManifest.version ?? null,
        dependencies: sourceManifest.dependencies ?? {},
        peer_dependencies: sourceManifest.peerDependencies ?? {},
        optional_dependencies: sourceManifest.optionalDependencies ?? {},
        dev_dependencies: sourceManifest.devDependencies ?? {}
      } : null,
      source_manifest_error: sourceManifestError
    });
  }

  output.sort((a, b) => a.package.localeCompare(b.package));
  return {
    schema_version: 1,
    collected_at: collectedAt,
    collector: {
      name: "geastack-community-compatibility",
      version: "0.1.0"
    },
    sources: output
  };
}

export async function writeSnapshot(snapshot, outputPath) {
  const destination = resolve(outputPath);
  const temporary = `${destination}.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\\n`, "utf8");
  await rename(temporary, destination);
}

export async function readSources(configPath) {
  const config = JSON.parse(await readFile(resolve(configPath), "utf8"));
  if (!Array.isArray(config.repositories)) {
    throw new TypeError("config.repositories must be an array");
  }
  return config.repositories;
}
