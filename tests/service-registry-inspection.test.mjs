import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const source = new URL('../src/service-instance-registry.mjs', import.meta.url).href;

test('service inventory does not create an empty registry as a side effect', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spectre-registry-inspection-'));
  try {
    const stateHome = join(directory, 'state');
    const registry = join(stateHome, 'spectre', 'service-instances');
    const script = `import(${JSON.stringify(source)}).then(async ({ inspectServiceInstances }) => console.log(JSON.stringify(await inspectServiceInstances()))).catch(error => { console.error(error); process.exitCode = 1; });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: join(directory, 'home'), XDG_STATE_HOME: stateHome },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { instances: [], unfenced: [] });
    assert.equal(existsSync(registry), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
