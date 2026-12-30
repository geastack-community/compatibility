# Source collection

## Purpose

The collector builds a dated inventory of configured GeaStack package sources. It is intended to run weekly, but can also be run manually. Collection and compatibility validation are separate: collecting a release does not mean that release has passed any compatibility check.

The collector records:

- GitHub repository default branch;
- all repository tags and their reported commit SHAs;
- GitHub release metadata associated with tags, plus releases whose tag names do not match a collected tag;
- all published npm versions, dist-tags, dependency ranges, publication timestamps, npm `gitHead` commit metadata when present, tarball URLs, and integrity hashes;
- the package manifest at every Git tag, when the configured package directory exists at that tag;
- the package manifest from the current default branch;
- a conservative npm-version-to-tag match based on exact equality between the npm version and the tagged package manifest version.

## Source matching semantics

All repository tags are retained, but a tag is considered a package tag only when its name identifies the configured package:

- A package-specific tag must use the exact `<package-name>@<version>` prefix, such as `@geastack/core@0.1.67`.
- Conventional `v<version>` and `<version>` tags are accepted directly when the repository has exactly one enabled package source.
- In a repository with multiple configured package sources, a conventional version tag is accepted only when the package manifest fetched from that tag has both the exact configured package name and the same version as the tag. This allows a root package in a monorepo (for example, `@geastack/cli`) to retain its generic tags without assigning them to sibling packages.
- A tag belonging to another package in the same monorepo remains in the inventory but has `package_tag_version: null` and is excluded from that package's npm matching.

For each published npm version, `source_match` reports three independent pieces of evidence:

- `package_tag_match`: whether the package's own tag name encodes the exact npm version;
- `manifest_version_match`: whether the manifest at one of that package's own tags declares the exact npm version;
- `git_head_match`: whether npm's `gitHead` commit SHA matches a package-specific tag whose manifest declares the exact npm version. The result also retains the raw normalized `git_head` SHA when npm provides one.

Each match item has `matched`, `ambiguous`, or `unmatched` status. If npm omits `gitHead`, the git-head match is `unavailable`. Multiple package tags with the same manifest version remain ambiguous for manifest matching, even if one tag name exactly encodes the npm version. The two results must not be collapsed into a single provenance claim.

A matching npm `gitHead` is stronger source-revision evidence than a version/tag-name match, but it is still registry-supplied metadata and does not prove that the npm tarball was built from that commit. The tarball integrity remains the immutable identity of the published artifact. Establishing exact artifact provenance requires trusted release-pipeline attestations or reproducible artifact comparison. A missing or unmatched `gitHead` must remain explicit; do not infer a commit from a version number alone.

A tag without a package manifest is retained with `package_manifest: null` and `package_manifest_error: "not_found"`. A missing default-branch manifest is handled similarly. Other HTTP errors abort collection instead of silently creating an incomplete snapshot.

GitHub Releases are associated with tags only when `release.tag_name` exactly equals the Git tag name. Each package snapshot also records `repository_release_count` and `unmatched_releases`, so a `release: null` value can be distinguished from a release whose tag name was not present in the repository tag inventory.

## Requirements

- Node.js 20.19 or newer
- Network access to GitHub's public REST API, raw.githubusercontent.com, and registry.npmjs.org

No third-party npm dependencies are required. A GitHub token is optional for public repositories, but setting `GITHUB_TOKEN` is recommended to increase the available GitHub API rate limit. The token is sent only to `api.github.com`; public tag and default-branch manifests are fetched anonymously from `raw.githubusercontent.com`. Library callers that intentionally need authenticated raw-manifest access may pass a separately scoped `rawManifestHeaders` object to `collectSources`.

Historical tag manifests are fetched with a concurrency limit to avoid launching an unbounded number of requests.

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
- A source match based on manifest version equality does not certify that a tarball was produced from the matching tag.
- Snapshot files are written through a temporary file and renamed into place to avoid leaving a half-written JSON file.
- Do not commit snapshots until their size, update policy, and intended publication policy have been reviewed.
