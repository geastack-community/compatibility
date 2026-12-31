import test from "node:test";
import assert from "node:assert/strict";
import { extractClangAst } from "../src/api-analysis/clang-ast.js";

test("extracts declarations and resolves references to provider package ownership", () => {
  const ast = {
    kind: "TranslationUnitDecl",
    inner: [
      {
        id: "provider-type",
        kind: "TypedefDecl",
        name: "ProviderHandle",
        type: { qualType: "unsigned long" },
        loc: { file: "/workspace/provider/include/api.hpp", line: 2, col: 3 }
      },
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
          type: { qualType: "int" },
          loc: { file: "/workspace/consumer/src/main.cpp", line: 9, col: 10 },
          referencedDecl: {
            id: "provider-function",
            kind: "FunctionDecl",
            name: "provider_api",
            mangledName: "_Z12provider_apiv",
            type: { qualType: "int ()" }
          }
        }, {
          kind: "TypeRef",
          loc: { line: 10, col: 8 },
          decl: {
            id: "provider-type",
            kind: "TypedefDecl",
            name: "ProviderHandle",
            type: { qualType: "unsigned long" }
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

  assert.equal(result.summary.declarations, 3);
  assert.equal(result.summary.references, 2);
  assert.equal(result.summary.provider_declarations, 2);
  assert.equal(result.summary.provider_references, 2);
  assert.deepEqual(
    result.references.map((item) => item.target_name).sort(),
    ["ProviderHandle", "provider_api"]
  );
  assert.ok(result.references.every((item) => item.target_package === "@scope/provider"));
  assert.equal(result.references.find((item) => item.target_name === "provider_api").target_symbol_key,
    "mangled:_Z12provider_apiv");
  assert.equal(result.references.find((item) => item.target_name === "provider_api").target_type, "int ()");
  assert.ok(result.references.every((item) => item.file === "/workspace/consumer/src/main.cpp"));
});

test("resolves referencedMemberDecl IDs to method declarations", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-method",
      kind: "CXXMethodDecl",
      name: "render",
      mangledName: "_ZNK8Provider6renderEv",
      type: { qualType: "void () const" },
      loc: { file: "/provider/include/api.hpp", line: 6, col: 3 }
    }, {
      kind: "CXXMemberCallExpr",
      loc: { file: "/consumer/src/main.cpp", line: 12, col: 5 },
      referencedMemberDecl: "provider-method"
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].target_package, "@scope/provider");
  assert.equal(result.references[0].target_name, "render");
  assert.equal(result.references[0].declaration_kind, "CXXMethodDecl");
  assert.equal(result.references[0].target_type, "void () const");
  assert.equal(result.references[0].target_symbol_key, "mangled:_ZNK8Provider6renderEv");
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


test("enriches sparse reference metadata from its local declaration", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-api",
      kind: "FunctionDecl",
      name: "provider_api",
      mangledName: "_Z12provider_apiv",
      type: { qualType: "int ()" },
      loc: { file: "/provider/include/api.hpp", line: 4, col: 1 }
    }, {
      kind: "FunctionDecl",
      name: "consumer_call",
      type: { qualType: "int ()" },
      loc: { file: "/consumer/main.cpp", line: 8, col: 1 },
      inner: [{
        kind: "CallExpr",
        loc: { line: 9, col: 3 },
        referencedDecl: { id: "provider-api", kind: "FunctionDecl", name: "provider_api" }
      }]
    }]
  }, {
    source: "/consumer/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].target_package, "@scope/provider");
  assert.equal(result.references[0].target_symbol_key, "mangled:_Z12provider_apiv");
  assert.equal(result.references[0].declaration_kind, "FunctionDecl");
  assert.equal(result.references[0].target_type, "int ()");
});


test("tracks file changes on non-declaration AST nodes before later declarations", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      kind: "CompoundStmt",
      loc: { file: "/provider/include/api.hpp", line: 1, col: 1 },
      inner: [{
        kind: "CXXRecordDecl",
        name: "ProviderType",
        loc: { line: 4, col: 1 }
      }]
    }]
  }, {
    source: "/consumer/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.declarations.length, 1);
  assert.equal(result.declarations[0].file, "/provider/include/api.hpp");
  assert.equal(result.declarations[0].owner_package, "@scope/provider");
});


test("uses macro expansion coordinates and ownership rather than spelling location", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      kind: "FunctionDecl",
      name: "expanded_api",
      type: { qualType: "void ()" },
      loc: {
        spellingLoc: {
          file: "/provider/include/macros.hpp",
          line: 3,
          col: 8,
          offset: 42
        },
        expansionLoc: {
          file: "/consumer/src/main.cpp",
          line: 19,
          col: 2,
          offset: 301
        }
      }
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.declarations.length, 1);
  assert.equal(result.declarations[0].file, "/consumer/src/main.cpp");
  assert.equal(result.declarations[0].line, 19);
  assert.equal(result.declarations[0].column, 2);
  assert.equal(result.declarations[0].owner_package, "@scope/consumer");
});

test("extracts class and variable template specialization declarations", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      kind: "ClassTemplateSpecializationDecl",
      name: "Box",
      type: { qualType: "Box<int>" },
      loc: { file: "/provider/include/box.hpp", line: 8, col: 1 }
    }, {
      kind: "ClassTemplatePartialSpecializationDecl",
      name: "Box",
      type: { qualType: "Box<T *>" },
      loc: { line: 14, col: 1 }
    }, {
      kind: "VarTemplateSpecializationDecl",
      name: "default_value",
      type: { qualType: "const int" },
      loc: { line: 20, col: 1 }
    }, {
      kind: "VarTemplatePartialSpecializationDecl",
      name: "default_value",
      type: { qualType: "const T *" },
      loc: { line: 24, col: 1 }
    }]
  }, {
    source: "/consumer/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.declarations.length, 4);
  assert.deepEqual(
    result.declarations.map((item) => item.kind).sort(),
    [
      "ClassTemplatePartialSpecializationDecl",
      "ClassTemplateSpecializationDecl",
      "VarTemplatePartialSpecializationDecl",
      "VarTemplateSpecializationDecl"
    ]
  );
  assert.ok(result.declarations.every((item) => item.owner_package === "@scope/provider"));
  assert.deepEqual(
    result.declarations.map((item) => item.type).sort(),
    ["Box<T *>", "Box<int>", "const T *", "const int"]
  );
});


test("resolves UsingShadowDecl targets to the canonical provider declaration", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-method",
      kind: "CXXMethodDecl",
      name: "render",
      mangledName: "_ZN8Provider6renderEv",
      type: { qualType: "void ()" },
      loc: { file: "/provider/include/api.hpp", line: 7, col: 3 }
    }, {
      kind: "UsingDecl",
      name: "Provider::render",
      loc: { file: "/consumer/include/bridge.hpp", line: 2, col: 1 },
      inner: [{
        id: "using-shadow-render",
        kind: "UsingShadowDecl",
        name: "render",
        target: {
          id: "provider-method",
          kind: "CXXMethodDecl",
          name: "render"
        },
        loc: { line: 2, col: 18 }
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].kind, "UsingShadowDecl");
  assert.equal(result.references[0].target_package, "@scope/provider");
  assert.equal(result.references[0].target_name, "render");
  assert.equal(result.references[0].declaration_kind, "CXXMethodDecl");
  assert.equal(result.references[0].target_symbol_key, "mangled:_ZN8Provider6renderEv");
});


test("records C++ base-class dependencies without guessing provider ownership", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-base",
      kind: "CXXRecordDecl",
      name: "ProviderBase",
      loc: { file: "/provider/include/base.hpp", line: 3, col: 1 }
    }, {
      id: "consumer-derived",
      kind: "CXXRecordDecl",
      name: "ConsumerDerived",
      loc: { file: "/consumer/src/main.cpp", line: 8, col: 1 },
      bases: [{
        access: "public",
        isVirtual: false,
        type: { qualType: "ProviderBase" }
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].kind, "CXXBaseSpecifier");
  assert.equal(result.references[0].target_name, "ProviderBase");
  assert.equal(result.references[0].target_type, "ProviderBase");
  assert.equal(result.references[0].declaration_kind, "CXXRecordDecl");
  assert.equal(result.references[0].target_package, null);
  assert.equal(result.references[0].access, "public");
  assert.equal(result.references[0].is_virtual, false);
  assert.equal(result.summary.unresolved_reference_targets, 1);
});

test("extracts provider type dependencies nested in C++ template arguments", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-type",
      kind: "CXXRecordDecl",
      name: "ProviderType",
      loc: { file: "/provider/include/types.hpp", line: 3, col: 8 }
    }, {
      kind: "ClassTemplateSpecializationDecl",
      name: "Box",
      loc: { file: "/consumer/src/main.cpp", line: 12, col: 1 },
      inner: [{
        kind: "TemplateArgument",
        type: { qualType: "provider::ProviderType *" },
        inner: [{
          kind: "PointerType",
          type: { qualType: "provider::ProviderType *" },
          inner: [{
            kind: "RecordType",
            type: { qualType: "provider::ProviderType" },
            decl: {
              id: "provider-type",
              kind: "CXXRecordDecl",
              name: "ProviderType"
            }
          }]
        }]
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].kind, "RecordType");
  assert.equal(result.references[0].target_package, "@scope/provider");
  assert.equal(result.references[0].target_name, "ProviderType");
  assert.equal(result.references[0].target_type, "provider::ProviderType");
  assert.equal(result.references[0].declaration_kind, "CXXRecordDecl");
});

test("resolves calls to instantiated function-template declarations", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-function-instantiation",
      kind: "FunctionDecl",
      name: "convert",
      mangledName: "_Z7convertIiET_S0_",
      type: { qualType: "int (int)" },
      loc: { file: "/provider/include/convert.hpp", line: 6, col: 5 }
    }, {
      kind: "CallExpr",
      loc: { file: "/consumer/src/main.cpp", line: 14, col: 3 },
      inner: [{
        kind: "DeclRefExpr",
        referencedDecl: {
          id: "provider-function-instantiation",
          kind: "FunctionDecl",
          name: "convert",
          mangledName: "_Z7convertIiET_S0_",
          type: { qualType: "int (int)" }
        }
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].kind, "DeclRefExpr");
  assert.equal(result.references[0].target_package, "@scope/provider");
  assert.equal(result.references[0].target_name, "convert");
  assert.equal(result.references[0].declaration_kind, "FunctionDecl");
  assert.equal(result.references[0].target_type, "int (int)");
  assert.equal(result.references[0].target_symbol_key, "mangled:_Z7convertIiET_S0_");
});

test("resolves ConceptReference IDs to provider ConceptDecl declarations", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-concept",
      kind: "ConceptDecl",
      name: "Serializable",
      loc: { file: "/provider/include/concepts.hpp", line: 4, col: 1 }
    }, {
      id: "provider-concept-argument",
      kind: "CXXRecordDecl",
      name: "Payload",
      loc: { file: "/provider/include/payload.hpp", line: 2, col: 1 }
    }, {
      kind: "FunctionTemplateDecl",
      name: "encode",
      loc: { file: "/consumer/src/main.cpp", line: 10, col: 1 },
      inner: [{
        kind: "ConceptSpecializationExpr",
        type: { qualType: "bool" },
        inner: [{
          kind: "ConceptReference",
          id: "provider-concept",
          loc: { line: 10, col: 22 },
          range: {
            begin: { line: 10, col: 22 },
            end: { line: 10, col: 33 }
          },
          templateArgsAsWritten: [{
            kind: "TemplateArgument",
            type: { qualType: "provider::Payload" },
            inner: [{
              kind: "RecordType",
              type: { qualType: "provider::Payload" },
              decl: {
                id: "provider-concept-argument",
                kind: "CXXRecordDecl",
                name: "Payload"
              }
            }]
          }]
        }]
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 2);
  const conceptReference = result.references.find((item) => item.kind === "ConceptReference");
  const argumentReference = result.references.find((item) => item.kind === "RecordType");
  assert.equal(conceptReference.target_package, "@scope/provider");
  assert.equal(conceptReference.target_name, "Serializable");
  assert.equal(conceptReference.declaration_kind, "ConceptDecl");
  assert.equal(argumentReference.target_package, "@scope/provider");
  assert.equal(argumentReference.target_name, "Payload");
  assert.equal(argumentReference.declaration_kind, "CXXRecordDecl");
});

test("extracts provider dependencies from all C++20 requires-expression requirement forms", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-required-type",
      kind: "CXXRecordDecl",
      name: "RequiredType",
      loc: { file: "/provider/include/requirements.hpp", line: 3, col: 1 }
    }, {
      id: "provider-required-call",
      kind: "CXXMethodDecl",
      name: "inspect",
      mangledName: "_ZN8Provider7inspectEv",
      type: { qualType: "void ()" },
      loc: { file: "/provider/include/requirements.hpp", line: 5, col: 3 }
    }, {
      id: "provider-return-concept",
      kind: "ConceptDecl",
      name: "ValidResult",
      loc: { file: "/provider/include/requirements.hpp", line: 8, col: 1 }
    }, {
      id: "provider-nested-concept",
      kind: "ConceptDecl",
      name: "Enabled",
      loc: { file: "/provider/include/requirements.hpp", line: 10, col: 1 }
    }, {
      kind: "FunctionTemplateDecl",
      name: "consume",
      loc: { file: "/consumer/src/main.cpp", line: 14, col: 1 },
      inner: [{
        kind: "RequiresExpr",
        loc: { line: 14, col: 20 },
        inner: [
          {
            kind: "TypeRequirement",
            inner: [{
              kind: "RecordType",
              type: { qualType: "provider::RequiredType" },
              decl: { id: "provider-required-type", kind: "CXXRecordDecl", name: "RequiredType" }
            }]
          },
          {
            kind: "ExprRequirement",
            inner: [{
              kind: "CallExpr",
              referencedDecl: {
                id: "provider-required-call",
                kind: "CXXMethodDecl",
                name: "inspect"
              }
            }]
          },
          {
            kind: "CompoundRequirement",
            inner: [{
              kind: "CallExpr",
              referencedDecl: {
                id: "provider-required-call",
                kind: "CXXMethodDecl",
                name: "inspect"
              }
            }, {
              kind: "ConceptSpecializationExpr",
              inner: [{
                kind: "ConceptReference",
                id: "provider-return-concept",
                loc: { line: 16, col: 9 }
              }]
            }]
          },
          {
            kind: "NestedRequirement",
            inner: [{
              kind: "ConceptSpecializationExpr",
              inner: [{
                kind: "ConceptReference",
                id: "provider-nested-concept",
                loc: { line: 17, col: 9 }
              }]
            }]
          }
        ]
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 5);
  assert.deepEqual(
    result.references.map((item) => item.target_name).sort(),
    ["Enabled", "RequiredType", "ValidResult", "inspect", "inspect"]
  );
  assert.ok(result.references.every((item) => item.target_package === "@scope/provider"));
  assert.equal(result.references.filter((item) => item.kind === "ConceptReference").length, 2);
  assert.equal(result.references.find((item) => item.target_name === "RequiredType").kind, "RecordType");
  assert.ok(result.references.filter((item) => item.target_name === "inspect")
    .every((item) => item.target_symbol_key === "mangled:_ZN8Provider7inspectEv"));
});

test("keeps concept specializations unresolved when JSON AST omits ConceptReference identity", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-concept-identity",
      kind: "ConceptDecl",
      name: "Sortable",
      loc: { file: "/provider/include/sortable.hpp", line: 2, col: 1 }
    }, {
      kind: "FunctionTemplateDecl",
      name: "constrained",
      loc: { file: "/consumer/src/main.cpp", line: 4, col: 1 },
      inner: [{
        kind: "TemplateTypeParmDecl",
        inner: [{
          kind: "ConceptSpecializationExpr",
          type: { qualType: "bool" },
          inner: [{
            kind: "ImplicitConceptSpecializationDecl",
            inner: []
          }]
        }]
      }, {
        kind: "FunctionDecl",
        name: "constrained",
        type: { qualType: "void (T)" },
        inner: [{
          kind: "ConceptSpecializationExpr",
          type: { qualType: "bool" },
          inner: [{
            kind: "ImplicitConceptSpecializationDecl",
            inner: []
          }]
        }]
      }, {
        kind: "NonTypeTemplateParmDecl",
        inner: [{
          kind: "ConceptSpecializationExpr",
          type: { qualType: "bool" },
          inner: [{
            kind: "ImplicitConceptSpecializationDecl",
            inner: []
          }]
        }]
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  assert.equal(result.references.length, 3);
  assert.ok(result.references.every((item) =>
    item.kind === "ConceptSpecializationExpr" &&
    item.target_package === null &&
    item.declaration_id === null
  ));
});


test("does not let a nested concept reference resolve its parent specialization", () => {
  const result = extractClangAst({
    kind: "TranslationUnitDecl",
    inner: [{
      id: "provider-concept",
      kind: "ConceptDecl",
      name: "InnerConcept",
      loc: { file: "/provider/include/concepts.hpp", line: 2, col: 1 }
    }, {
      kind: "FunctionTemplateDecl",
      name: "constrained",
      loc: { file: "/consumer/src/main.cpp", line: 5, col: 1 },
      inner: [{
        kind: "ConceptSpecializationExpr",
        type: { qualType: "bool" },
        inner: [{
          kind: "ConceptSpecializationExpr",
          type: { qualType: "bool" },
          inner: [{
            kind: "ConceptReference",
            id: "provider-concept",
            loc: { line: 5, col: 18 }
          }]
        }]
      }]
    }]
  }, {
    source: "/consumer/src/main.cpp",
    cwd: "/consumer",
    consumerPackage: "@scope/consumer",
    packageRoots: [
      { package: "@scope/consumer", paths: ["/consumer"] },
      { package: "@scope/provider", paths: ["/provider"] }
    ]
  });

  const unresolved = result.references.filter((item) => item.kind === "ConceptSpecializationExpr");
  const resolved = result.references.filter((item) => item.kind === "ConceptReference");
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].target_package, null);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].target_package, "@scope/provider");
  assert.equal(resolved[0].target_name, "InnerConcept");
});
