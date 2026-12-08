#!/usr/bin/env node
import { analyzeZipFile, ZipAnalysisError } from '../src/zip-analyzer.mjs';
import { backupDatabase, restoreDatabase } from '../src/storage.mjs';

const usage = `Usage:
  spectre backup --data PATH --out PATH
  spectre restore --data PATH --from PATH [--backup PATH]
  spectre evidence analyze FILE.zip --summary [--json]`;
const args = process.argv.slice(2);
const command = args.shift();

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(usage);
  process.exit(0);
}

if (command === 'evidence') {
  const operation = args.shift();
  if (operation !== 'analyze') fail(operation ? `unsupported evidence command ${operation}` : usage);
  const archive = args.shift();
  if (!archive) fail('evidence analyze needs a ZIP path');
  let summary = false;
  let json = false;
  for (const option of args) {
    if (option === '--summary') {
      if (summary) fail('duplicate option --summary');
      summary = true;
    } else if (option === '--json') {
      if (json) fail('duplicate option --json');
      json = true;
    } else {
      fail(`unknown option ${option}`);
    }
  }
  if (!summary) fail('--summary is required');
  try {
    const result = await analyzeZipFile(archive);
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      console.log('ZIP evidence summary');
      console.log(`Entries: ${result.entry_count} (${result.file_count} files, ${result.directory_count} directories)`);
      console.log(`Compressed: ${result.total_compressed_bytes} bytes`);
      console.log(`Uncompressed: ${result.total_uncompressed_bytes} bytes`);
      console.log(`Expansion ratio: ${result.expansion_ratio ?? 'unbounded'}`);
      for (const entry of result.entries) {
        console.log(`- ${entry.type} ${entry.name} (${entry.uncompressed_size} bytes)`);
      }
      if (result.entries_truncated) console.log('- ... entry list truncated');
    }
  } catch (error) {
    if (error instanceof ZipAnalysisError) {
      console.error(`ERROR [${error.code}]: ${error.message}`);
    } else {
      console.error(`ERROR [ZIP_ANALYSIS_FAILED]: ${error.message}`);
    }
    process.exitCode = 1;
  }
  process.exitCode ??= 0;
  process.exit();
}

if (command !== 'backup' && command !== 'restore') fail(command ? `unsupported data command ${command}` : usage);

const allowed = command === 'backup' ? ['--data', '--out'] : ['--data', '--from', '--backup'];
const options = {};
for (let index = 0; index < args.length; index++) {
  const option = args[index];
  if (!allowed.includes(option)) fail(`unknown option ${option}`);
  if (Object.hasOwn(options, option)) fail(`duplicate option ${option}`);
  const value = args[++index];
  if (!value || value.startsWith('-')) fail(`${option} needs a value`);
  options[option] = value;
}

for (const option of command === 'backup' ? ['--data', '--out'] : ['--data', '--from']) {
  if (!options[option]) fail(`${option} is required`);
}

try {
  if (command === 'backup') {
    const result = await backupDatabase(options['--data'], options['--out']);
    console.log(`Backup created: ${result.destination}`);
  } else {
    const result = await restoreDatabase(options['--from'], options['--data'], { backup: options['--backup'] });
    console.log(result.backup ? `Restored ${result.destination}; previous database backed up to ${result.backup}` : `Restored ${result.destination}`);
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
