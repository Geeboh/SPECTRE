import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '../scripts/spectre-node-bootstrap.sh');

function linkTools(directory, names) {
  mkdirSync(directory, { recursive: true });
  for (const name of names) {
    const target = process.env.PATH.split(':').map(path => join(path, name)).find(path => existsSync(path));
    assert.ok(target, `missing host tool ${name}`);
    symlinkSync(target, join(directory, name));
  }
}

test('uses compatible Node without creating an owned runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-node-bootstrap-'));
  const tools = join(root, 'bin');
  try {
    linkTools(tools, ['uname', 'npm']);
    symlinkSync(process.execPath, join(tools, 'node'));
    const result = spawnSync('/bin/bash', [script], {
      cwd: root,
      env: { ...process.env, HOME: root, XDG_DATA_HOME: join(root, 'data'), PATH: tools },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), join(tools, 'node'));
    assert.equal(existsSync(join(root, 'data', 'spectre')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses an unowned runtime directory without overwriting it', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-node-bootstrap-'));
  const tools = join(root, 'bin');
  const runtime = join(root, 'data', 'spectre', 'runtimes', 'node-v26.15.0-x64');
  try {
    linkTools(tools, ['uname', 'curl', 'sha256sum', 'tar', 'grep', 'mktemp', 'mkdir', 'mv', 'rm', 'rmdir']);
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, 'unowned'), 'keep');
    const result = spawnSync('/bin/bash', [script], {
      cwd: root,
      env: { ...process.env, HOME: root, XDG_DATA_HOME: join(root, 'data'), PATH: tools },
      encoding: 'utf8'
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing unowned or invalid runtime path/);
    assert.equal(existsSync(join(runtime, 'unowned')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('rejects unsupported platforms without creating a runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-node-bootstrap-'));
  const tools = join(root, 'bin');
  const data = join(root, 'data');
  try {
    linkTools(tools, ['uname']);
    rmSync(join(tools, 'uname'));
    writeFileSync(join(tools, 'uname'), '#!/bin/sh\nprintf "Darwin\\n"\n', { mode: 0o755 });
    const result = spawnSync('/bin/bash', [script], {
      cwd: root,
      env: { ...process.env, HOME: root, XDG_DATA_HOME: data, PATH: tools },
      encoding: 'utf8'
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /requires Linux x64 or arm64/);
    assert.equal(existsSync(join(data, 'spectre')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('removes staging state after an offline runtime download failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-node-bootstrap-'));
  const tools = join(root, 'bin');
  const runtimeParent = join(root, 'data', 'spectre', 'runtimes');
  try {
    linkTools(tools, ['uname', 'curl', 'sha256sum', 'tar', 'grep', 'mktemp', 'mkdir', 'mv', 'rm', 'rmdir']);
    rmSync(join(tools, 'curl'));
    writeFileSync(join(tools, 'curl'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
    const result = spawnSync('/bin/bash', [script], {
      cwd: root,
      env: { ...process.env, HOME: root, XDG_DATA_HOME: join(root, 'data'), PATH: tools },
      encoding: 'utf8'
    });
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(runtimeParent, '.node-bootstrap-lock')), false);
    assert.deepEqual(readdirSync(runtimeParent), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('provisions pinned Node without system node or npm', { skip: process.env.SPECTRE_TEST_NODE_BOOTSTRAP !== '1' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-node-bootstrap-'));
  const tools = join(root, 'bin');
  try {
    linkTools(tools, ['uname', 'curl', 'sha256sum', 'tar', 'xz', 'grep', 'mktemp', 'mkdir', 'mv', 'rm', 'rmdir']);
    const env = { ...process.env, HOME: root, XDG_DATA_HOME: join(root, 'data'), PATH: tools };
    const first = spawnSync('/bin/bash', [script], { cwd: root, env, encoding: 'utf8', timeout: 180_000 });
    assert.equal(first.status, 0, first.stderr);
    const nodePath = first.stdout.trim();
    assert.equal(nodePath.startsWith(join(root, 'data', 'spectre', 'runtimes')), true);
    assert.equal(spawnSync(nodePath, ['--version'], { encoding: 'utf8' }).stdout.trim(), 'v26.15.0');
    const second = spawnSync('/bin/bash', [script], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout.trim(), nodePath);
    assert.equal(existsSync(join(root, 'data', 'spectre', 'runtimes', 'node-v26.15.0-x64', '.spectre-node-runtime')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('retained immutable archive is reused across separate runtime installations, without curl', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-reuse-'));
  const tools = join(root, 'bin');
  try {
    linkTools(tools, ['uname', 'curl', 'sha256sum', 'tar', 'xz', 'grep', 'mktemp', 'mkdir', 'mv', 'rm', 'rmdir', 'stat', 'ln', 'chmod', 'cp']);
    const fixture = join(root, 'fixture');
    mkdirSync(join(fixture, 'node-fixture', 'bin'), { recursive: true });
    writeFileSync(join(fixture, 'node-fixture', 'bin', 'node'), '#!/bin/sh\necho v26.15.0\n', { mode: 0o755 });
    writeFileSync(join(fixture, 'node-fixture', 'bin', 'npm'), '#!/bin/sh\necho 11.0.0\n', { mode: 0o755 });
    const archive = join(root, 'fixture.tar.xz');
    const tar = spawnSync('tar', ['-cJf', archive, '-C', fixture, 'node-fixture']);
    assert.equal(tar.status, 0, String(tar.stderr));
    const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const candidate = join(root, 'bootstrap.sh');
    // Only replace the release checksum in the synthetic offline fixture.
    writeFileSync(candidate, readFileSync(script, 'utf8').replace(/NODE_SHA256=[0-9a-f]{64}/g, 'NODE_SHA256=' + hash));
    const count = join(root, 'network-count');
    rmSync(join(tools, 'curl'));
    writeFileSync(join(tools, 'curl'), '#!/bin/sh\nprintf "download\\n" >> "$MOCK_COUNT"\nwhile [ "$1" != -o ]; do shift; done\ncp "$MOCK_ARCHIVE" "$2"\n', { mode: 0o755 });
    const store = join(root, 'store');
    const base = { ...process.env, HOME: root, PATH: tools, EMBERCACHE_RESOURCE_ROOT: store, MOCK_COUNT: count, MOCK_ARCHIVE: archive };
    const first = spawnSync('/bin/bash', [candidate], { cwd: root, env: { ...base, XDG_DATA_HOME: join(root, 'data-one') }, encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /retained pinned Node archive/);
    const object = join(store, 'objects', hash.slice(0, 2), hash);
    assert.equal(createHash('sha256').update(readFileSync(object)).digest('hex'), hash);
    rmSync(join(tools, 'curl'));
    writeFileSync(join(tools, 'curl'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const second = spawnSync('/bin/bash', [candidate], { cwd: root, env: { ...base, XDG_DATA_HOME: join(root, 'data-two') }, encoding: 'utf8' });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /verified retained Node archive; no download/);
    assert.ok(existsSync(second.stdout.trim()));
    assert.equal(readFileSync(count, 'utf8').trim(), 'download');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
