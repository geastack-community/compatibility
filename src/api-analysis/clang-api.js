function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function signatureOf(item) {
  return {
    kind: item.target_kind ?? null,
    type: item.target_type ?? null
  };
}

function signatureKey(signature) {
  return JSON.stringify(signature);
}

/**
 * Build the API actually required by analyzed consumers.
 * This is not a declaration of the provider's complete public API.
 */
export function buildClangConsumerApiSurface(referenceGraph, { profile = null } = {}) {
  if (!referenceGraph || !Array.isArray(referenceGraph.edges)) {
    throw new TypeError("A Clang reference graph is required");
  }

  const requirements = new Map();
  const unresolved = [];
  const uncomparable = [];
  for (const edge of referenceGraph.edges) {
    // References owned by the consumer itself are not provider requirements.
    if (edge.provider_package && edge.provider_package === edge.consumer_package) continue;
    if (!edge.provider_package ||
      !["translation_unit", "cross_translation_unit"].includes(edge.resolution)) {
      unresolved.push({
        consumer_package: edge.consumer_package,
        source: edge.source,
        line: edge.line,
        target_name: edge.target_name,
        target_symbol_key: edge.target_symbol_key ?? null,
        resolution: edge.resolution
      });
      continue;
    }
    if (!edge.target_symbol_key) {
      uncomparable.push({
        consumer_package: edge.consumer_package,
        provider_package: edge.provider_package,
        source: edge.source,
        line: edge.line,
        target_name: edge.target_name,
        reason: "No stable Clang symbol identity is available"
      });
      continue;
    }

    const key = edge.provider_package + "|" + edge.target_symbol_key;
    const observedSignature = signatureOf(edge);
    const requirement = requirements.get(key) ?? {
      provider_package: edge.provider_package,
      symbol_key: edge.target_symbol_key,
      name: edge.target_name ?? null,
      signature: observedSignature,
      consumers: []
    };
    if (signatureKey(requirement.signature) !== signatureKey(observedSignature)) {
      uncomparable.push({
        consumer_package: edge.consumer_package,
        provider_package: edge.provider_package,
        source: edge.source,
        line: edge.line,
        target_name: edge.target_name,
        reason: "Conflicting signatures were observed for the same provider symbol"
      });
    }
    requirement.consumers.push({
      package: edge.consumer_package,
      source: edge.source,
      line: edge.line
    });
    requirements.set(key, requirement);
  }

  const entries = [...requirements.values()].map((item) => ({
    ...item,
    consumers: item.consumers.sort((a, b) =>
      compareText(a.package ?? "", b.package ?? "") ||
      compareText(a.source ?? "", b.source ?? "") ||
      (a.line ?? 0) - (b.line ?? 0)
    )
  })).sort((a, b) =>
    compareText(a.provider_package, b.provider_package) ||
    compareText(a.symbol_key, b.symbol_key)
  );

  return {
    schema_version: 1,
    kind: "consumer_required_api",
    profile,
    entries,
    unresolved,
    uncomparable,
    summary: {
      required_symbols: entries.length,
      provider_packages: new Set(entries.map((item) => item.provider_package)).size,
      consumers: new Set(entries.flatMap((item) => item.consumers.map((consumer) => consumer.package))).size,
      unresolved_references: unresolved.length,
      uncomparable_references: uncomparable.length
    }
  };
}

/**
 * Compare two consumer-required API inventories.
 * Inputs must represent equivalent consumer and target profiles.
 */
export function compareClangConsumerApiSurfaces(previous, current) {
  for (const value of [previous, current]) {
    if (!value || value.kind !== "consumer_required_api" || !Array.isArray(value.entries)) {
      throw new TypeError("Both inputs must be consumer_required_api surfaces");
    }
  }

  if (!previous.profile || !current.profile) throw new TypeError("Both API surfaces must include a comparison profile");
  if (JSON.stringify(previous.profile) !== JSON.stringify(current.profile)) return { schema_version: 1, status: "incomparable", reason: "Consumer and target profiles do not match", findings: [], summary: { removed: 0, signature_changed: 0, added: 0 } };
  const keyOf = (item) => item.provider_package + "|" + item.symbol_key;
  const before = new Map(previous.entries.map((item) => [keyOf(item), item]));
  const after = new Map(current.entries.map((item) => [keyOf(item), item]));
  const findings = [];

  for (const [key, oldEntry] of before) {
    const newEntry = after.get(key);
    if (!newEntry) {
      findings.push({
        code: "CLANG_REQUIRED_API_REMOVED",
        severity: "error",
        provider_package: oldEntry.provider_package,
        symbol_key: oldEntry.symbol_key,
        name: oldEntry.name,
        previous_signature: oldEntry.signature,
        current_signature: null
      });
      continue;
    }
    if (signatureKey(oldEntry.signature) !== signatureKey(newEntry.signature)) {
      findings.push({
        code: "CLANG_REQUIRED_API_SIGNATURE_CHANGED",
        severity: "error",
        provider_package: oldEntry.provider_package,
        symbol_key: oldEntry.symbol_key,
        name: newEntry.name ?? oldEntry.name,
        previous_signature: oldEntry.signature,
        current_signature: newEntry.signature
      });
    }
  }

  for (const [key, newEntry] of after) {
    if (!before.has(key)) {
      findings.push({
        code: "CLANG_REQUIRED_API_ADDED",
        severity: "info",
        provider_package: newEntry.provider_package,
        symbol_key: newEntry.symbol_key,
        name: newEntry.name,
        previous_signature: null,
        current_signature: newEntry.signature
      });
    }
  }

  findings.sort((a, b) =>
    compareText(a.provider_package, b.provider_package) ||
    compareText(a.symbol_key, b.symbol_key)
  );
  return {
    schema_version: 1,
    status: findings.some((item) => item.severity === "error") ? "failed" : [previous, current].every((surface) => Array.isArray(surface.unresolved) && surface.unresolved.length === 0 && Array.isArray(surface.uncomparable) && surface.uncomparable.length === 0) ? "compatible" : "inconclusive",
    reason: [previous, current].every((surface) => Array.isArray(surface.unresolved) && surface.unresolved.length === 0 && Array.isArray(surface.uncomparable) && surface.uncomparable.length === 0) ? null : "Unresolved or uncomparable references prevent a complete comparison",
    findings,
    summary: {
      removed: findings.filter((item) => item.code === "CLANG_REQUIRED_API_REMOVED").length,
      signature_changed: findings.filter((item) => item.code === "CLANG_REQUIRED_API_SIGNATURE_CHANGED").length,
      added: findings.filter((item) => item.code === "CLANG_REQUIRED_API_ADDED").length
    }
  };
}
