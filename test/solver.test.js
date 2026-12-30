import test from "node:test";
import assert from "node:assert/strict";
import { solveDependencyGraph } from "../src/solver.js";

function graphFixture({ coreVersions = ["0.1.66"], engineVersions = ["0.1.34"] } = {}) {
  const packages = [
    {
      name: "@geastack/core",
      versions: coreVersions.map((version) => ({
        version,
        source_match: { package_tag_match: { status: "matched", tag: `@geastack/core@${version}` } },
        source_tags: [{ name: `@geastack/core@${version}`, commit_sha: `core-${version}` }],
        dist: { integrity: `sha512-core-${version}` }
      }))
    },
    {
      name: "@geastack/engine",
      versions: engineVersions.map((version) => ({
        version,
        source_match: { package_tag_match: { status: "matched", tag: `@geastack/engine@${version}` } },
        source_tags: [{ name: `@geastack/engine@${version}`, commit_sha: `engine-${version}` }],
        dist: { integrity: `sha512-engine-${version}` }
      }))
    }
  ];

  const edges = [];
  for (const version of engineVersions) {
    const range = version === "0.1.34" ? "^0.1.67" : "^0.1.66";
    edges.push({
      from: { package: "@geastack/engine", version },
      dependency: { name: "@geastack/core", range, kind: "runtime" },
      resolution: {
        type: "internal",
        status: coreVersions.some((candidate) => candidate === "0.1.67" && range === "^0.1.67" ||
          candidate === "0.1.66" && range === "^0.1.66")
          ? "satisfied"
          : "no_matching_version",
        candidates: []
      }
    });
  }
  return { schema_version: 1, packages, edges };
}

test("reports the published engine 0.1.34 -> core ^0.1.67 constraint as unsatisfiable", () => {
  const result = solveDependencyGraph(graphFixture(), {
    roots: [{ package: "@geastack/engine", range: "0.1.34" }]
  });

  assert.equal(result.status, "unsatisfiable");
  assert.equal(result.diagnostics[0].code, "no_matching_version");
  assert.equal(result.diagnostics[0].package, "@geastack/core");
  assert.deepEqual(result.diagnostics[0].constraints, [{
    from: { package: "@geastack/engine", version: "0.1.34" },
    kind: "runtime",
    range: "^0.1.67"
  }]);
});

test("backtracks from an unavailable latest dependency set to an older valid engine version", () => {
  const result = solveDependencyGraph(graphFixture({
    coreVersions: ["0.1.66"],
    engineVersions: ["0.1.33", "0.1.34"]
  }), {
    roots: [{ package: "@geastack/engine", range: "*" }]
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.deepEqual(
    result.selected.map((item) => [item.package, item.version]),
    [
      ["@geastack/core", "0.1.66"],
      ["@geastack/engine", "0.1.33"]
    ]
  );
  assert.ok(result.search.backtracks >= 1);
});

test("selects the newer engine when core 0.1.67 becomes available", () => {
  const result = solveDependencyGraph(graphFixture({
    coreVersions: ["0.1.66", "0.1.67"]
  }), {
    roots: [{ package: "@geastack/engine", range: "0.1.34" }]
  });

  assert.equal(result.status, "constraints_satisfied");
  assert.equal(
    result.selected.find((item) => item.package === "@geastack/core").version,
    "0.1.67"
  );
  assert.equal(
    result.selected.find((item) => item.package === "@geastack/core").source_tags[0].commit_sha,
    "core-0.1.67"
  );
});

test("keeps optional and development dependencies out unless requested", () => {
  const graph = {
    packages: [
      { name: "app", versions: [{ version: "1.0.0" }] },
      { name: "optional-host", versions: [{ version: "2.0.0" }] },
      { name: "build-tool", versions: [{ version: "3.0.0" }] }
    ],
    edges: [
      {
        from: { package: "app", version: "1.0.0" },
        dependency: { name: "optional-host", range: "^2.0.0", kind: "optional" },
        resolution: { type: "internal", status: "satisfied", candidates: ["2.0.0"] }
      },
      {
        from: { package: "app", version: "1.0.0" },
        dependency: { name: "build-tool", range: "^3.0.0", kind: "development" },
        resolution: { type: "internal", status: "satisfied", candidates: ["3.0.0"] }
      }
    ]
  };

  const defaultResult = solveDependencyGraph(graph, {
    roots: [{ package: "app", range: "1.0.0" }]
  });
  assert.deepEqual(defaultResult.selected.map((item) => item.package), ["app"]);
  assert.equal(defaultResult.excluded_dependencies.length, 2);

  const expandedResult = solveDependencyGraph(graph, {
    roots: [{ package: "app", range: "1.0.0" }],
    includeOptional: true,
    includeDevelopment: true
  });
  assert.deepEqual(
    expandedResult.selected.map((item) => item.package),
    ["app", "build-tool", "optional-host"]
  );
});

test("includes configured peer dependencies as constraints by default", () => {
  const graph = {
    packages: [
      { name: "plugin", versions: [{ version: "1.0.0" }] },
      { name: "host", versions: [{ version: "2.0.0" }] }
    ],
    edges: [{
      from: { package: "plugin", version: "1.0.0" },
      dependency: { name: "host", range: "^2.0.0", kind: "peer" },
      resolution: { type: "internal", status: "satisfied", candidates: ["2.0.0"] }
    }]
  };
  const result = solveDependencyGraph(graph, {
    roots: [{ package: "plugin", range: "1.0.0" }]
  });
  assert.equal(result.status, "constraints_satisfied");
  assert.deepEqual(result.selected.map((item) => item.package), ["host", "plugin"]);
});

test("keeps only in-scope external dependencies in external_dependencies", () => {
  const graph = {
    packages: [{ name: "app", versions: [{ version: "1.0.0" }] }],
    edges: [
      {
        from: { package: "app", version: "1.0.0" },
        dependency: { name: "left-pad", range: "^1.0.0", kind: "runtime", optional: false },
        resolution: { type: "external", status: "not_analyzed" }
      },
      {
        from: { package: "app", version: "1.0.0" },
        dependency: { name: "chalk", range: "^5.0.0", kind: "optional", optional: true },
        resolution: { type: "external", status: "not_analyzed" }
      },
      {
        from: { package: "app", version: "1.0.0" },
        dependency: { name: "typescript", range: "^5.0.0", kind: "development", optional: false },
        resolution: { type: "external", status: "not_analyzed" }
      }
    ]
  };
  const result = solveDependencyGraph(graph, {
    roots: [{ package: "app", range: "1.0.0" }]
  });
  assert.equal(result.status, "constraints_satisfied");
  assert.deepEqual(
    result.external_dependencies.map((item) => item.dependency.name),
    ["left-pad"]
  );
  assert.deepEqual(
    result.external_dependencies.map((item) => [
      item.status,
      item.next_stage,
      item.analysis_scope
    ]),
    [["not_analyzed", "external_npm_resolution", "source_dependency_graph"]]
  );
  assert.deepEqual(
    result.excluded_dependencies.map((item) => [
      item.dependency.name,
      item.reason,
      item.resolution_type
    ]),
    [
      ["chalk", "dependency_kind_not_enabled", "external"],
      ["typescript", "dependency_kind_not_enabled", "external"]
    ]
  );
});


test("does not require an optional peer unless that peer is selected elsewhere", () => {
  const graph = {
    packages: [
      { name: "compiler", versions: [{ version: "1.0.0" }] },
      { name: "optional-host", versions: [{ version: "1.0.0" }] },
      { name: "app", versions: [{ version: "1.0.0" }] }
    ],
    edges: [
      {
        from: { package: "compiler", version: "1.0.0" },
        dependency: { name: "optional-host", range: "^1.0.0", kind: "peer", optional: true },
        resolution: { type: "internal", status: "satisfied", candidates: ["1.0.0"] }
      },
      {
        from: { package: "app", version: "1.0.0" },
        dependency: { name: "compiler", range: "^1.0.0", kind: "runtime", optional: false },
        resolution: { type: "internal", status: "satisfied", candidates: ["1.0.0"] }
      }
    ]
  };

  const withoutPeer = solveDependencyGraph(graph, {
    roots: [{ package: "compiler", range: "1.0.0" }]
  });
  assert.equal(withoutPeer.status, "constraints_satisfied");
  assert.deepEqual(withoutPeer.selected.map((item) => item.package), ["compiler"]);

  const peerDisabled = solveDependencyGraph(graph, {
    roots: [{ package: "compiler", range: "1.0.0" }],
    includePeer: false
  });
  assert.equal(peerDisabled.status, "constraints_satisfied");
  assert.deepEqual(peerDisabled.selected.map((item) => item.package), ["compiler"]);
  assert.equal(peerDisabled.excluded_dependencies.length, 1);
  assert.equal(peerDisabled.excluded_dependencies[0].dependency.name, "optional-host");

  const withPeer = solveDependencyGraph(graph, {
    roots: [
      { package: "compiler", range: "1.0.0" },
      { package: "optional-host", range: "1.0.0" }
    ]
  });
  assert.equal(withPeer.status, "constraints_satisfied");
  assert.deepEqual(withPeer.selected.map((item) => item.package), ["compiler", "optional-host"]);
});
