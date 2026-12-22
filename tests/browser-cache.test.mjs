import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managedBrowserCachePath } from '../src/browser-cache.mjs';
const packageManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const pinnedChromium = JSON.parse(readFileSync(new URL('../node_modules/playwright-core/browsers.json', import.meta.url), 'utf8')).browsers.find(browser => browser.name === 'chromium');


function cacheRecord(generation) {
  return {
    schemaVersion: 1,
    name: 'omp-spectre',
    resource: 'playwright-browser-cache',
    relativePath: 'browser-cache',
    ownerGeneration: generation,
    playwrightVersion: packageManifest.dependencies.playwright,
    chromiumRevision: String(pinnedChromium.revision),
    browserVersion: pinnedChromium.browserVersion,
  };
}

function writeCache(root, generation) {
  const cachePath = join(root, 'browser-cache');
  mkdirSync(cachePath, { recursive: true, mode: 0o700 });
  const record = cacheRecord(generation);
  writeFileSync(join(cachePath, '.spectre-browser-cache.json'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return { cachePath, record };
}

function activate(root, generation, record) {
  writeFileSync(join(root, '.spectre-generation.json'), JSON.stringify({ name: 'omp-spectre', generation, browserCache: record }), { mode: 0o444 });
}

function restoreBrowserPath(value) {
  if (value === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
  else process.env.PLAYWRIGHT_BROWSERS_PATH = value;
}

test('clean staged install and activation select only the generation-owned Chromium cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-browser-cache-first-'));
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  try {
    const generation = 'fresh-generation';
    const stageRoot = join(root, 'generations', `.stage-${generation}`);
    mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    const emptyStage = join(root, 'generations', '.stage-empty');
    mkdirSync(emptyStage, { recursive: true, mode: 0o700 });
    process.env.PLAYWRIGHT_BROWSERS_PATH = join(root, 'consumer-playwright-cache');
    assert.throws(() => managedBrowserCachePath(emptyStage), /refusing external browser cache/);
    rmSync(emptyStage, { recursive: true, force: true });
    const staged = writeCache(stageRoot, generation);
    process.env.PLAYWRIGHT_BROWSERS_PATH = staged.cachePath;
    assert.equal(managedBrowserCachePath(stageRoot), staged.cachePath);

    const installedRoot = join(root, 'generations', generation);
    renameSync(stageRoot, installedRoot);
    activate(installedRoot, generation, staged.record);
    process.env.PLAYWRIGHT_BROWSERS_PATH = join(root, 'consumer-playwright-cache');
    assert.equal(managedBrowserCachePath(installedRoot), join(installedRoot, 'browser-cache'));
  } finally {
    restoreBrowserPath(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('discarded update cache cannot replace the retained prior-generation cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-browser-cache-rollback-'));
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  try {
    const generations = join(root, 'generations');
    const oldRoot = join(generations, 'prior-generation');
    mkdirSync(oldRoot, { recursive: true, mode: 0o700 });
    const oldCache = writeCache(oldRoot, 'prior-generation');
    activate(oldRoot, 'prior-generation', oldCache.record);

    const nextId = 'candidate-generation';
    const stageRoot = join(generations, `.stage-${nextId}`);
    mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    const nextCache = writeCache(stageRoot, nextId);
    process.env.PLAYWRIGHT_BROWSERS_PATH = nextCache.cachePath;
    assert.equal(managedBrowserCachePath(stageRoot), nextCache.cachePath);

    const candidateRoot = join(generations, nextId);
    renameSync(stageRoot, candidateRoot);
    activate(candidateRoot, nextId, nextCache.record);
    assert.equal(managedBrowserCachePath(candidateRoot), join(candidateRoot, 'browser-cache'));
    rmSync(candidateRoot, { recursive: true, force: true });

    process.env.PLAYWRIGHT_BROWSERS_PATH = join(root, 'consumer-playwright-cache');
    assert.equal(managedBrowserCachePath(oldRoot), oldCache.cachePath);
    assert.ok(existsSync(join(oldCache.cachePath, '.spectre-browser-cache.json')));
  } finally {
    restoreBrowserPath(previous);
    rmSync(root, { recursive: true, force: true });
  }
});
