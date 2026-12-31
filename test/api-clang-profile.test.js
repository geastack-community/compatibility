import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fingerprintCompilationDatabase, parseCompilationCommand } from "../src/api-analysis/clang-profile.js";

function database(root, standard = "c++20") {
  const consumer = join(root, "consumer");
  const provider = join(root, "provider");
  return {
    consumer,
    provider,
    entries: [{
      directory: consumer,
      file: join(consumer, "src", "main.cpp"),
      arguments: [
        "/usr/bin/clang++",
        "-std=" + standard,
        "-I",
        join(provider, "include"),
        "-I" + join(consumer, "include"),
        "src/main.cpp",
        "-o",
        join(consumer, "build", "main.o")
      ]
    }]
  };
}

function fingerprint(value) {
  return fingerprintCompilationDatabase(value.entries, {
    consumerRoot: value.consumer,
    packageRoots: [
      { package: "@geastack/host", paths: [value.consumer] },
      { package: "@geastack/core", paths: [value.provider] }
    ]
  });
}

test("normalizes per-generation artifact roots before fingerprinting", () => {
  const first = database("/tmp/acquisition-one");
  const second = database("/var/tmp/acquisition-two");
  assert.equal(fingerprint(first), fingerprint(second));
});

test("keeps compilation semantics in the stable profile fingerprint", () => {
  const cxx20 = database("/tmp/acquisition-one", "c++20");
  const cxx17 = database("/tmp/acquisition-one", "c++17");
  assert.notEqual(fingerprint(cxx20), fingerprint(cxx17));
});

test("fingerprints command-form compilation database entries with quoted paths", () => {
  const root = "/tmp/acquisition command";
  const value = database(root);
  const entry = value.entries[0];
  const args = entry.arguments;
  delete entry.arguments;
  entry.command = args.map((arg) =>
    arg.includes(" ") ? JSON.stringify(arg) : arg
  ).join(" ");
  assert.deepEqual(parseCompilationCommand(entry.command), args);
  assert.equal(fingerprint(value), fingerprint(database(root)));
});

test("rejects malformed compilation database entries", () => {
  assert.throws(
    () => fingerprintCompilationDatabase([{}], { consumerRoot: "/tmp/consumer" }),
    /source file/
  );
});

test("does not depend on compilation database entry ordering", () => {
  const value = database("/tmp/acquisition-order");
  const second = {
    directory: value.consumer,
    file: join(value.consumer, "src", "other.cpp"),
    arguments: ["/usr/bin/clang++", "-std=c++20", "src/other.cpp"]
  };
  const reversed = { ...value, entries: [second, ...value.entries] };
  const ordered = { ...value, entries: [...value.entries, second] };
  assert.equal(fingerprint(reversed), fingerprint(ordered));
});

test("normalizes paths under secondary package artifact roots", () => {
  const make = (root) => {
    const value = database(root);
    const generated = join(root, "generated-provider-artifacts");
    value.entries[0].arguments.push("-I", join(generated, "include"));
    return {
      ...value,
      packageRoots: [
        { package: "@geastack/host", paths: [value.consumer] },
        { package: "@geastack/core", paths: [value.provider, generated] }
      ]
    };
  };
  const first = make("/tmp/acquisition-secondary-one");
  const second = make("/var/tmp/acquisition-secondary-two");
  const getFingerprint = (value) => fingerprintCompilationDatabase(value.entries, {
    consumerRoot: value.consumer,
    packageRoots: value.packageRoots
  });
  assert.equal(getFingerprint(first), getFingerprint(second));
});

test("normalizes package-local framework and module paths", () => {
  const make = (root) => {
    const value = database(root);
    value.entries[0].arguments.push(
      "-F", join(value.provider, "Frameworks"),
      "-iframework" + join(value.provider, "SystemFrameworks"),
      "-fmodules-cache-path=" + join(value.consumer, ".cache", "modules")
    );
    return value;
  };
  assert.equal(fingerprint(make("/tmp/acquisition-framework-one")),
    fingerprint(make("/var/tmp/acquisition-framework-two")));
});
