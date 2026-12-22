import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const registryModule = join(root, 'src', 'service-instance-registry.mjs');
const serviceScript = join(root, 'bin', 'spectre-service.mjs');
const fixture = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'spectre-registry-recovery-'));
  return { directory, stateHome: join(directory, 'state'), registryPath: join(directory, 'state', 'spectre', 'service-instances') };
};

async function staleReceipt(f) {
  await mkdir(f.registryPath, { recursive: true, mode: 0o700 });
  const stat = await lstat(f.registryPath);
  const receipt = {
    name: 'omp-spectre', resource: 'service-instance-registry', schemaVersion: 1,
    id: randomUUID(), device: String(Number(stat.dev) + 1), inode: String(stat.ino),
  };
  const bytes = Buffer.from(`${JSON.stringify(receipt)}\n`);
  const receiptPath = join(f.registryPath, '.spectre-service-registry.json');
  await writeFile(receiptPath, bytes, { mode: 0o600 });
  return { receiptPath, bytes };
}

async function inState(f, action) {
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = f.stateHome;
  try { return await action(); }
  finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
}

function command(f, args) {
  return spawnSync(process.execPath, [join(root, 'bin', 'spectre.mjs'), 'service-registry', ...args], {
    cwd: root, env: { ...process.env, XDG_STATE_HOME: f.stateHome }, encoding: 'utf8',
  });
}

async function listen(port = 0) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, resolve);
  });
  return server;
}

function serviceProcess(f) {
  const child = spawn(process.execPath, [serviceScript, '--port', '0', '--data', join(f.directory, 'active.db')], {
    env: { ...process.env, XDG_STATE_HOME: join(f.directory, 'other-state'), SPECTRE_OPERATOR_TOKEN: 'fixture-only-token' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { process: child, output: () => output, exit };
}

async function waitFor(predicate) {
  for (let count = 0; count < 100; count++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('timed out waiting for fixture service');
}

async function stop(child) {
  child.process.kill('SIGTERM');
  const result = await child.exit;
  assert.equal(result.code, 0, `fixture service exited ${result.code ?? result.signal}`);
}

test('supported CLI exposes guarded service-registry recovery', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const help = command(f, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /service-registry recover-empty/);
});

test('recovery privately backs up and quarantines only an empty device-mismatch receipt', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const stale = await staleReceipt(f);
  const registry = await import(registryModule);
  const report = await inState(f, () => registry.recoverEmptyServiceRegistry({ port: 0 }));
  assert.equal(report.status, 'recovered');
  assert.equal(report.backup_sha256, createHash('sha256').update(stale.bytes).digest('hex'));
  assert.deepEqual(await readFile(report.backup_path), stale.bytes);
  assert.deepEqual(await readFile(report.quarantine_path), stale.bytes);
  assert.deepEqual(await readdir(f.registryPath), ['.spectre-service-registry.json']);
  const backupStat = await lstat(report.backup_path);
  const quarantineStat = await lstat(report.quarantine_path);
  assert.equal(backupStat.mode & 0o077, 0);
  assert.equal(quarantineStat.mode & 0o077, 0);
  assert.equal((await inState(f, () => registry.inspectServiceRegistryOwnership())).status, 'verified');
});

test('recovery refuses extra registry data, active transactions, and ambiguous receipts unchanged', async t => {
  const registry = await import(registryModule);
  for (const kind of ['extra-file', 'transaction', 'wrong-inode']) {
    const f = await fixture();
    t.after(() => rm(f.directory, { recursive: true, force: true }));
    const stale = await staleReceipt(f);
    if (kind === 'extra-file') await writeFile(join(f.registryPath, 'instance.json'), '{}');
    if (kind === 'transaction') await writeFile(join(f.stateHome, 'spectre', 'lifecycle-journal.json'), '{}');
    if (kind === 'wrong-inode') {
      const content = JSON.parse((await readFile(stale.receiptPath)).toString('utf8'));
      content.inode = String(Number(content.inode) + 1);
      stale.bytes = Buffer.from(`${JSON.stringify(content)}\n`);
      await writeFile(stale.receiptPath, stale.bytes, { mode: 0o600 });
    }
    const reason = kind === 'extra-file' ? /not empty apart/ : kind === 'transaction' ? /transaction is active/ : /not an empty device-mismatch/;
    await assert.rejects(inState(f, () => registry.recoverEmptyServiceRegistry({ port: 0 })), reason);
    assert.deepEqual(await readFile(stale.receiptPath), stale.bytes);
    assert.deepEqual((await readdir(join(f.stateHome, 'spectre'))).filter(name => name.includes('.backup-') || name.includes('.quarantine-')), []);
  }
});

test('recovery refuses an occupied dashboard port without touching the receipt', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const stale = await staleReceipt(f);
  const server = await listen();
  try {
    const registry = await import(registryModule);
    await assert.rejects(inState(f, () => registry.recoverEmptyServiceRegistry({ port: server.address().port })), /is occupied/);
    assert.deepEqual(await readFile(stale.receiptPath), stale.bytes);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('recovery refuses an exact running SPECTRE service entrypoint', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const stale = await staleReceipt(f);
  const service = serviceProcess(f);
  t.after(async () => { if (service.process.exitCode === null) await stop(service).catch(() => {}); });
  await waitFor(() => service.output().includes('"status":"listening"'));
  try {
    const registry = await import(registryModule);
    await assert.rejects(inState(f, () => registry.recoverEmptyServiceRegistry({ port: 0 })), /unregistered SPECTRE service process is present/);
    assert.deepEqual(await readFile(stale.receiptPath), stale.bytes);
  } finally {
    if (service.process.exitCode === null) await stop(service);
  }
});
