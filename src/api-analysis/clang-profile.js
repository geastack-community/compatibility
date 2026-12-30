import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";

function within(root, file) {
  const value = relative(resolve(root), resolve(file));
  return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

function packagePath(value, cwd, packageRoots) {
  if (typeof value !== "string" || !value) return value;
  const absolute = isAbsolute(value) ? resolve(value) : resolve(cwd, value);
  const owner = packageRoots.find((item) => within(item.paths[0], absolute));
  if (!owner) return (isAbsolute(value) ? resolve(value) : absolute).replaceAll("\\", "/");
  const suffix = relative(owner.paths[0], absolute).split(sep).join("/");
  return suffix ? `@${owner.package}/${suffix}` : `@${owner.package}`;
}

function parseCommand(command) {
  const tokens = [];
  const pattern = /"(?:\\\\.|[^"])*"|'(?:\\\\.|[^'])*'|[^\\s]+/g;
  for (const match of command.matchAll(pattern)) {
    const token = match[0];
    tokens.push(token[0] === '"' || token[0] === "'"
      ? token.slice(1, -1).replace(/\\\\(["'\\\\])/g, "$1")
      : token);
  }
  return tokens;
}

function normalizeArgs(entry, cwd, packageRoots) {
  const args = Array.isArray(entry.arguments) && entry.arguments.length
    ? [...entry.arguments]
    : typeof entry.command === "string" && entry.command.trim()
      ? parseCommand(entry.command)
      : null;
  if (!args) throw new TypeError("Compilation database entry requires arguments or command");

  const pairedPathFlags = new Set([
    "-I", "-isystem", "-iquote", "-idirafter", "-include", "-imacros",
    "-isysroot", "--sysroot", "-resource-dir", "-ivfsoverlay",
    "-fmodule-map-file"
  ]);
  const joinedPathFlags = [
    "-fmodule-map-file=", "-resource-dir=", "--sysroot=",
    "-ivfsoverlay", "-isystem", "-iquote", "-idirafter", "-include",
    "-imacros", "-isysroot", "-I"
  ];
  const output = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (index === 0) {
      output.push(arg);
      continue;
    }
    if (pairedPathFlags.has(arg) && index + 1 < args.length) {
      output.push(arg, packagePath(args[++index], cwd, packageRoots));
      continue;
    }
    const prefix = joinedPathFlags.find((flag) => arg.startsWith(flag) && arg.length > flag.length);
    if (prefix) {
      output.push(prefix + packagePath(arg.slice(prefix.length), cwd, packageRoots));
      continue;
    }
    if (!arg.startsWith("-")) {
      output.push(packagePath(arg, cwd, packageRoots));
      continue;
    }
    output.push(arg);
  }
  return output;
}

/**
 * Hash compilation semantics while removing per-acquisition artifact roots.
 * Raw database hashes remain in the report for provenance; this stable hash
 * is used to decide whether two runs have the same consumer build profile.
 */
export function fingerprintCompilationDatabase(entries, { consumerRoot, packageRoots = [] } = {}) {
  if (!Array.isArray(entries) || typeof consumerRoot !== "string") {
    throw new TypeError("Compilation database fingerprinting requires entries and consumerRoot");
  }
  const normalized = entries.map((entry) => {
    if (!entry || typeof entry.file !== "string") {
      throw new TypeError("Compilation database entry requires a source file");
    }
    const cwd = resolve(entry.directory ?? consumerRoot);
    return {
      directory: packagePath(cwd, cwd, packageRoots),
      file: packagePath(entry.file, cwd, packageRoots),
      arguments: normalizeArgs(entry, cwd, packageRoots),
      output: entry.output ? packagePath(entry.output, cwd, packageRoots) : null
    };
  }).sort((a, b) =>
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
    (JSON.stringify(a.arguments) < JSON.stringify(b.arguments) ? -1 : JSON.stringify(a.arguments) > JSON.stringify(b.arguments) ? 1 : 0)
  );
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}
