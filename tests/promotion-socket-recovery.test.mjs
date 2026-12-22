import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'bin', 'spectre.mjs');

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'spectre-promotion-socket-'));
  const configPath = join(directory, 'dashboard-auth.json');
  const key = createHash('sha256').update(resolve(configPath)).digest('hex').slice(0, 24);
  const runtimeDirectory = join(directory, `spectre-${process.getuid()}`);
  await mkdir(runtimeDirectory, { mode: 0o700 });
  return { directory, configPath, runtimeDirectory, socketPath: join(runtimeDirectory, `promotion-${key}.sock`) };
}

function startSocket(path) {
  const code = `import net from 'node:net'; import fs from 'node:fs'; process.umask(0o077); const server=net.createServer(); server.listen(process.argv[1],()=>{fs.chmodSync(process.argv[1],0o600);console.log('ready')}); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, path], { stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { process: child, output: () => output, exit };
}

async function waitReady(server) {
  for (let count = 0; count < 100; count++) {
    if (server.output().includes('ready')) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('fixture promotion socket did not become ready');
}

function recover(f) {
  return spawnSync(process.execPath, [cli, 'dashboard', '--recover-stale-promotion-socket', '--config', f.configPath], {
    cwd: root, env: { ...process.env, TMPDIR: f.directory }, encoding: 'utf8',
  });
}

async function cleanup(f, server) {
  if (server?.process.exitCode === null) {
    server.process.kill('SIGTERM');
    await server.exit;
  }
  await rm(f.directory, { recursive: true, force: true });
}

test('supported recovery quarantines only the stale owner-only promotion socket', async t => {
  const f = await fixture();
  let server = startSocket(f.socketPath);
  t.after(() => cleanup(f, server));
  await waitReady(server);
  server.process.kill('SIGKILL');
  await server.exit;
  const before = await lstat(f.socketPath);
  const result = recover(f);
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'quarantined');
  assert.equal(report.uid, process.getuid());
  assert.equal(report.mode, '600');
  assert.equal(report.device, String(before.dev));
  assert.equal(report.inode, String(before.ino));
  await assert.rejects(lstat(f.socketPath), { code: 'ENOENT' });
  const quarantine = await lstat(report.quarantine_path);
  assert.equal(quarantine.isSocket(), true);
  assert.equal(quarantine.dev, before.dev);
  assert.equal(quarantine.ino, before.ino);
  assert.deepEqual((await readdir(f.runtimeDirectory)).filter(name => name.startsWith('promotion-') && !name.endsWith('.sock')), [report.quarantine_path.split('/').at(-1)]);
});

test('supported recovery refuses an active promotion socket unchanged', async t => {
  const f = await fixture();
  const server = startSocket(f.socketPath);
  t.after(() => cleanup(f, server));
  await waitReady(server);
  const before = await lstat(f.socketPath);
  const result = recover(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /promotion socket path is already active/);
  const after = await lstat(f.socketPath);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.deepEqual((await readdir(f.runtimeDirectory)).filter(name => name.includes('.stale-')), []);
});
