const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = value.match(VERSION_RE);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build: match[5] ? match[5].split(".") : []
  };
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      if (a.length !== b.length) return a.length < b.length ? -1 : 1;
      return a < b ? -1 : 1;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

export function compareVersions(leftValue, rightValue) {
  const left = typeof leftValue === "string" ? parseVersion(leftValue) : leftValue;
  const right = typeof rightValue === "string" ? parseVersion(rightValue) : rightValue;
  if (!left || !right) return null;
  for (const field of ["major", "minor", "patch"]) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

function tuple(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease, build: [] };
}

function upperForPartial(parts) {
  const [major, minor, patch] = parts;
  if (major === null) return null;
  if (minor === null) return tuple(major + 1, 0, 0);
  if (patch === null) return tuple(major, minor + 1, 0);
  return null;
}

function parsePartial(value) {
  const normalized = value.replace(/^[v=]/, "");
  const match = normalized.match(/^(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  const raw = [match[1], match[2], match[3]];
  const parts = raw.map((part) => part === undefined || /^[xX*]$/.test(part) ? null : Number(part));
  const firstWildcard = parts.indexOf(null);
  if (firstWildcard >= 0 && parts.slice(firstWildcard).some((part) => part !== null)) return null;
  if (match[4] && parts.some((part) => part === null)) return null;
  const complete = parts.every((part) => part !== null);
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return {
    parts,
    complete,
    version: complete ? tuple(parts[0], parts[1], parts[2], prerelease) : null
  };
}

function comparator(operator, version) {
  return { operator, version };
}

function expandToken(token) {
  if (token === "*" || /^[xX]$/.test(token)) return [];
  const operatorMatch = token.match(/^(\^|~|>=|<=|>|<|=)?(.+)$/);
  if (!operatorMatch) return null;
  const operator = operatorMatch[1] ?? "";
  const partial = parsePartial(operatorMatch[2]);
  if (!partial) return null;
  const { parts, complete, version } = partial;
  const lower = tuple(parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0);

  if (operator === "^" || operator === "~") {
    if (parts[0] === null) return [];
    let upper;
    if (operator === "~") {
      upper = parts[1] === null
        ? tuple(parts[0] + 1, 0, 0)
        : tuple(parts[0], parts[1] + 1, 0);
    } else if (parts[0] > 0) {
      upper = tuple(parts[0] + 1, 0, 0);
    } else if (parts[1] === null) {
      upper = tuple(1, 0, 0);
    } else if (parts[1] > 0) {
      upper = tuple(0, parts[1] + 1, 0);
    } else if (parts[2] === null) {
      upper = tuple(0, 1, 0);
    } else {
      upper = tuple(0, 0, parts[2] + 1);
    }
    return [comparator(">=", version ?? lower), comparator("<", upper)];
  }

  if (operator === ">=") return [comparator(">=", version ?? lower)];
  if (operator === ">") return [comparator(complete ? ">" : ">=", complete ? version : upperForPartial(parts))];
  if (operator === "<") return [comparator("<", version ?? lower)];
  if (operator === "<=") {
    return [comparator(complete ? "<=" : "<", complete ? version : upperForPartial(parts))];
  }
  if (operator === "=") {
    return complete
      ? [comparator("=", version)]
      : [comparator(">=", lower), ...(upperForPartial(parts) ? [comparator("<", upperForPartial(parts))] : [])];
  }
  return complete
    ? [comparator("=", version)]
    : [comparator(">=", lower), ...(upperForPartial(parts) ? [comparator("<", upperForPartial(parts))] : [])];
}

function expandSet(expression) {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const hyphen = trimmed.match(/^([^\s]+)\s+-\s+([^\s]+)$/);
  if (hyphen) {
    const left = parsePartial(hyphen[1]);
    const right = parsePartial(hyphen[2]);
    if (!left || !right) return null;
    const leftVersion = left.version ?? tuple(...left.parts.map((part) => part ?? 0));
    const rightUpper = upperForPartial(right.parts);
    const rightVersion = right.version;
    return [
      comparator(">=", leftVersion),
      ...(rightUpper ? [comparator("<", rightUpper)] : [comparator("<=", rightVersion)])
    ];
  }
  const tokens = trimmed.split(/\s+/);
  const result = [];
  for (const token of tokens) {
    const expanded = expandToken(token);
    if (!expanded) return null;
    result.push(...expanded);
  }
  return result;
}

export function parseRange(range) {
  if (typeof range !== "string" || !range.trim()) return null;
  const alternatives = range.split("||");
  const sets = alternatives.map(expandSet);
  return sets.some((set) => set === null) ? null : sets;
}

function satisfiesComparator(version, item) {
  const comparison = compareVersions(version, item.version);
  if (comparison === null) return false;
  switch (item.operator) {
    case "=": return comparison === 0;
    case ">": return comparison > 0;
    case ">=": return comparison >= 0;
    case "<": return comparison < 0;
    case "<=": return comparison <= 0;
    default: return false;
  }
}

function prereleaseAllowed(version, comparators) {
  if (version.prerelease.length === 0) return true;
  return comparators.some((item) =>
    item.version.prerelease.length > 0 &&
    item.version.major === version.major &&
    item.version.minor === version.minor &&
    item.version.patch === version.patch
  );
}

export function satisfiesRange(versionValue, range) {
  const version = parseVersion(versionValue);
  const sets = parseRange(range);
  if (!version || !sets) return null;
  return sets.some((comparators) =>
    prereleaseAllowed(version, comparators) &&
    comparators.every((item) => satisfiesComparator(version, item))
  );
}

export function sortVersions(values) {
  return [...values].sort((left, right) => {
    const comparison = compareVersions(left, right);
    return comparison === null ? (left < right ? -1 : left > right ? 1 : 0) : comparison;
  });
}
