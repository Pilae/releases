// Tests of tools/check.mjs: every case under tools/fixtures/ must give its expected verdict.
//
// A case is a folder holding case.json and, optionally, releases.json (the index under test; absent: the file does
// not exist) and base.json (the index before the change; absent: there was none). case.json:
//   {"description": "...", "now": "<RFC 3339 instant>", "expect": null}                       the index passes
//   {"description": "...", "now": "...", "expect": {"check": "L3", "rule": "rollout-listed"}}   it fails that check
// A failing case must fail only the expected check, and at least once with the expected rule.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CHECK_CODES,
  MAX_INDEX_BYTES,
  checkIndex,
  compareVersions,
  duplicateKeys,
  formatFailure,
  isFileUnder,
  parseTimestamp,
  schemaValidator,
} from './check.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function readCase(name) {
  const dir = path.join(fixtures, name);
  const optional = (file) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file)) : null);
  const spec = JSON.parse(readFileSync(path.join(dir, 'case.json'), 'utf8'));
  return { ...spec, name, index: optional('releases.json'), base: optional('base.json') };
}

const cases = readdirSync(fixtures, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => readCase(entry.name))
  .sort((a, b) => a.name.localeCompare(b.name));

function run(c) {
  return checkIndex({ index: c.index, base: c.base, now: new Date(c.now) });
}

function summary(errors) {
  return errors.map((e) => `${e.check} ${e.rule} ${e.field}: ${e.message}`).join('\n');
}

describe('schema', () => {
  it('compiles as JSON Schema 2020-12 in strict mode', () => {
    assert.equal(typeof schemaValidator(), 'function');
  });
});

describe('fixtures', () => {
  it('cover a passing index and every check', () => {
    assert.ok(cases.some((c) => c.expect === null));
    for (const check of Object.keys(CHECK_CODES)) {
      assert.ok(
        cases.some((c) => c.expect?.check === check),
        `no failing fixture for ${check}`,
      );
    }
  });

  for (const c of cases) {
    it(`${c.name}: ${c.description}`, () => {
      const errors = run(c);
      if (c.expect === null) {
        assert.deepEqual(errors, [], summary(errors));
        return;
      }
      assert.ok(errors.length > 0, 'expected a failure, got none');
      assert.deepEqual([...new Set(errors.map((e) => e.check))], [c.expect.check], summary(errors));
      assert.ok(
        errors.some((e) => e.rule === c.expect.rule),
        `expected rule ${c.expect.rule}, got:\n${summary(errors)}`,
      );
      for (const e of errors) assert.equal(e.code, CHECK_CODES[e.check]);
    });
  }
});

describe('raw bytes', () => {
  const valid = readCase('pass-full');

  it('refuses an index above the size cap', () => {
    const padded = Buffer.concat([valid.index, Buffer.alloc(MAX_INDEX_BYTES, 0x20)]);
    const errors = checkIndex({ index: padded, now: new Date(valid.now) });
    assert.deepEqual(errors.map((e) => [e.check, e.rule]), [['L1', 'size']]);
  });

  it('accepts an index exactly at the size cap', () => {
    const padded = Buffer.concat([valid.index, Buffer.alloc(MAX_INDEX_BYTES - valid.index.length, 0x20)]);
    assert.deepEqual(checkIndex({ index: padded, now: new Date(valid.now) }), []);
  });

  it('refuses invalid UTF-8', () => {
    const broken = Buffer.from(valid.index);
    broken[broken.indexOf('Fixes')] = 0xff;
    const errors = checkIndex({ index: broken, now: new Date(valid.now) });
    assert.deepEqual(errors.map((e) => [e.check, e.rule]), [['L1', 'utf8']]);
  });

  it('refuses a byte order mark', () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid.index]);
    const errors = checkIndex({ index: withBom, now: new Date(valid.now) });
    assert.deepEqual(errors.map((e) => [e.check, e.rule]), [['L1', 'json']]);
  });

  it('refuses text that is not JSON', () => {
    const errors = checkIndex({ index: Buffer.from('{"schemaVersion": 1,}'), now: new Date(valid.now) });
    assert.deepEqual(errors.map((e) => [e.check, e.rule]), [['L1', 'json']]);
  });
});

describe('sizes', () => {
  const valid = readCase('pass-full');

  it('refuses a size that does not fit an unsigned 64-bit integer', () => {
    const index = JSON.parse(valid.index.toString('utf8'));
    index.releases[0].artifacts[0].binarySizeBytes = '18446744073709551616';
    const errors = checkIndex({ index: Buffer.from(JSON.stringify(index)), now: new Date(valid.now) });
    assert.deepEqual(errors.map((e) => [e.check, e.rule, e.field]), [['L1', 'schema', '/releases/0/artifacts/0/binarySizeBytes']]);
  });
});

describe('output', () => {
  it('keeps keys taken from the index on one line and out of workflow commands', () => {
    const errors = checkIndex({ index: Buffer.from('{"a": 1, "x\\n::warning::injected": 2, "x\\n::warning::injected": 3}') });
    const lines = errors.flatMap((e) => formatFailure(e, 'releases.json', true));
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(!line.includes('\n') && !line.includes('\r'), line);
      assert.ok(line.startsWith('L1 ') || line.startsWith('::error '), line);
    }
    assert.ok(lines.some((line) => line.startsWith('::error file=releases.json,title=L1 duplicate-key::')));
  });

  it('escapes the annotation data and properties', () => {
    const [log, annotation] = formatFailure(
      { check: 'L1', code: 'schema', rule: 'schema', field: '/a', message: '100% sure,\r\nnext: line' },
      'dir:releases,json',
      true,
    );
    assert.equal(log, 'L1 schema schema /a: 100% sure,\\r\\nnext: line');
    assert.equal(annotation, '::error file=dir%3Areleases%2Cjson,title=L1 schema::/a: 100%25 sure,%0D%0Anext: line');
  });
});

describe('retention at the cap', () => {
  const valid = readCase('pass-full');
  const index = JSON.parse(valid.index.toString('utf8'));
  const template = index.releases.at(-1);
  const releases = [];
  for (let patch = 0; patch < 65; patch += 1) {
    const version = `2.0.${patch}`;
    releases.push({ ...template, version, publishedAt: '2026-12-01T10:00:00Z' });
  }
  const environments = [{ name: 'staging', stable: '2.0.64', rollout: '', minVersion: '2.0.0' }];
  const componentSets = index.componentSets.filter((set) => set.id === template.componentSet);
  const make = (list) =>
    Buffer.from(JSON.stringify({ ...index, environments, releases: list, componentSets, withdrawn: [] }, null, 2));

  it('lets the oldest release go when the index is full', () => {
    const errors = checkIndex({ index: make(releases.slice(1)), base: make(releases.slice(0, 64)), now: new Date(valid.now) });
    assert.deepEqual(errors, [], summary(errors));
  });

  it('keeps it below the cap', () => {
    const errors = checkIndex({ index: make(releases.slice(2, 65)), base: make(releases.slice(1, 65)), now: new Date(valid.now) });
    assert.deepEqual(errors.map((e) => [e.check, e.rule]), [['L5', 'release-removed']]);
  });
});

describe('helpers', () => {
  it('orders versions by SemVer precedence', () => {
    assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
    assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
    assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
  });

  it('parses instants and refuses dates that do not exist', () => {
    assert.equal(parseTimestamp('2026-12-08T00:00:00Z'), Date.UTC(2026, 11, 8));
    assert.equal(parseTimestamp('2026-12-08T00:00:00.500000000Z'), Date.UTC(2026, 11, 8) + 500);
    assert.equal(parseTimestamp('2028-02-29T00:00:00Z'), Date.UTC(2028, 1, 29));
    assert.equal(parseTimestamp('2026-02-29T00:00:00Z'), null);
    assert.equal(parseTimestamp('2026-12-08T24:00:00Z'), null);
  });

  it('accepts only a file directly under a URL prefix', () => {
    const prefix = 'https://download.docker.com/linux/debian/dists/bookworm/pool/stable/amd64/';
    assert.equal(isFileUnder(`${prefix}docker-ce_5%3a29.1.3-1~debian.12~bookworm_amd64.deb`, prefix), true);
    assert.equal(isFileUnder(prefix, prefix), false);
    assert.equal(isFileUnder(`${prefix}../arm64/docker-ce.deb`, prefix), false);
    assert.equal(isFileUnder(`${prefix}%2e%2e/arm64/docker-ce.deb`, prefix), false);
    assert.equal(isFileUnder(`${prefix}sub/docker-ce.deb`, prefix), false);
    assert.equal(isFileUnder(`${prefix}docker-ce.deb?x=1`, prefix), false);
    assert.equal(isFileUnder(`${prefix}docker-ce.deb#x`, prefix), false);
    assert.equal(isFileUnder(`${prefix}a\\..\\..\\docker-ce.deb`, prefix), false);
    assert.equal(isFileUnder('not a url', prefix), false);
  });

  it('finds duplicate keys with their JSON Pointer', () => {
    assert.deepEqual(duplicateKeys('{"a": [{"b": 1, "c": "x,\\"b", "b": 2}], "d/e": {}, "d/e": 1}'), ['/a/0/b', '/d~1e']);
    assert.deepEqual(duplicateKeys('{"a": {"b": 1}, "c": {"b": 1}}'), []);
  });
});
