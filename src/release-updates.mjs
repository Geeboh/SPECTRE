import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const RELEASES_API_URL = 'https://api.github.com/repos/Geeboh/SPECTRE/releases';
const MAX_PAGES = 10;
const MAX_API_BYTES = 5 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_CHECKSUM_BYTES = 4096;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const API_HEADERS = { accept: 'application/vnd.github+json', 'user-agent': 'SPECTRE release updater' };
const ASSET_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const source = value.startsWith('v') ? value.slice(1) : value;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(source);
  if (!match) return null;
  const prerelease = match[4] === undefined ? null : match[4].split('.');
  if (prerelease?.some(item => /^\d+$/.test(item) && item.length > 1 && item[0] === '0')) return null;
  return { source, core: match.slice(1, 4).map(BigInt), prerelease };
}

function compareIdentifier(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left), b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareSemver(leftValue, rightValue) {
  const left = parseVersion(leftValue), right = parseVersion(rightValue);
  if (!left || !right) throw new Error('SPECTRE release tags must use vMAJOR.MINOR.PATCH[-identifiers] without build metadata');
  for (let index = 0; index < 3; index++) {
    if (left.core[index] !== right.core[index]) return left.core[index] < right.core[index] ? -1 : 1;
  }
  if (left.prerelease === null || right.prerelease === null) {
    return left.prerelease === right.prerelease ? 0 : left.prerelease === null ? 1 : -1;
  }
  const length = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index++) {
    const compared = compareIdentifier(left.prerelease[index], right.prerelease[index]);
    if (compared) return compared;
  }
  return left.prerelease.length < right.prerelease.length ? -1 : left.prerelease.length > right.prerelease.length ? 1 : 0;
}

function validateChannel(channel) {
  if (channel !== 'stable' && channel !== 'prerelease') throw new Error('SPECTRE update channel must be stable or prerelease');
  return channel;
}

function assetsForRelease(release, version, platform) {
  const expectedArchive = `spectre-${version}-${platform}.tar.gz`;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const findUnique = name => {
    const matches = assets.filter(asset => asset?.name === name);
    if (matches.length !== 1) return null;
    return matches[0];
  };
  const manifest = findUnique('release-manifest.json');
  const archive = findUnique(expectedArchive);
  const checksum = findUnique(`${expectedArchive}.sha256`);
  return manifest && archive && checksum ? { manifest, archive, checksum } : null;
}

function validateAssetUrl(asset, tag) {
  if (!asset || typeof asset.browser_download_url !== 'string' || !Number.isSafeInteger(asset.size) || asset.size < 1) {
    throw new Error('SPECTRE release asset metadata is incomplete');
  }
  const url = new URL(asset.browser_download_url);
  const expectedPath = `/Geeboh/SPECTRE/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`;
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname !== expectedPath || url.username || url.password) {
    throw new Error('SPECTRE release asset URL is not an expected GitHub release URL');
  }
  if (asset.digest !== undefined && asset.digest !== null && !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
    throw new Error('SPECTRE release asset digest metadata is invalid');
  }
  return url;
}

export function selectRelease(releases, { channel = 'stable', currentVersion, platform = 'linux-x64', targetVersion = null } = {}) {
  validateChannel(channel);
  parseVersion(currentVersion) || (() => { throw new Error('installed SPECTRE version is not valid SemVer'); })();
  const requestedVersion = targetVersion === null ? null : parseVersion(targetVersion);
  if (targetVersion !== null && !requestedVersion) throw new Error('requested SPECTRE version must be valid SemVer without build metadata');
  if (platform !== 'linux-x64') throw new Error('automatic SPECTRE updates currently support Linux x86-64 only');
  if (!Array.isArray(releases)) throw new Error('GitHub release response is not a list');
  const candidates = [];
  for (const release of releases) {
    if (!release || release.draft !== false || typeof release.prerelease !== 'boolean') continue;
    if (typeof release.tag_name === 'string' && release.tag_name.includes('+')) {
      throw new Error('SPECTRE release tags with build metadata are unsupported; use vMAJOR.MINOR.PATCH[-identifiers]');
    }
    if (channel === 'stable' && release.prerelease) continue;
    const version = parseVersion(release.tag_name);
    if (!version || Boolean(version.prerelease) !== release.prerelease || release.tag_name !== `v${version.source}` ||
        (requestedVersion && version.source !== requestedVersion.source) || compareSemver(version.source, currentVersion) <= 0) continue;
    if (!Number.isSafeInteger(release.id) || release.url !== `https://api.github.com/repos/Geeboh/SPECTRE/releases/${release.id}` ||
        release.html_url !== `https://github.com/Geeboh/SPECTRE/releases/tag/${encodeURIComponent(release.tag_name)}`) {
      throw new Error(`GitHub SPECTRE release ${release.tag_name} has a noncanonical API or browser URL`);
    }
    const assets = assetsForRelease(release, version.source, platform);
    if (!assets) continue;
    for (const asset of Object.values(assets)) validateAssetUrl(asset, release.tag_name);
    candidates.push({ release, version: version.source, tag: release.tag_name, platform, ...assets });
  }
  candidates.sort((left, right) => compareSemver(right.version, left.version));
  if (candidates.length > 1 && compareSemver(candidates[0].version, candidates[1].version) === 0) {
    throw new Error('GitHub returned ambiguous SPECTRE releases with the same SemVer');
  }
  return candidates[0] ?? null;
}

async function collectBytes(response, maxBytes, label) {
  if (!response.body) throw new Error(`${label} response has no body`);
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new Error(`${label} response exceeds its size limit`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error(`${label} response exceeds its size limit`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function fetchResponse(url, { fetcher, headers, label, asset = false, signal, timeoutMs = REQUEST_TIMEOUT_MS }) {
  let current = new URL(url);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const allowed = asset ? ASSET_HOSTS.has(current.hostname) : current.hostname === 'api.github.com';
    if (current.protocol !== 'https:' || !allowed || current.username || current.password) throw new Error(`${label} URL is outside the trusted HTTPS host list`);
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const response = await fetcher(current, { headers, redirect: 'manual', signal: requestSignal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirects === 4) throw new Error(`${label} returned an invalid or excessive redirect`);
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) throw new Error(`${label} request failed with HTTP ${response.status}`);
    return response;
  }
  throw new Error(`${label} returned too many redirects`);
}

async function fetchJson(url, fetcher, signal, timeoutMs) {
  const response = await fetchResponse(url, { fetcher, headers: API_HEADERS, label: 'GitHub release metadata', signal, timeoutMs });
  const bytes = await collectBytes(response, MAX_API_BYTES, 'GitHub release metadata');
  try { return JSON.parse(bytes.toString('utf8')); } catch (cause) { throw new Error('GitHub release metadata is invalid JSON', { cause }); }
}

export async function fetchReleaseList({ fetcher = globalThis.fetch, maxPages = MAX_PAGES, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (typeof fetcher !== 'function') throw new Error('SPECTRE update requires Node.js fetch support');
  const releases = [];
  for (let page = 1; page <= maxPages; page++) {
    const url = `${RELEASES_API_URL}?per_page=100&page=${page}`;
    const batch = await fetchJson(url, fetcher, signal, timeoutMs);
    if (!Array.isArray(batch) || batch.length > 100) throw new Error('GitHub release list response is malformed');
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
  throw new Error(`GitHub release list exceeded SPECTRE's ${maxPages}-page safety limit`);
}

function expectedAssetDigest(asset) {
  return asset.digest?.startsWith('sha256:') ? asset.digest.slice('sha256:'.length) : null;
}

async function fetchAssetBytes(asset, fetcher, maxBytes, signal, timeoutMs) {
  const response = await fetchResponse(asset.browser_download_url, {
    fetcher,
    headers: { accept: 'application/octet-stream', 'user-agent': 'SPECTRE release updater' },
    label: `GitHub asset ${asset.name}`,
    asset: true,
    signal,
    timeoutMs
  });
  const bytes = await collectBytes(response, Math.min(maxBytes, asset.size), `GitHub asset ${asset.name}`);
  if (bytes.byteLength !== asset.size) throw new Error(`GitHub asset ${asset.name} size does not match release metadata`);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const apiDigest = expectedAssetDigest(asset);
  if (apiDigest && digest !== apiDigest) throw new Error(`GitHub asset ${asset.name} digest does not match release metadata`);
  return { bytes, digest };
}

async function fetchAssetToFile(asset, destination, fetcher, signal, timeoutMs) {
  if (asset.size > MAX_ARCHIVE_BYTES) throw new Error('SPECTRE release archive exceeds the download size limit');
  const response = await fetchResponse(asset.browser_download_url, {
    fetcher,
    headers: { accept: 'application/octet-stream', 'user-agent': 'SPECTRE release updater' },
    label: `GitHub asset ${asset.name}`,
    asset: true,
    signal,
    timeoutMs
  });
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== asset.size)) throw new Error('SPECTRE release archive length differs from GitHub asset metadata');
  if (!response.body) throw new Error('SPECTRE release archive response has no body');
  let file;
  let created = false;
  try {
    file = await open(destination, 'wx', 0o600);
    created = true;
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > asset.size || bytes > MAX_ARCHIVE_BYTES) throw new Error('SPECTRE release archive exceeds its declared size');
      hash.update(chunk);
      await file.write(chunk);
    }
    await file.sync();
    await file.close();
    file = undefined;
    if (bytes !== asset.size) throw new Error('SPECTRE release archive size does not match GitHub metadata');
    const digest = hash.digest('hex');
    const apiDigest = expectedAssetDigest(asset);
    if (apiDigest && digest !== apiDigest) throw new Error('SPECTRE release archive digest does not match GitHub metadata');
    return digest;
  } catch (error) {
    try { await file?.close(); } catch {}
    if (created) try { await rm(destination, { force: true }); } catch {}
    throw error;
  }
}

function validateReleaseManifest(manifest, release, version, platform, archiveAsset) {
  const target = platform === 'linux-x64' ? 'Linux x86-64' : null;
  const expectedStatus = release.prerelease ? 'qualified-prerelease' : 'qualified-stable';
  const artifact = manifest?.artifact;
  if (manifest?.product !== 'SPECTRE' || manifest.version !== version || release.tag_name !== `v${version}` ||
      release.html_url !== `https://github.com/Geeboh/SPECTRE/releases/tag/${encodeURIComponent(release.tag_name)}` ||
      manifest.release_tag !== release.tag_name || manifest.release_url !== release.html_url ||
      manifest.status !== expectedStatus || typeof manifest.release_type !== 'string' ||
      !/^[a-f0-9]{40}$/.test(manifest.source_commit ?? '') || !/^[a-f0-9]{40}$/.test(manifest.artifact_code_commit ?? '') ||
      !/^[a-f0-9]{40}$/.test(manifest.artifact_code_tree ?? '') || artifact?.size_bytes !== archiveAsset.size ||
      !/^[a-f0-9]{64}$/.test(artifact?.sha256 ?? '') || artifact.package_manifest_version !== version ||
      artifact.package_lock_version !== version || artifact.cli_version !== version) {
    throw new Error(`SPECTRE release manifest does not match release ${release.tag_name}`);
  }
  if ((release.prerelease && !/prerelease/i.test(manifest.release_type)) || (!release.prerelease && /prerelease/i.test(manifest.release_type))) {
    throw new Error('SPECTRE release manifest channel disagrees with GitHub release metadata');
  }
  return artifact;
}

function sidecarDigest(bytes, archiveName) {
  const lines = bytes.toString('utf8').trim().split(/\r?\n/);
  if (lines.length !== 1) throw new Error('SPECTRE checksum sidecar must contain exactly one entry');
  const match = /^([a-f0-9]{64})[ \t]+\*?([^\s]+)$/.exec(lines[0]);
  if (!match || match[2] !== archiveName) throw new Error('SPECTRE checksum sidecar names an unexpected archive');
  return match[1];
}

export function validateArchiveListing(text, version) {
  const lines = text.trimEnd().split('\n');
  if (!lines.length || lines.length > MAX_ARCHIVE_ENTRIES) throw new Error('SPECTRE release archive entry count is invalid');
  const rootName = `spectre-${version}`;
  let expanded = 0;
  let foundRoot = false;
  for (const line of lines) {
    const match = /^([d-][rwx-]{9})\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(\S+)$/.exec(line);
    if (!match) throw new Error('SPECTRE release archive contains unsupported entry metadata or filename');
    const name = match[3];
    if (name.startsWith('/') || name.includes('\\') || /[\x00-\x20\x7f]/.test(name)) throw new Error('SPECTRE release archive contains an unsafe path');
    const components = name.replace(/\/$/, '').split('/');
    if (!components.length || components[0] !== rootName || components.some(component => !component || component === '.' || component === '..')) {
      throw new Error('SPECTRE release archive paths escape the expected package root');
    }
    if (match[1][0] === 'd' && components.length === 1) foundRoot = true;
    expanded += Number(match[2]);
    if (!Number.isSafeInteger(expanded) || expanded > MAX_EXPANDED_BYTES) throw new Error('SPECTRE release archive exceeds its expanded-size limit');
  }
  if (!foundRoot) throw new Error('SPECTRE release archive lacks its expected package root');
}

function validateArchive(archivePath, version) {
  const listing = spawnSync('tar', ['-tvzf', archivePath, '--numeric-owner', '--quoting-style=escape'], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024
  });
  if (listing.error || listing.status !== 0) throw new Error(`SPECTRE release archive listing failed${listing.stderr ? `: ${listing.stderr.trim()}` : ''}`);
  validateArchiveListing(listing.stdout, version);
}

export async function downloadReleaseCandidate(candidate, destination, { fetcher = globalThis.fetch, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (typeof fetcher !== 'function') throw new Error('SPECTRE update requires Node.js fetch support');
  let destinationInfo;
  try { destinationInfo = await lstat(destination); } catch { throw new Error('SPECTRE release staging directory is missing or inaccessible'); }
  if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink() || (destinationInfo.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && destinationInfo.uid !== process.getuid())) {
    throw new Error('SPECTRE release staging directory must be an owner-only owned directory');
  }
  if ((await readdir(destination)).length !== 0) throw new Error('SPECTRE release staging directory must be empty');
  const manifestResponse = await fetchAssetBytes(candidate.manifest, fetcher, MAX_MANIFEST_BYTES, signal, timeoutMs);
  let manifest;
  try { manifest = JSON.parse(manifestResponse.bytes.toString('utf8')); } catch (cause) { throw new Error('SPECTRE release manifest is invalid JSON', { cause }); }
  const artifact = validateReleaseManifest(manifest, candidate.release, candidate.version, candidate.platform, candidate.archive);
  const apiDigest = expectedAssetDigest(candidate.archive);
  if (apiDigest && artifact.sha256 !== apiDigest) throw new Error('SPECTRE release manifest SHA-256 disagrees with GitHub asset metadata');
  const sidecarResponse = await fetchAssetBytes(candidate.checksum, fetcher, MAX_CHECKSUM_BYTES, signal, timeoutMs);
  const sidecar = sidecarDigest(sidecarResponse.bytes, candidate.archive.name);
  if (sidecar !== artifact.sha256) throw new Error('SPECTRE release checksum sidecar disagrees with its manifest');
  const archivePath = join(destination, candidate.archive.name);
  const extractionRoot = join(destination, 'extracted');
  try {
    const downloadedDigest = await fetchAssetToFile(candidate.archive, archivePath, fetcher, signal, timeoutMs);
    if (downloadedDigest !== artifact.sha256) throw new Error('SPECTRE release archive SHA-256 does not match its manifest and checksum');
    validateArchive(archivePath, candidate.version);
    await mkdir(extractionRoot, { mode: 0o700 });
    const unpack = spawnSync('tar', ['-xzf', archivePath, '-C', extractionRoot, '--no-same-owner', '--no-same-permissions'], {
      encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024
    });
    if (unpack.error || unpack.status !== 0) throw new Error(`SPECTRE release archive extraction failed${unpack.stderr ? `: ${unpack.stderr.trim()}` : ''}`);
    const source = join(extractionRoot, `spectre-${candidate.version}`);
    let packageManifest;
    try { packageManifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')); }
    catch (cause) { throw new Error('SPECTRE release archive package manifest is missing or invalid', { cause }); }
    if (packageManifest.name !== 'omp-spectre' || packageManifest.version !== candidate.version) {
      throw new Error('SPECTRE release archive product/version does not match its release manifest and tag');
    }
    return { source, archivePath, manifest, sha256: downloadedDigest };
  } catch (error) {
    try { await rm(archivePath, { force: true }); } catch {}
    try { await rm(extractionRoot, { recursive: true, force: true }); } catch {}
    throw error;
  }
}
