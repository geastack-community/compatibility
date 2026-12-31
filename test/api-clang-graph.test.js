import test from "node:test";
import assert from "node:assert/strict";
import { buildClangReferenceGraph } from "../src/api-analysis/clang-graph.js";

test("merges declarations and resolves references across translation units by mangled name", () => {
  const result = buildClangReferenceGraph([
    {
      consumer_package: "@scope/consumer",
      source: "src/first.cpp",
      status: "extracted",
      declarations: [],
      references: [{
        kind: "CallExpr",
        file: "/consumer/src/first.cpp",
        line: 12,
        column: 4,
        name: "provider_api",
        target_name: "provider_api",
        target_type: "int ()",
        target_package: null,
        target_symbol_key: "mangled:_Z12provider_apiv"
      }]
    },
    {
      consumer_package: "@scope/consumer",
      source: "src/second.cpp",
      status: "extracted",
      declarations: [{
        id: "local-id",
        kind: "FunctionDecl",
        name: "provider_api",
        type: "int ()",
        mangled_name: "_Z12provider_apiv",
        symbol_key: "mangled:_Z12provider_apiv",
        file: "/provider/include/api.hpp",
        line: 7,
        column: 1,
        owner_package: "@scope/provider"
      }],
      references: []
    },
    {
      consumer_package: "@scope/consumer",
      source: "src/third.cpp",
      status: "extracted",
      declarations: [{
        id: "different-process-id",
        kind: "FunctionDecl",
        name: "provider_api",
        type: "int ()",
        mangled_name: "_Z12provider_apiv",
        symbol_key: "mangled:_Z12provider_apiv",
        file: "/provider/include/api.hpp",
        line: 7,
        column: 1,
        owner_package: "@scope/provider"
      }],
      references: []
    },
    {
      consumer_package: "@scope/consumer",
      source: "src/skipped.cpp",
      status: "not_run",
      reason: "compiler unavailable"
    }
  ]);

  assert.equal(result.summary.translation_units, 4);
  assert.equal(result.summary.extracted_translation_units, 3);
  assert.equal(result.summary.skipped_translation_units, 1);
  assert.equal(result.summary.declarations, 1);
  assert.equal(result.nodes[0].locations.length, 2);
  assert.equal(result.summary.cross_translation_unit_references, 1);
  assert.equal(result.edges[0].provider_package, "@scope/provider");
  assert.equal(result.edges[0].resolution, "cross_translation_unit");
});

test("enriches sparse cross-TU references with the resolved declaration kind", () => {
  const result = buildClangReferenceGraph([{
    consumer_package: "@scope/consumer",
    source: "src/main.cpp",
    status: "extracted",
    declarations: [{
      kind: "CXXMethodDecl",
      name: "render",
      type: "void () const",
      symbol_key: "mangled:_ZNK8Provider6renderEv",
      owner_package: "@scope/provider",
      file: "/provider/include/api.hpp"
    }],
    references: [{
      kind: "CXXMemberCallExpr",
      file: "/consumer/src/main.cpp",
      line: 10,
      column: 4,
      target_name: "render",
      target_symbol_key: "mangled:_ZNK8Provider6renderEv",
      target_package: null,
      declaration_kind: null,
      target_type: null
    }]
  }]);

  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0].provider_package, "@scope/provider");
  assert.equal(result.edges[0].target_kind, "CXXMethodDecl");
  assert.equal(result.edges[0].target_type, "void () const");
  assert.equal(result.edges[0].resolution, "cross_translation_unit");
});

test("does not guess when a mangled symbol is declared by multiple provider packages", () => {
  const declaration = (pkg) => ({
    kind: "FunctionDecl",
    name: "shared_api",
    type: "void ()",
    symbol_key: "mangled:_Z10shared_apiv",
    file: `/${pkg}/include/api.hpp`,
    owner_package: pkg
  });
  const result = buildClangReferenceGraph([
    {
      consumer_package: "@scope/consumer",
      source: "src/main.cpp",
      status: "extracted",
      declarations: [declaration("@scope/provider-a"), declaration("@scope/provider-b")],
      references: [{
        kind: "CallExpr",
        file: "/consumer/src/main.cpp",
        line: 3,
        column: 2,
        target_name: "shared_api",
        target_symbol_key: "mangled:_Z10shared_apiv",
        target_package: null
      }]
    }
  ]);

  assert.equal(result.summary.ambiguous_references, 1);
  assert.equal(result.edges[0].provider_package, null);
  assert.equal(result.edges[0].resolution, "ambiguous");
});


test("does not merge conflicting declarations that share a mangled identity", () => {
  const declaration = (type, file) => ({
    kind: "FunctionDecl",
    name: "provider_api",
    type,
    symbol_key: "mangled:_Z12provider_apiv",
    file,
    line: 4,
    column: 1,
    owner_package: "@scope/provider"
  });
  const result = buildClangReferenceGraph([
    {
      consumer_package: "@scope/consumer",
      source: "src/first.cpp",
      status: "extracted",
      declarations: [declaration("int ()", "/provider/include/api.hpp")],
      references: [{
        kind: "CallExpr",
        file: "/consumer/src/first.cpp",
        line: 8,
        column: 3,
        target_name: "provider_api",
        target_type: "int ()",
        target_symbol_key: "mangled:_Z12provider_apiv",
        target_package: null
      }]
    },
    {
      consumer_package: "@scope/consumer",
      source: "src/second.cpp",
      status: "extracted",
      declarations: [declaration("long ()", "/provider/include/api.hpp")],
      references: []
    }
  ]);

  assert.equal(result.nodes.length, 2);
  assert.equal(result.summary.ambiguous_references, 1);
  assert.equal(result.edges[0].provider_package, null);
  assert.equal(result.edges[0].resolution, "ambiguous");
});

test("does not attribute a symbol when any matching declaration has unknown ownership", () => {
  const declaration = (owner_package, file) => ({
    kind: "FunctionDecl",
    name: "provider_api",
    type: "int ()",
    symbol_key: "mangled:_Z12provider_apiv",
    file,
    owner_package
  });
  const result = buildClangReferenceGraph([{
    consumer_package: "@scope/consumer",
    source: "src/main.cpp",
    status: "extracted",
    declarations: [
      declaration("@scope/provider", "/provider/include/api.hpp"),
      declaration(null, "/external/include/api.hpp")
    ],
    references: [{
      kind: "CallExpr",
      file: "/consumer/src/main.cpp",
      line: 8,
      column: 3,
      target_name: "provider_api",
      target_symbol_key: "mangled:_Z12provider_apiv",
      target_package: null
    }]
  }]);

  assert.equal(result.summary.ambiguous_references, 1);
  assert.equal(result.edges[0].provider_package, null);
  assert.equal(result.edges[0].resolution, "ambiguous");
});

test("keeps overloaded declarations distinct by mangled symbol identity", () => {
  const result = buildClangReferenceGraph([{
    consumer_package: "@scope/consumer",
    source: "src/main.cpp",
    status: "extracted",
    declarations: [
      {
        kind: "CXXMethodDecl",
        name: "convert",
        type: "int (int) const",
        symbol_key: "mangled:_ZNK8Provider7convertEi",
        owner_package: "@scope/provider",
        file: "/provider/include/api.hpp",
        line: 5,
        column: 3
      },
      {
        kind: "CXXMethodDecl",
        name: "convert",
        type: "double (double) const",
        symbol_key: "mangled:_ZNK8Provider7convertEd",
        owner_package: "@scope/provider",
        file: "/provider/include/api.hpp",
        line: 6,
        column: 3
      }
    ],
    references: [
      {
        kind: "CXXMemberCallExpr",
        file: "/consumer/src/main.cpp",
        line: 10,
        column: 4,
        target_name: "convert",
        target_symbol_key: "mangled:_ZNK8Provider7convertEi"
      },
      {
        kind: "CXXMemberCallExpr",
        file: "/consumer/src/main.cpp",
        line: 11,
        column: 4,
        target_name: "convert",
        target_symbol_key: "mangled:_ZNK8Provider7convertEd"
      }
    ]
  }]);

  assert.equal(result.nodes.length, 2);
  assert.equal(result.edges.length, 2);
  assert.deepEqual(
    result.edges.map((edge) => edge.target_type).sort(),
    ["double (double) const", "int (int) const"]
  );
  assert.ok(result.edges.every((edge) => edge.provider_package === "@scope/provider"));
  assert.ok(result.edges.every((edge) => edge.resolution === "cross_translation_unit"));
});

test("does not cross-link template specializations by name and type without a mangled identity", () => {
  const result = buildClangReferenceGraph([{
    consumer_package: "@scope/consumer",
    source: "src/main.cpp",
    status: "extracted",
    declarations: [{
      kind: "ClassTemplateSpecializationDecl",
      name: "Box",
      type: "Box<int>",
      symbol_key: null,
      owner_package: "@scope/provider",
      file: "/provider/include/box.hpp",
      line: 8,
      column: 1
    }, {
      kind: "ClassTemplateSpecializationDecl",
      name: "Box",
      type: "Box<double>",
      symbol_key: null,
      owner_package: "@scope/provider",
      file: "/provider/include/box.hpp",
      line: 9,
      column: 1
    }],
    references: [{
      kind: "TemplateRef",
      file: "/consumer/src/main.cpp",
      line: 4,
      column: 3,
      target_name: "Box",
      target_type: "Box<int>",
      target_symbol_key: null,
      target_package: null
    }]
  }]);

  assert.equal(result.nodes.length, 2);
  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0].provider_package, null);
  assert.equal(result.edges[0].resolution, "unresolved");
  assert.equal(result.summary.unresolved_references, 1);
});

test("marks locally resolved references ambiguous when another TU conflicts on the same symbol", () => {
  const symbol = "mangled:_Z12provider_apiv";
  const result = buildClangReferenceGraph([{
    consumer_package: "@scope/consumer",
    source: "src/first.cpp",
    status: "extracted",
    declarations: [{
      kind: "FunctionDecl",
      name: "provider_api",
      type: "int ()",
      symbol_key: symbol,
      owner_package: "@scope/provider",
      file: "/provider/include/api.hpp",
      line: 4,
      column: 1
    }],
    references: [{
      kind: "CallExpr",
      file: "/consumer/src/first.cpp",
      line: 9,
      column: 3,
      target_name: "provider_api",
      target_type: "int ()",
      target_kind: "FunctionDecl",
      target_symbol_key: symbol,
      target_package: "@scope/provider"
    }]
  }, {
    consumer_package: "@scope/consumer",
    source: "src/second.cpp",
    status: "extracted",
    declarations: [{
      kind: "FunctionDecl",
      name: "provider_api",
      type: "long ()",
      symbol_key: symbol,
      owner_package: "@scope/provider",
      file: "/provider/include/api.hpp",
      line: 4,
      column: 1
    }],
    references: []
  }]);

  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0].provider_package, null);
  assert.equal(result.edges[0].resolution, "ambiguous");
  assert.equal(result.summary.ambiguous_references, 1);
});
