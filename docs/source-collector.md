# Source collection

## Purpose

The collector builds a dated inventory of the configured GeaStack package sources. It is intended to run once per week, but it can be run manually at any time. Collection and compatibility validation are separate: collecting a release does not mean that release has passed any compatibility check.

The collector currently records:

- GitHub repository default branch;
- all repository tags, including each tag's commit SHA;
- published GitHub release metadata associated with tags;
- all published npm versions, dist-tags, dependency ranges, publication timestamps, tarball URLs, and integrity hashes;
- the package manifest from the repository's current default branch.

For historical dependency metadata, the npm package manifests are used. The source manifest is explicitly labelled as a default-branch snapshot; it must not be mistaken for the manifest at every historical Git tag. Mapping each npm version to its exact source tag and historical source manifest is a later collector enhancement.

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
- A missing source `package.json` is recorded as `source_manifest_error`; it does not discard the other collected data.
- A network/API error aborts the run rather than silently producing a partial snapshot.
- Snapshot files are written through a temporary file and renamed into place to avoid leaving a half-written JSON file.
- Do not commit snapshots until their size, update policy, and intended publication policy have been reviewed.
