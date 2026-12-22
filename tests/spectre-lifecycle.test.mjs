import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const spectre = resolve(root, 'bin/spectre.mjs');

function run(cwd, args, env = {}) {
  return spawnSync(process.execPath, [spectre, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

test('update check is read-only and apply keeps a rollback backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectre-lifecycle-'));
  try {
    const oldVersion = join(dir, 'old');
    const staged = join(dir, 'staged');
    const target = join(dir, 'active');
    mkdirSync(oldVersion);
    mkdirSync(staged);
    writeFileSync(join(oldVersion, 'version'), 'old');
    mkdirSync(join(oldVersion, 'bin'));
    mkdirSync(join(oldVersion, 'skills', 'playwright-fast'), { recursive: true });
    writeFileSync(join(oldVersion, 'bin', 'pw-smart.mjs'), 'legacy wrapper');
    writeFileSync(join(oldVersion, 'skills', 'playwright-fast', 'SKILL.md'), 'legacy skill');
    writeFileSync(join(staged, 'version'), 'new');
    symlinkSync(oldVersion, target);
    const before = readFileSync(join(oldVersion, 'version'), 'utf8');
    const checked = run(dir, ['update', '--check', '--source', staged, '--target', target]);
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /ready/);
    assert.equal(readFileSync(join(oldVersion, 'version'), 'utf8'), before);
    const applied = run(dir, ['update', '--apply', '--source', staged, '--target', target, '--json']);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(readFileSync(join(target, 'version'), 'utf8'), 'new');
    assert.equal(readFileSync(join(`${target}.backup`, 'version'), 'utf8'), 'old');
    assert.equal(existsSync(join(target, 'bin', 'pw-smart.mjs')), false);
    assert.equal(existsSync(join(target, 'skills', 'playwright-fast')), false);
    assert.equal(readFileSync(join(`${target}.backup`, 'bin', 'pw-smart.mjs'), 'utf8'), 'legacy wrapper');
    assert.equal(readFileSync(join(`${target}.backup`, 'skills', 'playwright-fast', 'SKILL.md'), 'utf8'), 'legacy skill');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed activation restores the prior plugin pointer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectre-lifecycle-'));
  try {
    const oldVersion = join(dir, 'old');
    const staged = join(dir, 'staged');
    const target = join(dir, 'active');
    mkdirSync(oldVersion);
    mkdirSync(staged);
    writeFileSync(join(oldVersion, 'version'), 'old');
    writeFileSync(join(staged, 'version'), 'new');
    symlinkSync(oldVersion, target);
    const failed = run(dir, ['update', '--apply', '--source', staged, '--target', target], { SPECTRE_TEST_FAIL_ACTIVATION: '1' });
    assert.notEqual(failed.status, 0);
    assert.equal(readFileSync(join(target, 'version'), 'utf8'), 'old');
    assert.equal(existsSync(`${target}.backup`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('public update rejects incompatible candidates before lifecycle state changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectre-update-contract-'));
  const home = join(dir, 'home');
  const source = join(dir, 'candidate');
  mkdirSync(home);
  mkdirSync(join(source, 'bin'), { recursive: true });
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const marker = join(dir, 'incoming-code-ran');
    writeFileSync(join(source, 'bin', 'spectre.mjs'), `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`);
    writeFileSync(join(source, 'package-lock.json'), readFileSync(join(root, 'package-lock.json')));
    const env = { HOME: home, XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data'), XDG_STATE_HOME: join(dir, 'state') };

    manifest.spectre.updateContract.platform = 'linux-arm64';
    writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
    const platform = run(dir, ['update', '--source', source], env);
    assert.notEqual(platform.status, 0);
    assert.match(platform.stderr, /no compatible SPECTRE update contract/);

    manifest.spectre.updateContract.platform = 'linux-x64';
    manifest.spectre.updateContract.minimumLauncherVersion = '3.0.0-rc.5';
    writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
    const launcher = run(dir, ['update', '--source', source], env);
    assert.notEqual(launcher.status, 0);
    assert.match(launcher.stderr, /requires SPECTRE launcher 3\.0\.0-rc\.5 or later/);
    assert.equal(existsSync(join(dir, 'state', 'spectre', 'lifecycle.json')), false);
    manifest.spectre.updateContract.minimumLauncherVersion = '3.0.0-rc.4';
    writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
    const lockFile = join(source, 'package-lock.json');
    writeFileSync(lockFile, `${readFileSync(lockFile, 'utf8')}\n`);
    const tampered = run(dir, ['update', '--source', source], env);
    assert.notEqual(tampered.status, 0);
    assert.match(tampered.stderr, /candidate package lockfile digest does not match its update contract/);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keep-data uninstall retains data and purge needs exact confirmation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectre-lifecycle-'));
  try {
    const home = join(dir, 'home');
    const stateHome = join(dir, 'state');
    const data = join(stateHome, 'spectre', 'state.db');
    mkdirSync(home);
    mkdirSync(join(stateHome, 'spectre'), { recursive: true });
    const isolatedEnv = { HOME: home, XDG_STATE_HOME: stateHome, OMP_PROFILE: 'spectre-lifecycle-purge' };
    writeFileSync(data, 'state');
    const kept = run(dir, ['uninstall', '--keep-data'], isolatedEnv);
    assert.equal(kept.status, 0, kept.stderr);
    assert.equal(readFileSync(data, 'utf8'), 'state');
    const rejected = run(dir, ['uninstall', '--purge', '--confirm', 'PURGE'], isolatedEnv);
    assert.notEqual(rejected.status, 0);
    assert.equal(lstatSync(data).isFile(), true);
    const purged = run(dir, ['uninstall', '--purge', '--confirm', 'PURGE SPECTRE DATA'], isolatedEnv);
    assert.equal(purged.status, 0, purged.stderr);
    assert.equal(existsSync(data), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
