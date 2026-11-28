# Source collection

## Purpose

The collector builds a dated inventory of the configured GeaStack package sources. It is intended to run once per week, but it can be run manually at any time. Collection and compatibility validation are separate: collecting a release does not mean that release has passed any compatibility check.

The collector currently records:

- GitHub repository default branch;
- all repository tags, including each tag's commit SHA;
- published GitHub release metadata associated with tags;
- all published npm versions, dist-tags, dependency ranges, publication timestamps, tarball URLs, and integrity hashes;
- the package manifest from the repository's current default branch;\n- the package manifest at every Git tag, when that tag contains the configured package directory;\n- a conservative npm-version-to-tag match based on exact equality between the npm version and the tagged package manifest version.

Each tag manifest is read from the configured package directory at that tag. npm versions are matched only when the package manifest version equals the published npm version exactly. A single matching tag is labelled `manifest_version_match`; multiple tags are `ambiguous`; no matching tag is `unmatched`. This is a provenance hint, not proof that the npm tarball was built from that commit. The tarball integrity remains the immutable identity of the published artifact. The default-branch manifest is stored separately.

## Requirements

- Node.js 20.19 or newer
- Network access to GitHub's public REST API, raw.githubusercontent.com, and registry.npmjs.org

No third-party npm dependencies are required. A GitHub token is optional for public repositories, but setting `GITHUB_TOKEN` is recommended to increase the available GitHub API rate limit.

## Run locally

From the repository root:

```sh
npm test
npm run collect
```

The collector reads [../config/sources.json](../config/sources.json) and writes:

- `data/snapshots/latest.json` — latest inventory;
- `data/snapshots/YYYY-MM-DD.json` — dated historical snapshot.

Override paths when needed:

```sh
npm run collect -- --config config/sources.json --output /tmp/geastack-sources.json
```

A dated archive is still written under `data/snapshots/` when a custom latest-output path is supplied.

## Weekly scheduling

The first implementation intentionally does not install or depend on a hosted workflow. Run `npm run collect` manually or schedule it with a local task scheduler. A hosted weekly workflow can be added later without changing the collector's input/output contract.

## Snapshot semantics

- A snapshot is a point-in-time observation, not a compatibility verdict.
- Tag lists and npm version lists are retained rather than truncated to only the latest release.
- A source match based on manifest version equality does not certify that a tarball was produced from the matching tag; release automation provenance or reproducible artifact comparison is needed for that.\n- A source match based on manifest version equality does not certify that a tarball was produced from the matching tag; release automation provenance or reproducible artifact comparison is needed for that.
- A missing source `package.json` is recorded as `source_manifest_error`; it does not discard the other collected data.
- A network/API error aborts the run rather than silently producing a partial snapshot.
- Snapshot files are written through a temporary file and renamed into place to avoid leaving a half-written JSON file.
- Do not commit snapshots until their size, update policy, and intended publication policy have been reviewed.
