import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { renderBootstrapTemplate } from '../scripts/render-bootstrap.mjs';

const packageRoot = resolve(import.meta.dirname, '..');
const template = readFileSync(join(packageRoot, 'bootstrap-spectre.sh'), 'utf8');
const repository = 'Geeboh/SPECTRE';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function linkTool(bin, name) {
  const executable = process.env.PATH.split(delimiter).map(directory => join(directory, name)).find(existsSync);
  assert.ok(executable, `missing fixture utility ${name}`);
  symlinkSync(executable, join(bin, name));
}

function makeRelease(root, version, { symlink = false } = {}) {
  const archiveName = `spectre-${version}-linux-x64.tar.gz`;
  const packageName = `spectre-${version}`;
  const packageRoot = join(root, packageName);
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'omp-spectre', version }));
  writeFileSync(join(packageRoot, 'install.sh'), '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" > "$BOOTSTRAP_INSTALL_ARGS"\n');
  chmodSync(join(packageRoot, 'install.sh'), 0o755);
  if (symlink) symlinkSync('/etc/passwd', join(packageRoot, 'unsafe-link'));
  const archivePath = join(root, archiveName);
  const packed = spawnSync('tar', ['-czf', archivePath, '-C', root, packageName], { encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const bytes = readFileSync(archivePath);
  const sidecar = `${digest(bytes)}  ${archiveName}\n`;
  const sidecarName = `${archiveName}.sha256`;
  writeFileSync(join(root, sidecarName), sidecar);
  return { archiveName, archivePath, sidecarName, sidecar, sidecarPath: join(root, sidecarName) };
}

function fakeCurl(bin) {
  const wrapper = join(bin, 'curl');
  writeFileSync(wrapper, `#!/bin/sh\nset -eu\nout=\nurl=\nwrite_out=\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -o) out=$2; shift 2;;\n    -w|--write-out) write_out=$2; shift 2;;\n    -H|--max-time|--max-redirs|--proto|--proto-redir) shift 2;;\n    --fail|--location|--silent|--show-error) shift;;\n    *) url=$1; shift;;\n  esac\ndone\nprintf '%s\\n' "$url" >> "$BOOTSTRAP_CURL_LOG"\ncase "$url" in\n  https://github.com/${repository}/releases/download/*/*) file=\${url##*/};;\n  *) echo 'unexpected bootstrap URL' >&2; exit 1;;\nesac\ncp "$BOOTSTRAP_FIXTURES/$file" "$out"\neffective=\${BOOTSTRAP_CURL_EFFECTIVE:-$url}\ncase "$url" in https://github.com/*) effective=\${BOOTSTRAP_CURL_ASSET_EFFECTIVE:-$effective};; esac\nif [ -n "$write_out" ]; then printf '%s' "$effective"; fi\n`);
  chmodSync(wrapper, 0o700);
}

function renderTestBootstrap(root, version) {
  const path = join(root, 'bootstrap-spectre.sh');
  writeFileSync(path, renderBootstrapTemplate(template, version), { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function runBootstrap(root, version, args, extraEnv = {}) {
  const bin = join(root, 'bin');
  const env = {
    ...process.env,
    PATH: bin,
    HOME: join(root, 'home'),
    TMPDIR: join(root, 'tmp'),
    BOOTSTRAP_FIXTURES: join(root, 'fixtures'),
    BOOTSTRAP_INSTALL_ARGS: join(root, 'install-args.txt'),
    BOOTSTRAP_CURL_LOG: join(root, 'curl-urls.log'),
    ...extraEnv,
  };
  mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  const script = renderTestBootstrap(root, version);
  return spawnSync('/bin/bash', [script, ...args], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
}

function setup(root) {
  const bin = join(root, 'bin');
  const fixtures = join(root, 'fixtures');
  mkdirSync(bin, { recursive: true });
  mkdirSync(fixtures, { recursive: true });
  for (const tool of ['awk', 'bash', 'cp', 'gzip', 'mkdir', 'mktemp', 'rm', 'sha256sum', 'tar', 'uname', 'wc']) linkTool(bin, tool);
  fakeCurl(bin);
  return { bin, fixtures };
}

test('release build stages a package-version bootstrap and matching checksum sidecar', () => {
  const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  const stage = mkdtempSync(join(tmpdir(), 'spectre-bootstrap-render-'));
  try {
    const renderEnv = { ...process.env, SPECTRE_RELEASE_STAGE: stage };
    const rendered = spawnSync('npm', ['run', 'render:bootstrap'], { cwd: packageRoot, env: renderEnv, encoding: 'utf8' });
    assert.equal(rendered.status, 0, rendered.stderr);
    const scriptPath = join(stage, 'bootstrap-spectre.sh');
    const sidecarPath = `${scriptPath}.sha256`;
    const scriptBytes = readFileSync(scriptPath);
    assert.match(scriptBytes.toString('utf8'), new RegExp(`RELEASE_TAG='v${packageJson.version}'`));
    assert.equal(readFileSync(sidecarPath, 'utf8'), `${digest(scriptBytes)}  bootstrap-spectre.sh\n`);
    const rerender = spawnSync(process.execPath, [join(packageRoot, 'scripts/render-bootstrap.mjs'), stage], { cwd: packageRoot, encoding: 'utf8' });
    assert.notEqual(rerender.status, 0);
    assert.deepEqual(readFileSync(scriptPath), scriptBytes);
    assert.equal(readFileSync(sidecarPath, 'utf8'), `${digest(scriptBytes)}  bootstrap-spectre.sh\n`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test('stable bootstrap verifies its pinned archive and supports plugin and standalone modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-bootstrap-stable-'));
  try {
    const { fixtures, bin } = setup(root);
    const release = makeRelease(fixtures, '3.1.0');
    assert.equal(existsSync(join(bin, 'node')) || existsSync(join(bin, 'npm')) || existsSync(join(bin, 'omp')), false);
    const plugin = runBootstrap(root, '3.1.0', []);
    assert.equal(plugin.status, 0, plugin.stderr || plugin.stdout);
    assert.deepEqual(readFileSync(join(root, 'install-args.txt'), 'utf8').trim().split('\n'), ['--plugin', '--channel', 'stable']);
    const standalone = runBootstrap(root, '3.1.0', ['--standalone']);
    assert.equal(standalone.status, 0, standalone.stderr || standalone.stdout);
    assert.deepEqual(readFileSync(join(root, 'install-args.txt'), 'utf8').trim().split('\n'), ['--standalone', '--channel', 'stable']);
    const urls = readFileSync(join(root, 'curl-urls.log'), 'utf8');
    assert.ok(urls.includes(`/${release.archiveName}`));
    assert.ok(urls.includes(`/${release.sidecarName}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prerelease bootstrap uses its baked tag and enforces channel agreement', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-bootstrap-preview-'));
  try {
    const { fixtures } = setup(root);
    const release = makeRelease(fixtures, '3.1.0-rc.4');
    const preview = runBootstrap(root, '3.1.0-rc.4', ['--standalone']);
    assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    assert.deepEqual(readFileSync(join(root, 'install-args.txt'), 'utf8').trim().split('\n'), ['--standalone', '--channel', 'prerelease']);
    const stableMismatch = runBootstrap(root, '3.1.0-rc.4', ['--channel', 'stable']);
    assert.equal(stableMismatch.status, 2);
    assert.match(stableMismatch.stderr, /channel must match its release tag/);
    assert.ok(readFileSync(join(root, 'curl-urls.log'), 'utf8').includes(`/${release.archiveName}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrap verifies sidecars strictly before extraction and install', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-bootstrap-checksum-'));
  try {
    const { fixtures } = setup(root);
    const release = makeRelease(fixtures, '3.1.0');
    const valid = release.sidecar;
    const invalidCases = [
      { sidecar: `${'0'.repeat(64)}  ${release.archiveName}\n`, archiveDownloaded: true },
      { sidecar: valid + valid, archiveDownloaded: false },
      { sidecar: `${valid}additional\n`, archiveDownloaded: false },
    ];
    for (const { sidecar, archiveDownloaded } of invalidCases) {
      writeFileSync(release.sidecarPath, sidecar);
      writeFileSync(join(root, 'curl-urls.log'), '');
      const rejected = runBootstrap(root, '3.1.0', []);
      assert.equal(rejected.status, 2, rejected.stderr || rejected.stdout);
      assert.equal(existsSync(join(root, 'install-args.txt')), false);
      const urls = readFileSync(join(root, 'curl-urls.log'), 'utf8').trim().split('\n');
      assert.equal(urls.some(url => url.endsWith(`/${release.archiveName}`)), archiveDownloaded);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrap rejects untrusted redirect hosts and accepts official asset CDN', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-bootstrap-redirect-'));
  try {
    const { fixtures } = setup(root);
    makeRelease(fixtures, '3.1.0');
    const http = runBootstrap(root, '3.1.0', [], { BOOTSTRAP_CURL_EFFECTIVE: 'http://github.com/Geeboh/SPECTRE/releases/download/v3.1.0/file' });
    assert.equal(http.status, 2);
    assert.match(http.stderr, /trusted HTTPS host list/);
    const untrusted = runBootstrap(root, '3.1.0', [], { BOOTSTRAP_CURL_EFFECTIVE: 'https://example.invalid/file' });
    assert.equal(untrusted.status, 2);
    assert.match(untrusted.stderr, /trusted HTTPS host list/);
    const cdn = runBootstrap(root, '3.1.0', [], { BOOTSTRAP_CURL_ASSET_EFFECTIVE: 'https://release-assets.githubusercontent.com/assets/example' });
    assert.equal(cdn.status, 0, cdn.stderr || cdn.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrap refuses unsafe archive links and missing utilities', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-bootstrap-unsafe-'));
  try {
    const { fixtures, bin } = setup(root);
    makeRelease(fixtures, '3.1.0', { symlink: true });
    const unsafe = runBootstrap(root, '3.1.0', []);
    assert.equal(unsafe.status, 2);
    assert.match(unsafe.stderr, /archive paths, entry types, or expanded size are unsafe/);
    assert.equal(existsSync(join(root, 'install-args.txt')), false);
    const missingBin = join(root, 'empty-bin');
    mkdirSync(missingBin);
    const script = renderTestBootstrap(root, '3.1.0');
    const missing = spawnSync('/bin/bash', [script], { cwd: root, env: { PATH: missingBin, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp') }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /required utility unavailable: curl/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
