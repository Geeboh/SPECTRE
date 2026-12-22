import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
const root = resolve(import.meta.dirname, '..');
const adapter = resolve(root, 'bin/spectre.mjs');
const runner = resolve(root, 'src/spectre-qa.mjs');
const packageVersion = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;

function call(file, args, cwd) {
  return spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8' });
}

function project() {
  const root = mkdtempSync(join(tmpdir(), 'spectre-compat-'));
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"name":"compat-fixture","private":true}');
  writeFileSync(join(root, 'playwright.config.js'), 'export default {};\n');
  writeFileSync(join(root, 'node_modules/.bin/playwright'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  chmodSync(join(root, 'node_modules/.bin/playwright'), 0o755);
  return root;
}

test('M1 compatibility adapter preserves version and doctor results', () => {
  const root = project();
  try {
    const version = call(adapter, ['version'], root);
    assert.equal(version.status, 0);
    assert.equal(version.stdout, `SPECTRE v${packageVersion}; qa_engine=v${packageVersion}\n`);

    const doctor = call(adapter, ['doctor'], root);
    const legacyDoctor = call(runner, ['doctor'], root);
    assert.equal(doctor.status, legacyDoctor.status);
    const actual = JSON.parse(doctor.stdout);
    const expected = JSON.parse(legacyDoctor.stdout);
    for (const field of ['runnerVersion', 'root', 'packageJsonPresent', 'packageManager', 'playwrightInstalled', 'configPresent', 'git', 'cpu', 'suggestedWorkers']) assert.deepEqual(actual[field], expected[field]);
    assert.deepEqual(actual.capabilities, expected.capabilities);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('M1 compatibility adapter maps test planning to the v2 runner', () => {
  const root = project();
  try {
    const adapted = call(adapter, ['test', '--profile', 'quick', '--browser', 'chromium', '--dry-run'], root);
    const legacy = call(runner, ['run', '--profile', 'quick', '--browser', 'chromium', '--dry-run'], root);
    assert.equal(adapted.status, legacy.status);
    assert.deepEqual(JSON.parse(adapted.stdout), JSON.parse(legacy.stdout));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
