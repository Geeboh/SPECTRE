import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const marker = '@@SPECTRE_RELEASE_TAG@@';
const supportedVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function renderBootstrapTemplate(template, version) {
  if (typeof version !== 'string' || !supportedVersion.test(version)) {
    throw new Error('SPECTRE bootstrap release version must use MAJOR.MINOR.PATCH[-identifiers] without build metadata');
  }
  const first = template.indexOf(marker);
  if (first < 0 || template.indexOf(marker, first + marker.length) >= 0) {
    throw new Error('SPECTRE bootstrap release tag marker is missing or duplicated');
  }
  return template.replace(marker, `v${version}`);
}

export function stageBootstrapRelease(outputDirectory) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const template = readFileSync(join(root, 'bootstrap-spectre.sh'), 'utf8');
  const script = renderBootstrapTemplate(template, manifest.version);
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  const directory = lstatSync(outputDirectory);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) !== 0) {
    throw new Error('SPECTRE bootstrap staging directory must be a private directory');
  }
  const scriptPath = join(outputDirectory, 'bootstrap-spectre.sh');
  const sidecarPath = `${scriptPath}.sha256`;
  const sidecar = `${createHash('sha256').update(script).digest('hex')}  bootstrap-spectre.sh\n`;
  let scriptFd = null;
  let sidecarFd = null;
  let scriptCreated = false;
  let sidecarCreated = false;
  try {
    scriptFd = openSync(scriptPath, 'wx', 0o600);
    scriptCreated = true;
    writeFileSync(scriptFd, script);
    closeSync(scriptFd); scriptFd = null;
    sidecarFd = openSync(sidecarPath, 'wx', 0o600);
    sidecarCreated = true;
    writeFileSync(sidecarFd, sidecar);
    closeSync(sidecarFd); sidecarFd = null;
  } catch (error) {
    if (scriptFd !== null) closeSync(scriptFd);
    if (sidecarFd !== null) closeSync(sidecarFd);
    if (scriptCreated) rmSync(scriptPath, { force: true });
    if (sidecarCreated) rmSync(sidecarPath, { force: true });
    throw error;
  }
  return { scriptPath, sidecarPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || process.argv.length > 3) {
    console.error('Usage: node scripts/render-bootstrap.mjs <private-release-stage>');
    process.exitCode = 2;
  } else {
    const staged = stageBootstrapRelease(process.argv[2]);
    console.log(`Staged ${staged.scriptPath} and its SHA-256 sidecar.`);
  }
}
