import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('archive and global skill install expose only SPECTRE-owned active entrypoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectre-package-surface-'));
  try {
    const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], { cwd: root, encoding: 'utf8' }))[0];
    const archive = join(dir, packed.filename);
    const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
    assert.ok(members.includes('package/bin/spectre.mjs'));
    assert.ok(members.includes('package/bin/spectre-registry.mjs'));
    assert.ok(members.includes('package/src/service-instance-registry.mjs'));
    assert.ok(members.includes('package/src/browser-cache.mjs'));
    assert.ok(members.includes('package/skills/spectre/SKILL.md'));
    assert.ok(members.includes('package/docs/release-3.0.0-rc.4.md'));
    assert.ok(members.includes('package/docs/release-3.0.0.md'));
    assert.ok(members.includes('package/docs/rfcs/SPECTRE-LIVE-LAB.md'));
    assert.ok(members.includes('package/docs/rfcs/SPECTRE-ZERO-FRICTION-LIFECYCLE.md'));
    assert.ok(members.includes('package/docs/rfcs/SPECTRE-MODEL-INDEPENDENT-SELFTEST.md'));
    assert.ok(members.includes('package/docs/release-lifecycle.md'));
    assert.ok(members.includes('package/CHANGELOG.md'));
    assert.ok(!members.some(member => /^package\/(?:skills\/playwright-fast\/|bin\/pw-smart\.mjs$)/.test(member)));
    assert.deepEqual(Object.keys(manifest.bin), ['spectre']);
    assert.equal(manifest.dependencies.playwright, '1.65.2');
    assert.equal(manifest.devDependencies['@playwright/test'], '1.65.2');

    const home = join(dir, 'home');
    const oldUserSkill = join(home, '.omp', 'agent', 'skills', 'playwright-fast', 'SKILL.md');
    mkdirSync(join(home, '.omp', 'agent', 'skills', 'playwright-fast'), { recursive: true });
    writeFileSync(oldUserSkill, 'user-owned skill');
    execFileSync('bash', [join(root, 'install.sh'), '--global-skill'], { cwd: root, env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.ok(existsSync(join(home, '.omp', 'agent', 'skills', 'spectre', 'SKILL.md')));
    assert.equal(readFileSync(oldUserSkill, 'utf8'), 'user-owned skill');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
