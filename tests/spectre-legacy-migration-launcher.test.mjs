import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

test('legacy migration installs the recorded public spectre launcher', () => {
  const home = process.env.HOME;
  assert.ok(home, 'isolated HOME must be set');
  const stateHome = process.env.XDG_STATE_HOME || join(home, '.local', 'state');
  const manifestPath = join(stateHome, 'spectre', 'lifecycle.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(existsSync(join(stateHome, 'spectre', 'lifecycle-journal.json')), false, 'successful migration removes its recovery journal');
  const launcher = join(home, '.local', 'bin', 'spectre');

  assert.equal(manifest.cli?.path, launcher, 'manifest names the user-facing launcher');
  assert.match(manifest.packageSha256, /^[a-f0-9]{64}$/, 'receipt includes package identity');
  const info = lstatSync(launcher);
  assert.ok(info.isFile() && !info.isSymbolicLink(), 'launcher is an owned regular file');
  assert.notEqual(info.mode & 0o111, 0, 'launcher is executable');
  assert.equal(createHash('sha256').update(readFileSync(launcher)).digest('hex'), manifest.cli.sha256);

  const project = process.env.SPECTRE_TEST_PROJECT;
  assert.ok(project, 'isolated project root must be set');
  const path = `${dirname(launcher)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`;
  const result = spawnSync('spectre', ['version'], {
    cwd: project,
    env: { ...process.env, PATH: path },
    encoding: 'utf8'
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`SPECTRE v${manifest.version.replaceAll('.', '\\.')}`));
});
