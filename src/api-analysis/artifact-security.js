import { createHash, timingSafeEqual } from "node:crypto";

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
    if (decoded.length !== expectedLength ||
      decoded.toString("base64").replace(/=+$/, "") !== digest.replace(/=+$/, "")) {
      throw new Error(`Malformed ${algorithm} digest length or base64 in npm dist.integrity`);
    }
    supported.push({ algorithm: match[1], digest });
  }
  const strength = { sha512: 3, sha384: 2, sha256: 1 };
  supported.sort((a, b) => strength[b.algorithm] - strength[a.algorithm]);
  if (supported.length === 0) throw new Error("npm dist.integrity contains no supported SHA-2 digest");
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

/**
 * npm tarballs normally use a "package/" archive root, but packages published
 * from monorepos (notably DefinitelyTyped packages) can retain another single
 * top-level directory. A bare root name is accepted only when the verbose tar
 * listing confirms that it is a directory. Accept exactly one safe root and reject
 * absolute paths, traversal, and entries escaping that root.
 */
export function validateArchiveEntries(listing, verboseListing = "") {
  const entries = listing.split(/\r?\n/).filter(Boolean);
  const verboseEntries = verboseListing.split(/\r?\n/).filter(Boolean);
  if (entries.length === 0) throw new Error("npm tarball archive is empty");
  let archiveRoot;
  for (const entry of entries) {
    const normalized = entry.replaceAll(String.fromCharCode(92), "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Unsafe absolute path in npm tarball: ${entry}`);
    }
    const segments = normalized.split("/");
    const root = segments[0];
    if (!root || root === "." || root === ".." ||
      segments.some((part) => part === ".." || part === ".")) {
      throw new Error(`Unsafe path in npm tarball: ${entry}`);
    }
    if (segments.length > 1 && segments.at(-1) === "") segments.pop();
    if (segments.some((part) => part === "")) {
      throw new Error(`Unsafe path in npm tarball: ${entry}`);
    }
    if (segments.length === 1 && !normalized.endsWith("/")) {
      const directoryEntry = verboseEntries.find((line) =>
        line[0] === "d" && (line.endsWith(" " + entry) || line.endsWith(" " + entry + "/"))
      );
      if (!directoryEntry) throw new Error(`Unsafe archive root entry in npm tarball: ${entry}`);
    }
    if (archiveRoot === undefined) archiveRoot = root;
    if (root !== archiveRoot) {
      throw new Error(`Multiple top-level roots in npm tarball: ${entry}`);
    }
  }
  return entries.length;
}
