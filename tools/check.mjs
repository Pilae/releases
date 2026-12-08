#!/usr/bin/env node
// Checks the release index releases.json.
//
//   L1  schema, caps, order and uniqueness, component set references, no pre-release version,
//       the file and the withdrawn entries are never removed once on main
//   L3  channels of each environment
//   L4  replacements of withdrawn versions
//   L5  retention: a release at or above the floor published in the last 12 months stays listed
//
// Usage: node tools/check.mjs [--index releases.json] [--base <previous releases.json>] [--now <RFC 3339 instant>]
// Exit status: 0 when the index passes (or when there is no index and never was), 1 when a check fails, 2 on a usage error.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

export const MAX_INDEX_BYTES = 1_048_576;
export const MAX_ARCHIVE_BYTES = 67_108_864n;
export const MAX_RELEASES = 64;
export const HEALTH_HINT_BOUNDS = {
  connectTimeout: [60, 900],
  stableWindow: [60, 600],
};

// The value of `check` in an index refusal, per check.
export const CHECK_CODES = { L1: 'schema', L3: 'channels', L4: 'withdrawn', L5: 'retention' };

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

  add(check, rule, field, message) {
    this.errors.push({ check, code: CHECK_CODES[check], rule, field, message });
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

function checkRetention(index, base, now, report) {
  if (!base || index.releases.length >= MAX_RELEASES) return;
  const floor = index.environments.map((e) => e.minVersion).reduce((a, b) => (compareVersions(a, b) <= 0 ? a : b));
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

// ---------- Entry points ----------

// Checks an index. `index` and `base` are the bytes of releases.json and of its previous version, or null when the
// file does not exist. Returns the failures: {check, code, rule, field, message}.
export function checkIndex({ index, base = null, now = new Date() }) {
  const report = new Report();
  const previous = parseBase(base);
  if (index === null || index === undefined) {
    if (base) report.add('L1', 'file-removed', '', 'releases.json was removed; once on main the index is never deleted');
    return report.errors;
  }
  const value = parseIndex(index, report);
  if (value === undefined) return report.errors;
  if (isObject(value)) checkPreRelease(value, report);
  if (!checkSchema(value, report)) return report.errors;
  checkStructure(value, previous, report);
  checkChannels(value, report);
  checkWithdrawals(value, report);
  checkRetention(value, previous, now, report);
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

function parseArguments(argv) {
  const options = { index: 'releases.json', base: undefined, now: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const key = { '--index': 'index', '--base': 'base', '--now': 'now' }[flag];
    if (!key || i + 1 >= argv.length) throw new Error(`unknown or incomplete argument: ${flag}`);
    options[key] = argv[i + 1];
    i += 1;
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(error.message);
    console.error('usage: node tools/check.mjs [--index releases.json] [--base <file>] [--now <RFC 3339 instant>]');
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
  const errors = checkIndex({ index, base, now });
  const annotate = process.env.GITHUB_ACTIONS === 'true';
  for (const e of errors) {
    for (const line of formatFailure(e, options.index, annotate)) console.log(line);
  }
  if (errors.length) {
    console.log(`${options.index}: ${errors.length} failure(s)`);
    return 1;
  }
  console.log(`${options.index}: L1, L3, L4 and L5 pass`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
