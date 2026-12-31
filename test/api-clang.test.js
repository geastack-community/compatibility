import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeClangProjects } from "../src/api-analysis/clang.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "compat-clang-"));
  const consumer = join(root, "consumer");
  await mkdir(join(consumer, "build"), { recursive: true });
  await writeFile(join(consumer, "sample.cpp"), "int main() { return 0; }\n");
  await writeFile(join(consumer, "build", "compile_commands.json"), JSON.stringify([{
    directory: consumer,
    file: "sample.cpp",
    arguments: ["clang++", "-std=c++20", "-DGEA_FEATURE=1", "-openmp", "-objc", "-opt-record-file=optimization.yaml", "-Iinclude", "-c", "sample.cpp", "-o", "sample.o"]
  }]));
  return {
    root,
    solution: {
      status: "constraints_satisfied",
      selected: [{ package: "@scope/consumer", version: "1.0.0" }]
    },
    artifacts: {
      status: "artifacts_acquired",
      packages: [{ package: "@scope/consumer", version: "1.0.0", path: consumer }]
    },
    plan: {
      schema_version: 1,
      consumers: [{
        package: "@scope/consumer",
        compilation_databases: [{
          path: "build/compile_commands.json",
          directory: "."
        }]
      }]
    }
  };
}

test("runs every configured translation unit with its compilation flags", async () => {
  const input = await fixture();
  const calls = [];
  try {
    const result = await analyzeClangProjects({
      ...input,
      runCommand: async (executable, args, cwd) => {
        calls.push({ executable, args, cwd });
        return { code: 0, stdout: "", stderr: "", error: null, timedOut: false };
      }
    });
    assert.equal(result.status, "static_api_passed");
    assert.equal(result.summary.executed, 1);
    assert.equal(result.translation_units[0].status, "passed");
    assert.equal(calls[0].executable, "clang++");
    assert.ok(calls[0].args.includes("-std=c++20"));
    assert.ok(calls[0].args.includes("-DGEA_FEATURE=1"));
    assert.ok(calls[0].args.includes("-Iinclude"));
    assert.ok(calls[0].args.includes("-openmp"));
    assert.ok(calls[0].args.includes("-objc"));
    assert.ok(calls[0].args.includes("-opt-record-file=optimization.yaml"));
    assert.ok(calls[0].args.includes("-fsyntax-only"));
    assert.ok(!calls[0].args.includes("-c"));
    assert.ok(!calls[0].args.includes("sample.o"));
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("parses command-form compilation entries with quoted arguments", async () => {
  const input = await fixture();
  const includePath = join(input.artifacts.packages[0].path, "include path");
  await mkdir(includePath);
  const databasePath = join(input.artifacts.packages[0].path, "build", "compile_commands.json");
  await writeFile(databasePath, JSON.stringify([{
    directory: input.artifacts.packages[0].path,
    file: "sample.cpp",
    command: `clang++ -std=c++20 -I "${includePath}" -c "sample.cpp" -o "sample output.o"`
  }]));
  const calls = [];
  try {
    const result = await analyzeClangProjects({
      ...input,
      runCommand: async (executable, args) => {
        calls.push({ executable, args });
        return { code: 0, stdout: "", stderr: "", error: null, timedOut: false };
      }
    });
    assert.equal(result.status, "static_api_passed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].executable, "clang++");
    assert.ok(calls[0].args.includes("-I"));
    assert.ok(calls[0].args.includes(includePath));
    assert.ok(calls[0].args.includes("sample.cpp"));
    assert.ok(!calls[0].args.some((arg) => arg.includes("sample output.o")));
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("reports compiler failures as failed API analysis", async () => {
  const input = await fixture();
  try {
    const result = await analyzeClangProjects({
      ...input,
      runCommand: async () => ({
        code: 1,
        stdout: "",
        stderr: "sample.cpp:1:5: error: unknown type name 'Missing'\n",
        error: null,
        timedOut: false
      })
    });
    assert.equal(result.status, "failed");
    assert.equal(result.diagnostics[0].code, "CLANG_COMPILE_ERROR");
    assert.equal(result.diagnostics[0].severity, "error");
    assert.equal(result.diagnostics[0].consumer_package, "@scope/consumer");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("does not execute source files outside the selected consumer artifact", async () => {
  const input = await fixture();
  input.plan.consumers[0].compilation_databases[0].directory = "../..";
  let invoked = false;
  try {
    await assert.rejects(
      analyzeClangProjects({
        ...input,
        runCommand: async () => {
          invoked = true;
          return { code: 0, stdout: "", stderr: "", error: null, timedOut: false };
        }
      }),
      /must remain inside the consumer artifact/
    );
    assert.equal(invoked, false);
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("reports missing compilation databases as not_run and incomplete AST coverage", async () => {
  const input = await fixture();
  input.plan.consumers[0].compilation_databases[0].path = "missing/compile_commands.json";
  input.plan.consumers[0].compilation_databases[0].extract_ast = true;
  try {
    const result = await analyzeClangProjects(input);
    assert.equal(result.status, "partial");
    assert.equal(result.translation_units[0].status, "not_run");
    assert.equal(result.ast.status, "partial");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});


test("rejects translation-unit symlinks that escape the consumer artifact", async () => {
  const input = await fixture();
  const outside = join(input.root, "outside.cpp");
  await writeFile(outside, "int outside() { return 1; }\\n");
  await rm(join(input.artifacts.packages[0].path, "sample.cpp"));
  const { symlink } = await import("node:fs/promises");
  await symlink(outside, join(input.artifacts.packages[0].path, "sample.cpp"));
  let invoked = false;
  try {
    const result = await analyzeClangProjects({
      ...input,
      runCommand: async () => {
        invoked = true;
        return { code: 0, stdout: "", stderr: "", error: null, timedOut: false };
      }
    });
    assert.equal(invoked, false);
    assert.equal(result.status, "failed");
    assert.equal(result.diagnostics[0].code, "CLANG_SOURCE_OUTSIDE_CONSUMER_ARTIFACT");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});

test("allows an explicit Clang executable override", async () => {
  const input = await fixture();
  const calls = [];
  try {
    const result = await analyzeClangProjects({
      ...input,
      clang: "clang-custom",
      runCommand: async (executable) => {
        calls.push(executable);
        return { code: 0, stdout: "", stderr: "", error: null, timedOut: false };
      }
    });
    assert.equal(result.status, "static_api_passed");
    assert.deepEqual(calls, ["clang-custom"]);
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});


test("extracts AST declarations and references when enabled in the analysis plan", async () => {
  const input = await fixture();
  input.plan.consumers[0].compilation_databases[0].extract_ast = true;
  const calls = [];
  const ast = {
    kind: "TranslationUnitDecl",
    inner: [{
      id: "local-function",
      kind: "FunctionDecl",
      name: "main",
      type: { qualType: "int ()" },
      loc: { file: join(input.artifacts.packages[0].path, "sample.cpp"), line: 1, col: 1 }
    }]
  };
  try {
    const result = await analyzeClangProjects({
      ...input,
      runCommand: async (_executable, args) => {
        calls.push(args);
        return {
          code: 0,
          stdout: args.includes("-ast-dump=json") ? JSON.stringify(ast) : "",
          stderr: "",
          error: null,
          timedOut: false
        };
      }
    });
    assert.equal(result.status, "static_api_passed");
    assert.equal(calls.length, 2);
    assert.ok(calls[1].includes("-ast-dump=json"));
    assert.equal(result.ast.status, "extracted");
    assert.equal(result.ast.summary.declarations, 1);
    assert.equal(result.ast.reference_graph.summary.extracted_translation_units, 1);
    assert.equal(result.ast.reference_graph.summary.declarations, 1);
    assert.equal(result.ast.translation_units[0].declarations[0].name, "main");
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});


test("marks AST extraction partial when the configured output limit is exceeded", async () => {
  const input = await fixture();
  input.plan.consumers[0].compilation_databases[0].extract_ast = true;
  let invocation = 0;
  try {
    const result = await analyzeClangProjects({
      ...input,
      astMaxBytes: 1024 * 1024,
      runCommand: async () => {
        invocation += 1;
        return invocation === 1
          ? { code: 0, stdout: "", stderr: "", error: null, timedOut: false }
          : { code: null, stdout: "", stderr: "", error: null, timedOut: false, outputLimitExceeded: true };
      }
    });
    assert.equal(result.status, "partial");
    assert.equal(result.ast.status, "partial");
    assert.equal(result.ast.translation_units[0].status, "not_run");
    assert.match(result.ast.translation_units[0].reason, /output limit/);
  } finally {
    await rm(input.root, { recursive: true, force: true });
  }
});
