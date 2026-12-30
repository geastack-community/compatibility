import test from "node:test";
import assert from "node:assert/strict";
import { extractClangAst } from "../src/api-analysis/clang-ast.js";

test("extracts declarations and resolves references to provider package ownership", () => {
  const ast = {
    kind: "TranslationUnitDecl",
    inner: [
      {
        id: "provider-function",
        kind: "FunctionDecl",
        name: "provider_api",
        mangledName: "_Z12provider_apiv",
        type: { qualType: "int ()" },
        loc: { file: "/workspace/provider/include/api.hpp", line: 4, col: 5 }
      },
      {
        kind: "FunctionDecl",
        name: "consumer_call",
        type: { qualType: "int ()" },
        loc: { file: "/workspace/consumer/src/main.cpp", line: 8, col: 1 },
        inner: [{
          kind: "CallExpr",
          loc: { file: "/workspace/consumer/src/main.cpp", line: 9, col: 10 },
          referencedDecl: {
            id: "provider-function",
            kind: "FunctionDecl",
            name: "provider_api",
            type: { qualType: "int ()" }
          }
        }]
      }
    ]
  };
  const result = extractClangAst(ast, {
    source: "/workspace/consumer/src/main.cpp",
    cwd: "/workspace/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/workspace/consumer"] },
      { package: "@scope/provider", paths: ["/workspace/provider"] }
    ]
  });

  assert.equal(result.summary.declarations, 2);
  assert.equal(result.summary.references, 1);
  assert.equal(result.summary.provider_declarations, 1);
  assert.equal(result.summary.provider_references, 1);
  assert.equal(result.references[0].target_package, "@scope/provider");
  assert.equal(result.references[0].target_name, "provider_api");
});

test("ignores implicit declarations and keeps unresolved references explicit", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [
      { kind: "FunctionDecl", name: "__builtin", isImplicit: true },
      {
        kind: "DeclRefExpr",
        referencedDecl: { id: "external-id", kind: "FunctionDecl", name: "external_api" }
      }
    ]
  }, {
    source: "/consumer/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer"
  });

  assert.equal(result.declarations.length, 0);
  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].target_package, null);
  assert.equal(result.summary.unresolved_reference_targets, 1);
});
