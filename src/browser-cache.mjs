import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const CACHE_RECEIPT = '.spectre-browser-cache.json';

function validateRecord(record, generation) {
  if (!record || record.schemaVersion !== 1 || record.name !== 'omp-spectre' || record.resource !== 'playwright-browser-cache' ||
      record.relativePath !== 'browser-cache' || record.ownerGeneration !== generation ||
      !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(record.playwrightVersion ?? '') ||
      !/^\d+$/.test(record.chromiumRevision ?? '') ||
      !/^\d+\.\d+\.\d+\.\d+$/.test(record.browserVersion ?? '')) {
    throw new Error('SPECTRE managed browser cache receipt is invalid');
  }
  return record;
}

function verifyCache(root, expected) {
  const cachePath = join(root, 'browser-cache');
  const directory = lstatSync(cachePath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || (directory.mode & 0o077)) {
    throw new Error('SPECTRE managed browser cache permissions are invalid');
  }
  const receiptPath = join(cachePath, CACHE_RECEIPT);
  const receiptInfo = lstatSync(receiptPath);
  if (!receiptInfo.isFile() || receiptInfo.isSymbolicLink() || receiptInfo.uid !== process.getuid() || (receiptInfo.mode & 0o077)) {
    throw new Error('SPECTRE managed browser cache receipt permissions are invalid');
  }
  const receipt = validateRecord(JSON.parse(readFileSync(receiptPath, 'utf8')), expected.ownerGeneration);
  if (Object.keys(receipt).sort().join(',') !== Object.keys(expected).sort().join(',') ||
      Object.keys(expected).some(key => receipt[key] !== expected[key])) {
    throw new Error('SPECTRE managed browser cache receipt does not match its generation');
  }
  return cachePath;
}

export function managedBrowserCachePath(packageRoot) {
  const root = resolve(packageRoot);
  const markerPath = join(root, '.spectre-generation.json');
  if (!existsSync(markerPath)) {
    const stageGeneration = basename(root).startsWith('.stage-') ? basename(root).slice('.stage-'.length) : null;
    const stagedCache = join(root, 'browser-cache');
    if (process.env.PLAYWRIGHT_BROWSERS_PATH && resolve(process.env.PLAYWRIGHT_BROWSERS_PATH) === stagedCache && existsSync(join(stagedCache, CACHE_RECEIPT))) {
      const receipt = validateRecord(JSON.parse(readFileSync(join(stagedCache, CACHE_RECEIPT), 'utf8')), stageGeneration);
      return verifyCache(root, receipt);
    }
    if (basename(dirname(root)) === 'generations') throw new Error('installed SPECTRE generation marker is missing; refusing external browser cache');
    return null;
  }
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  if (marker.name !== 'omp-spectre' || typeof marker.generation !== 'string' || !marker.generation) {
    throw new Error('SPECTRE generation marker is invalid');
  }
  const expected = validateRecord(marker.browserCache, marker.generation);
  return verifyCache(root, expected);
}
