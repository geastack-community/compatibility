function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function declarationIdentity(item) {
  return item.symbol_key
    ? [item.symbol_key, "owner:" + (item.owner_package ?? "unknown"),
      item.kind, item.name, item.type ?? ""].join("|")
    : ["local", item.consumer_package, item.source, item.file, item.line ?? 0,
      item.column ?? 0, item.kind, item.name, item.type ?? ""].join("|");
}

/**
 * Merge per-translation-unit AST indexes into a conservative cross-TU graph.
 * Cross-TU linking is performed only with Clang mangled names; names/types
 * without a stable linker identity are deliberately left unresolved.
 */
export function buildClangReferenceGraph(astTranslationUnits = []) {
  if (!Array.isArray(astTranslationUnits)) {
    throw new TypeError("AST translation units must be an array");
  }

  const declarationsByIdentity = new Map();
  const declarationsBySymbol = new Map();
  const references = [];
  let skippedTranslationUnits = 0;

  for (const unit of astTranslationUnits) {
    if (!unit || unit.status !== "extracted") {
      skippedTranslationUnits += 1;
      continue;
    }
    if (!Array.isArray(unit.declarations) || !Array.isArray(unit.references)) {
      throw new TypeError("Extracted AST translation units require declarations and references");
    }

    for (const declaration of unit.declarations) {
      const location = {
        file: declaration.file,
        line: declaration.line ?? null,
        column: declaration.column ?? null,
        owner_package: declaration.owner_package ?? null,
        translation_unit: unit.source
      };
      const record = {
        ...declaration,
        consumer_package: unit.consumer_package,
        translation_unit: unit.source,
        locations: [location]
      };
      const identity = declarationIdentity(record);
      const existing = declarationsByIdentity.get(identity);
      if (existing) {
        existing.locations.push(location);
      } else {
        declarationsByIdentity.set(identity, record);
      }
      if (record.symbol_key) {
        const candidates = declarationsBySymbol.get(record.symbol_key) ?? [];
        candidates.push(record);
        declarationsBySymbol.set(record.symbol_key, candidates);
      }
    }

    for (const reference of unit.references) {
      references.push({
        ...reference,
        consumer_package: unit.consumer_package,
        translation_unit: unit.source
      });
    }
  }

  const nodes = [...declarationsByIdentity.values()].map((node) => ({
    ...node,
    locations: node.locations.sort((a, b) =>
      compareText(a.file ?? "", b.file ?? "") ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.column ?? 0) - (b.column ?? 0) ||
      compareText(a.translation_unit ?? "", b.translation_unit ?? "")
    )
  })).sort((a, b) =>
    compareText(declarationIdentity(a), declarationIdentity(b))
  );

  const edges = references.map((reference) => {
    let targetPackage = reference.target_package ?? null;
    let targetName = reference.target_name ?? reference.name ?? null;
    let targetType = reference.target_type ?? reference.declaration_type ?? null;
    let targetKind = reference.declaration_kind ?? null;
    let resolution = targetPackage ? "translation_unit" : "unresolved";
    let candidates = [];

    if (reference.target_symbol_key) {
      candidates = declarationsBySymbol.get(reference.target_symbol_key) ?? [];
      const owners = [...new Set(candidates.map((item) => item.owner_package).filter(Boolean))];
      const variants = new Set(candidates.map((item) =>
        JSON.stringify({ kind: item.kind, name: item.name, type: item.type ?? null })
      ));
      // A symbol candidate without package ownership prevents a unique
      // provider attribution: it may belong to an untracked package or SDK.
      // Check even locally resolved references: a conflicting declaration in
      // another translation unit must not be hidden by the local AST ID.
      if (candidates.length > 0 &&
        (owners.length > 1 || variants.size > 1 || candidates.some((item) => !item.owner_package))) {
        targetPackage = null;
        resolution = "ambiguous";
      } else if (!targetPackage && candidates.length > 0 &&
        candidates.every((item) => item.owner_package) &&
        owners.length === 1 && variants.size === 1) {
        targetPackage = owners[0];
        const target = candidates.find((item) => item.owner_package === targetPackage);
        targetName = target?.name ?? targetName;
        targetType = target?.type ?? targetType;
        targetKind = target?.kind ?? targetKind;
        resolution = "cross_translation_unit";
      }
    }

    return {
      consumer_package: reference.consumer_package,
      source: reference.file,
      translation_unit: reference.translation_unit,
      line: reference.line,
      column: reference.column,
      reference_kind: reference.kind,
      target_name: targetName,
      target_kind: targetKind,
      target_type: targetType,
      target_symbol_key: reference.target_symbol_key ?? null,
      provider_package: targetPackage,
      resolution
    };
  }).sort((a, b) =>
    compareText(a.consumer_package ?? "", b.consumer_package ?? "") ||
    compareText(a.translation_unit ?? "", b.translation_unit ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    (a.column ?? 0) - (b.column ?? 0) ||
    compareText(a.target_name ?? "", b.target_name ?? "")
  );

  return {
    schema_version: 1,
    nodes,
    edges,
    summary: {
      translation_units: astTranslationUnits.length,
      extracted_translation_units: astTranslationUnits.length - skippedTranslationUnits,
      skipped_translation_units: skippedTranslationUnits,
      declarations: nodes.length,
      references: edges.length,
      resolved_references: edges.filter((edge) =>
        edge.resolution === "translation_unit" || edge.resolution === "cross_translation_unit"
      ).length,
      cross_translation_unit_references: edges.filter((edge) =>
        edge.resolution === "cross_translation_unit"
      ).length,
      unresolved_references: edges.filter((edge) => edge.resolution === "unresolved").length,
      ambiguous_references: edges.filter((edge) => edge.resolution === "ambiguous").length
    }
  };
}
