# Pilae release index

Rules for anyone, person or automation, who changes this repository.

## What this repository holds

| Path | Content |
|---|---|
| `releases.json` | The release index of the `pilae` agent: per environment the `stable` and `rollout` channels, the floor (`minVersion`) and the rollout rings; the listed releases with the SHA-256 and size of each archive; the component sets those releases pin (Docker Engine, containerd, Docker Compose, Traefik, frpc, restic); the withdrawn versions |
| `schema/releases.schema.json` | The JSON Schema (draft 2020-12) of `releases.json` |
| `tools/check.mjs` | The checker: the schema plus the rules a schema cannot express |
| `tools/fixtures/` | Passing and failing example indexes; every failing one names the check and the rule it must break |
| `.github/workflows/check.yml` | The `check` job, run on every pull request and on every push to `main` |

The Pilae control plane imports `releases.json` from `main` and acts on it: a new `rollout` value starts a rollout, a
moved `stable` changes what new machines install and what machines fall back to, a withdrawal stops a version
everywhere. Machines never read this file; they receive what it says inside signed commands. The archives themselves
are published as releases of [Pilae/agent](https://github.com/Pilae/agent).

The repository starts without `releases.json`. The pull request of the first release creates it, with the `staging`
environment only; `production` joins with the first release built for it. `check` passes while the file does not
exist, and fails once the file has been on `main` and a change removes it.

## How the index changes

Every change is a pull request to `main`. Nobody pushes to `main` directly.

| Change | Opened by |
|---|---|
| A new release entry, with `rollout` set to its version in every listed environment | The release workflow of the agent, through its publishing app |
| A drill release entry (`drill` true), with `rollout` set to its version in `staging` only. A drill release fails on purpose so that automatic rollback can be tested on test machines; it is never `stable`. A founder merges it once the current `staging` rollout has completed | The release workflow of the agent, through its publishing app |
| `fastLane` and its reason | A founder |
| `stable` moves | A founder, once the control plane shows the rollout of that version completed in that environment. Before the control plane first imports the index, no rollout exists and a move needs none |
| `minVersion` moves | A founder |
| A withdrawal (after moving `stable` and `rollout` off the version) | A founder. A drill release is withdrawn, with no replacement, within 24 hours of the end of its test |

## Rules

- **Only the founders merge.** Automation and other contributors open pull requests; they never merge them. A pull
  request merges only with a green `check`.
- **Digests come from the release.** Every archive's `sha256` and `sizeBytes` must equal the line of that version's
  `SHA256SUMS` and its asset on the agent's release. Never type a digest by hand, never edit one after the release.
- **Withdrawn entries are kept forever.** A release published in the last 12 months at or above the lowest
  `minVersion` stays listed.
- **Final versions only:** `MAJOR.MINOR.PATCH`, no leading `v`, no pre-release part.
- **Never commit a secret**, not even in a test or an example. Credentials are referred to by name only.
- Strict JSON: UTF-8, no duplicate keys, 64-bit integers (`sizeBytes`, `binarySizeBytes`) as decimal strings,
  instants in RFC 3339 UTC (`2026-11-30T10:00:00Z`), durations in seconds (`"300s"`). Two-space indentation.

## What `check` verifies

| Check | What fails it |
|---|---|
| L1 | The file is not strict JSON, is larger than 1 MiB, or breaks the schema (fields, types, patterns, caps); a duplicate environment, release, component set, withdrawal, architecture, component, package or binary; releases not sorted ascending by version; a pre-release version; a release naming a component set the index does not hold, or a component set no release names; an archive above 64 MiB; health hints outside their bounds; waves not strictly ascending to 1; a Docker package URL outside its distribution's pool; a date that does not exist; a withdrawal removed; `releases.json` removed once it existed |
| L2 | An archive URL that is not a file of its own version's release (`https://github.com/Pilae/agent/releases/download/v<version>/`); a binary URL outside `https://github.com/fatedier/frp/releases/download/`, `https://github.com/restic/restic/releases/download/`, `https://github.com/Pilae/agent/releases/download/` and `https://download.docker.com/linux/`. For every listed release: no published release `v<version>` on Pilae/agent, no `SHA256SUMS` asset or a malformed one, an archive with no asset of that name, a `sizeBytes` other than the asset's size, an archive with no `SHA256SUMS` line or a `sha256` other than that line |
| L3 | Per environment: `stable` or `rollout` not listed, or withdrawn; `rollout` below `stable` (an empty `rollout` is allowed); `minVersion` above `stable` |
| L4 | A withdrawal's `replacement` (when not empty) not listed, withdrawn, or not above the withdrawn version |
| L5 | A release removed while it is at or above the lowest `minVersion` and was published in the last 12 months, unless the index already lists the maximum of 64 releases |
| L6 | For each release the change adds (every release when there is no previous index): no `state-formats.json` asset, one that does not match its `SHA256SUMS` line or is malformed, or a changed format (`format` 2 or later) whose `firstReadBy` is above the release's `minUpgradeFrom` (an empty `minUpgradeFrom` counts as the lowest `minVersion`): an older version could update to a release whose state it cannot read back. A new state file (`format` 1) sets no bound: older versions ignore it |
| L7 | A component set that does not pin `docker-compose` in 5.x at or above 5.3.0 |
| L8 | A component set whose `engineFloor` is above the `docker-engine` pin of its own set, or of the set of any listed release its release may update from (at or above its `minUpgradeFrom`; empty: the lowest `minVersion`) |
| L9 | A component set that does not pin `restic` at or above 0.20.0, or `frpc` at or above 0.72.0 and below 0.78.0 |
| L10 | A drill release (`drill` true) that is the `stable` of any environment, the `rollout` of an environment other than `staging`, or the `replacement` of a withdrawn version |

L2 and L6 read Pilae/agent through the GitHub REST API. While that repository is private, the `check` job reads it with
the repository secret `AGENT_RELEASES_READ_TOKEN` (a read-only token); once it is public the workflow's own token is
enough. `node tools/check.mjs --offline` runs every other check without the network.

The control plane repeats these checks when it imports a commit and refuses an index that fails them.

## Changing the schema or the checker

- A pull request that changes what `check` accepts adds or changes a fixture in `tools/fixtures/`: a folder with
  `case.json` (`description`, `now`, and `expect`: `null` or `{"check": "L3", "rule": "rollout-listed"}`), the
  `releases.json` under test, `base.json` when the case compares with a previous index, and `agent.json` when the
  case reads the agent's releases (L2's assets and L6; the format is described at the top of
  `tools/check.test.mjs`). Tests never reach the network.
- CI is the test bench: `check` runs the fixtures on every pull request.
- GitHub Actions are pinned to a full commit SHA, with the version in a trailing comment.

## Commits and pull requests

- Conventional Commits, one line (`feat: …`, `fix: …`, `chore: …`), squash-merged.
- The pull request body says what changes and which fixtures prove it.
- Everything in this repository is public: plain, professional English; no internal names, links or ticket numbers.
