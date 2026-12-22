#!/usr/bin/env node
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { dirname, join, resolve, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createCapabilityReport, createCommandResult } from './contracts.mjs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { managedBrowserCachePath } from './browser-cache.mjs';
const managedRequire = createRequire(import.meta.url);

const QA_ENGINE_VERSION = '3.0.0-rc.4';
const ROOT = process.cwd();
const SPECTRE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = resolve(ROOT, '.playwright-fast');
const args = process.argv.slice(2);
const command = args.shift() || 'plan';
const opts = { profile: 'affected', browser: 'chromium', base: 'HEAD', dryRun: false, withDeps: false, workers: null, lines: 80, url: null, mode: null, interactions: [] };
const validProfiles = ['quick', 'smoke', 'affected', 'failed', 'matrix', 'full'];
const browsers = ['chromium', 'firefox', 'webkit', 'all'];
function die(s) { console.error(`ERROR: ${s}`); process.exit(2); }
function shell(cmd, a, options = {}) { return spawnSync(cmd, a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32*1024*1024, ...options }); }
function atomicWrite(file, content) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}
function staleLockOwner(lockPath) {
  let owner;
  try { owner = JSON.parse(readFileSync(resolve(lockPath, 'owner.json'), 'utf8')); } catch { return null; }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return null;
  try { process.kill(owner.pid, 0); return null; } catch (err) { return err?.code === 'ESRCH' ? owner : null; }
}
function clearDeadRecovery(recoveryPath) {
  let owner;
  try { owner = JSON.parse(readFileSync(resolve(recoveryPath, 'owner.json'), 'utf8')); } catch { return false; }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return false;
  try { process.kill(owner.pid, 0); return false; } catch (err) {
    if (err?.code !== 'ESRCH') return false;
    rmSync(recoveryPath, { recursive: true, force: true });
    return true;
  }
}
function acquireRunLock() {
  const lockPath = resolve(DIR, 'run.lock');
  const recoveryPath = resolve(DIR, 'run.lock.recovery');
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 120000;
  while (true) {
    clearDeadRecovery(recoveryPath);
    if (existsSync(recoveryPath)) {
      if (Date.now() >= deadline) throw new Error('timed out waiting for the project run lock');
      Atomics.wait(waitBuffer, 0, 0, 25);
      continue;
    }
    let owned = false;
    try {
      mkdirSync(lockPath);
      owned = true;
      atomicWrite(resolve(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      return () => rmSync(lockPath, { recursive: true, force: true });
    } catch (err) {
      if (owned) {
        rmSync(lockPath, { recursive: true, force: true });
        throw err;
      }
      if (err?.code !== 'EEXIST') throw err;
      const staleOwner = staleLockOwner(lockPath);
      if (staleOwner) {
        const claim = { pid: process.pid, id: randomUUID() };
        const candidatePath = resolve(lockPath, `recovery-${claim.id}`);
        try {
          mkdirSync(candidatePath);
          atomicWrite(resolve(candidatePath, 'owner.json'), JSON.stringify(claim));
          renameSync(candidatePath, recoveryPath);
          const currentOwner = staleLockOwner(lockPath);
          if (currentOwner?.pid === staleOwner.pid && currentOwner?.startedAt === staleOwner.startedAt) {
            rmSync(lockPath, { recursive: true, force: true });
          }
        } catch (recoveryError) {
          if (!['EEXIST', 'ENOTEMPTY', 'ENOENT'].includes(recoveryError?.code)) throw recoveryError;
        } finally {
          rmSync(candidatePath, { recursive: true, force: true });
          try {
            const owner = JSON.parse(readFileSync(resolve(recoveryPath, 'owner.json'), 'utf8'));
            if (owner.pid === claim.pid && owner.id === claim.id) rmSync(recoveryPath, { recursive: true, force: true });
          } catch {}
        }
      }
      if (Date.now() >= deadline) throw new Error('timed out waiting for the project run lock');
      Atomics.wait(waitBuffer, 0, 0, 25);
    }
  }
}
function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}
function reportSubprocessFailure(result, label) {
  if (result.status === 0 && !result.error && !result.signal) return 0;
  const detail = result.error?.message || (result.signal ? `terminated by ${result.signal}` : `exited with code ${result.status ?? 'unknown'}`);
  console.error(`ERROR: ${label} failed: ${detail}`);
  return 1;
}
const DEBUG_CHUNK_BYTES = 64 * 1024;
const DEBUG_MAX_BYTES = 8 * 1024 * 1024;
function redactSecrets(text) {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|auth(?:orization)?|client[_-]?secret|password|passwd|secret)\b\s*[:=]\s*)(["']?)[^\s"',;]+/gi, '$1$2[REDACTED]');
}
function readTail(file, lines) {
  const fd = openSync(file, 'r');
  try {
    const size = Number(fstatSync(fd).size);
    let position = size;
    let total = 0;
    let newlineCount = 0;
    const chunks = [];
    while (position > 0 && total < DEBUG_MAX_BYTES && newlineCount <= lines) {
      const length = Math.min(DEBUG_CHUNK_BYTES, position, DEBUG_MAX_BYTES - total);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      readSync(fd, chunk, 0, length, position);
      chunks.unshift(chunk);
      total += length;
      for (const byte of chunk) if (byte === 10) newlineCount++;
    }
    return Buffer.concat(chunks).toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } finally {
    closeSync(fd);
  }
}
function clean(s) { return s.replaceAll('\\','/').replace(/^\.\//,''); }
const git = (a) => shell('git', a);
const filesFromDiff = (a) => { const r=git(a); return r.status===0?r.stdout.split('\0').map(clean).filter(Boolean):null; };
function changed() {
  const base = filesFromDiff(['diff','--name-only','-z','--diff-filter=ACDMRTUXB',`${opts.base}...HEAD`]);
  if (base===null) return { files: [], uncertain: true, reason: `cannot compare ${opts.base}...HEAD` };
  const unstaged = filesFromDiff(['diff','--name-only','-z']);
  const staged = filesFromDiff(['diff','--cached','--name-only','-z']);
  const unknown = filesFromDiff(['ls-files','--others','--exclude-standard','-z']);
  if ([unstaged,staged,unknown].some(x=>x===null)) return { files: base, uncertain:true,reason:'git working tree incomplete' };
  return { files: [...new Set([...base,...unstaged,...staged,...unknown])], uncertain:false,reason:'' };
}
function trackedTests() {
  const out = git(['ls-files','--cached','--others','--exclude-standard','-z']);
  if (out.status!==0) return [];
  return out.stdout.split('\0').filter(x=>/\.spec\.[cm]?[jt]sx?$/.test(x) && existsSync(x));
}
function impacts() {
  const delta = changed();
  delta.files = delta.files.filter(f => !/(^|\/)(node_modules|\.playwright-fast|test-results|playwright-report|dist|build)\//.test(f));
  const tests = trackedTests();
  const direct = delta.files.filter(f => tests.includes(f));
  if (delta.uncertain) return { selection: [], mode:'fallback-all', reason:delta.reason, files:delta.files, tests };
  if (!delta.files.length) return { selection:[],mode:'fallback-all',reason:'no changed files; validation must not be silently skipped',files:[],tests };
  if (delta.files.some(f => /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|playwright\.config\.[^/]+|vite\.config\.[^/]+|next\.config\.[^/]+|webpack\.config\.[^/]+|tsconfig[^/]*|\.github\/workflows\/)/.test(f))) return { selection:[],mode:'fallback-all',reason:'global or build configuration changed',files:delta.files,tests };
  if (delta.files.some(f => !tests.includes(f))) return { selection:[],mode:'fallback-all',reason:'application change has no complete trusted dependency closure',files:delta.files,tests };
  return { selection:[...direct],mode:'selected',reason:'changed test files',files:delta.files,tests };
}
function runGitInfo() { const status=git(['rev-parse','--is-inside-work-tree']); return status.status===0; }
if (command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) { console.log('SPECTRE version|doctor|setup|plan|test --mode managed --url URL [--click ACCESSIBLE_NAME]...|explore --url URL [--click ACCESSIBLE_NAME]...|debug --profile quick|smoke|affected|failed|matrix|full --browser chromium|firefox|webkit|all --workers N --base REF --lines N --dry-run --with-deps'); process.exit(0); }
for (let i=0;i<args.length;i++) {
  const x = args[i];
  if (x === '--click') {
    const accessibleName = args[++i];
    if (!accessibleName || accessibleName.startsWith('--')) die('--click needs an accessible name');
    if (!accessibleName.trim() || accessibleName.length > 256 || opts.interactions.length >= 5) die('--click accepts up to five accessible names of at most 256 characters');
    opts.interactions.push({ action: 'click', accessible_name: accessibleName.trim() });
    continue;
  }
  if (['--profile','--browser','--workers','--base','--lines','--url','--mode'].includes(x)) {
    if (i+1>=args.length) die(`${x} needs value`);
    const key = x.slice(2).replace(/-([a-z])/g, (_,s)=>s.toUpperCase()); opts[key] = args[++i];
  } else if (x==='--dry-run') opts.dryRun=true;
  else if (x==='--with-deps') opts.withDeps=true;
  else die(`unknown option ${x}`);
}
if (!['version','doctor','setup','plan','run','explore','debug'].includes(command)) die('invalid command');
if (opts.mode !== null && (command !== 'run' || opts.mode !== 'managed')) die('--mode managed is available only with test');
if (opts.interactions.length && !(command === 'explore' || (command === 'run' && opts.mode === 'managed'))) die('--click is available only with explore or managed test');
if (!validProfiles.includes(opts.profile)) die('invalid profile');
if (!browsers.includes(opts.browser)) die('invalid browser');
if (opts.workers != null && (!/^\d+$/.test(String(opts.workers)) || +opts.workers<1 || +opts.workers>32)) die('workers must be 1..32');
if (!/^\d+$/.test(String(opts.lines)) || +opts.lines<1 || +opts.lines>10000) die('lines must be 1..10000');
const packagePresent = existsSync('package.json');
if (command === 'version') { console.log(`SPECTRE QA engine v${QA_ENGINE_VERSION}`); process.exit(0); }
if (command === 'debug') {
  const consolePath = resolve(DIR, 'last-run.console.log');
  if (!existsSync(consolePath)) die('no captured console output; run Playwright first');
  const output = readTail(consolePath, +opts.lines);
  console.log(output || '(no console output captured)');
  process.exit(0);
}
if (!packagePresent && !['doctor', 'plan', 'explore'].includes(command) && !(command === 'run' && opts.mode === 'managed')) die('run from the web project root (package.json missing); use explore --url for managed exploratory QA');
const pm = existsSync('pnpm-lock.yaml') ? 'pnpm' : existsSync('yarn.lock') ? 'yarn' : existsSync('bun.lock') || existsSync('bun.lockb') ? 'bun' : 'npm';
const pw = resolve(ROOT, 'node_modules/.bin/playwright');
const hasPW = existsSync(pw);
const hasConfig = ['ts','js','mts','mjs','cts','cjs'].some(s => existsSync(`playwright.config.${s}`));
function managedBrowserStatus() {
  let cachePath;
  try { cachePath = managedBrowserCachePath(SPECTRE_ROOT); }
  catch (error) { return { status: 'browser_cache_invalid', owner: 'SPECTRE', reason: String(error.message).slice(0, 256) }; }
  if (!cachePath) return { status: 'browser_cache_missing', owner: 'SPECTRE', reason: 'SPECTRE-managed Chromium cache is not installed' };
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  try {
    process.env.PLAYWRIGHT_BROWSERS_PATH = cachePath;
    const { chromium } = managedRequire('playwright');
    const executablePath = chromium.executablePath();
    const cache = JSON.parse(readFileSync(join(cachePath, '.spectre-browser-cache.json'), 'utf8'));
    const status = existsSync(executablePath) ? 'ready' : 'browser_missing';
    return { status, owner: 'SPECTRE', executablePath, browserCachePath: cachePath, playwrightVersion: cache.playwrightVersion, chromiumRevision: cache.chromiumRevision, browserVersion: cache.browserVersion };
  } catch (error) {
    return { status: 'unavailable', owner: 'SPECTRE', reason: String(error.message).slice(0, 256) };
  } finally {
    if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
  }
}

const managedBrowser = managedBrowserStatus();
async function executeManaged(mode, url, interactions = []) {
  const controller = new AbortController();
  let receivedSignal;
  const onInterrupt = () => { receivedSignal = 'SIGINT'; controller.abort(); };
  const onTerminate = () => { receivedSignal = 'SIGTERM'; controller.abort(); };
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    const { runExploration, runManagedQA } = await import('./spectre-explore.mjs');
    const report = mode === 'B'
      ? await runManagedQA(url, { signal: controller.signal, interactions })
      : await runExploration(url, { signal: controller.signal, interactions });
    return { report, receivedSignal };
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
}
const cpu = cpus().length || 2;
const mem = Math.max(1, Math.floor(freemem() / (1.5 * 1024**3)));
const workers = opts.workers ? +opts.workers : Math.max(1, Math.min(4, Math.max(1, cpu-1), mem));
const capabilities = createCapabilityReport({
  backend: 'spectre-qa',
  backendVersion: QA_ENGINE_VERSION,
  engine: opts.browser,
  features: {
    explore: managedBrowser.status === 'ready' ? { support: 'supported', owner: 'SPECTRE' } : { support: 'unsupported', reason: managedBrowser.status },
    managed_test: managedBrowser.status === 'ready' ? { support: 'supported', owner: 'SPECTRE' } : { support: 'unsupported', reason: managedBrowser.status },
    plan: { support: 'supported' },
    setup: { support: 'supported' },
    run: hasPW && hasConfig ? { support: 'supported', mode: 'project-native' } : { support: 'unsupported', reason: 'Project-native Playwright package or config is unavailable' },
    affected_selection: { support: 'partial', reason: 'Application dependency closure is not trusted; source changes use fallback-all' },
  },
});
if (command==='doctor') {
  console.log(JSON.stringify({ runnerVersion:QA_ENGINE_VERSION, root: ROOT, packageJsonPresent:packagePresent, packageManager:pm, playwrightInstalled:hasPW, configPresent:hasConfig, managedExploratory:managedBrowser, projectNative:{ready:hasPW && hasConfig, packageJsonPresent:packagePresent, playwrightInstalled:hasPW, configPresent:hasConfig}, git:runGitInfo(), cpu, availableMemoryGiB:+(freemem()/1024**3).toFixed(1), suggestedWorkers:workers, capabilities },null,2)); process.exit(0);
}
if (command==='explore') {
  if (!opts.url) die('explore requires --url with an explicitly authorized HTTP(S) URL');
  if (managedBrowser.status !== 'ready') die(`SPECTRE-managed Chromium cache is unavailable (${managedBrowser.status})`);
  const { report, receivedSignal } = await executeManaged('A', opts.url, opts.interactions);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.status === 'passed' ? 0 : report.status === 'cancelled' ? (receivedSignal === 'SIGINT' ? 130 : 143) : 1);
}
if (command==='setup') {
  const add = pm==='pnpm'?['pnpm',['add','-D','@playwright/test']]:pm==='yarn'?['yarn',['add','-D','@playwright/test']]:pm==='bun'?['bun',['add','-d','@playwright/test']]:['npm',['install','--save-dev','@playwright/test']];
  const engines=opts.browser==='all'?['chromium','firefox','webkit']:[opts.browser];
  const setup = [...(!hasPW?[[add[0],...add[1]]]:[]),[pw,'install',...(opts.withDeps?['--with-deps']:[]),...engines]];
  console.log(`Setup plan: packageManager=${pm} browsers=${engines.join(',')} withDeps=${opts.withDeps}\n${JSON.stringify(setup)}`);
  if(opts.dryRun) process.exit(0);
  if (!hasPW) {
    const r=shell(add[0],add[1],{stdio:'inherit'});
    if (reportSubprocessFailure(r, 'Playwright dependency install')) process.exit(1);
  }
  const r=shell(pw,['install',...(opts.withDeps?['--with-deps']:[]),...engines],{stdio:'inherit'});
  process.exit(reportSubprocessFailure(r, 'Playwright browser install'));
}
if (command==='plan' && (!hasPW || !hasConfig)) {
  console.log(JSON.stringify({
    runnerVersion: QA_ENGINE_VERSION,
    mode: 'A',
    action: 'explore',
    available: managedBrowser.status === 'ready',
    command: 'spectre explore --url <authorized-http(s)-url>',
    managedExploratory: managedBrowser,
    projectNative: { ready: false, packageJsonPresent: packagePresent, playwrightInstalled: hasPW, configPresent: hasConfig },
    reason: 'No configured project-native Playwright suite is available; exploratory QA does not require consumer project dependencies or configuration.',
  }, null, 2));
  process.exit(managedBrowser.status === 'ready' ? 0 : 1);
}
if (command === 'run' && opts.mode === 'managed') {
  if (!opts.url) die('test --mode managed requires --url with an explicitly authorized HTTP(S) URL');
  if (managedBrowser.status !== 'ready') die(`SPECTRE-managed Chromium cache is unavailable (${managedBrowser.status})`);
  const { report, receivedSignal } = await executeManaged('B', opts.url, opts.interactions);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.status === 'passed' ? 0 : report.status === 'cancelled' ? (receivedSignal === 'SIGINT' ? 130 : 143) : 1);
}
if (!hasPW || !hasConfig) die('no configured project-native Playwright suite; use explore --url for SPECTRE-managed exploratory QA or explicitly run setup for project-native tests');
const impact=impacts();
const profile=opts.profile;
const selection=profile==='affected'?impact.selection:[];
const matrix=profile==='matrix'||profile==='full';
const chosen=matrix?'configured projects':(opts.browser==='all'?'configured projects':opts.browser);
const cli=['test',...selection];
if (!matrix && opts.browser!=='all') cli.push(`--project=${opts.browser}`);
if (profile==='smoke') cli.push('--grep','@smoke');
if (profile==='failed') cli.push('--last-failed');
cli.push('--workers',String(workers));
const plan={ runnerVersion:QA_ENGINE_VERSION, action:command, profile, browser:chosen, workers, impact, selection, commandLine:[pw,...cli], dryRun:opts.dryRun, warning:profile==='affected' && impact.mode==='fallback-all'?`Full selected-browser fallback: ${impact.reason}`:null };
console.log(JSON.stringify(plan,null,2));
if (command==='plan'||opts.dryRun) process.exit(0);
mkdirSync(DIR,{recursive:true});
let release;
try {
  release = acquireRunLock();
} catch (err) {
  console.error(`ERROR: Could not acquire project run lock: ${err.message}`);
  process.exit(1);
}
let runExitCode=1;
try {
  const started=Date.now();
  const result=shell(pw,[...cli,'--reporter=json'],{ maxBuffer:64*1024*1024 });
  const runId=`${Date.now()}-${process.pid}-${randomUUID()}`;
  const runDir=resolve(DIR,'runs',runId);
  mkdirSync(runDir,{recursive:true});
  const consoleData=[result.stdout ? `[stdout]\n${result.stdout}` : '', result.stderr ? `[stderr]\n${result.stderr}` : ''].filter(Boolean).join('\n');
  const consoleText=consoleData ? `${redactSecrets(consoleData)}\n` : '';
  const runConsolePath=resolve(runDir,'console.log');
  const latestConsolePath=resolve(DIR,'last-run.console.log');
  atomicWrite(runConsolePath, consoleText);
  atomicWrite(latestConsolePath, consoleText);
  let parsed=null;
  try { parsed=JSON.parse(result.stdout); } catch {}
  const stats=parsed && typeof parsed==='object' && !Array.isArray(parsed) ? parsed.stats : null;
  const statNames=['expected','unexpected','flaky','skipped'];
  let reportShapeValid=Boolean(stats && statNames.every(name => Number.isFinite(stats[name]) && stats[name]>=0) && Array.isArray(parsed.suites));
  const samples=[];
  const resultStatuses=new Set(['passed','failed','timedOut','skipped','interrupted']);
  function visit(suite) {
    if (!suite || typeof suite!=='object' || !Array.isArray(suite.specs??[]) || !Array.isArray(suite.suites??[])) {
      reportShapeValid=false;
      return;
    }
    for (const spec of suite.specs??[]) {
      if (!spec || typeof spec!=='object' || !Array.isArray(spec.tests??[])) {
        reportShapeValid=false;
        continue;
      }
      for (const test of spec.tests??[]) {
        if (!test || typeof test!=='object' || !Array.isArray(test.results??[])) {
          reportShapeValid=false;
          continue;
        }
        for (const r of test.results??[]) {
          if (!r || typeof r!=='object' || !resultStatuses.has(r.status)) {
            reportShapeValid=false;
            continue;
          }
          samples.push({id:`${spec.file??suite.file??''}:${spec.title}:${test.projectName}`, durationMs:r.duration??0,status:r.status});
        }
      }
    }
    for (const nested of suite.suites??[]) visit(nested);
  }
  if (reportShapeValid) for (const suite of parsed.suites) visit(suite);
  const reportInvalid=!reportShapeValid || (stats.expected>0 && samples.length===0);
  const executed=samples.filter(sample => sample.status!=='skipped').length;
  const noExecuted=!reportInvalid && executed===0;
  runExitCode=reportInvalid ? 1 : noExecuted ? 3 : (result.status??1);
  const outcome=reportInvalid ? 'infrastructure_error' : noExecuted ? 'inconclusive' : runExitCode===0 ? 'passed' : 'failed';
  const reportText=parsed===null ? null : JSON.stringify(parsed,null,2);
  const reportData=reportText===null ? null : `${reportText}\n`;
  const reportPath=reportData===null ? null : resolve(runDir,'report.json');
  if (reportData!==null) atomicWrite(reportPath, reportData);
  const manifestPath=resolve(runDir,'manifest.json');
  const entry={ runId, timestamp:new Date().toISOString(), elapsedMs:Date.now()-started, exitCode:runExitCode, status:outcome, profile, browser:chosen, workers, changedFiles:impact.files, selectionMode:profile==='affected'?impact.mode:'profile', stats:stats??null, samples, console:relative(ROOT,runConsolePath), latestConsole:relative(ROOT,latestConsolePath), report:reportPath ? relative(ROOT,reportPath) : null, manifest:relative(ROOT,manifestPath) };
  const validationStatus=outcome==='passed'?'passed':outcome==='inconclusive'?'inconclusive':'failed';
  const operationStatus=outcome==='passed'?'completed':outcome;
  const contract=createCommandResult({
    runId,
    operation:'test',
    operationStatus,
    durationMs:Date.now()-started,
    validation:{
      status:validationStatus,
      complete_report:!reportInvalid,
      executed,
      passed:samples.filter(sample=>sample.status==='passed').length,
      failed:samples.filter(sample=>['failed','timedOut','interrupted'].includes(sample.status)).length,
      skipped:samples.filter(sample=>sample.status==='skipped').length,
      flaky:stats?.flaky??0,
      selected_scope:profile==='affected'?impact.mode:'profile',
      engine:chosen,
    },
    evidenceRefs:[entry.console,entry.report,entry.manifest].filter(Boolean),
    error:reportInvalid ? { code:'REPORT_INVALID', message:'Playwright produced an invalid or incomplete JSON report', recoverable:false } : noExecuted ? { code:'NO_EXECUTED_TESTS', message:'Playwright reported no executed tests', recoverable:false } : undefined,
    backend:'spectre-qa',
    engineVersion:QA_ENGINE_VERSION,
  });
  entry.contract=contract;
  atomicWrite(manifestPath, JSON.stringify({ runId, status:outcome, console:entry.console, report:entry.report, sha256:{ console:sha256(consoleText), report:reportData===null ? null : sha256(reportData) } },null,2)+'\n');
  const historyPath=resolve(DIR,'history.json');
  let history=[];
  if (existsSync(historyPath)) {
    history=JSON.parse(readFileSync(historyPath,'utf8'));
    if (!Array.isArray(history)) throw new Error('history.json is not an array');
  }
  history.push(entry);
  history=history.slice(-100);
  atomicWrite(historyPath, JSON.stringify(history,null,2)+'\n');
  const retainedRunIds = new Set(history.map(item => item.runId));
  for (const run of readdirSync(resolve(DIR,'runs'), { withFileTypes: true })) {
    if (run.isDirectory() && !retainedRunIds.has(run.name)) rmSync(resolve(DIR,'runs',run.name), { recursive: true, force: true });
  }
  atomicWrite(resolve(DIR,'last-run.json'),JSON.stringify(entry,null,2)+'\n');
  if (reportInvalid) console.error('ERROR: Playwright produced an invalid or incomplete JSON report');
  else if (noExecuted) console.error('ERROR: Playwright reported no executed tests; not a passing validation');
  console.log(JSON.stringify({ runId, exitCode:entry.exitCode, status:entry.status, elapsedMs:entry.elapsedMs, stats:entry.stats, failing:entry.samples.filter(x=>x.status!=='passed').slice(0,15), evidence:'.playwright-fast/last-run.json', console:entry.console, latestConsole:entry.latestConsole, manifest:entry.manifest, contract },null,2));
} catch (err) {
  console.error(`ERROR: Playwright run failed: ${err.message}`);
  runExitCode=1;
} finally {
  release();
}
process.exit(runExitCode);
