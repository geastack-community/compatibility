import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";

function within(root, file) {
  const value = relative(resolve(root), resolve(file));
  return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

function packagePath(value, cwd, packageRoots) {
  if (typeof value !== "string" || !value) return value;
  const absolute = isAbsolute(value) ? resolve(value) : resolve(cwd, value);
  const owner = packageRoots
    .map((item) => ({
      package: item.package,
      root: item.paths?.find((root) => within(root, absolute))
    }))
    .find((item) => item.root);
  if (!owner) return (isAbsolute(value) ? resolve(value) : absolute).replaceAll("\\", "/");
  const suffix = relative(owner.root, absolute).split(sep).join("/");
  return suffix ? `@${owner.package}/${suffix}` : `@${owner.package}`;
}

export function parseCompilationCommand(command) {
  const tokens = [];
  let token = "";
  let quote = null;
  let started = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else token += char;
      started = true;
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (next && (quote === '"' ? next === '"' || next === "\\" : /\s|["'\\]/.test(next))) {
        token += next;
        index += 1;
      } else {
        token += char;
      }
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else token += char;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) {
        tokens.push(token);
        token = "";
        started = false;
      }
    } else {
      token += char;
      started = true;
    }
  }

  if (quote) throw new TypeError("Unterminated quote in compilation database command");
  if (started) tokens.push(token);
  return tokens;
}

function normalizeArgs(entry, cwd, packageRoots) {
  const args = Array.isArray(entry.arguments) && entry.arguments.length
    ? [...entry.arguments]
    : typeof entry.command === "string" && entry.command.trim()
      ? parseCompilationCommand(entry.command)
      : null;
  if (!args) throw new TypeError("Compilation database entry requires arguments or command");

  const pairedPathFlags = new Set([
    "-I", "-isystem", "-iquote", "-idirafter", "-include", "-imacros",
    "-isysroot", "--sysroot", "-resource-dir", "-ivfsoverlay",
    "-fmodule-map-file", "-F", "-iframework", "-iframeworkwithsysroot",
    "-working-directory", "-gcc-toolchain"
  ]);
  const joinedPathFlags = [
    "-fmodule-map-file=", "-resource-dir=", "--sysroot=",
    "-fmodules-cache-path=", "-fprofile-use=", "-fprofile-instr-use=",
    "-fcoverage-compilation-dir=", "--gcc-toolchain=",
    "-ivfsoverlay", "-iframeworkwithsysroot", "-iframework", "-isystem",
    "-iquote", "-idirafter", "-include", "-imacros", "-isysroot", "-working-directory",
    "-gcc-toolchain", "-F", "-I"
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
