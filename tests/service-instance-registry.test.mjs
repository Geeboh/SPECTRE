import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceModule = join(root, 'src', 'service-instance-registry.mjs');
const scriptName = 'spectre-service.mjs';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'spectre-registry-'));
  const env = { ...process.env, XDG_STATE_HOME: join(directory, 'state') };
  return { directory, env, registry: join(env.XDG_STATE_HOME, 'spectre', 'service-instances') };
}

function child(source, { env, args = [] }) {
  const childProcess = spawn(process.execPath, ['--input-type=module', '-e', source, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  childProcess.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const exit = new Promise(resolve => childProcess.once('exit', (code, signal) => resolve({ code, signal })));
  return { process: childProcess, output: () => output, exit };
}

async function waitFor(predicate) {
  for (let count = 0; count < 100; count++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('timed out waiting for subprocess state');
}

async function stop(childProcess) {
  childProcess.process.kill('SIGTERM');
  const result = await childProcess.exit;
  if (result.code !== 0) throw new Error(`child exited ${result.code ?? result.signal}`);
}

async function inspect(f, registry) {
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = f.env.XDG_STATE_HOME;
  try { return await registry.inspectServiceInstances(); }
  finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
}

test('service registry receipt only proves a newly created, empty registry', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const registry = await import(sourceModule);
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = f.env.XDG_STATE_HOME;
  try {
    const unregister = await registry.registerServiceInstance({ dataPath: join(f.directory, 'state.db'), serviceName: 'spectre-service.mjs' });
    assert.equal(registry.inspectServiceRegistryOwnership().status, 'unverified');
    await unregister();
    assert.equal(registry.inspectServiceRegistryOwnership().status, 'verified');
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test('pre-existing service registry without a receipt stays unverified', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  await mkdir(f.registry, { recursive: true, mode: 0o700 });
  await writeFile(join(f.registry, 'operator-data.json'), '{}');
  const registry = await import(sourceModule);
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = f.env.XDG_STATE_HOME;
  try {
    await assert.rejects(
      registry.registerServiceInstance({ dataPath: join(f.directory, 'state.db'), serviceName: 'spectre-service.mjs' }),
      /ownership receipt is invalid/,
    );
    assert.equal(registry.inspectServiceRegistryOwnership().status, 'unverified');
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});
test('tracks multiple custom database paths and removes rows on graceful shutdown', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const source = `import { registerServiceInstance } from ${JSON.stringify(sourceModule)};\nconst unregister = await registerServiceInstance({ dataPath: process.argv[1], serviceName: 'spectre-service.mjs' });\nconsole.log('ready');\nsetInterval(() => {}, 1000);\nprocess.once('SIGTERM', async () => { await unregister(); process.exit(0); });`;
  const a = child(source, { env: f.env, args: [join(f.directory, 'one.db')] });
  const b = child(source, { env: f.env, args: [join(f.directory, 'two.db')] });
  await waitFor(() => a.output().includes('ready') && b.output().includes('ready'));
  const registry = await import(sourceModule);
  const active = await inspect(f, registry);
  assert.deepEqual(active.instances.map(row => row.dataPath).sort(), [join(f.directory, 'one.db'), join(f.directory, 'two.db')].sort());
  assert.equal(active.instances.every(row => row.generation === null && row.protocolVersion === registry.SERVICE_INSTANCE_PROTOCOL), true);
  await stop(a);
  await stop(b);
  assert.deepEqual((await inspect(f, registry)).instances, []);
});

test('uses installed generation identity and removes crashed or PID-reused records safely', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const copiedRoot = join(f.directory, 'installed');
  await mkdir(join(copiedRoot, 'src'), { recursive: true });
  await writeFile(join(copiedRoot, '.spectre-generation.json'), JSON.stringify({ name: 'omp-spectre', generation: 'test-generation' }));
  const copiedModule = join(copiedRoot, 'src', 'service-instance-registry.mjs');
  await writeFile(copiedModule, await readFile(sourceModule));
  await writeFile(join(copiedRoot, 'src', 'service-update-gate.mjs'), await readFile(join(root, 'src', 'service-update-gate.mjs')));
  await writeFile(join(copiedRoot, 'src', 'dashboard-auth.mjs'), await readFile(join(root, 'src', 'dashboard-auth.mjs')));
  const crashScript = `import { registerServiceInstance } from ${JSON.stringify(copiedModule)}; await registerServiceInstance({ dataPath: process.argv[1], serviceName: 'spectre-service.mjs' }); console.log('ready'); setInterval(() => {}, 1000);`;
  const crashed = child(crashScript, { env: f.env, args: [join(f.directory, 'crash.db')] });
  await waitFor(() => crashed.output().includes('ready'));
  const registry = await import(sourceModule);
  const registered = await inspect(f, registry);
  assert.equal(registered.instances[0].generation, 'test-generation');
  crashed.process.kill('SIGKILL');
  await new Promise(resolve => crashed.process.once('exit', resolve));
  assert.deepEqual((await inspect(f, registry)).instances, []);

  await mkdir(f.registry, { recursive: true, mode: 0o700 });
  const selfStart = (await readFile(`/proc/${process.pid}/stat`, 'utf8')).slice();
  const close = selfStart.lastIndexOf(')');
  const actualStart = selfStart.slice(close + 2).trim().split(/\s+/)[19];
  const replacement = { protocolVersion: registry.SERVICE_INSTANCE_PROTOCOL, serviceName: scriptName, dataPath: join(f.directory, 'pid-reuse.db'), generation: null, pid: process.pid, starttime: String(BigInt(actualStart) + 1n) };
  const record = join(f.registry, 'replacement.json');
  await writeFile(record, JSON.stringify(replacement), { mode: 0o600 });
  await inspect(f, registry);
  await assert.rejects(readFile(record), { code: 'ENOENT' });
});

test('ignores unrelated Node processes and reports an unregistered old service separately', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const unrelated = child('setInterval(() => {}, 1000)', { env: f.env });
  const oldScript = join(f.directory, scriptName);
  await writeFile(oldScript, 'setInterval(() => {}, 1000);');
  const old = spawn(process.execPath, [oldScript], { env: f.env, stdio: 'ignore' });
  t.after(() => { unrelated.process.kill('SIGTERM'); old.kill('SIGTERM'); });
  await waitFor(async () => {
    const result = await inspect(f, await import(sourceModule));
    return result.unfenced.some(row => row.pid === old.pid);
  });
  const result = await inspect(f, await import(sourceModule));
  assert.deepEqual(result.instances, []);
  assert.equal(result.unfenced.some(row => row.pid === unrelated.process.pid), false);
  assert.deepEqual(result.unfenced.find(row => row.pid === old.pid), {
    pid: old.pid,
    starttime: result.unfenced.find(row => row.pid === old.pid).starttime,
    serviceName: scriptName,
    reason: 'missing-current-protocol-registry-record',
  });
});

test('serializes service registration behind a lifecycle update gate', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const gateModule = new URL('../src/service-update-gate.mjs', import.meta.url).href;
  const update = child(`import { withServiceUpdateGate } from ${JSON.stringify(gateModule)}; await withServiceUpdateGate(async () => { console.log('locked'); await new Promise(resolve => setTimeout(resolve, 300)); console.log('released'); });`, { env: f.env });
  t.after(() => update.process.kill('SIGTERM'));
  await waitFor(() => update.output().includes('locked'));
  const start = child(`import { registerServiceInstance } from ${JSON.stringify(sourceModule)}; const unregister = await registerServiceInstance({ dataPath: process.argv[1], serviceName: 'spectre-service.mjs' }); await unregister(); console.log('registered');`, { env: f.env, args: [join(f.directory, 'state.db')] });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(start.output().includes('registered'), false);
  await waitFor(() => update.output().includes('released') && start.output().includes('registered'));
  const exit = await start.exit;
  assert.equal(exit.code, 0);
});

test('service launcher registers before listening and unregisters after shutdown', async t => {
  const f = await fixture();
  let service;
  let serviceExit;
  t.after(async () => {
    if (service && service.exitCode === null) {
      service.kill('SIGTERM');
      await serviceExit;
    }
    await rm(f.directory, { recursive: true, force: true });
  });
  const dataPath = join(f.directory, 'custom.db');
  service = spawn(process.execPath, [join(root, 'bin', 'spectre-service.mjs'), '--port', '0', '--data', dataPath], {
    env: { ...f.env, SPECTRE_OPERATOR_TOKEN: 'test-token' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serviceExit = new Promise(resolve => service.once('exit', (code, signal) => resolve({ code, signal })));
  let output = '';
  service.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  await waitFor(() => output.includes('"status":"listening"'));
  const registry = await import(sourceModule);
  const started = await inspect(f, registry);
  assert.equal(started.instances.length, 1);
  assert.equal(started.instances[0].serviceName, 'spectre-service.mjs');
  assert.equal(started.instances[0].dataPath, dataPath);
  service.kill('SIGTERM');
  const exitCode = await serviceExit;
  assert.equal(exitCode.code, 0);
  service = null;
  assert.deepEqual((await inspect(f, registry)).instances, []);
});
