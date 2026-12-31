import test from "node:test";
import assert from "node:assert/strict";
import { buildClangReferenceGraph } from "../src/api-analysis/clang-graph.js";
import {
  buildClangConsumerApiSurface,
  compareClangConsumerApiSurfaces
} from "../src/api-analysis/clang-api.js";

function surface(entries) {
  return {
    schema_version: 1,
    kind: "consumer_required_api",
    entries,
    profile: { consumers: [{ package: "@scope/consumer", version: "1.0.0" }], compilation_databases: [] },
    unresolved: [],
    uncomparable: [],
    summary: {}
  };
}

test("builds a provider API inventory from resolved consumer references", () => {
  const result = buildClangConsumerApiSurface({
    edges: [
      {
        consumer_package: "@scope/consumer",
        source: "src/main.cpp",
        line: 9,
        provider_package: "@scope/provider",
        target_name: "render",
        target_kind: "FunctionDecl",
        target_type: "int (int)",
        target_symbol_key: "mangled:_Z6renderi",
        resolution: "cross_translation_unit"
      },
      {
        consumer_package: "@scope/consumer",
        source: "src/other.cpp",
        line: 4,
        provider_package: "@scope/provider",
        target_name: "render",
        target_kind: "FunctionDecl",
        target_type: "int (int)",
        target_symbol_key: "mangled:_Z6renderi",
        resolution: "cross_translation_unit"
      },
      {
        consumer_package: "@scope/consumer",
        source: "src/main.cpp",
        line: 12,
        provider_package: "@scope/provider",
        target_name: "unmangled_api",
        target_symbol_key: null,
        resolution: "translation_unit"
      },
      {
        consumer_package: "@scope/consumer",
        source: "src/main.cpp",
        line: 14,
        provider_package: null,
        target_name: "unknown",
        target_symbol_key: null,
        resolution: "unresolved"
      }
    ]
  });

  assert.equal(result.kind, "consumer_required_api");
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].signature.type, "int (int)");
  assert.equal(result.entries[0].consumers.length, 2);
  assert.equal(result.summary.unresolved_references, 1);
  assert.equal(result.summary.uncomparable_references, 1);
  assert.equal(result.uncomparable[0].target_name, "unmangled_api");
});

test("compares required API signatures and reports removals and additions", () => {
  const previous = surface([
    {
      provider_package: "@scope/provider",
      symbol_key: "mangled:_Z6renderi",
      name: "render",
      signature: { kind: "FunctionDecl", type: "int (int)" },
      consumers: []
    },
    {
      provider_package: "@scope/provider",
      symbol_key: "mangled:_Z4drawv",
      name: "draw",
      signature: { kind: "FunctionDecl", type: "void ()" },
      consumers: []
    }
  ]);
  const current = surface([
    {
      provider_package: "@scope/provider",
      symbol_key: "mangled:_Z6renderi",
      name: "render",
      signature: { kind: "FunctionDecl", type: "long (int)" },
      consumers: []
    },
    {
      provider_package: "@scope/provider",
      symbol_key: "mangled:_Z5paintv",
      name: "paint",
      signature: { kind: "FunctionDecl", type: "void ()" },
      consumers: []
    }
  ]);

  const result = compareClangConsumerApiSurfaces(previous, current);
  assert.equal(result.status, "failed");
  assert.equal(result.summary.signature_changed, 1);
  assert.equal(result.summary.removed, 1);
  assert.equal(result.summary.added, 1);
  assert.deepEqual(result.findings.map((item) => item.code), [
    "CLANG_REQUIRED_API_REMOVED",
    "CLANG_REQUIRED_API_ADDED",
    "CLANG_REQUIRED_API_SIGNATURE_CHANGED"
  ]);
});

test("rejects inventories that are not consumer-required API surfaces", () => {
  assert.throws(
    () => compareClangConsumerApiSurfaces({}, {}),
    /consumer_required_api/
  );
});

test("refuses comparisons across different consumer profiles", () => {
  const previous = surface([]);
  const current = surface([]);
  current.profile.consumers[0].version = "2.0.0";
  const result = compareClangConsumerApiSurfaces(previous, current);
  assert.equal(result.status, "incomparable");
});

test("marks comparisons inconclusive when references are unresolved or uncomparable", () => {
  const previous = surface([]);
  const current = surface([]);
  current.unresolved.push({ target_name: "external_symbol" });
  const result = compareClangConsumerApiSurfaces(previous, current);
  assert.equal(result.status, "inconclusive");
  assert.match(result.reason, /Unresolved or uncomparable/);
});

test("marks inconsistent signatures for one provider symbol as uncomparable", () => {
  const symbol = "mangled:_Z6renderi";
  const result = buildClangConsumerApiSurface({
    edges: [{
      consumer_package: "@scope/consumer",
      source: "src/first.cpp",
      line: 4,
      provider_package: "@scope/provider",
      target_name: "render",
      target_kind: "FunctionDecl",
      target_type: "int (int)",
      target_symbol_key: symbol,
      resolution: "translation_unit"
    }, {
      consumer_package: "@scope/consumer",
      source: "src/second.cpp",
      line: 7,
      provider_package: "@scope/provider",
      target_name: "render",
      target_kind: "FunctionDecl",
      target_type: "long (int)",
      target_symbol_key: symbol,
      resolution: "translation_unit"
    }]
  });

  assert.equal(result.entries.length, 1);
  assert.equal(result.summary.required_symbols, 1);
  assert.equal(result.summary.uncomparable_references, 1);
  assert.match(result.uncomparable[0].reason, /Conflicting signatures/);

  const baseline = surface(result.entries);
  const current = surface(result.entries);
  current.uncomparable = result.uncomparable;
  assert.equal(compareClangConsumerApiSurfaces(baseline, current).status, "inconclusive");
});

test("excludes references to declarations owned by the consumer package", () => {
  const result = buildClangConsumerApiSurface({
    edges: [{
      consumer_package: "@scope/consumer",
      source: "src/internal.cpp",
      line: 5,
      provider_package: "@scope/consumer",
      target_name: "internal_helper",
      target_kind: "FunctionDecl",
      target_type: "void ()",
      target_symbol_key: "mangled:_Z14internal_helperv",
      resolution: "translation_unit"
    }, {
      consumer_package: "@scope/consumer",
      source: "src/main.cpp",
      line: 8,
      provider_package: "@scope/provider",
      target_name: "external_api",
      target_kind: "FunctionDecl",
      target_type: "int ()",
      target_symbol_key: "mangled:_Z11external_apiv",
      resolution: "cross_translation_unit"
    }]
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].name, "external_api");
  assert.equal(result.unresolved.length, 0);
});


test("keeps omitted concept identities inconclusive through graph and API comparison", () => {
  const graph = buildClangReferenceGraph([{
    consumer_package: "@scope/consumer",
    source: "src/main.cpp",
    status: "extracted",
    declarations: [],
    references: [{
      kind: "ConceptSpecializationExpr",
      name: null,
      declaration_id: null,
      declaration_kind: null,
      declaration_type: "bool",
      target_symbol_key: null,
      target_package: null,
      file: "/consumer/src/main.cpp",
      line: 12,
      column: 8
    }]
  }]);

  assert.equal(graph.summary.unresolved_references, 1);
  assert.equal(graph.edges[0].resolution, "unresolved");

  const baseline = surface([]);
  const current = {
    ...surface([]),
    unresolved: buildClangConsumerApiSurface(graph).unresolved
  };
  const comparison = compareClangConsumerApiSurfaces(baseline, current);
  assert.equal(comparison.status, "inconclusive");
  assert.equal(comparison.summary.removed, 0);
});
