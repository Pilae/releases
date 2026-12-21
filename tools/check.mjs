#!/usr/bin/env node
// Checks the release index releases.json.
//
//   L1  schema, caps, order and uniqueness, component set references, no pre-release version,
//       the file and the withdrawn entries are never removed once on main
//   L2  every archive is a file of its own release on Pilae/agent and equals that release's SHA256SUMS line and
//       asset size; every binary download URL is under an allowed download prefix
//   L3  channels of each environment
//   L4  replacements of withdrawn versions
//   L5  retention: a release at or above the floor published in the last 12 months stays listed
//   L6  each newly listed release's minUpgradeFrom is at or above the first reader of every changed state
//       format it writes: format 2 or later in the release's state-formats.json (a new file, at format 1, sets no bound)
//   L7  every component set pins Docker Compose 5.x, at or above 5.3.0
//   L8  engine skew: each component set's engineFloor is at or below the Docker Engine pin of its own set and of the
//       set of every release its release may update from
//   L9  every component set pins restic at or above 0.20.0 and frpc at or above 0.72.0 and below 0.78.0
//   L10 drill releases (drill = true): never an environment's stable, the rollout of staging only, never the
//       replacement of a withdrawn version
//
// L2's release assets and L6 read the releases of Pilae/agent through the GitHub REST API, with the token in
// AGENT_RELEASES_READ_TOKEN, else GITHUB_TOKEN, else none (enough once Pilae/agent is public). --offline skips them.
//
// Usage: node tools/check.mjs [--index releases.json] [--base <previous releases.json>] [--now <RFC 3339 instant>]
//                             [--offline]
// Exit status: 0 when the index passes (or when there is no index and never was), 1 when a check fails, 2 on a usage error.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

export const MAX_INDEX_BYTES = 1_048_576;
export const MAX_ARCHIVE_BYTES = 67_108_864n;
export const MAX_RELEASES = 64;
export const HEALTH_HINT_BOUNDS = {
  connectTimeout: [60, 900],
  stableWindow: [60, 600],
};

// The repository whose releases hold the archives, and the caps of the release files the checks read.
export const AGENT_REPOSITORY = 'Pilae/agent';
export const SHA256SUMS = 'SHA256SUMS';
export const STATE_FORMATS = 'state-formats.json';
export const MAX_SHA256SUMS_BYTES = 65_536;
export const MAX_STATE_FORMATS_BYTES = 65_536;
export const MAX_STATE_FORMATS = 256;

// The only locations a machine downloads from. The host, owner and repository compare case-insensitively.
export const DOWNLOAD_PREFIXES = [
  'https://github.com/Pilae/agent/releases/download/',
  'https://github.com/fatedier/frp/releases/download/',
  'https://github.com/restic/restic/releases/download/',
  'https://download.docker.com/linux/',
];

// Component bounds that do not depend on the fleet.
export const COMPOSE_MAJOR = 5n;
export const COMPOSE_FLOOR = '5.3.0';
export const RESTIC_FLOOR = '0.20.0';
export const FRPC_FLOOR = '0.72.0';
export const FRPC_CEILING = '0.78.0';
// The only environment that may roll a drill release out.
export const DRILL_ENVIRONMENT = 'staging';

// The values of `check` in an index refusal, per check; the first is the default. L9 reports `restic` or `frpc`.
export const CHECK_CODES = {
  L1: ['schema'],
  L2: ['sha256sums'],
  L3: ['channels'],
  L4: ['withdrawn'],
  L5: ['retention'],
  L6: ['state-formats'],
  L7: ['compose'],
  L8: ['engine-skew'],
  L9: ['restic', 'frpc'],
  L10: ['drill'],
};

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_PATH = path.join(here, '..', 'schema', 'releases.schema.json');

let validator;

export function schemaValidator() {
  if (!validator) {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    validator = ajv.compile(schema);
  }
  return validator;
}

class Report {
  constructor() {
    this.errors = [];
  }

  add(check, rule, field, message, code = CHECK_CODES[check][0]) {
    this.errors.push({ check, code, rule, field, message });
  }
}

// ---------- Versions and instants ----------

const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const PRE_RELEASE = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-[0-9A-Za-z.-]+(\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text) {
  const m = typeof text === 'string' ? VERSION.exec(text) : null;
  return m ? [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])] : null;
}

// SemVer precedence of two MAJOR.MINOR.PATCH versions: negative, zero or positive.
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`not a version: ${!x ? a : b}`);
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

const TIMESTAMP = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?Z$/;

// Milliseconds since the epoch of an RFC 3339 UTC instant, or null when the date or time does not exist.
export function parseTimestamp(text) {
  const m = typeof text === 'string' ? TIMESTAMP.exec(text) : null;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  const fraction = m[7] ? Number(`0${m[7]}`) * 1000 : 0;
  return Date.UTC(year, month - 1, day, hour, minute, second) + Math.floor(fraction);
}

function durationSeconds(text) {
  return Number(text.slice(0, -1));
}

// A component version: SemVer 2.0.0 MAJOR.MINOR.PATCH with an optional pre-release and build part.
const COMPONENT_VERSION =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseComponentVersion(text) {
  const m = typeof text === 'string' ? COMPONENT_VERSION.exec(text) : null;
  if (!m) return null;
  const pre = m[4] === undefined ? [] : m[4].split('.');
  if (pre.some((id) => /^0[0-9]+$/.test(id))) return null;
  return { core: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])], pre };
}

// SemVer precedence of two component versions (strings or parsed): negative, zero or positive.
export function compareComponentVersions(a, b) {
  const x = typeof a === 'string' ? parseComponentVersion(a) : a;
  const y = typeof b === 'string' ? parseComponentVersion(b) : b;
  if (!x || !y) throw new Error(`not a component version: ${!x ? a : b}`);
  for (let i = 0; i < 3; i += 1) {
    if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  }
  // A version without a pre-release part ranks above the same version with one.
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (i >= x.pre.length) return -1;
    if (i >= y.pre.length) return 1;
    const [p, q] = [x.pre[i], y.pre[i]];
    const [pNumeric, qNumeric] = [/^[0-9]+$/.test(p), /^[0-9]+$/.test(q)];
    if (pNumeric && qNumeric) {
      if (BigInt(p) !== BigInt(q)) return BigInt(p) < BigInt(q) ? -1 : 1;
    } else if (pNumeric !== qNumeric) {
      return pNumeric ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

// ---------- Strict JSON ----------

function pointerToken(token) {
  return String(token).replaceAll('~', '~0').replaceAll('/', '~1');
}

// JSON Pointers of the keys that appear twice in the same object. `text` must already parse as JSON.
export function duplicateKeys(text) {
  const found = [];
  const stack = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top && top.kind === 'object' && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1));
        if (top.keys.has(key)) {
          const parents = stack.slice(0, -1).map((frame) => (frame.kind === 'object' ? frame.key : frame.index));
          found.push(`/${[...parents, key].map(pointerToken).join('/')}`);
        }
        top.keys.add(key);
        top.key = key;
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === '{') stack.push({ kind: 'object', keys: new Set(), expectKey: true, key: null });
    else if (c === '[') stack.push({ kind: 'array', index: 0 });
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',') {
      const top = stack[stack.length - 1];
      if (top.kind === 'object') top.expectKey = true;
      else top.index += 1;
    }
    i += 1;
  }
  return found;
}

// Decodes and parses an index file as strict JSON, reporting under L1. Returns undefined on failure.
function parseIndex(bytes, report) {
  if (bytes.length > MAX_INDEX_BYTES) {
    report.add('L1', 'size', '', `the index is ${bytes.length} bytes, above the cap of ${MAX_INDEX_BYTES}`);
    return undefined;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    report.add('L1', 'utf8', '', 'the index is not valid UTF-8');
    return undefined;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    report.add('L1', 'json', '', `the index is not valid JSON: ${error.message}`);
    return undefined;
  }
  const duplicates = duplicateKeys(text);
  for (const field of duplicates) report.add('L1', 'duplicate-key', field, 'the key appears more than once in its object');
  return duplicates.length ? undefined : value;
}

// The previous index is only compared with; a base that does not parse is ignored.
function parseBase(bytes) {
  if (!bytes) return undefined;
  try {
    const value = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------- L1 ----------

// True when `url` names a file directly under `prefix`: already in normal form (no dot segments or backslashes a
// client would resolve elsewhere), with no query or fragment, and no further path segment.
export function isFileUnder(url, prefix) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.href !== url || parsed.search !== '' || parsed.hash !== '' || !url.startsWith(prefix)) return false;
  const name = url.slice(prefix.length);
  return name !== '' && !name.includes('/');
}

function checkPreRelease(index, report) {
  const fields = [];
  list(index.environments).forEach((env, i) => {
    if (!isObject(env)) return;
    for (const key of ['stable', 'rollout', 'minVersion']) fields.push([`/environments/${i}/${key}`, env[key]]);
  });
  list(index.releases).forEach((release, i) => {
    if (!isObject(release)) return;
    for (const key of ['version', 'minUpgradeFrom', 'minGateVersion']) fields.push([`/releases/${i}/${key}`, release[key]]);
  });
  list(index.withdrawn).forEach((entry, i) => {
    if (!isObject(entry)) return;
    for (const key of ['version', 'replacement']) fields.push([`/withdrawn/${i}/${key}`, entry[key]]);
  });
  for (const [field, value] of fields) {
    if (typeof value === 'string' && PRE_RELEASE.test(value)) {
      report.add('L1', 'pre-release', field, `${value} has a pre-release part; the index lists only final versions`);
    }
  }
}

function checkSchema(index, report) {
  const validate = schemaValidator();
  if (validate(index)) return true;
  for (const error of validate.errors) {
    const detail = error.keyword === 'additionalProperties' ? `: ${error.params.additionalProperty}` : '';
    report.add('L1', 'schema', error.instancePath, `${error.message}${detail}`);
  }
  return false;
}

function checkUnique(items, keyOf, field, what, report) {
  const seen = new Map();
  items.forEach((item, i) => {
    const key = keyOf(item);
    if (seen.has(key)) {
      report.add('L1', 'unique', `${field}/${i}`, `${what} ${key} appears more than once (first at ${field}/${seen.get(key)})`);
    } else {
      seen.set(key, i);
    }
  });
}

function checkStructure(index, base, report) {
  const { environments, releases, componentSets, withdrawn } = index;

  checkUnique(environments, (e) => e.name, '/environments', 'environment', report);
  checkUnique(releases, (r) => r.version, '/releases', 'version', report);
  checkUnique(componentSets, (s) => s.id, '/componentSets', 'component set', report);
  checkUnique(withdrawn, (w) => w.version, '/withdrawn', 'withdrawn version', report);

  for (let i = 1; i < releases.length; i += 1) {
    if (compareVersions(releases[i - 1].version, releases[i].version) > 0) {
      report.add(
        'L1',
        'sorted',
        `/releases/${i}`,
        `${releases[i].version} comes after ${releases[i - 1].version}; releases are sorted ascending by version`,
      );
    }
  }

  const setIds = new Set(componentSets.map((s) => s.id));
  const referenced = new Set();
  releases.forEach((release, i) => {
    const field = `/releases/${i}`;
    referenced.add(release.componentSet);
    if (!setIds.has(release.componentSet)) {
      report.add('L1', 'component-set-reference', `${field}/componentSet`, `component set ${release.componentSet} is not in componentSets`);
    }
    checkUnique(release.artifacts, (a) => a.arch, `${field}/artifacts`, 'architecture', report);
    release.artifacts.forEach((artifact, j) => {
      if (BigInt(artifact.sizeBytes) > MAX_ARCHIVE_BYTES) {
        report.add('L1', 'cap', `${field}/artifacts/${j}/sizeBytes`, `${artifact.sizeBytes} bytes is above the archive cap of ${MAX_ARCHIVE_BYTES}`);
      }
    });
    for (const [key, [low, high]] of Object.entries(HEALTH_HINT_BOUNDS)) {
      const value = release.healthHints?.[key];
      if (value === undefined) continue;
      const seconds = durationSeconds(value);
      if (seconds < low || seconds > high) {
        report.add('L1', 'cap', `${field}/healthHints/${key}`, `${value} is outside ${low}s to ${high}s`);
      }
    }
    if (parseTimestamp(release.publishedAt) === null) {
      report.add('L1', 'timestamp', `${field}/publishedAt`, `${release.publishedAt} is not an existing instant`);
    }
  });

  componentSets.forEach((set, i) => {
    const field = `/componentSets/${i}`;
    if (!referenced.has(set.id)) {
      report.add('L1', 'component-set-unreferenced', `${field}/id`, `no listed release references component set ${set.id}`);
    }
    checkUnique(set.components, (c) => c.name, `${field}/components`, 'component', report);
    checkUnique(
      set.packages,
      (p) => `${p.name} ${p.distro} ${p.codename} ${p.arch}`,
      `${field}/packages`,
      'package',
      report,
    );
    set.packages.forEach((pkg, j) => {
      const prefix = `https://download.docker.com/linux/${pkg.distro}/dists/${pkg.codename}/pool/stable/${pkg.arch}/`;
      if (!isFileUnder(pkg.url, prefix)) {
        report.add('L1', 'package-url', `${field}/packages/${j}/url`, `the URL is not a file under ${prefix}`);
      }
    });
    checkUnique(set.binaries, (b) => `${b.component} ${b.arch}`, `${field}/binaries`, 'binary', report);
    set.images.forEach((image, j) => {
      checkUnique(image.platformDigests, (d) => d.arch, `${field}/images/${j}/platformDigests`, 'architecture', report);
    });
  });

  environments.forEach((env, i) => {
    const waves = env.rings?.waves;
    if (!waves) return;
    const ascending = waves.every((w, j) => j === 0 || w > waves[j - 1]);
    if (!ascending || waves[waves.length - 1] !== 1) {
      report.add('L1', 'waves', `/environments/${i}/rings/waves`, 'waves must be strictly ascending fractions ending at 1');
    }
  });

  withdrawn.forEach((entry, i) => {
    if (parseTimestamp(entry.withdrawnAt) === null) {
      report.add('L1', 'timestamp', `/withdrawn/${i}/withdrawnAt`, `${entry.withdrawnAt} is not an existing instant`);
    }
  });

  if (base) {
    const kept = new Set(withdrawn.map((w) => w.version));
    for (const entry of list(base.withdrawn)) {
      if (isObject(entry) && typeof entry.version === 'string' && !kept.has(entry.version)) {
        report.add('L1', 'withdrawn-kept', '/withdrawn', `the withdrawal of ${entry.version} was removed; withdrawn entries are kept forever`);
      }
    }
  }
}

// ---------- L3 ----------

function checkChannels(index, report) {
  const listed = new Set(index.releases.map((r) => r.version));
  const withdrawn = new Set(index.withdrawn.map((w) => w.version));
  index.environments.forEach((env, i) => {
    const field = `/environments/${i}`;
    const name = env.name;
    if (!listed.has(env.stable)) {
      report.add('L3', 'stable-listed', `${field}/stable`, `${name}: stable ${env.stable} is not a listed release`);
    }
    if (withdrawn.has(env.stable)) {
      report.add('L3', 'stable-withdrawn', `${field}/stable`, `${name}: stable ${env.stable} is withdrawn`);
    }
    if (env.rollout !== '') {
      if (!listed.has(env.rollout)) {
        report.add('L3', 'rollout-listed', `${field}/rollout`, `${name}: rollout ${env.rollout} is not a listed release`);
      }
      if (withdrawn.has(env.rollout)) {
        report.add('L3', 'rollout-withdrawn', `${field}/rollout`, `${name}: rollout ${env.rollout} is withdrawn`);
      }
      if (compareVersions(env.rollout, env.stable) < 0) {
        report.add('L3', 'rollout-below-stable', `${field}/rollout`, `${name}: rollout ${env.rollout} is below stable ${env.stable}`);
      }
    }
    if (compareVersions(env.minVersion, env.stable) > 0) {
      report.add('L3', 'floor-above-stable', `${field}/minVersion`, `${name}: minVersion ${env.minVersion} is above stable ${env.stable}`);
    }
  });
}

// ---------- L4 ----------

function checkWithdrawals(index, report) {
  const listed = new Set(index.releases.map((r) => r.version));
  const withdrawn = new Set(index.withdrawn.map((w) => w.version));
  index.withdrawn.forEach((entry, i) => {
    const field = `/withdrawn/${i}/replacement`;
    const { version, replacement } = entry;
    if (replacement === '') return;
    if (!listed.has(replacement)) {
      report.add('L4', 'replacement-listed', field, `the replacement of ${version}, ${replacement}, is not a listed release`);
    }
    if (withdrawn.has(replacement)) {
      report.add('L4', 'replacement-withdrawn', field, `the replacement of ${version}, ${replacement}, is withdrawn`);
    }
    if (compareVersions(replacement, version) <= 0) {
      report.add('L4', 'replacement-not-above', field, `the replacement of ${version}, ${replacement}, is not above it`);
    }
  });
}

// ---------- L5 ----------

// The lowest minVersion of the environments: no machine of any environment runs below it.
function lowestMinVersion(index) {
  return index.environments.map((e) => e.minVersion).reduce((a, b) => (compareVersions(a, b) <= 0 ? a : b));
}

function checkRetention(index, base, now, report) {
  if (!base || index.releases.length >= MAX_RELEASES) return;
  const floor = lowestMinVersion(index);
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  const listed = new Set(index.releases.map((r) => r.version));
  for (const release of list(base.releases)) {
    if (!isObject(release) || !parseVersion(release.version) || listed.has(release.version)) continue;
    const publishedAt = parseTimestamp(release.publishedAt);
    if (publishedAt === null) continue;
    if (compareVersions(release.version, floor) >= 0 && publishedAt > cutoff.getTime()) {
      report.add(
        'L5',
        'release-removed',
        '/releases',
        `${release.version} was removed; a release at or above the lowest minVersion (${floor}) published in the last 12 months stays listed`,
      );
    }
  }
}

// ---------- L2: download URLs ----------

// The host and path of an https URL in normal form: no user, port, query or fragment, and a path a client would
// request as written (no dot segments, backslashes or characters it would re-encode). Null otherwise.
function normalUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  const authority = `https://${parsed.host}`;
  if (url.slice(0, authority.length).toLowerCase() !== authority) return null;
  const urlPath = url.slice(authority.length);
  return urlPath === parsed.pathname ? { host: parsed.host, path: urlPath } : null;
}

// On github.com the owner and the repository (the first two path segments) compare case-insensitively.
function foldPath(host, urlPath) {
  if (host !== 'github.com') return urlPath;
  const segments = urlPath.split('/');
  for (const i of [1, 2]) if (i < segments.length) segments[i] = segments[i].toLowerCase();
  return segments.join('/');
}

// The download prefix a URL is under, and the rest of its path, or null when it is under none.
export function downloadLocation(url) {
  const u = typeof url === 'string' ? normalUrl(url) : null;
  if (!u) return null;
  for (const prefix of DOWNLOAD_PREFIXES) {
    const p = new URL(prefix);
    if (u.host !== p.host || !foldPath(u.host, u.path).startsWith(foldPath(p.host, p.pathname))) continue;
    const rest = u.path.slice(p.pathname.length);
    return rest === '' || rest.endsWith('/') ? null : { prefix, rest };
  }
  return null;
}

// The asset name of an archive URL when it is a file of release v<version> of the agent repository, else null.
export function archiveAssetName(url, version) {
  const location = downloadLocation(url);
  if (!location || location.prefix !== DOWNLOAD_PREFIXES[0]) return null;
  const m = /^v([^/]+)\/([^/]+)$/.exec(location.rest);
  if (!m || m[1] !== version) return null;
  try {
    return decodeURIComponent(m[2]);
  } catch {
    return null;
  }
}

function checkDownloadUrls(index, report) {
  index.releases.forEach((release, i) => {
    release.artifacts.forEach((artifact, j) => {
      if (archiveAssetName(artifact.url, release.version) === null) {
        report.add(
          'L2',
          'artifact-url',
          `/releases/${i}/artifacts/${j}/url`,
          `the archive is not a file of release v${release.version} under ${DOWNLOAD_PREFIXES[0]}`,
        );
      }
    });
  });
  // Docker package URLs are held to their own pool under https://download.docker.com/linux/ by L1.
  index.componentSets.forEach((set, i) => {
    set.binaries.forEach((binary, j) => {
      if (downloadLocation(binary.url) === null) {
        report.add('L2', 'url-prefix', `/componentSets/${i}/binaries/${j}/url`, `the URL is not a file under ${DOWNLOAD_PREFIXES.join(', ')}`);
      }
    });
  });
}

// ---------- L7, L8, L9: component sets ----------

// The pinned version of a component in a set, or null after reporting why there is none.
function pinOf(set, setIndex, name, check, prefix, report, code) {
  const at = set.components.findIndex((c) => c.name === name);
  if (at < 0) {
    report.add(check, `${prefix}-pinned`, `/componentSets/${setIndex}/components`, `component set ${set.id} does not pin ${name}`, code);
    return null;
  }
  const field = `/componentSets/${setIndex}/components/${at}/version`;
  const text = set.components[at].version;
  const version = parseComponentVersion(text);
  if (!version) {
    report.add(check, `${prefix}-version`, field, `${name} ${text} in ${set.id} is not a MAJOR.MINOR.PATCH version`, code);
    return null;
  }
  return { version, text, field };
}

function checkCompose(index, report) {
  index.componentSets.forEach((set, i) => {
    const pin = pinOf(set, i, 'docker-compose', 'L7', 'compose', report);
    if (!pin) return;
    if (pin.version.core[0] !== COMPOSE_MAJOR) {
      report.add('L7', 'compose-major', pin.field, `${set.id} pins docker-compose ${pin.text}; the pin stays on Compose ${COMPOSE_MAJOR}.x`);
    } else if (compareComponentVersions(pin.version, COMPOSE_FLOOR) < 0) {
      report.add('L7', 'compose-floor', pin.field, `${set.id} pins docker-compose ${pin.text}, below ${COMPOSE_FLOOR}`);
    }
  });
}

function checkEngineSkew(index, report) {
  const sets = new Map(index.componentSets.map((set, i) => [set.id, { set, i }]));
  const floor = lowestMinVersion(index);
  const engineFloors = new Map();
  const enginePins = new Map();
  for (const { set, i } of sets.values()) {
    const field = `/componentSets/${i}/engineFloor`;
    const version = parseComponentVersion(set.engineFloor);
    if (version) engineFloors.set(set.id, version);
    else report.add('L8', 'engine-version', field, `engineFloor ${set.engineFloor} of ${set.id} is not a MAJOR.MINOR.PATCH version`);
  }
  const enginePin = (entry) => {
    if (!enginePins.has(entry.set.id)) enginePins.set(entry.set.id, pinOf(entry.set, entry.i, 'docker-engine', 'L8', 'engine', report));
    return enginePins.get(entry.set.id);
  };
  // Every set pins the engine, whether or not a release may update from it.
  for (const entry of sets.values()) enginePin(entry);
  const reported = new Set();
  for (const release of index.releases) {
    const own = sets.get(release.componentSet);
    const engineFloor = own && engineFloors.get(own.set.id);
    if (!engineFloor) continue;
    // A release always runs with its own set, and may update from every listed release at or above its
    // minUpgradeFrom (empty: the lowest floor), even when that range is empty (a release below the floor).
    const lowest = release.minUpgradeFrom || floor;
    for (const from of index.releases) {
      const inRange = compareVersions(from.version, lowest) >= 0 && compareVersions(from.version, release.version) <= 0;
      if (from !== release && !inRange) continue;
      const fromSet = sets.get(from.componentSet);
      const pin = fromSet && enginePin(fromSet);
      if (!pin || compareComponentVersions(engineFloor, pin.version) <= 0) continue;
      const key = `${own.set.id} ${fromSet.set.id}`;
      if (reported.has(key)) continue;
      reported.add(key);
      report.add(
        'L8',
        'engine-floor',
        `/componentSets/${own.i}/engineFloor`,
        `${release.version} (${own.set.id}) may update from ${from.version} (${fromSet.set.id}), but its engineFloor ` +
          `${own.set.engineFloor} is above that set's docker-engine pin ${pin.text}`,
      );
    }
  }
}

function checkResticAndFrpc(index, report) {
  index.componentSets.forEach((set, i) => {
    const restic = pinOf(set, i, 'restic', 'L9', 'restic', report, 'restic');
    if (restic && compareComponentVersions(restic.version, RESTIC_FLOOR) < 0) {
      report.add('L9', 'restic-floor', restic.field, `${set.id} pins restic ${restic.text}, below ${RESTIC_FLOOR}`, 'restic');
    }
    const frpc = pinOf(set, i, 'frpc', 'L9', 'frpc', report, 'frpc');
    if (frpc && (compareComponentVersions(frpc.version, FRPC_FLOOR) < 0 || compareComponentVersions(frpc.version, FRPC_CEILING) >= 0)) {
      report.add('L9', 'frpc-range', frpc.field, `${set.id} pins frpc ${frpc.text}, outside [${FRPC_FLOOR}, ${FRPC_CEILING})`, 'frpc');
    }
  });
}

// ---------- L10 ----------

// A drill release fails on purpose: it is rolled out in staging only, never becomes stable and never replaces a
// withdrawn version.
function checkDrills(index, report) {
  const drills = new Set(index.releases.filter((r) => r.drill === true).map((r) => r.version));
  if (drills.size === 0) return;
  index.environments.forEach((env, i) => {
    const field = `/environments/${i}`;
    const name = env.name;
    if (drills.has(env.stable)) {
      report.add('L10', 'stable-drill', `${field}/stable`, `${name}: stable ${env.stable} is a drill release`);
    }
    if (name !== DRILL_ENVIRONMENT && drills.has(env.rollout)) {
      report.add(
        'L10',
        'rollout-drill-outside-staging',
        `${field}/rollout`,
        `${name}: rollout ${env.rollout} is a drill release, which only ${DRILL_ENVIRONMENT} may roll out`,
      );
    }
  });
  index.withdrawn.forEach((entry, i) => {
    if (drills.has(entry.replacement)) {
      report.add(
        'L10',
        'replacement-drill',
        `/withdrawn/${i}/replacement`,
        `the replacement of ${entry.version}, ${entry.replacement}, is a drill release`,
      );
    }
  });
}

// ---------- Reading the agent's releases ----------

export class GitHubError extends Error {
  // `status`: the HTTP status, -1 for a network failure or a timeout, 0 for anything else.
  constructor(message, status = 0) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

async function discard(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The body is not needed.
  }
}

async function readCapped(response, cap) {
  const chunks = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > cap) throw new GitHubError(`the file is larger than ${cap} bytes`);
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

function describeStatus(response) {
  const limited = response.headers.get('x-ratelimit-remaining') === '0';
  return `HTTP ${response.status}${limited ? ' (API rate limit reached)' : ''}`;
}

// A reader of the agent repository's releases through the GitHub REST API: repository(), release(tag) and
// download(asset, cap). Redirects are followed by hand (https only, at most 5) so the token reaches only the API host.
export function githubClient({
  token = '',
  fetch: fetchImpl = globalThis.fetch,
  apiUrl = 'https://api.github.com',
  repository = AGENT_REPOSITORY,
  retryDelays = [1000, 4000],
  timeoutMs = 30_000,
} = {}) {
  const apiOrigin = new URL(apiUrl).origin;

  async function request(url, accept) {
    let current = url;
    for (let hop = 0; hop <= 5; hop += 1) {
      const target = new URL(current);
      if (target.protocol !== 'https:') throw new GitHubError(`refused a redirect to ${target.origin}`);
      const headers = { Accept: accept, 'User-Agent': 'pilae-releases-check', 'X-GitHub-Api-Version': '2022-11-28' };
      if (token && target.origin === apiOrigin) headers.Authorization = `Bearer ${token}`;
      let response;
      try {
        response = await fetchImpl(target.href, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        throw new GitHubError(`${target.origin}: ${error.message}`, -1);
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await discard(response);
      if (!location) throw new GitHubError(`HTTP ${response.status} without a location`, response.status);
      current = new URL(location, target).href;
    }
    throw new GitHubError('more than 5 redirects');
  }

  async function withRetries(attempt) {
    for (let n = 0; ; n += 1) {
      try {
        return await attempt();
      } catch (error) {
        const failure = error instanceof GitHubError ? error : new GitHubError(error.message);
        const transient = failure.status === -1 || failure.status === 429 || failure.status >= 500;
        if (!transient || n >= retryDelays.length) throw failure;
        await sleep(retryDelays[n]);
      }
    }
  }

  const getJson = (apiPath) =>
    withRetries(async () => {
      const response = await request(`${apiUrl}${apiPath}`, 'application/vnd.github+json');
      if (!response.ok) {
        await discard(response);
        throw new GitHubError(describeStatus(response), response.status);
      }
      return response.json();
    });

  return {
    repository: () => getJson(`/repos/${repository}`),
    release: (tag) => getJson(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`),
    download: (asset, cap) => {
      const assetsUrl = `${apiUrl}/repos/${repository}/releases/assets/`;
      if (typeof asset.url !== 'string' || !asset.url.startsWith(assetsUrl)) {
        return Promise.reject(new GitHubError(`the asset URL is not under ${assetsUrl}`));
      }
      return withRetries(async () => {
        const response = await request(asset.url, 'application/octet-stream');
        if (!response.ok) {
          await discard(response);
          throw new GitHubError(describeStatus(response), response.status);
        }
        return readCapped(response, cap);
      });
    },
  };
}

// The lines of a SHA256SUMS file: a map from file name to `sha256:<hex>`, and the reasons it is malformed.
export function parseSha256Sums(bytes) {
  const lines = new Map();
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { lines, errors: ['not valid UTF-8'] };
  }
  const rows = text.split('\n');
  if (rows.at(-1) === '') rows.pop();
  const errors = rows.length ? [] : ['no line'];
  rows.forEach((row, n) => {
    const m = /^([0-9a-f]{64}) [ *]([^\r\n]+)$/.exec(row);
    if (!m) errors.push(`line ${n + 1} is not "<64 lowercase hex>  <file name>"`);
    else if (lines.has(m[2])) errors.push(`line ${n + 1} names ${m[2]} a second time`);
    else lines.set(m[2], `sha256:${m[1]}`);
  });
  return { lines, errors };
}

// The SHA256SUMS lines of a release, or null after reporting why they cannot be used.
async function readSha256Sums(tag, assets, client, field, report) {
  const asset = assets.get(SHA256SUMS);
  if (!asset) {
    report.add('L2', 'sha256sums-missing', field, `release ${tag} has no ${SHA256SUMS} asset`);
    return null;
  }
  if (!(asset.size <= MAX_SHA256SUMS_BYTES)) {
    report.add('L2', 'sha256sums-form', field, `${SHA256SUMS} of ${tag} is ${asset.size} bytes, above the cap of ${MAX_SHA256SUMS_BYTES}`);
    return null;
  }
  let bytes;
  try {
    bytes = await client.download(asset, MAX_SHA256SUMS_BYTES);
  } catch (error) {
    report.add('L2', 'fetch', field, `cannot download ${SHA256SUMS} of ${tag}: ${error.message}`);
    return null;
  }
  const { lines, errors } = parseSha256Sums(bytes);
  for (const error of errors) report.add('L2', 'sha256sums-form', field, `${SHA256SUMS} of ${tag}: ${error}`);
  return errors.length ? null : lines;
}

function sameSize(assetSize, sizeBytes) {
  return Number.isSafeInteger(assetSize) && BigInt(assetSize) === BigInt(sizeBytes);
}

// L2 against the agent's releases. Returns, per version read, its assets by name and its SHA256SUMS lines (or null).
async function checkReleaseAssets(index, client, report) {
  const read = new Map();
  try {
    await client.repository();
  } catch (error) {
    report.add(
      'L2',
      'repository',
      '',
      `cannot read ${AGENT_REPOSITORY}: ${error.message}; while it is private, the check needs a token that can read it ` +
        '(AGENT_RELEASES_READ_TOKEN)',
    );
    return read;
  }
  for (const [i, release] of index.releases.entries()) {
    const field = `/releases/${i}/version`;
    const tag = `v${release.version}`;
    let data;
    try {
      data = await client.release(tag);
    } catch (error) {
      if (error.status === 404) report.add('L2', 'release-missing', field, `${AGENT_REPOSITORY} has no published release ${tag}`);
      else report.add('L2', 'fetch', field, `cannot read release ${tag}: ${error.message}`);
      continue;
    }
    const assets = new Map(list(data?.assets).filter((a) => isObject(a) && typeof a.name === 'string').map((a) => [a.name, a]));
    const sums = await readSha256Sums(tag, assets, client, field, report);
    release.artifacts.forEach((artifact, j) => {
      const name = archiveAssetName(artifact.url, release.version);
      if (name === null) return;
      const at = `/releases/${i}/artifacts/${j}`;
      const asset = assets.get(name);
      if (!asset) {
        report.add('L2', 'asset-missing', `${at}/url`, `release ${tag} has no asset ${name}`);
      } else if (!sameSize(asset.size, artifact.sizeBytes)) {
        report.add('L2', 'size', `${at}/sizeBytes`, `${artifact.sizeBytes} bytes, but the asset ${name} of ${tag} is ${asset.size} bytes`);
      }
      if (!sums) return;
      const digest = sums.get(name);
      if (!digest) {
        report.add('L2', 'sha256sums-line', `${at}/url`, `${SHA256SUMS} of ${tag} has no line for ${name}`);
      } else if (digest !== artifact.sha256) {
        report.add('L2', 'sha256', `${at}/sha256`, `${SHA256SUMS} of ${tag} gives ${digest} for ${name}`);
      }
    });
    read.set(release.version, { tag, assets, sums });
  }
  return read;
}

// ---------- L6 ----------

// The formats a state-formats.json lists, and the reasons it is malformed.
export function parseStateFormats(bytes, version) {
  const fail = (...errors) => ({ formats: [], errors });
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail('not valid UTF-8');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return fail(`not valid JSON: ${error.message}`);
  }
  const duplicates = duplicateKeys(text);
  if (duplicates.length) return fail(...duplicates.map((d) => `the key ${d} appears more than once in its object`));
  if (!isObject(value)) return fail('not a JSON object');
  const errors = [];
  const unknown = (object, known, at) => {
    for (const key of Object.keys(object)) if (!known.includes(key)) errors.push(`${at}unknown field ${key}`);
  };
  unknown(value, ['schemaVersion', 'version', 'formats'], '');
  if (value.schemaVersion !== 1) errors.push('schemaVersion is not 1');
  if (value.version !== version) errors.push(`version is ${JSON.stringify(value.version)}, not ${version}`);
  if (!Array.isArray(value.formats)) return fail(...errors, 'formats is not an array');
  if (value.formats.length > MAX_STATE_FORMATS) errors.push(`${value.formats.length} formats, above the cap of ${MAX_STATE_FORMATS}`);
  const files = new Set();
  value.formats.forEach((entry, n) => {
    const at = `formats[${n}]`;
    if (!isObject(entry)) {
      errors.push(`${at} is not an object`);
      return;
    }
    unknown(entry, ['file', 'format', 'firstReadBy'], `${at}: `);
    if (typeof entry.file !== 'string' || !entry.file.startsWith('/')) errors.push(`${at}.file is not an absolute path`);
    else if (files.has(entry.file)) errors.push(`${at}.file ${entry.file} appears more than once`);
    else files.add(entry.file);
    if (!Number.isSafeInteger(entry.format) || entry.format < 1) errors.push(`${at}.format is not an integer of at least 1`);
    if (!parseVersion(entry.firstReadBy)) errors.push(`${at}.firstReadBy is not a MAJOR.MINOR.PATCH version`);
    else if (parseVersion(version) && compareVersions(entry.firstReadBy, version) > 0) {
      errors.push(`${at}.firstReadBy ${entry.firstReadBy} is above the release itself`);
    }
  });
  return errors.length ? fail(...errors) : { formats: value.formats, errors };
}

async function checkStateFormats(index, previous, read, client, report) {
  const listedBefore = new Set(list(previous?.releases).filter(isObject).map((r) => r.version));
  const floor = lowestMinVersion(index);
  for (const [i, release] of index.releases.entries()) {
    const data = read.get(release.version);
    // A release listed before was checked when it was added; one that could not be read already fails L2.
    if (listedBefore.has(release.version) || !data) continue;
    const field = `/releases/${i}`;
    const asset = data.assets.get(STATE_FORMATS);
    if (!asset) {
      report.add('L6', 'state-formats-missing', `${field}/version`, `release ${data.tag} has no ${STATE_FORMATS} asset`);
      continue;
    }
    if (!(asset.size <= MAX_STATE_FORMATS_BYTES)) {
      report.add('L6', 'state-formats-form', `${field}/version`, `${STATE_FORMATS} of ${data.tag} is ${asset.size} bytes, above the cap of ${MAX_STATE_FORMATS_BYTES}`);
      continue;
    }
    let bytes;
    try {
      bytes = await client.download(asset, MAX_STATE_FORMATS_BYTES);
    } catch (error) {
      report.add('L6', 'fetch', `${field}/version`, `cannot download ${STATE_FORMATS} of ${data.tag}: ${error.message}`);
      continue;
    }
    if (data.sums) {
      const expected = data.sums.get(STATE_FORMATS);
      const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (!expected) report.add('L6', 'state-formats-digest', `${field}/version`, `${SHA256SUMS} of ${data.tag} has no line for ${STATE_FORMATS}`);
      else if (expected !== actual) report.add('L6', 'state-formats-digest', `${field}/version`, `${STATE_FORMATS} of ${data.tag} does not match its ${SHA256SUMS} line`);
    }
    const { formats, errors } = parseStateFormats(bytes, release.version);
    for (const error of errors) report.add('L6', 'state-formats-form', `${field}/version`, `${STATE_FORMATS} of ${data.tag}: ${error}`);
    // An empty minUpgradeFrom lets any version at or above the floor update: the lowest minVersion bounds it.
    const lowest = release.minUpgradeFrom || floor;
    for (const entry of formats) {
      // Format 1 is a file that did not exist before: an older version ignores it, so it bounds nothing.
      if (entry.format < 2 || compareVersions(lowest, entry.firstReadBy) >= 0) continue;
      const from = release.minUpgradeFrom ? `minUpgradeFrom ${lowest}` : `an empty minUpgradeFrom (the lowest minVersion is ${floor})`;
      report.add(
        'L6',
        'upgrade-path',
        `${field}/minUpgradeFrom`,
        `${release.version} writes format ${entry.format} of ${entry.file}, first read by ${entry.firstReadBy}, but ${from} ` +
          'lets an older version update to it',
      );
    }
  }
}

// ---------- Entry points ----------

// The offline checks. Returns the report, the parsed index when it passed the schema, and the parsed base.
function checkOffline({ index, base, now }) {
  const report = new Report();
  const previous = parseBase(base);
  if (index === null || index === undefined) {
    if (base) report.add('L1', 'file-removed', '', 'releases.json was removed; once on main the index is never deleted');
    return { report };
  }
  const value = parseIndex(index, report);
  if (value === undefined) return { report };
  if (isObject(value)) checkPreRelease(value, report);
  if (!checkSchema(value, report)) return { report };
  checkStructure(value, previous, report);
  checkDownloadUrls(value, report);
  checkChannels(value, report);
  checkWithdrawals(value, report);
  checkRetention(value, previous, now, report);
  checkCompose(value, report);
  checkEngineSkew(value, report);
  checkResticAndFrpc(value, report);
  checkDrills(value, report);
  return { report, value, previous };
}

// Checks an index without reading the agent's releases: L1, the download URLs of L2, L3, L4, L5, L7, L8, L9 and L10.
// `index` and `base` are the bytes of releases.json and of its previous version, or null when the file does not
// exist. Returns the failures: {check, code, rule, field, message}.
export function checkIndex({ index, base = null, now = new Date() }) {
  return checkOffline({ index, base, now }).report.errors;
}

// Checks an index with L1 to L10. `client` reads the agent's releases (githubClient(), or a stand-in with the same
// three methods); null skips L2's release assets and L6.
export async function checkIndexAndReleases({ index, base = null, now = new Date(), client = null }) {
  const { report, value, previous } = checkOffline({ index, base, now });
  if (client && value) {
    const read = await checkReleaseAssets(value, client, report);
    await checkStateFormats(value, previous, read, client, report);
  }
  return report.errors;
}

// Workflow command escaping: a failure names keys and values taken from the index, which must neither break a line
// nor start a command of their own.
function escapeData(text) {
  return String(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeProperty(text) {
  return escapeData(text).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

// The output lines of one failure: a log line, and an annotation when running in GitHub Actions.
export function formatFailure(e, file, annotate) {
  const where = e.field || '(file)';
  const text = `${where}: ${e.message}`;
  const lines = [`${e.check} ${e.code} ${e.rule} ${text.replaceAll('\r', '\\r').replaceAll('\n', '\\n')}`];
  if (annotate) {
    lines.push(`::error file=${escapeProperty(file)},title=${escapeProperty(`${e.check} ${e.rule}`)}::${escapeData(text)}`);
  }
  return lines;
}

function readOptional(file) {
  return file && existsSync(file) ? readFileSync(file) : null;
}

const USAGE = 'usage: node tools/check.mjs [--index releases.json] [--base <file>] [--now <RFC 3339 instant>] [--offline]';

function parseArguments(argv) {
  const options = { index: 'releases.json', base: undefined, now: undefined, offline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--offline') {
      options.offline = true;
      continue;
    }
    const key = { '--index': 'index', '--base': 'base', '--now': 'now' }[flag];
    if (!key || i + 1 >= argv.length) throw new Error(`unknown or incomplete argument: ${flag}`);
    options[key] = argv[i + 1];
    i += 1;
  }
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    return 2;
  }
  let now = new Date();
  if (options.now !== undefined) {
    const ms = parseTimestamp(options.now);
    if (ms === null) {
      console.error(`--now: not an RFC 3339 UTC instant: ${options.now}`);
      return 2;
    }
    now = new Date(ms);
  }
  const index = readOptional(options.index);
  const base = readOptional(options.base);
  if (index === null && base === null) {
    console.log(`${options.index} does not exist yet: nothing to check`);
    return 0;
  }
  const token = process.env.AGENT_RELEASES_READ_TOKEN || process.env.GITHUB_TOKEN || '';
  const client = options.offline ? null : githubClient({ token });
  const errors = await checkIndexAndReleases({ index, base, now, client });
  const annotate = process.env.GITHUB_ACTIONS === 'true';
  for (const e of errors) {
    for (const line of formatFailure(e, options.index, annotate)) console.log(line);
  }
  if (errors.length) {
    console.log(`${options.index}: ${errors.length} failure(s)`);
    return 1;
  }
  console.log(
    options.offline
      ? `${options.index}: L1, L3 to L5, L7 to L10 and the download URLs of L2 pass; release assets (L2) and L6 not read (--offline)`
      : `${options.index}: L1 to L10 pass`,
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
