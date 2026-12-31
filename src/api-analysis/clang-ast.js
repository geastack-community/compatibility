import { isAbsolute, relative, resolve, sep } from "node:path";

const DECLARATION_KINDS = new Set([
  "FunctionDecl", "CXXMethodDecl", "CXXConstructorDecl", "CXXDestructorDecl",
  "CXXConversionDecl", "VarDecl", "FieldDecl", "ParmVarDecl", "RecordDecl",
  "CXXRecordDecl", "EnumDecl", "EnumConstantDecl", "TypedefDecl", "TypeAliasDecl",
  "NamespaceDecl", "ClassTemplateDecl", "ClassTemplateSpecializationDecl",
  "ClassTemplatePartialSpecializationDecl", "FunctionTemplateDecl",
  "VarTemplateDecl", "VarTemplateSpecializationDecl", "VarTemplatePartialSpecializationDecl",
  "TypeAliasTemplateDecl", "CXXDeductionGuideDecl", "ConceptDecl"
]);

function sourceLocation(node, fallback, cwd, context) {
  const loc = node.loc ?? node.range?.begin ?? null;
  if (!loc || typeof loc !== "object") {
    return { file: context.lastFile ?? fallback, line: null, column: null, offset: null };
  }
  // For macro locations, expansionLoc identifies the use site while
  // spellingLoc identifies the macro definition. Prefer the expansion site
  // for consumer/provider ownership and source coordinates.
  const candidates = [loc.expansionLoc, loc, loc.spellingLoc].filter(
    (candidate) => candidate && typeof candidate === "object"
  );
  const selected = candidates.find((candidate) =>
    typeof candidate.file === "string" || candidate.line != null ||
    candidate.col != null || candidate.offset != null
  ) ?? loc;
  if (typeof selected.file === "string") {
    context.lastFile = isAbsolute(selected.file)
      ? selected.file
      : resolve(cwd, selected.file);
  }
  return {
    file: context.lastFile ?? fallback,
    line: selected.line ?? null,
    column: selected.col ?? null,
    offset: selected.offset ?? null
  };
}

function ownerOf(file, packageRoots) {
  return packageRoots.find((item) => item.paths.some((root) => {
    const path = resolve(file);
    const value = relative(resolve(root), path);
    return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
  }))?.package ?? null;
}

/**
 * Extract a deterministic, intentionally conservative inventory from Clang's
 * -ast-dump=json output. This is a reference index, not an ABI/API verdict.
 */
export function extractClangAst(ast, { source, cwd = ".", consumerPackage, packageRoots = [] } = {}) {
  if (!ast || typeof ast !== "object" || typeof ast.kind !== "string") {
    throw new TypeError("Expected a Clang JSON AST root node");
  }
  if (typeof source !== "string" || typeof consumerPackage !== "string") {
    throw new TypeError("AST extraction requires source and consumerPackage");
  }

  const declarations = [];
  const references = [];
  const declarationById = new Map();
  const locationContext = { lastFile: source };

  function containsConceptReference(node, isRoot = true) {
    if (!node || typeof node !== "object") return false;
    // A nested specialization owns its own concept identity. Do not let a
    // reference belonging to that nested expression resolve its parent.
    if (!isRoot && node.kind === "ConceptSpecializationExpr") return false;
    if (node.kind === "ConceptReference") return true;
    return Object.values(node).some((value) =>
      Array.isArray(value)
        ? value.some((child) => containsConceptReference(child, false))
        : value && typeof value === "object" && containsConceptReference(value, false)
    );
  }

  function visit(node) {
    if (!node || typeof node !== "object") return;
    // Clang JSON AST omits repeated file names from source locations. Advance
    // the location context for every AST node, not only extracted declarations
    // and references, so intervening expression/statement locations are not
    // skipped when determining the file of a later node.
    const location = sourceLocation(node, source, cwd, locationContext);
    if (typeof node.kind === "string" && DECLARATION_KINDS.has(node.kind) &&
      typeof node.name === "string" && node.name.length > 0 && !node.isImplicit) {
      const record = {
        id: typeof node.id === "string" ? node.id : null,
        kind: node.kind,
        name: node.name,
        type: node.type?.qualType ?? null,
        mangled_name: node.mangledName ?? null,
        symbol_key: typeof node.mangledName === "string" ? `mangled:${node.mangledName}` : null,
        storage_class: node.storageClass ?? null,
        access: node.access ?? null,
        file: location.file,
        line: location.line,
        column: location.column,
        owner_package: ownerOf(location.file, packageRoots)
      };
      declarations.push(record);
      if (record.id) declarationById.set(record.id, record);
    }

    // UsingShadowDecl is Clang's semantic bridge for a name introduced by
    // a using-declaration. Its target is the canonical declaration being
    // exposed; treating it as a reference preserves provider attribution
    // without inventing a separate API symbol for the alias.
    // Clang's JSON AST traversal visits a ConceptSpecializationExpr's
    // implicit specialization declaration and template arguments, but does
    // not necessarily serialize the ConceptReference that identifies the
    // named concept. Preserve that missing semantic edge as unresolved rather
    // than silently treating the constraint as dependency-free.
    if (node.kind === "ConceptSpecializationExpr" && !containsConceptReference(node)) {
      references.push({
        kind: "ConceptSpecializationExpr",
        name: null,
        declaration_id: null,
        declaration_kind: null,
        declaration_type: node.type?.qualType ?? null,
        target_symbol_key: null,
        target_package: null,
        file: location.file,
        line: location.line,
        column: location.column
      });
    }

    const referenced = node.referencedDecl ?? node.decl ??
      (node.kind === "UsingShadowDecl" && node.target && typeof node.target === "object"
        ? node.target
        : null) ??
      (typeof node.referencedMemberDecl === "string"
        ? { id: node.referencedMemberDecl, kind: "MemberDecl", name: null }
        : null) ??
      // Clang's JSON dumper represents a concept use as a ConceptReference
      // node whose id is the referenced ConceptDecl's pointer identity.
      (node.kind === "ConceptReference" && typeof node.id === "string"
        ? { id: node.id, kind: "ConceptDecl", name: null }
        : null);
    if (referenced && typeof referenced === "object") {
      references.push({
        kind: node.kind ?? "UnknownReference",
        name: referenced.name ?? null,
        declaration_id: referenced.id ?? null,
        declaration_kind: referenced.kind ?? null,
        declaration_type: referenced.type?.qualType ??
          (typeof node.kind === "string" && node.kind.endsWith("Type")
            ? node.type?.qualType ?? null
            : null),
        target_symbol_key: typeof referenced.mangledName === "string"
          ? `mangled:${referenced.mangledName}`
          : null,
        target_package: null,
        file: location.file,
        line: location.line,
        column: location.column
      });
    }

    // Clang represents C++ base classes as CXXBaseSpecifier entries rather
    // than ordinary referencedDecl nodes. Preserve each inheritance edge,
    // but do not resolve it by a printed type name: aliases, namespaces and
    // template arguments can make that guess unsound.
    if (node.kind === "CXXRecordDecl" || node.kind === "ClassTemplateSpecializationDecl" ||
      node.kind === "ClassTemplatePartialSpecializationDecl") {
      for (const base of node.bases ?? []) {
        const baseType = base?.type?.qualType ?? base?.type?.desugaredQualType ?? null;
        if (!baseType) continue;
        references.push({
          kind: "CXXBaseSpecifier",
          name: baseType,
          declaration_id: base.typeAliasDeclId ?? null,
          declaration_kind: "CXXRecordDecl",
          declaration_type: baseType,
          target_symbol_key: null,
          target_package: null,
          target_name: baseType,
          target_type: baseType,
          file: location.file,
          line: location.line,
          column: location.column,
          access: base.access ?? base.writtenAccess ?? null,
          is_virtual: base.isVirtual === true
        });
      }
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) visit(child);
      } else if (value && typeof value === "object") {
        // Do not revisit reference metadata as if it were a declaration subtree.
        if (value === node.referencedDecl || value === node.decl ||
          (node.kind === "UsingShadowDecl" && value === node.target)) continue;
        visit(value);
      }
    }
  }

  visit(ast);
  for (const reference of references) {
    const target = reference.declaration_id
      ? declarationById.get(reference.declaration_id)
      : null;
    reference.target_package = target?.owner_package ?? null;
    reference.target_name = target?.name ?? reference.name;
    reference.target_type = target?.type ?? reference.declaration_type;
    reference.declaration_kind = target?.kind ?? reference.declaration_kind;
    reference.target_symbol_key ??= target?.symbol_key ?? null;
  }

  const declarationKey = (item) =>
    [item.file, item.line ?? 0, item.column ?? 0, item.kind, item.name, item.type ?? ""].join("\\0");
  const referenceKey = (item) =>
    [item.file, item.line ?? 0, item.column ?? 0, item.kind, item.target_name ?? ""].join("\\0");
  declarations.sort((a, b) => declarationKey(a) < declarationKey(b) ? -1 : declarationKey(a) > declarationKey(b) ? 1 : 0);
  references.sort((a, b) => referenceKey(a) < referenceKey(b) ? -1 : referenceKey(a) > referenceKey(b) ? 1 : 0);

  return {
    declarations,
    references,
    summary: {
      declarations: declarations.length,
      references: references.length,
      provider_declarations: declarations.filter((item) =>
        item.owner_package && item.owner_package !== consumerPackage
      ).length,
      provider_references: references.filter((item) =>
        item.target_package && item.target_package !== consumerPackage
      ).length,
      unresolved_reference_targets: references.filter((item) => !item.target_package).length
    }
  };
}
