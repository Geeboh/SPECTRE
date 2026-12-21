import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..');

test('uninstall preserves and reports unreceipted partial-install artifacts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spectre-partial-install-'));
  try {
    const home = join(directory, 'home');
    const dataHome = join(directory, 'data');
    const stateHome = join(directory, 'state');
    const partial = join(dataHome, 'spectre', 'generations', '.stage-interrupted');
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'package.json'), '{"name":"omp-spectre"}');

    const bin = join(directory, 'bin');
    mkdirSync(bin);
    const omp = join(bin, 'omp');
    writeFileSync(omp, '#!/bin/sh\n[ "$1 $2" = "plugin list" ] || exit 2\nprintf \'{"npm":[],"marketplace":[]}\\n\'\n');
    chmodSync(omp, 0o700);

    const result = spawnSync(process.execPath, [join(root, 'bin', 'spectre.mjs'), 'uninstall', '--keep-data', '--json'], {
      cwd: directory,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_DATA_HOME: dataHome, XDG_STATE_HOME: stateHome },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(partial), true);
    const report = JSON.parse(result.stdout);
    assert.equal(report.diagnostic.result, 'no_owned_installation');
    assert.deepEqual(report.retained_resources.find(resource => resource.path === partial), {
      path: partial,
      ownership: 'unverified',
      state: 'retained',
      reason: 'not named by the active lifecycle receipt; preserved without inspection',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
