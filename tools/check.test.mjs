// Tests of tools/check.mjs: every case under tools/fixtures/ must give its expected verdict.
//
// A case is a folder holding case.json and, optionally, releases.json (the index under test; absent: the file does
// not exist), base.json (the index before the change; absent: there was none) and agent.json (the releases of the
// agent repository the checks read; absent: L2's release assets and L6 are not read). case.json:
//   {"description": "...", "now": "<RFC 3339 instant>", "expect": null}                       the index passes
//   {"description": "...", "now": "...", "expect": {"check": "L3", "rule": "rollout-listed"}}   it fails that check
// A failing case must fail only the expected check, and at least once with the expected rule.
//
// agent.json stands in for the GitHub API: {"releases": {"<tag>": {"<asset name>": <file>, ...}}, "unreadable": true?}.
// A file is {"size": n} (an asset that is listed, never downloaded), {"lines": ["...", ...]} (text, each line ending
// with a newline) or {"json": value} (JSON.stringify(value) and a newline). A tag that is absent has no release;
// "unreadable" makes the repository itself unreadable.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CHECK_CODES,
  GitHubError,
  MAX_INDEX_BYTES,
  archiveAssetName,
  checkIndex,
  checkIndexAndReleases,
  compareComponentVersions,
  compareVersions,
  downloadLocation,
  duplicateKeys,
  formatFailure,
  githubClient,
  isFileUnder,
  parseComponentVersion,
  parseSha256Sums,
  parseStateFormats,
  parseTimestamp,
  schemaValidator,
} from './check.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function readCase(name) {
  const dir = path.join(fixtures, name);
  const optional = (file) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file)) : null);
  const spec = JSON.parse(readFileSync(path.join(dir, 'case.json'), 'utf8'));
  const agent = optional('agent.json');
  return {
    ...spec,
    name,
    index: optional('releases.json'),
    base: optional('base.json'),
    agent: agent === null ? null : JSON.parse(agent.toString('utf8')),
  };
}

function fileBytes(file) {
  if (file.lines !== undefined) return Buffer.from(file.lines.map((line) => `${line}\n`).join(''));
  if (file.json !== undefined) return Buffer.from(`${JSON.stringify(file.json)}\n`);
  return null;
}

// A stand-in for githubClient() that serves an agent.json.
function mockClient(agent) {
  const files = (tag) => (Object.hasOwn(agent.releases ?? {}, tag) ? agent.releases[tag] : undefined);
  return {
    async repository() {
      if (agent.unreadable) throw new GitHubError('HTTP 404', 404);
      return {};
    },
    async release(tag) {
      const release = files(tag);
      if (!release) throw new GitHubError('HTTP 404', 404);
      const assets = Object.entries(release).map(([name, file], id) => ({
        id,
        name,
        size: file.size ?? fileBytes(file).length,
        url: `https://api.github.com/repos/Pilae/agent/releases/assets/${id}`,
        tag,
      }));
      return { tag_name: tag, assets };
    },
    async download(asset, cap) {
      const bytes = fileBytes(files(asset.tag)[asset.name]);
      if (bytes === null) throw new Error(`the fixture holds no content for ${asset.name}`);
      if (bytes.length > cap) throw new GitHubError(`the file is larger than ${cap} bytes`);
      return bytes;
    },
  };
}

const cases = readdirSync(fixtures, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => readCase(entry.name))
  .sort((a, b) => a.name.localeCompare(b.name));

function run(c) {
  return checkIndexAndReleases({
    index: c.index,
    base: c.base,
    now: new Date(c.now),
    client: c.agent ? mockClient(c.agent) : null,
  });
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
  it('cover a passing index, one read with the agent releases, and every check', () => {
    assert.ok(cases.some((c) => c.expect === null));
    assert.ok(cases.some((c) => c.expect === null && c.agent && c.index));
    for (const check of Object.keys(CHECK_CODES)) {
      assert.ok(
        cases.some((c) => c.expect?.check === check),
        `no failing fixture for ${check}`,
      );
    }
  });

  for (const c of cases) {
    it(`${c.name}: ${c.description}`, async () => {
      const errors = await run(c);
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
      for (const e of errors) assert.ok(CHECK_CODES[e.check].includes(e.code), `${e.check} ${e.code}`);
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
    const artifacts = template.artifacts.map((a) => ({ ...a, url: a.url.replaceAll(template.version, version) }));
    releases.push({ ...template, version, publishedAt: '2026-12-01T10:00:00Z', artifacts });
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

describe('agent releases', () => {
  const valid = readCase('pass-full');

  it('are not read without a client', async () => {
    const offline = checkIndex({ index: valid.index, now: new Date(valid.now) });
    assert.deepEqual(await checkIndexAndReleases({ index: valid.index, now: new Date(valid.now), client: null }), offline);
  });

  it('are not read when the index fails the schema', async () => {
    const client = mockClient({ unreadable: true });
    const errors = await checkIndexAndReleases({ index: Buffer.from('{"schemaVersion": 2}'), client });
    assert.ok(errors.length > 0);
    assert.ok(errors.every((e) => e.check === 'L1'), summary(errors));
  });

  it('report a download failure as fetch, not as a missing release', async () => {
    const client = mockClient(valid.agent);
    client.release = async () => {
      throw new GitHubError('HTTP 502', 502);
    };
    const errors = await checkIndexAndReleases({ index: valid.index, now: new Date(valid.now), client });
    assert.ok(errors.length > 0);
    assert.deepEqual([...new Set(errors.map((e) => `${e.check} ${e.rule}`))], ['L2 fetch']);
  });

  it('read state formats only for newly listed releases', async () => {
    const downloads = [];
    const client = mockClient(valid.agent);
    const download = client.download;
    client.download = async (asset, cap) => {
      downloads.push(`${asset.tag}/${asset.name}`);
      return download(asset, cap);
    };
    const errors = await checkIndexAndReleases({ index: valid.index, base: valid.index, now: new Date(valid.now), client });
    assert.deepEqual(errors, [], summary(errors));
    assert.ok(downloads.length > 0 && downloads.every((d) => d.endsWith('/SHA256SUMS')), downloads.join(' '));
  });
});

describe('component bounds', () => {
  const valid = readCase('pass-full');

  function withPins(pins) {
    const index = JSON.parse(valid.index.toString('utf8'));
    for (const set of index.componentSets) {
      for (const component of set.components) {
        if (Object.hasOwn(pins, component.name)) component.version = pins[component.name];
      }
    }
    return checkIndex({ index: Buffer.from(JSON.stringify(index)), now: new Date(valid.now) });
  }

  it('accept the highest versions inside the bounds', () => {
    assert.deepEqual(withPins({ 'docker-compose': '5.99.0', frpc: '0.77.99', restic: '1.0.0' }), []);
  });

  it('report restic and frpc under their own codes', () => {
    const errors = withPins({ frpc: '0.78.1', restic: '0.20.0-rc.1' });
    assert.deepEqual(
      [...new Set(errors.map((e) => `${e.check} ${e.code} ${e.rule}`))].sort(),
      ['L9 frpc frpc-range', 'L9 restic restic-floor'],
    );
  });

  it('report a version that is not MAJOR.MINOR.PATCH', () => {
    const errors = withPins({ 'docker-compose': '5.3' });
    assert.deepEqual([...new Set(errors.map((e) => `${e.check} ${e.rule}`))], ['L7 compose-version']);
  });
});

describe('component versions', () => {
  it('follow SemVer precedence, pre-release parts included', () => {
    const ordered = ['0.72.0-alpha', '0.72.0-alpha.1', '0.72.0-alpha.beta', '0.72.0-beta.2', '0.72.0-beta.11', '0.72.0-rc.1', '0.72.0', '0.72.1', '0.78.0'];
    for (let i = 1; i < ordered.length; i += 1) {
      assert.equal(compareComponentVersions(ordered[i - 1], ordered[i]), -1, `${ordered[i - 1]} < ${ordered[i]}`);
      assert.equal(compareComponentVersions(ordered[i], ordered[i - 1]), 1, `${ordered[i]} > ${ordered[i - 1]}`);
    }
    assert.equal(compareComponentVersions('5.3.0+build.1', '5.3.0'), 0);
  });

  it('refuse what is not a SemVer version', () => {
    for (const text of ['5.3', 'v5.3.0', '05.3.0', '5.3.0-01', '5.3.0-', '29.1.3-1~debian.12~bookworm']) {
      assert.equal(parseComponentVersion(text), null, text);
    }
  });
});

describe('download locations', () => {
  it('accept a file under an allowed prefix, owner and repository in any case', () => {
    assert.deepEqual(downloadLocation('https://github.com/fatedier/frp/releases/download/v0.72.0/frp_0.72.0_linux_amd64.tar.gz'), {
      prefix: 'https://github.com/fatedier/frp/releases/download/',
      rest: 'v0.72.0/frp_0.72.0_linux_amd64.tar.gz',
    });
    assert.notEqual(downloadLocation('https://GitHub.com/RESTIC/Restic/releases/download/v0.20.0/restic_0.20.0_linux_amd64.bz2'), null);
    assert.notEqual(downloadLocation('https://download.docker.com/linux/debian/dists/bookworm/pool/stable/amd64/docker-ce.deb'), null);
  });

  it('refuse anything else', () => {
    for (const url of [
      'http://github.com/fatedier/frp/releases/download/v0.72.0/frp.tar.gz',
      'https://github.com/fatedier/frp/releases/download/',
      'https://github.com/fatedier/frp/releases/download/v0.72.0/',
      'https://github.com/fatedier/frp/archive/v0.72.0.tar.gz',
      'https://github.com/fatedier/frpx/releases/download/v0.72.0/frp.tar.gz',
      'https://github.com/fatedier/frp/Releases/download/v0.72.0/frp.tar.gz',
      'https://github.com/fatedier/frp/releases/download/../../../evil/x/releases/download/a',
      'https://github.com/fatedier/frp/releases/download/%2e%2e/x',
      'https://github.com/fatedier/frp/releases/download/v0.72.0/frp.tar.gz?x=1',
      'https://github.com/fatedier/frp/releases/download/v0.72.0/frp.tar.gz#x',
      'https://user@github.com/fatedier/frp/releases/download/v0.72.0/frp.tar.gz',
      'https://github.com:443/fatedier/frp/releases/download/v0.72.0/frp.tar.gz',
      'https://github.com.example.com/fatedier/frp/releases/download/v0.72.0/frp.tar.gz',
      'https://objects.githubusercontent.com/fatedier/frp/releases/download/v0.72.0/frp.tar.gz',
      'https://download.docker.com/linuxx/debian.deb',
      'not a url',
    ]) {
      assert.equal(downloadLocation(url), null, url);
    }
  });

  it('name the asset of an archive only in its own release', () => {
    const url = 'https://github.com/Pilae/agent/releases/download/v1.0.1/pilae_1.0.1_linux_amd64.tar.gz';
    assert.equal(archiveAssetName(url, '1.0.1'), 'pilae_1.0.1_linux_amd64.tar.gz');
    assert.equal(archiveAssetName(url.replace('Pilae/agent', 'pilae/AGENT'), '1.0.1'), 'pilae_1.0.1_linux_amd64.tar.gz');
    assert.equal(archiveAssetName(url, '1.0.0'), null);
    assert.equal(archiveAssetName(url.replace('/v1.0.1/', '/1.0.1/'), '1.0.1'), null);
    assert.equal(archiveAssetName(url.replace('/v1.0.1/', '/v1.0.1/sub/'), '1.0.1'), null);
    assert.equal(archiveAssetName('https://github.com/Pilae/agent-dev/releases/download/v1.0.1/pilae.tar.gz', '1.0.1'), null);
    assert.equal(archiveAssetName('https://github.com/restic/restic/releases/download/v1.0.1/pilae.tar.gz', '1.0.1'), null);
  });
});

describe('release files', () => {
  const hex = 'a'.repeat(64);

  it('parse SHA256SUMS lines in text and binary mode', () => {
    const { lines, errors } = parseSha256Sums(Buffer.from(`${hex}  a.tar.gz\n${'b'.repeat(64)} *b.json\n`));
    assert.deepEqual(errors, []);
    assert.deepEqual([...lines], [['a.tar.gz', `sha256:${hex}`], ['b.json', `sha256:${'b'.repeat(64)}`]]);
    assert.deepEqual(parseSha256Sums(Buffer.from(`${hex}  a.tar.gz`)).errors, []);
  });

  it('refuse malformed SHA256SUMS', () => {
    for (const text of ['', '\n', `${hex} a.tar.gz\n`, `${hex}  a.tar.gz\r\n`, `${hex.toUpperCase()}  a.tar.gz\n`, `${hex}  a\n${hex}  a\n`, `${hex.slice(1)}  a\n`]) {
      assert.ok(parseSha256Sums(Buffer.from(text)).errors.length > 0, JSON.stringify(text));
    }
    assert.deepEqual(parseSha256Sums(Buffer.from([0xff, 0x0a])).errors, ['not valid UTF-8']);
  });

  const formats = (value) => parseStateFormats(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), '1.2.0');
  const entry = { file: '/var/lib/pilae/update/state.json', format: 2, firstReadBy: '1.1.0' };

  it('parse a state-formats.json', () => {
    assert.deepEqual(formats({ schemaVersion: 1, version: '1.2.0', formats: [entry] }), { formats: [entry], errors: [] });
    assert.deepEqual(formats({ schemaVersion: 1, version: '1.2.0', formats: [] }), { formats: [], errors: [] });
  });

  it('refuse a malformed state-formats.json', () => {
    for (const value of [
      '{"schemaVersion": 1, "version": "1.2.0", "formats": [], "formats": []}',
      '{"schemaVersion": 1, "version": "1.2.0", "formats": [],}',
      [],
      { schemaVersion: 2, version: '1.2.0', formats: [] },
      { schemaVersion: 1, version: '1.1.0', formats: [] },
      { schemaVersion: 1, version: '1.2.0' },
      { schemaVersion: 1, version: '1.2.0', formats: [], extra: true },
      { schemaVersion: 1, version: '1.2.0', formats: [entry, entry] },
      { schemaVersion: 1, version: '1.2.0', formats: [{ ...entry, file: 'state.json' }] },
      { schemaVersion: 1, version: '1.2.0', formats: [{ ...entry, format: 0 }] },
      { schemaVersion: 1, version: '1.2.0', formats: [{ ...entry, format: 1.5 }] },
      { schemaVersion: 1, version: '1.2.0', formats: [{ ...entry, firstReadBy: '1.3.0' }] },
      { schemaVersion: 1, version: '1.2.0', formats: [{ ...entry, firstReadBy: 'v1.1.0' }] },
      { schemaVersion: 1, version: '1.2.0', formats: [{ ...entry, note: '' }] },
      { schemaVersion: 1, version: '1.2.0', formats: Array.from({ length: 257 }, (_, n) => ({ ...entry, file: `/f${n}` })) },
    ]) {
      const result = formats(value);
      assert.ok(result.errors.length > 0, JSON.stringify(value).slice(0, 120));
      assert.deepEqual(result.formats, []);
    }
  });
});

describe('GitHub client', () => {
  const api = 'https://api.github.com';
  const asset = { name: 'SHA256SUMS', size: 6, url: `${api}/repos/Pilae/agent/releases/assets/7` };

  function fakeFetch(routes) {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url, headers: init.headers, redirect: init.redirect });
      const route = routes[url];
      const next = Array.isArray(route) ? route.shift() : route;
      if (next === undefined) return new Response('', { status: 404 });
      if (next instanceof Error) throw next;
      return next();
    };
    return { fetch, calls };
  }

  it('reads a release with the token and the API headers', async () => {
    const { fetch, calls } = fakeFetch({
      [`${api}/repos/Pilae/agent/releases/tags/v1.0.1`]: () => Response.json({ tag_name: 'v1.0.1', assets: [] }),
    });
    const client = githubClient({ token: 'test-token', fetch, retryDelays: [] });
    assert.deepEqual(await client.release('v1.0.1'), { tag_name: 'v1.0.1', assets: [] });
    assert.equal(calls[0].headers.Authorization, 'Bearer test-token');
    assert.equal(calls[0].headers.Accept, 'application/vnd.github+json');
    assert.equal(calls[0].redirect, 'manual');
  });

  it('sends no Authorization header without a token', async () => {
    const { fetch, calls } = fakeFetch({ [`${api}/repos/Pilae/agent`]: () => Response.json({}) });
    await githubClient({ fetch, retryDelays: [] }).repository();
    assert.equal(calls[0].headers.Authorization, undefined);
  });

  it('gives a 404 without retrying', async () => {
    const { fetch, calls } = fakeFetch({});
    await assert.rejects(githubClient({ token: 't', fetch, retryDelays: [0, 0] }).release('v9.9.9'), (e) => e.status === 404);
    assert.equal(calls.length, 1);
  });

  it('retries a server error and a network failure', async () => {
    const url = `${api}/repos/Pilae/agent`;
    const { fetch, calls } = fakeFetch({
      [url]: [() => new Response('', { status: 502 }), new TypeError('fetch failed'), () => Response.json({ ok: true })],
    });
    assert.deepEqual(await githubClient({ fetch, retryDelays: [0, 0] }).repository(), { ok: true });
    assert.equal(calls.length, 3);
  });

  it('says when the API rate limit is reached', async () => {
    const { fetch } = fakeFetch({
      [`${api}/repos/Pilae/agent`]: () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    });
    await assert.rejects(githubClient({ fetch, retryDelays: [0] }).repository(), /rate limit/);
  });

  it('downloads an asset through a redirect without sending the token to the other host', async () => {
    const signed = 'https://release-assets.githubusercontent.com/github-production-release-asset/7?sig=x';
    const { fetch, calls } = fakeFetch({
      [asset.url]: () => new Response(null, { status: 302, headers: { location: signed } }),
      [signed]: () => new Response('hello\n'),
    });
    const bytes = await githubClient({ token: 'test-token', fetch, retryDelays: [] }).download(asset, 100);
    assert.equal(bytes.toString('utf8'), 'hello\n');
    assert.equal(calls[0].headers.Authorization, 'Bearer test-token');
    assert.equal(calls[0].headers.Accept, 'application/octet-stream');
    assert.equal(calls[1].headers.Authorization, undefined);
  });

  it('refuses a redirect to http, a file above the cap and an asset URL outside the repository', async () => {
    const insecure = fakeFetch({ [asset.url]: () => new Response(null, { status: 302, headers: { location: 'http://example.com/x' } }) });
    await assert.rejects(githubClient({ fetch: insecure.fetch, retryDelays: [] }).download(asset, 100), /redirect/);
    const large = fakeFetch({ [asset.url]: () => new Response('x'.repeat(101)) });
    await assert.rejects(githubClient({ fetch: large.fetch, retryDelays: [] }).download(asset, 100), /larger than 100 bytes/);
    const elsewhere = fakeFetch({});
    await assert.rejects(
      githubClient({ fetch: elsewhere.fetch, retryDelays: [] }).download({ ...asset, url: `${api}/repos/Pilae/other/releases/assets/7` }, 100),
      /asset URL/,
    );
    assert.equal(elsewhere.calls.length, 0);
  });

  it('stops after five redirects', async () => {
    const { fetch, calls } = fakeFetch({ [asset.url]: () => new Response(null, { status: 302, headers: { location: asset.url } }) });
    await assert.rejects(githubClient({ fetch, retryDelays: [] }).download(asset, 100), /more than 5 redirects/);
    assert.equal(calls.length, 6);
  });
});
