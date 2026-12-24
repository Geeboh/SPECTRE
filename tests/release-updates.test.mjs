import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { compareSemver, downloadReleaseCandidate, fetchReleaseList, selectRelease, validateArchiveListing } from '../src/release-updates.mjs';

const releaseUrl = tag => `https://github.com/Geeboh/SPECTRE/releases/download/${encodeURIComponent(tag)}`;
const repo = 'Geeboh/SPECTRE';
const archiveName = version => `spectre-${version}-linux-x64.tar.gz`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const asset = (tag, name, bytes = Buffer.from('fixture'), apiDigest = digest(bytes)) => ({
  name,
  size: bytes.length,
  digest: apiDigest ? `sha256:${apiDigest}` : null,
  browser_download_url: `${releaseUrl(tag)}/${encodeURIComponent(name)}`,
});
const release = (version, { prerelease = version.includes('-'), draft = false, assets = [] } = {}) => {
  const tag = `v${version}`;
  const id = Math.abs([...version].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7));
  return {
    id,
    url: `https://api.github.com/repos/Geeboh/SPECTRE/releases/${id}`,
    html_url: `https://github.com/Geeboh/SPECTRE/releases/tag/${tag}`,
    tag_name: tag,
    draft,
    prerelease,
    assets,
  };
};

function addReleaseAssets(item, version) {
  const name = archiveName(version);
  item.assets = [asset(item.tag_name, 'release-manifest.json'), asset(item.tag_name, name), asset(item.tag_name, `${name}.sha256`)];
  return item;
}

function response(bytes, status = 200) {
  return new Response(bytes, { status, headers: { 'content-type': 'application/json' } });
}
const selectedFixture = item => selectRelease([item], {
  channel: item.prerelease ? 'prerelease' : 'stable',
  currentVersion: '3.0.0',
});

function makeArchive(root, version, { symlink = false, packageName = 'omp-spectre' } = {}) {
  const packageRoot = join(root, `spectre-${version}`);
  mkdirSync(join(packageRoot, 'bin'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version }));
  writeFileSync(join(packageRoot, 'bin', 'spectre.mjs'), '#!/usr/bin/env node\n');
  if (symlink) symlinkSync('/tmp/outside', join(packageRoot, 'escape'));
  const archivePath = join(root, 'fixture.tar.gz');
  const packed = spawnSync('tar', ['-czf', archivePath, '-C', root, `spectre-${version}`], { encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  return { packageRoot, archivePath, archiveBytes: readFileSync(archivePath) };
}

function releaseFixture(root, version = '3.1.0', options = {}) {
  const { archivePath, archiveBytes } = makeArchive(root, version, options);
  const name = archiveName(version);
  const manifest = {
    product: 'SPECTRE',
    version,
    release_tag: `v${version}`,
    release_url: `https://github.com/${repo}/releases/tag/v${version}`,
    status: options.prerelease ? 'qualified-prerelease' : 'qualified-stable',
    release_type: options.prerelease ? 'GitHub prerelease' : 'GitHub release',
    platform: 'Linux x86-64',
    source_commit: 'a'.repeat(40),
    artifact_code_commit: 'b'.repeat(40),
    artifact_code_tree: 'c'.repeat(40),
    artifact: {
      size_bytes: archiveBytes.length,
      sha256: digest(archiveBytes),
      package_manifest_version: version,
      package_lock_version: version,
      cli_version: version,
    },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const sidecarBytes = Buffer.from(`${manifest.artifact.sha256}  ${name}\n`);
  const tag = `v${version}`;
  const item = release(version, { prerelease: options.prerelease ?? false, assets: [
    asset(tag, 'release-manifest.json', manifestBytes),
    asset(tag, name, archiveBytes, options.omitArchiveApiDigest ? null : digest(archiveBytes)),
    asset(tag, `${name}.sha256`, sidecarBytes),
  ] });
  const responses = new Map([
    [`${releaseUrl(tag)}/release-manifest.json`, manifestBytes],
    [`${releaseUrl(tag)}/${name}.sha256`, sidecarBytes],
    [`${releaseUrl(tag)}/${name}`, archiveBytes],
  ]);
  return { item, responses, archiveName: name, archivePath };
}

function fetchFixture(responses, { failUrl = null, partialArchiveUrl = null } = {}) {
  return async input => {
    const url = String(input);
    if (failUrl === url) throw new Error('fixture network failure');
    if (!responses.has(url)) throw new Error(`unexpected URL ${url}`);
    const bytes = responses.get(url);
    if (partialArchiveUrl === url) {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, Math.min(bytes.length, 17)));
          controller.error(new Error('fixture interrupted archive stream'));
        },
      });
      return new Response(stream, { status: 200 });
    }
    return new Response(bytes, { status: 200 });
  };
}

test('SemVer ordering and release channel selection exclude drafts and downgrades', () => {
  assert.equal(compareSemver('3.0.0-rc.4', '3.0.0-rc.5'), -1);
  assert.equal(compareSemver('3.0.0-rc.5', '3.0.0'), -1);
  assert.throws(() => compareSemver('3.1.0+build.1', '3.1.0+build.2'), /without build metadata/);
  assert.throws(() => selectRelease([release('3.1.0+build.1', { prerelease: false })], { channel: 'stable', currentVersion: '3.0.0' }), /build metadata are unsupported/);
  assert.equal(compareSemver('3.1.0-beta.2', '3.1.0-rc.1'), -1);
  const records = [
    addReleaseAssets(release('3.0.0', { prerelease: false }), '3.0.0'),
    release('3.2.0', { draft: true, prerelease: false }),
    addReleaseAssets(release('3.1.0-rc.1'), '3.1.0-rc.1'),
    addReleaseAssets(release('3.0.0-rc.5'), '3.0.0-rc.5'),
    release('2.0.3', { prerelease: false }),
  ];
  assert.equal(selectRelease(records, { channel: 'stable', currentVersion: '3.0.0-rc.4' })?.version, '3.0.0');
  assert.equal(selectRelease(records, { channel: 'prerelease', currentVersion: '3.0.0-rc.4' })?.version, '3.1.0-rc.1');
  const withStableTransition = [...records, addReleaseAssets(release('3.2.0', { prerelease: false }), '3.2.0')];
  assert.equal(selectRelease(withStableTransition, { channel: 'prerelease', currentVersion: '3.0.0-rc.4' })?.version, '3.2.0');
  assert.equal(selectRelease(withStableTransition, { channel: 'stable', currentVersion: '3.0.0-rc.4' })?.version, '3.2.0');
  assert.equal(selectRelease(withStableTransition, { channel: 'prerelease', currentVersion: '3.2.0' }), null);
  assert.equal(selectRelease(records, { channel: 'prerelease', currentVersion: '3.1.0' }), null);
  assert.equal(selectRelease(records, { channel: 'stable', currentVersion: '3.0.1' }), null);
  assert.throws(() => selectRelease([{ ...records[0], url: 'https://api.github.com/repos/Other/Repo/releases/1' }], { channel: 'stable', currentVersion: '3.0.0-rc.4' }), /noncanonical API or browser URL/);
  assert.throws(() => selectRelease([{ ...records[0], html_url: 'https://example.invalid/releases/tag/v3.0.0' }], { channel: 'stable', currentVersion: '3.0.0-rc.4' }), /noncanonical API or browser URL/);
  assert.throws(() => selectRelease([], { channel: 'preview', currentVersion: '3.0.0' }), /channel/);
});

test('archive listing rejects traversal, expanded-size, entry-count, and link entries', () => {
  const root = 'drwxr-xr-x 0/0 0 2026-12-22 00:00:00 spectre-3.1.0/';
  const file = size => `-rw-r--r-- 0/0 ${size} 2026-12-22 00:00:00 spectre-3.1.0/file.bin`;
  assert.throws(() => validateArchiveListing(`${root}\n-rw-r--r-- 0/0 0 2026-12-22 00:00:00 spectre-3.1.0/../escape`, '3.1.0'), /escape the expected package root/);
  assert.throws(() => validateArchiveListing(`${root}\n${file(536870913)}`, '3.1.0'), /expanded-size limit/);
  assert.throws(() => validateArchiveListing(`${root}\n${Array(10_000).fill(file(0)).join('\n')}`, '3.1.0'), /entry count/);
  assert.throws(() => validateArchiveListing(`${root}\nlrwxrwxrwx 0/0 0 2026-12-22 00:00:00 spectre-3.1.0/link`, '3.1.0'), /unsupported entry/);
});

test('release pagination is bounded and consumes all pages', async () => {
  const calls = [];
  const many = Array.from({ length: 100 }, (_, id) => ({ id }));
  const values = await fetchReleaseList({ maxPages: 3, fetcher: async input => {
    const url = new URL(input);
    calls.push(Number(url.searchParams.get('page')));
    return response(JSON.stringify(url.searchParams.get('page') === '1' ? many : [{ id: 101 }]));
  } });
  assert.equal(values.length, 101);
  assert.deepEqual(calls, [1, 2]);
  await assert.rejects(fetchReleaseList({ maxPages: 1, fetcher: async () => response(JSON.stringify(many)) }), /safety limit/);
});

test('asset acquisition falls back to sidecar when API digest is absent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-acquire-'));
  try {
    const fixture = releaseFixture(root, '3.1.0', { omitArchiveApiDigest: true });
    const selected = selectRelease([fixture.item], { channel: 'stable', currentVersion: '3.0.0' });
    const destination = join(root, 'stage');
    mkdirSync(destination, { mode: 0o700 });
    const acquired = await downloadReleaseCandidate(selected, destination, { fetcher: fetchFixture(fixture.responses) });
    assert.equal(acquired.sha256, JSON.parse(fixture.responses.get(`${releaseUrl('v3.1.0')}/release-manifest.json`)).artifact.sha256);
    assert.equal(JSON.parse(readFileSync(join(acquired.source, 'package.json'))).name, 'omp-spectre');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release manifest and extracted package must identify SPECTRE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-product-'));
  try {
    const fixture = releaseFixture(root, '3.1.0', { packageName: 'another-product' });
    const destination = join(root, 'stage');
    mkdirSync(destination, { mode: 0o700 });
    await assert.rejects(downloadReleaseCandidate(selectedFixture(fixture.item), destination, { fetcher: fetchFixture(fixture.responses) }), /product\/version/);
    assert.deepEqual(readdirSync(destination), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('release manifest identity fields are required and bound before archive acquisition', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-identity-'));
  try {
    const mutations = [
      ['product', 'OTHER'],
      ['release_tag', 'v3.1.1'],
      ['release_url', 'https://github.com/Geeboh/SPECTRE/releases/tag/v3.1.1'],
      ['status', 'qualified-prerelease'],
      ['product', undefined],
      ['release_tag', undefined],
      ['release_url', undefined],
      ['status', undefined],
    ];
    for (const [field, value] of mutations) {
      const caseRoot = join(root, `${field}-${value === undefined ? 'missing' : 'mismatch'}`);
      mkdirSync(caseRoot);
      const fixture = releaseFixture(caseRoot, '3.1.0');
      const manifestUrl = `${releaseUrl('v3.1.0')}/release-manifest.json`;
      const manifest = JSON.parse(fixture.responses.get(manifestUrl));
      if (value === undefined) delete manifest[field];
      else manifest[field] = value;
      const bytes = Buffer.from(JSON.stringify(manifest));
      fixture.responses.set(manifestUrl, bytes);
      const manifestAsset = fixture.item.assets.find(item => item.name === 'release-manifest.json');
      manifestAsset.size = bytes.length;
      manifestAsset.digest = `sha256:${digest(bytes)}`;
      const destination = join(caseRoot, 'stage');
      mkdirSync(destination, { mode: 0o700 });
      const requested = [];
      await assert.rejects(downloadReleaseCandidate(selectedFixture(fixture.item), destination, {
        fetcher: async input => { requested.push(String(input)); return fetchFixture(fixture.responses)(input); },
      }), /manifest does not match/, `${field}=${String(value)}`);
      assert.equal(requested.includes(`${releaseUrl('v3.1.0')}/${fixture.archiveName}`), false, field);
      assert.deepEqual(readdirSync(destination), [], field);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('manifest and sidecar mismatches fail before archive download', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-mismatch-'));
  try {
    const fixture = releaseFixture(root, '3.1.0');
    const manifestUrl = `${releaseUrl('v3.1.0')}/release-manifest.json`;
    const mismatched = JSON.parse(fixture.responses.get(manifestUrl));
    mismatched.version = '3.1.1';
    const manifestBytes = Buffer.from(JSON.stringify(mismatched));
    fixture.responses.set(manifestUrl, manifestBytes);
    const manifestAsset = fixture.item.assets.find(item => item.name === 'release-manifest.json');
    manifestAsset.size = manifestBytes.length;
    manifestAsset.digest = `sha256:${digest(manifestBytes)}`;
    const destination = join(root, 'stage');
    mkdirSync(destination, { mode: 0o700 });
    const requested = [];
    await assert.rejects(downloadReleaseCandidate(selectedFixture(fixture.item), destination, { fetcher: async input => { requested.push(String(input)); return fetchFixture(fixture.responses)(input); } }), /manifest does not match/);
    assert.equal(requested.includes(`${releaseUrl('v3.1.0')}/${fixture.archiveName}`), false);
    assert.deepEqual(readdirSync(destination), []);
    const sidecarFixture = releaseFixture(root, '3.2.0');
    const badSidecar = Buffer.from(`${'0'.repeat(64)}  ${sidecarFixture.archiveName}\n`);
    const sidecarUrl = `${releaseUrl('v3.2.0')}/${sidecarFixture.archiveName}.sha256`;
    sidecarFixture.responses.set(sidecarUrl, badSidecar);
    const sidecarAsset = sidecarFixture.item.assets.find(item => item.name.endsWith('.sha256'));
    sidecarAsset.size = badSidecar.length;
    sidecarAsset.digest = `sha256:${digest(badSidecar)}`;
    const sidecarStage = join(root, 'sidecar-stage');
    mkdirSync(sidecarStage, { mode: 0o700 });
    const sidecarRequests = [];
    await assert.rejects(downloadReleaseCandidate(selectedFixture(sidecarFixture.item), sidecarStage, { fetcher: async input => { sidecarRequests.push(String(input)); return fetchFixture(sidecarFixture.responses)(input); } }), /sidecar disagrees/);
    assert.equal(sidecarRequests.includes(`${releaseUrl('v3.2.0')}/${sidecarFixture.archiveName}`), false);
    assert.deepEqual(readdirSync(sidecarStage), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unsafe archive and oversized download are rejected without extraction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-unsafe-'));
  try {
    const unsafe = releaseFixture(root, '3.1.0', { symlink: true });
    const destination = join(root, 'unsafe-stage');
    mkdirSync(destination, { mode: 0o700 });
    await assert.rejects(downloadReleaseCandidate(selectedFixture(unsafe.item), destination, { fetcher: fetchFixture(unsafe.responses) }), /unsupported entry metadata/);
    assert.equal(existsSync(join(destination, 'spectre-3.1.0')), false);
    assert.deepEqual(readdirSync(destination), []);

    const oversizedRoot = join(root, 'oversized');
    mkdirSync(oversizedRoot);
    const version = '3.2.0';
    const archive = archiveName(version);
    const manifest = Buffer.from(JSON.stringify({
      product: 'SPECTRE', version, release_tag: `v${version}`, release_url: `https://github.com/Geeboh/SPECTRE/releases/tag/v${version}`,
      status: 'qualified-stable', release_type: 'GitHub release', platform: 'Linux x86-64', source_commit: 'a'.repeat(40),
      artifact_code_commit: 'b'.repeat(40), artifact_code_tree: 'c'.repeat(40),
      artifact: { size_bytes: 128 * 1024 * 1024 + 1, sha256: 'd'.repeat(64), package_manifest_version: version, package_lock_version: version, cli_version: version },
    }));
    const sidecar = Buffer.from(`${'d'.repeat(64)}  ${archive}\n`);
    const tag = `v${version}`;
    const oversized = release(version, { prerelease: false, assets: [asset(tag, 'release-manifest.json', manifest), { ...asset(tag, archive, Buffer.from('x'), null), size: 128 * 1024 * 1024 + 1 }, asset(tag, `${archive}.sha256`, sidecar)] });
    const oversizedResponses = new Map([[`${releaseUrl(tag)}/release-manifest.json`, manifest], [`${releaseUrl(tag)}/${archive}.sha256`, sidecar]]);
    const oversizedStage = join(oversizedRoot, 'stage');
    mkdirSync(oversizedStage, { mode: 0o700 });
    const requested = [];
    await assert.rejects(downloadReleaseCandidate(selectedFixture(oversized), oversizedStage, { fetcher: async input => { requested.push(String(input)); return fetchFixture(oversizedResponses)(input); } }), /download size limit/);
    assert.equal(requested.includes(`${releaseUrl(tag)}/${archive}`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('network failure and interrupted archive stream remove partial files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-network-'));
  try {
    const fixture = releaseFixture(root, '3.1.0');
    const destination = join(root, 'network-stage');
    mkdirSync(destination, { mode: 0o700 });
    const manifestUrl = `${releaseUrl('v3.1.0')}/release-manifest.json`;
    await assert.rejects(downloadReleaseCandidate(selectedFixture(fixture.item), destination, { fetcher: fetchFixture(fixture.responses, { failUrl: manifestUrl }) }), /fixture network failure/);
    assert.deepEqual(readdirSync(destination), []);

    const archiveUrl = `${releaseUrl('v3.1.0')}/${fixture.archiveName}`;
    await assert.rejects(downloadReleaseCandidate(selectedFixture(fixture.item), destination, { fetcher: fetchFixture(fixture.responses, { partialArchiveUrl: archiveUrl }) }), /fixture interrupted archive stream/);
    assert.deepEqual(readdirSync(destination), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('staging requires an empty private directory and never removes existing files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-existing-'));
  try {
    const fixture = releaseFixture(root, '3.1.0');
    const destination = join(root, 'stage');
    mkdirSync(destination, { mode: 0o700 });
    const sentinel = join(destination, 'owner-file');
    writeFileSync(sentinel, 'preserve');
    await assert.rejects(downloadReleaseCandidate(selectedFixture(fixture.item), destination, { fetcher: async () => { throw new Error('fetch must not run'); } }), /must be empty/);
    assert.deepEqual(readdirSync(destination), ['owner-file']);
    assert.equal(readFileSync(sentinel, 'utf8'), 'preserve');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('asset redirects are restricted to GitHub hosts and request timeout is enforced', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-release-redirect-'));
  try {
    const fixture = releaseFixture(root, '3.1.0');
    const destination = join(root, 'allowed');
    mkdirSync(destination, { mode: 0o700 });
    const allowedRedirect = async input => {
      const url = new URL(String(input));
      if (url.hostname === 'github.com') return new Response(null, { status: 302, headers: { location: `https://release-assets.githubusercontent.com${url.pathname}` } });
      if (url.hostname !== 'release-assets.githubusercontent.com') throw new Error('unexpected redirect host');
      const bytes = fixture.responses.get(`https://github.com${url.pathname}`);
      if (!bytes) throw new Error('missing fixture bytes');
      return new Response(bytes, { status: 200 });
    };
    const selected = selectRelease([fixture.item], { channel: 'stable', currentVersion: '3.0.0' });
    const acquired = await downloadReleaseCandidate(selected, destination, { fetcher: allowedRedirect });
    assert.equal(JSON.parse(readFileSync(join(acquired.source, 'package.json'))).version, '3.1.0');

    const rejectedDestination = join(root, 'rejected');
    mkdirSync(rejectedDestination, { mode: 0o700 });
    await assert.rejects(downloadReleaseCandidate(selected, rejectedDestination, {
      fetcher: async () => new Response(null, { status: 302, headers: { location: 'https://untrusted.example/release-manifest.json' } }),
    }), /trusted HTTPS host list/);
    assert.deepEqual(readdirSync(rejectedDestination), []);

    await assert.rejects(fetchReleaseList({
      maxPages: 1,
      timeoutMs: 5,
      fetcher: (_url, { signal }) => new Promise((resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    }), /timeout/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('acquires the published RC3 release from GitHub', { skip: !process.env.SPECTRE_REAL_RELEASE_EVIDENCE_DIR, timeout: 180_000 }, async () => {
  const destination = mkdtempSync(join(process.env.SPECTRE_REAL_RELEASE_EVIDENCE_DIR, 'rc3-acquisition-'));
  const releases = await fetchReleaseList();
  const candidate = selectRelease(releases, { channel: 'prerelease', currentVersion: '3.0.0-rc.2', targetVersion: '3.0.0-rc.3' });
  assert.equal(candidate?.version, '3.0.0-rc.3');
  const acquired = await downloadReleaseCandidate(candidate, destination);
  assert.equal(JSON.parse(readFileSync(join(acquired.source, 'package.json'))).name, 'omp-spectre');
  assert.equal(acquired.manifest.version, '3.0.0-rc.3');
  console.log(JSON.stringify({ acquired: candidate.version, sha256: acquired.sha256, directory: destination }));
});
