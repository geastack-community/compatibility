import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fingerprintCompilationDatabase } from "../src/api-analysis/clang-profile.js";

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

test("fingerprints command-form compilation database entries", () => {
  const root = "/tmp/acquisition-command";
  const value = database(root);
  const entry = value.entries[0];
  delete entry.arguments;
  entry.command = [
    "/usr/bin/clang++",
    "-std=c++20",
    "-I",
    '"' + join(value.provider, "include") + '"',
    '"' + join(value.consumer, "src", "main.cpp") + '"'
  ].join(" ");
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
