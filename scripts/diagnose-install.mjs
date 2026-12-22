#!/usr/bin/env node
/**
 * Read-only SPECTRE plugin inventory.
 * Detects common stale/duplicate installation paths without modifying plugin state.
 */
import { existsSync, lstatSync, realpathSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join, dirname } from 'node:path';

const EXPECTED = '3.0.0-rc.4';
const PLUGIN = 'omp-spectre';
const LEGACY_PLUGIN = 'omp-playwright-fast';
const LEGACY_MARKERS = ['playwright_fast', 'Playwright Fast QA', 'playwright-fast'];
const args = process.argv.slice(2);
let project = process.cwd();
let asJson = false;
for (let i=0;i<args.length;i++) {
  if (args[i] === '--project') {
    const value = args[++i];
    if (!value?.trim() || value.startsWith('-')) { console.error('--project needs a directory value'); process.exit(2); }
    project = resolve(value);
  }
  else if (args[i] === '--json') asJson = true;
  else if (args[i] === '--help') {
    console.log('node scripts/diagnose-install.mjs [--project /code/project] [--json]');
    process.exit(0);
  } else { console.error(`Unknown option ${args[i]}`); process.exit(2); }
}

function text(file) { try { return readFileSync(file,'utf8'); } catch { return ''; } }
function obj(file) { try { return JSON.parse(text(file)); } catch { return null; } }
function pathExists(file) { try { lstatSync(file); return true; } catch { return false; } }
function safeReal(file) { try { return realpathSync(file); } catch { return null; } }
function containsLegacy(source) { return LEGACY_MARKERS.some(marker => source.includes(marker)); }

const roots = [];
function addRoot(root, kind) { if (!roots.some(x=>x.root===root)) roots.push({root,kind}); }
addRoot(join(homedir(),'.omp','plugins'), 'user-default');
if (process.env.XDG_DATA_HOME) addRoot(join(process.env.XDG_DATA_HOME, 'omp', 'plugins'),'user-xdg');
const cfg = process.env.PI_CODING_AGENT_DIR || process.env.PI_CONFIG_DIR;
if (cfg) addRoot(join(cfg,'plugins'),'user-config-override');
let cur=resolve(project);
const ancestors=[];
while (true) {
  ancestors.push(cur);
  addRoot(join(cur,'.omp','plugins'), cur===resolve(project)?'project':'project-ancestor');
  if (dirname(cur)===cur) break;
  cur=dirname(cur);
}

const discovered = [];
for (const {root,kind} of roots) {
  for (const name of [PLUGIN, LEGACY_PLUGIN]) {
    const slot=join(root,'node_modules',name);
    if (!pathExists(slot)) continue;
    const target=safeReal(slot);
    const data=target ? obj(join(target,'package.json')) : null;
    const source=target ? text(join(target,'src','main.ts')) : '';
    const version=data?.version || 'unknown';
    const staleMarker = source.includes('spawn(process.execPath');
    const safeNodeMarker = source.includes('spawn(nodeRuntime');
    const legacyRegistration = name===LEGACY_PLUGIN || data?.name===LEGACY_PLUGIN;
    discovered.push({kind,slot,target,version,validManifest:data?.name===name,
      legacyRegistration,staleProcessExecPath:staleMarker, explicitNodeRunner:safeNodeMarker,
      current:name===PLUGIN && !legacyRegistration && version===EXPECTED && safeNodeMarker && !staleMarker});
  }
}

const native = [];
const candidateDirs=[join(homedir(),'.omp','agent','extensions')];
for(const ancestor of ancestors) {
  candidateDirs.push(join(ancestor,'.omp','extensions'),join(ancestor,'.omp','agent','extensions'));
}
for(const dir of [...new Set(candidateDirs)]) {
  if(!existsSync(dir)) continue;
  let entries=[];
  try { entries=readdirSync(dir,{withFileTypes:true}); } catch { continue; }
  const paths=[];
  for(const e of entries){
    if(e.isFile() && /\.(?:ts|js|mjs|cjs)$/.test(e.name)) paths.push(join(dir,e.name));
    if(e.isDirectory()) for (const name of ['index.ts','index.js','index.mjs','index.cjs']) {
      const file=join(dir,e.name,name); if(existsSync(file)) paths.push(file);
    }
  }
  for (const file of paths) {
    const source=text(file);
    if(containsLegacy(source)) native.push({file, processExecPath:source.includes('spawn(process.execPath')});
  }
}

const oldSkills=[];
const skillDirs=[join(homedir(),'.omp','skills'),join(homedir(),'.omp','agent','skills')];
for(const ancestor of ancestors) skillDirs.push(join(ancestor,'.omp','skills'),join(ancestor,'.omp','agent','skills'));
for(const dir of [...new Set(skillDirs)]) {
  for(const name of ['playwright-fast','omp-playwright-fast']) {
    const skill=join(dir,name,'SKILL.md');
    if(pathExists(skill)) oldSkills.push({name,file:skill});
  }
}

const instructions=[];
for(const ancestor of ancestors) {
  for(const file of [join(ancestor,'.omp','AGENTS.md'),join(ancestor,'.omp','agent','AGENTS.md'),join(ancestor,'AGENTS.md')]) {
    if(pathExists(file) && containsLegacy(text(file)) && !instructions.some(x=>x.file===file)) instructions.push({file});
  }
}
const globalInstructions=join(homedir(),'.omp','agent','AGENTS.md');
if(pathExists(globalInstructions) && containsLegacy(text(globalInstructions)) && !instructions.some(x=>x.file===globalInstructions))
  instructions.push({file:globalInstructions});


const issues=[];
if(discovered.length===0) issues.push('No conventional SPECTRE plugin installation found; inspect omp plugin list and configured extension paths.');
for(const x of discovered) if(!x.current) issues.push(`Stale or broken SPECTRE plugin copy: ${x.slot} -> ${x.target || '(broken link)'} (v${x.version}).`);
if(discovered.length>1) issues.push(`Multiple SPECTRE plugin copies (${discovered.length}) exist across roots. A project-scoped copy can shadow the user plugin.`);
if(native.length) issues.push(`${native.length} native extension reference(s) use legacy SPECTRE registration: ${native.map(x=>x.file).join(', ')}.`);
if(oldSkills.length) issues.push(`Legacy skill copies found: ${oldSkills.map(x=>x.file).join(', ')}.`);
if(instructions.length) issues.push(`Legacy references found in agent instructions: ${instructions.map(x=>x.file).join(', ')}.`);
const report={identity:PLUGIN,expectedVersion:EXPECTED,project:resolve(project),pluginCopies:discovered,
  nativeExtensionCopies:native,legacySkillCopies:oldSkills,agentInstructionCopies:instructions,issues,
  guidance:issues.length
    ? 'Review the listed SPECTRE paths. Replace legacy plugin registrations and skill copies with omp-spectre, update listed agent instructions, disable only confirmed duplicate extensions, then start a new OMP process and run /spectre version.'
    : 'No obvious on-disk conflicts. Start a new OMP process, then run /spectre version.'};
if(asJson) console.log(JSON.stringify(report,null,2));
else {
  console.log(`SPECTRE install check (expected v${EXPECTED})`);
  console.log(`Project: ${report.project}`);
  for (const x of discovered) console.log(`  ${x.kind}: v${x.version} ${x.current?'OK':'STALE'}  ${x.slot} -> ${x.target||'(missing)'}`);
  for (const x of native) console.log(`  native: ${x.file} ${x.processExecPath?'[OLD process.execPath launcher]':''}`);
  for (const x of oldSkills) console.log(`  legacy skill: ${x.file}`);
  for (const x of instructions) console.log(`  agent instructions: ${x.file}`);
  for (const issue of issues) console.log(`WARNING: ${issue}`);
  console.log(report.guidance);
}
// Diagnostic reports issues, but does not make installation scripts fail automatically.
