# Pilae release index

`releases.json` lists the published versions of `pilae`, the Pilae agent, with the size and SHA-256 of each archive.

Use it to check a download, or to read which versions are offered or withdrawn. The archives themselves are in
[Pilae/agent](https://github.com/Pilae/agent), which also explains how to install `pilae`. Servers do not download this
file, so there is nothing to install from this repository. Pull requests are not accepted.

## Format

`releases.json` is one JSON object, described by [schema/releases.schema.json](schema/releases.schema.json) (JSON Schema
draft 2020-12):

| Field | Meaning |
|---|---|
| `schemaVersion` | Format version of the file, `1`. A reader that meets a higher version it does not know must refuse the file |
| `environments` | For each environment, the versions it offers. `production` is the one for customers' servers |
| `releases` | The published versions that are not withdrawn, oldest first. An environment's `minVersion` says which of them may be installed there |
| `componentSets` | The versions of Docker Engine, containerd, Docker Compose, Traefik, frpc and restic that releases use, with the address and digest of each download |
| `withdrawn` | The versions nobody may install. An entry is never removed |

### An environment

| Field | Meaning |
|---|---|
| `name` | The environment |
| `stable` | The version a new install gets by default |
| `rollout` | The version being offered to connected servers, or an empty string |
| `minVersion` | The lowest version that may be installed |

### A release

This is one entry of `releases`, with one of its two archives and shortened digests:

```json
{
  "version": "0.6.1",
  "publishedAt": "2026-12-29T09:54:10Z",
  "artifacts": [
    {
      "arch": "amd64",
      "url": "https://github.com/Pilae/agent/releases/download/v0.6.1/pilae_0.6.1_linux_amd64.tar.gz",
      "sha256": "sha256:1831b7a3…",
      "sizeBytes": "19453330",
      "binarySha256": "sha256:9f6e0932…",
      "binarySizeBytes": "49651872"
    }
  ],
  "componentSet": "cs-2026-12-28",
  "minUpgradeFrom": "",
  "notesUrl": "https://github.com/Pilae/agent/releases/tag/v0.6.1"
}
```

| Field | Meaning |
|---|---|
| `sha256`, `sizeBytes` | Digest and size of the archive |
| `binarySha256`, `binarySizeBytes` | Digest and size of the `pilae` program inside the archive |
| `componentSet` | The `id` of the entry of `componentSets` this version uses |
| `minUpgradeFrom` | The lowest version that can update to this one directly. Empty: any version from `minVersion` up |
| `notesUrl` | The release notes |

Sizes are strings of digits, digests start with `sha256:`, times are in UTC, and versions have no leading `v`. The
schema describes the remaining and optional fields.

### A withdrawn version

| Field | Meaning |
|---|---|
| `version`, `withdrawnAt` | The version, and when it was withdrawn |
| `reason` | Why, in one sentence |
| `replacement` | The version to use instead, or an empty string |

## Check a download

You need `curl`, `jq` and `sha256sum`. In the directory that holds the archive, set `FILE` to its name:

```sh
FILE=pilae_0.6.1_linux_amd64.tar.gz
curl -fsSLO https://raw.githubusercontent.com/Pilae/releases/main/releases.json
jq -r --arg f "$FILE" '.releases[].artifacts[] | select(.url | endswith("/" + $f))
  | "\(.sha256 | ltrimstr("sha256:"))  \($f)"' releases.json | sha256sum --check -
```

The expected output is the file name followed by `OK`. If it is `FAILED`, do not install the archive, and write to
[security@pilae.com](mailto:security@pilae.com). If `sha256sum` finds no checksum line, the index does not list
that file.

To see whether a version was withdrawn, list the withdrawn ones. No output means there are none:

```sh
jq -r '.withdrawn[] | "\(.version)  \(.reason)"' releases.json
```

The index is a second place to compare with the `SHA256SUMS` of the release. Both are published on GitHub under
Pilae's account: a match shows that the archive is the one published there. The index is not signed.

## Validate the index

The checker tests `releases.json` against the schema and against the files published in Pilae/agent. It needs the
Node.js version of [.node-version](.node-version) or later:

```sh
git clone https://github.com/Pilae/releases.git && cd releases
npm ci --ignore-scripts
npm run check
```

A valid index ends with `releases.json: L1 to L10 pass`. The checker reads the releases through the GitHub API; if
GitHub limits your requests, set `GITHUB_TOKEN` to a token of your own.

## Security

Report vulnerabilities privately to [security@pilae.com](mailto:security@pilae.com), never in a public issue. See the
[security policy](https://github.com/Pilae/agent/blob/main/SECURITY.md).

## Help

[Contact Pilae](https://pilae.com/contact), or write to [support@pilae.com](mailto:support@pilae.com).

## Licence

Copyright Pilae SA, all rights reserved: see [LICENSE](LICENSE). The archives that the index lists have their own
[licence](https://github.com/Pilae/agent/blob/main/LICENSE).
