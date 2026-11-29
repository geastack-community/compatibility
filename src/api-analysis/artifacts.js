import { createHash, timingSafeEqual } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { acquireExternalArtifacts } from "./external.js";

const execFile = promisify(execFileCallback);
const REGISTRY_HOST = "registry.npmjs.org";

function packageSegments(name) {
  if (typeof name !== "string" || !/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) {
    throw new TypeError(`Invalid npm package name: ${name}`);
  }
  const segments = name.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new TypeError(`Invalid npm package path: ${name}`);
  }
  return segments;
}

function strongestIntegrity(integrity) {
  if (typeof integrity !== "string" || integrity.trim() === "") {
    throw new Error("Selected package has no npm dist.integrity; refusing an unverifiable download");
  }
  const tokens = integrity.trim().split(/\s+/);
  const supported = [];
  for (const entry of tokens) {
    const algorithm = /^(sha512|sha384|sha256)-/.exec(entry)?.[1];
    if (!algorithm) continue;
    const match = /^(sha512|sha384|sha256)-([A-Za-z0-9+/]+={0,2})(?:\?.*)?$/.exec(entry);
    if (!match) throw new Error(`Malformed ${algorithm} token in npm dist.integrity`);
    const digest = match[2];
    const decoded = Buffer.from(digest, "base64");
    const expectedLength = { sha512: 64, sha384: 48, sha256: 32 }[match[1]];
    // Buffer's base64 decoder is permissive. Require a canonical encoding and
    // the algorithm's fixed digest length before accepting SRI metadata.
    if (decoded.length !== expectedLength ||
      decoded.toString("base64").replace(/=+$/, "") !== digest.replace(/=+$/, "")) {
      throw new Error(`Malformed ${algorithm} digest length or base64 in npm dist.integrity`);
    }
    supported.push({ algorithm: match[1], digest });
  }
  const strength = { sha512: 3, sha384: 2, sha256: 1 };
  supported.sort((a, b) => strength[b.algorithm] - strength[a.algorithm]);
  if (supported.length === 0) {
    throw new Error("npm dist.integrity contains no supported SHA-2 digest");
  }
  return supported[0];
}

export function verifyTarballIntegrity(bytes, integrity) {
  const expected = strongestIntegrity(integrity);
  const actual = createHash(expected.algorithm).update(bytes).digest();
  const wanted = Buffer.from(expected.digest, "base64");
  if (wanted.length !== actual.length || !timingSafeEqual(wanted, actual)) {
    throw new Error(`Tarball integrity mismatch (${expected.algorithm})`);
  }
  return { algorithm: expected.algorithm, digest: expected.digest };
}

export function validateArchiveEntries(listing) {
  const entries = listing.split(/\r?\n/).filter(Boolean);
  if (entries.length === 0) throw new Error("npm tarball archive is empty");
  for (const entry of entries) {
    const normalized = entry.replaceAll("\\", "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Unsafe absolute path in npm tarball: ${entry}`);
    }
    const segments = normalized.split("/");
    if (segments[0] !== "package" || segments.some((part) => part === "..")) {
      throw new Error(`Unsafe path in npm tarball: ${entry}`);
    }
  }
  return entries.length;
}

function validateTarballUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Selected package has an invalid npm tarball URL");
  }
  if (url.protocol !== "https:" || url.hostname !== REGISTRY_HOST ||
    url.username || url.password) {
    throw new Error("Only HTTPS tarballs hosted by registry.npmjs.org are accepted");
  }
  return url;
}

function validateManifest(manifest, selected) {
  if (manifest?.name !== selected.package || manifest?.version !== selected.version) {
    throw new Error(
      `Tarball manifest identity mismatch: expected ${selected.package}@${selected.version}, ` +
      `received ${manifest?.name ?? "<missing>"}@${manifest?.version ?? "<missing>"}`
    );
  }
}

export async function acquireSelectedArtifacts(solution, options = {}) {
  if (!solution || solution.status !== "constraints_satisfied" || !Array.isArray(solution.selected)) {
    throw new TypeError("Artifact acquisition requires a constraints_satisfied solver result");
  }
  if (solution.selected.length === 0) throw new TypeError("Solver result contains no selected packages");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("A Fetch API implementation is required");
  const outputRoot = resolve(options.outputDir ?? "data/artifacts/latest");
  await mkdir(outputRoot, { recursive: true });

  const packages = [];
  for (const selected of [...solution.selected].sort((a, b) =>
    a.package < b.package ? -1 : a.package > b.package ? 1 : 0
  )) {
    const segments = packageSegments(selected.package);
    if (typeof selected.version !== "string" || !selected.dist?.tarball || !selected.dist?.integrity) {
      throw new Error(`Missing exact tarball metadata for ${selected.package}@${selected.version}`);
    }
    const url = validateTarballUrl(selected.dist.tarball);
    const response = await fetchImpl(url, { redirect: "follow" });
    if (!response.ok) throw new Error(`Tarball download failed for ${selected.package}@${selected.version}: HTTP ${response.status}`);
    const finalUrl = new URL(response.url || url);
    if (finalUrl.protocol !== "https:" || finalUrl.hostname !== REGISTRY_HOST) {
      throw new Error(`Tarball redirect left registry.npmjs.org for ${selected.package}@${selected.version}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const verified = verifyTarballIntegrity(bytes, selected.dist.integrity);

    const target = join(outputRoot, ...segments);
    const relative = target.slice(outputRoot.length);
    if (relative.startsWith(sep + "..") || relative === sep) {
      throw new Error(`Unsafe artifact output path for ${selected.package}`);
    }
    const staging = await mkdtemp(join(outputRoot, ".acquire-"));
    try {
      const archive = join(staging, "package.tgz");
      const extracted = join(staging, "package");
      await mkdir(extracted);
      await writeFile(archive, bytes, { flag: "wx" });
      const listed = await execFile("tar", ["-tzf", archive], { maxBuffer: 16 * 1024 * 1024 });
      validateArchiveEntries(listed.stdout);
      const verbose = await execFile("tar", ["-tvzf", archive], { maxBuffer: 16 * 1024 * 1024 });
      for (const line of verbose.stdout.split(/\r?\n/).filter(Boolean)) {
        if (line[0] !== "-" && line[0] !== "d") {
          throw new Error(`Unsupported link or special file in npm tarball: ${line}`);
        }
      }
      await execFile("tar", [
        "-xzf", archive, "-C", extracted, "--strip-components=1",
        "--no-same-owner", "--no-same-permissions"
      ], { maxBuffer: 16 * 1024 * 1024 });
      const manifest = JSON.parse(await readFile(join(extracted, "package.json"), "utf8"));
      validateManifest(manifest, selected);
      await mkdir(join(target, ".."), { recursive: true });
      await rename(extracted, target);
      packages.push({
        package: selected.package,
        version: selected.version,
        path: target,
        integrity: selected.dist.integrity,
        verified_integrity: verified,
        tarball_url: url.href,
        manifest_name: manifest.name,
        manifest_version: manifest.version
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  // Create a local node_modules view so TypeScript can resolve the selected
  // package set exactly as a consumer project would, without running install scripts.
  for (const item of packages) {
    const segments = packageSegments(item.package);
    const link = join(outputRoot, "node_modules", ...segments);
    await mkdir(join(link, ".."), { recursive: true });
    await symlink(item.path, link, process.platform === "win32" ? "junction" : "dir");
  }

  const external = await acquireExternalArtifacts(solution, {
    outputDir: outputRoot,
    fetchImpl
  });

  return {
    schema_version: 1,
    status: "artifacts_acquired",
    solution_sha256: createHash("sha256").update(JSON.stringify(solution)).digest("hex"),
    output_root: outputRoot,
    packages,
    external_packages: external.packages,
    external_unresolved: external.unresolved
  };
}
