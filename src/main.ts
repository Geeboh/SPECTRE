import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, opendir, lstat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dashboardConfigPath, promotionRuntimePaths, readDashboardConfig } from './dashboard-auth.mjs';

const PLUGIN_VERSION = '3.0.0-rc.4';
const QA_ENGINE_VERSION = '3.0.0-rc.4';
const script = fileURLToPath(new URL('./spectre-qa.mjs', import.meta.url));
const actions = ['version', 'doctor', 'setup', 'plan', 'test', 'explore', 'debug'] as const;
const profiles = ['quick', 'smoke', 'affected', 'failed', 'matrix', 'full'] as const;
const browsers = ['chromium', 'firefox', 'webkit', 'all'] as const;

// OMP itself may be a Bun-compiled executable. process.execPath then points to
// `omp`, NOT Node: using it would recursively launch OMP with our CLI flags.
// Playwright requires Node, so launch Node explicitly. A custom absolute path
// can be supplied when OMP's PATH does not contain the desired Node runtime.
const nodeRuntime = process.env.OMP_PLAYWRIGHT_NODE?.trim() || 'node';
function runnerArgs(action: string, params: { profile?: string, browser?: string, workers?: number, base?: string, lines?: number, dryRun?: boolean, withDeps?: boolean, url?: string, mode?: string, interactions?: Array<{ action: 'click', accessible_name: string }> }): string[] {
  const args = [action === 'test' ? 'run' : action];
  if (params.profile) args.push('--profile', params.profile);
  if (params.browser) args.push('--browser', params.browser);
  if (params.workers) args.push('--workers', String(params.workers));
  if (params.base) args.push('--base', params.base);
  if (params.lines) args.push('--lines', String(params.lines));
  if (params.dryRun) args.push('--dry-run');
  if (params.withDeps) args.push('--with-deps');
  if (params.url) args.push('--url', params.url);
  if (params.mode) args.push('--mode', params.mode);
  for (const interaction of params.interactions ?? []) args.push('--click', interaction.accessible_name);
  return args;
}

function execute(cwd: string, args: string[], signal?: AbortSignal): Promise<{ code: number, output: string }> {
  return new Promise((resolve) => {
    let finished = false;
    let output = '';
    const finish = (code: number, message = '') => {
      if (finished) return;
      finished = true;
      resolve({ code, output: message + output });
    };
    try {
      const child = spawn(nodeRuntime, [script, ...args], {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
        shell: false,
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk: Buffer) => {
          output += chunk.toString();
          if (output.length > 16000) output = output.slice(-16000);
        });
      }
      child.on('error', (err) => {
        if (signal?.aborted || err.name === 'AbortError') finish(1, 'QA runner canceled by caller\n');
        else finish(1, `Could not launch Node runtime '${nodeRuntime}': ${err.message}\nEnsure Node.js 24+ is on PATH or set OMP_PLAYWRIGHT_NODE to its absolute path.\n`);
      });
      child.on('close', (code, exitSignal) => finish(code ?? 1, signal?.aborted ? 'QA runner canceled by caller\n' : exitSignal ? `QA runner terminated by ${exitSignal}\n` : ''));
    } catch (err) {
      finish(1, `Could not launch QA runner: ${String(err)}\n`);
    }
  });
}

const workflowActions = ['create', 'get', 'add_candidate', 'start_candidate_work', 'complete_candidate', 'assign_reviewer', 'review', 'accept', 'cancel', 'propose_promotion'] as const;
const sessionActions = ['session_open', 'session_get', 'session_inspect', 'session_close'] as const;
const candidateOperations = ['fork', 'inspect', 'patch', 'undo', 'redo', 'reset', 'history'] as const;
const nativeActions = ['candidate_action', 'candidate_preview'] as const;
const toolActions = [...workflowActions, ...sessionActions, ...nativeActions] as const;
const MAX_WORKFLOW_RESPONSE_BYTES = 64 * 1024;

async function readWorkflowResponse(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('workflow bridge returned an empty response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_WORKFLOW_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('workflow bridge response exceeds 64 KiB');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))));
}

const MAX_PROMOTION_BODY_BYTES = 64 * 1024;
const MAX_WORKSPACE_FILES = 20_000;
const MAX_WORKSPACE_BYTES = 128 * 1024 * 1024;
const OMIT_WORKSPACE_DIRS = new Set(['.git', 'node_modules', '.runtime', 'coverage']);

async function fingerprintWorkspace(root: string): Promise<string> {
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('SPECTRE promotion requires a readable workspace directory');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let totalBytes = 0;
  let fileCount = 0;
  let entryCount = 0;
  const visit = async (directory: string): Promise<void> => {
    const dir = await opendir(directory);
    const entries: { name: string, isDirectory(): boolean }[] = [];
    for await (const entry of dir) {
      entryCount += 1;
      if (entryCount > MAX_WORKSPACE_FILES * 2) throw new Error('SPECTRE promotion workspace exceeds fingerprint bounds');
      entries.push(entry);
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isDirectory() && OMIT_WORKSPACE_DIRS.has(entry.name)) continue;
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('SPECTRE promotion cannot fingerprint symbolic links');
      if (info.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!info.isFile()) throw new Error('SPECTRE promotion cannot fingerprint special files');
      fileCount += 1;
      totalBytes += info.size;
      if (fileCount > MAX_WORKSPACE_FILES || totalBytes > MAX_WORKSPACE_BYTES) throw new Error('SPECTRE promotion workspace exceeds fingerprint bounds');
      const relativePath = relative(root, path).split(sep).join('/');
      hash.update(relativePath).update('\0').update(String(info.size)).update('\0');
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size || opened.mtimeMs !== info.mtimeMs) throw new Error('SPECTRE promotion workspace changed during fingerprinting');
        let position = 0;
        while (true) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          if (!bytesRead) break;
          hash.update(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
        const latest = await handle.stat();
        if (latest.size !== opened.size || latest.mtimeMs !== opened.mtimeMs || position !== opened.size) throw new Error('SPECTRE promotion workspace changed during fingerprinting');
      } finally {
        await handle.close();
      }
    }
  };
  await visit(root);
  return hash.digest('hex');
}

function requestPromotion(socketPath: string, endpoint: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, path: endpoint, method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, signal }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_PROMOTION_BODY_BYTES) {
          request.destroy(new Error('promotion IPC response exceeds 64 KiB'));
          return;
        }
        chunks.push(chunk);
      });
      response.once('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: { code?: string, message?: string } };
          if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
            throw new Error(`SPECTRE promotion ${result.error?.code ?? response.statusCode}: ${result.error?.message ?? 'request failed'}`);
          }
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.once('error', reject);
    request.setTimeout(10_000, () => request.destroy(new Error('promotion IPC request timed out')));
    request.end(JSON.stringify(body));
  });
}

async function executePromotion(params: Record<string, unknown>, signal: AbortSignal | undefined, agent: { kind?: string, id?: string }, cwd: string, dashboardHash: string) {
  const paths = promotionRuntimePaths(dashboardConfigPath());
  const directoryInfo = await lstat(paths.directory);
  const socketInfo = await lstat(paths.socketPath);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || directoryInfo.uid !== process.getuid() || (directoryInfo.mode & 0o077) ||
      !socketInfo.isSocket() || socketInfo.isSymbolicLink() || socketInfo.uid !== process.getuid() || (socketInfo.mode & 0o077)) {
    throw new Error('SPECTRE promotion IPC endpoint is not owner-only');
  }
  const headers = {
    'x-spectre-dashboard-hash': dashboardHash,
    'x-spectre-agent-id': agent.id ?? '',
    'x-spectre-agent-kind': agent.kind ?? '',
  };
  const before = await fingerprintWorkspace(cwd);
  const response = await requestPromotion(paths.socketPath, '/v1/promotion/manifest', {
    workflow_id: params.workflow_id,
    expected_candidate_revision: params.expected_candidate_revision,
  }, headers, signal) as { workflow_revision: number, promotion_revision: number, manifest: { candidate_id: string, candidate_revision: number } };
  const after = await fingerprintWorkspace(cwd);
  if (before !== after) throw new Error('SPECTRE promotion canceled because workspace changed while reading the accepted CSS manifest');
  if (signal?.aborted) throw new Error('SPECTRE promotion request canceled');
  if (response.workflow_revision !== params.expected_workflow_revision ||
      response.promotion_revision !== params.expected_promotion_revision ||
      response.manifest.candidate_revision !== params.expected_candidate_revision ||
      typeof response.manifest.candidate_id !== 'string') {
    throw new Error('SPECTRE promotion revisions changed; inspect the accepted workflow again');
  }
  const finalFingerprint = await fingerprintWorkspace(cwd);
  if (before !== after || after !== finalFingerprint) throw new Error('SPECTRE promotion canceled because workspace changed during proposal verification');
  const manifestDigest = createHash('sha256').update(JSON.stringify(response.manifest)).digest('hex');
  const proposal = await requestPromotion(paths.socketPath, '/v1/promotion/commit', {
    workflow_id: params.workflow_id,
    candidate_id: response.manifest.candidate_id,
    expected_workflow_revision: params.expected_workflow_revision,
    expected_promotion_revision: params.expected_promotion_revision,
    expected_candidate_revision: params.expected_candidate_revision,
    manifest_digest: manifestDigest,
    fingerprint_before: before,
    fingerprint_after: finalFingerprint,
    idempotency_key: params.idempotency_key,
  }, headers, signal);
  return { proposal, manifest: response.manifest, fingerprint_scope: 'workspace regular-file bytes excluding .git, node_modules, .runtime, and coverage; symlinks and special files fail closed' };
}

function workflowCommand(params: Record<string, unknown>): Record<string, unknown> {
  const { action } = params;
  const fields: Record<string, string[]> = {
    create: ['mode', 'session_id', 'baseline_revision'],
    get: ['workflow_id'],
    add_candidate: ['workflow_id', 'expected_revision', 'candidate_id'],
    start_candidate_work: ['workflow_id', 'expected_revision'],
    complete_candidate: ['workflow_id', 'expected_revision', 'candidate_id', 'evidence'],
    assign_reviewer: ['workflow_id', 'expected_revision'],
    review: ['workflow_id', 'expected_revision', 'decision', 'evidence'],
    accept: ['workflow_id', 'expected_revision', 'selected_candidate_id'],
    cancel: ['workflow_id', 'expected_revision'],
  };
  const required = fields[String(action)];
  if (!required) throw new Error('unsupported workflow action');
  const missing = required.filter(field => params[field] === undefined ||
    (typeof params[field] === 'string' && !params[field].trim()));
  if (missing.length) throw new Error(`SPECTRE Lab ${action} requires ${missing.join(', ')}`);
  if (action === 'review' && !['approve', 'request_changes'].includes(String(params.decision))) {
    throw new Error('SPECTRE Lab review decision must be approve or request_changes');
  }
  if (action === 'review') {
    if (params.decision === 'approve' && (typeof params.selected_candidate_id !== 'string' || !params.selected_candidate_id.trim())) {
      throw new Error('SPECTRE Lab review approve requires selected_candidate_id');
    }
    if (params.decision === 'request_changes' && !Array.isArray(params.candidate_ids)) {
      throw new Error('SPECTRE Lab review request_changes requires candidate_ids');
    }
  }
  const command: Record<string, unknown> = { action };
  for (const field of ['mode', 'session_id', 'baseline_revision', 'workflow_id', 'expected_revision', 'candidate_id', 'evidence', 'decision', 'selected_candidate_id', 'candidate_ids']) {
    if (params[field] !== undefined) command[field] = params[field];
  }
  return command;
}
async function executeWorkflow(params: Record<string, unknown>, signal: AbortSignal | undefined, ctx: { cwd: string, agent?: { kind?: string, id?: string } }) {
  const agent = ctx.agent;
  if (!agent || (agent.kind !== 'main' && agent.kind !== 'sub') || typeof agent.id !== 'string' ||
      !agent.id.trim() || agent.id.length > 128 || /[\u0000-\u001f\u007f]/.test(agent.id)) {
    throw new Error('SPECTRE Lab requires verified OMP agent identity');
  }
  let config;
  try {
    config = await readDashboardConfig(dashboardConfigPath());
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new Error('SPECTRE Lab dashboard auth is missing. Check `spectre status`; use `spectre dashboard` only when no existing or ambiguous SPECTRE service is present.');
    }
    throw error;
  }
  if (!['127.0.0.1', '::1'].includes(config.bind.host) || !Number.isInteger(config.bind.port) || config.bind.port < 1) {
    throw new Error('SPECTRE Lab requires a configured loopback dashboard');
  }
  const credential = config.credentials.find(item => item.enabled && item.role === 'operator');
  if (!credential) throw new Error('SPECTRE Lab requires an enabled operator dashboard credential');
  const action = String(params.action);
  const mainActions: Record<string, true> = { create: true, get: true, start_candidate_work: true, accept: true, cancel: true, propose_promotion: true, session_open: true, session_get: true, session_inspect: true, session_close: true };
  const subActions: Record<string, true> = { add_candidate: true, complete_candidate: true, assign_reviewer: true, review: true };
  if ((mainActions[action] && agent.kind !== 'main') ||
      (subActions[action] && agent.kind !== 'sub')) {
    throw new Error(`SPECTRE Lab action '${action}' requires a ${mainActions[action] ? 'main' : 'sub'} agent`);
  }
  if (action === 'candidate_action' && params.operation === 'fork' && agent.kind !== 'main') {
    throw new Error('SPECTRE Lab candidate fork requires a main agent');
  }
  if (action === 'candidate_action' && ['patch', 'undo', 'redo', 'reset'].includes(String(params.operation)) && agent.kind !== 'sub') {
    throw new Error('SPECTRE Lab candidate refinement requires an assigned subagent');
  }
  const authority = new AbortController();
  const abort = () => authority.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    if (action === 'propose_promotion') {
      if (typeof params.workflow_id !== 'string' || !Number.isSafeInteger(params.expected_workflow_revision) ||
          !Number.isSafeInteger(params.expected_promotion_revision) || !Number.isSafeInteger(params.expected_candidate_revision) ||
          typeof params.idempotency_key !== 'string') throw new Error('SPECTRE promotion requires workflow, candidate, promotion revisions and an idempotency key');
      const result = await executePromotion(params, authority.signal, agent, ctx.cwd, credential.token_hash);
      if (!result || typeof result !== 'object' || Array.isArray(result) ||
          !('proposal' in result) || !('manifest' in result) || !('fingerprint_scope' in result) ||
          !result.proposal || typeof result.proposal !== 'object' || Array.isArray(result.proposal) ||
          !('workflow_id' in result.proposal) || typeof result.proposal.workflow_id !== 'string' ||
          !('candidate_id' in result.proposal) || typeof result.proposal.candidate_id !== 'string' ||
          !('state' in result.proposal) || typeof result.proposal.state !== 'string' ||
          !('revision' in result.proposal) || typeof result.proposal.revision !== 'number' || !Number.isSafeInteger(result.proposal.revision) ||
          typeof result.fingerprint_scope !== 'string') throw new Error('SPECTRE promotion returned an invalid proposal');
      const proposal = {
        workflow_id: result.proposal.workflow_id,
        candidate_id: result.proposal.candidate_id,
        state: result.proposal.state,
        revision: result.proposal.revision,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify({ proposal, manifest: result.manifest, fingerprint_scope: result.fingerprint_scope }) }],
        details: { action, promotionRevision: proposal.revision },
      };
    }
    let endpoint = '/v1/lab/workflows';
    let command: Record<string, unknown>;
    if ((sessionActions as readonly string[]).includes(action)) {
      endpoint = '/v1/lab/native';
      command = { type: action };
      if (action === 'session_open') {
        if (typeof params.target_url !== 'string' || !params.target_url.trim()) throw new Error('SPECTRE Lab session_open requires target_url');
        if (typeof ctx.cwd !== 'string' || !ctx.cwd.startsWith('/')) throw new Error('SPECTRE Lab session_open requires an absolute OMP project path');
        command = { type: action, project_id: ctx.cwd, target_url: params.target_url };
      } else if (action === 'session_get') {
        if (typeof params.session_id !== 'string' || !params.session_id.trim()) throw new Error('SPECTRE Lab session_get requires session_id');
        command = { type: action, session_id: params.session_id };
      } else if (action === 'session_inspect') {
        if (typeof params.session_id !== 'string' || !params.session_id.trim() ||
            !Number.isSafeInteger(params.expected_revision) || typeof params.source !== 'string') {
          throw new Error('SPECTRE Lab session_inspect requires session_id, expected_revision and source');
        }
        command = { type: action, session_id: params.session_id, expected_revision: params.expected_revision, source: params.source, ...(params.selector !== undefined ? { selector: params.selector } : {}) };
      } else if (action === 'session_close') {
        if (typeof params.session_id !== 'string' || !params.session_id.trim() || !Number.isSafeInteger(params.expected_revision)) {
          throw new Error('SPECTRE Lab session_close requires session_id and expected_revision');
        }
        command = { type: action, session_id: params.session_id, expected_revision: params.expected_revision };
      }
    } else if (action === 'candidate_action') {
      endpoint = '/v1/lab/native';
      if (typeof params.workflow_id !== 'string' || !params.workflow_id.trim() ||
          typeof params.operation !== 'string' || !candidateOperations.includes(params.operation as typeof candidateOperations[number])) {
        throw new Error('SPECTRE Lab candidate_action requires workflow_id and a supported operation');
      }
      if (typeof params.candidate_id !== 'string' || !params.candidate_id.trim() ||
          !Number.isSafeInteger(params.session_revision) || !Number.isSafeInteger(params.candidate_revision) ||
          !Number.isSafeInteger(params.document_generation)) {
        throw new Error('SPECTRE Lab candidate_action requires candidate_id and valid session_revision, candidate_revision and document_generation');
      }
      if (['fork', 'patch', 'undo', 'redo', 'reset'].includes(params.operation) &&
          (typeof params.idempotency_key !== 'string' || !params.idempotency_key.trim())) {
        throw new Error(`SPECTRE Lab ${params.operation} requires idempotency_key`);
      }
      command = {
        type: action, workflow_id: params.workflow_id, operation: params.operation,
        candidate_id: params.candidate_id, session_revision: params.session_revision,
        candidate_revision: params.candidate_revision, document_generation: params.document_generation,
        ...(params.idempotency_key !== undefined ? { idempotency_key: params.idempotency_key } : {}),
        ...(params.input !== undefined ? { input: params.input } : {}),
      };
    } else if (action === 'candidate_preview') {
      endpoint = '/v1/lab/native';
      if (typeof params.workflow_id !== 'string' || !params.workflow_id.trim() ||
          typeof params.candidate_id !== 'string' || !params.candidate_id.trim()) {
        throw new Error('SPECTRE Lab candidate_preview requires workflow_id and candidate_id');
      }
      command = { type: action, workflow_id: params.workflow_id, candidate_id: params.candidate_id };
    } else {
      command = workflowCommand(params);
    }
    const dashboard = `http://${config.bind.host.includes(':') ? `[${config.bind.host}]` : config.bind.host}:${config.bind.port}`;
    const response = await fetch(`${dashboard}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-spectre-dashboard-hash': credential.token_hash,
        'x-spectre-agent-id': agent.id,
        'x-spectre-agent-kind': agent.kind,
      },
      body: JSON.stringify(command),
      signal: authority.signal,
    });
    const result = await readWorkflowResponse(response) as { error?: { message?: string, code?: string } };
    if (!response.ok) {
      const message = String(result?.error?.message ?? 'workflow request failed')
        .replaceAll(credential.token_hash, '[redacted]')
        .replace(/sha256:[0-9a-f]{64}/g, '[redacted]')
        .slice(0, 256);
      throw new Error(`SPECTRE Lab ${result?.error?.code ?? response.status}: ${message}`);
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], details: { action: command.action } };
  } catch (error) {
    if (signal?.aborted) throw new Error('SPECTRE Lab request canceled');
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export default function (pi: ExtensionAPI) {
  const z = pi.zod;
  pi.registerTool({
    name: 'spectre_lab',
    label: 'SPECTRE Live Lab',
    description: 'Operate authenticated SPECTRE Live Lab sessions, reversible CSS candidates, preview and role-bound workflow actions. Promotion uses private owner-only IPC; no caller path or manifest input is accepted.',
    approval: 'exec',
    parameters: z.object({
      action: z.enum(toolActions),
      expected_workflow_revision: z.number().int().min(0).optional(),
      expected_promotion_revision: z.number().int().min(0).optional(),
      expected_candidate_revision: z.number().int().min(0).optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
      mode: z.enum(['small', 'complex']).optional(),
      session_id: z.string().min(1).max(256).optional(),
      baseline_revision: z.number().int().min(0).optional(),
      workflow_id: z.string().min(1).max(256).optional(),
      expected_revision: z.number().int().min(0).optional(),
      candidate_id: z.string().min(1).max(256).optional(),
      evidence: z.string().min(1).max(8192).optional(),
      decision: z.enum(['approve', 'request_changes']).optional(),
      selected_candidate_id: z.string().min(1).max(256).optional(),
      candidate_ids: z.array(z.string().min(1).max(256)).max(3).optional(),
      target_url: z.string().min(1).max(2048).optional(),
      source: z.enum(['summary', 'dom', 'css', 'a11y']).optional(),
      selector: z.string().min(1).max(256).optional(),
      operation: z.enum(candidateOperations).optional(),
      session_revision: z.number().int().min(0).optional(),
      candidate_revision: z.number().int().min(0).optional(),
      document_generation: z.number().int().min(0).optional(),
      input: z.any().optional(),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return executeWorkflow(params, signal, ctx);
    },
  });
  pi.registerTool({
    name: 'spectre_manage',
    label: 'SPECTRE management',
    description: 'Run SPECTRE-managed exploratory or automated browser QA, or optional project-native Playwright operations.',
    approval: 'exec',
    parameters: z.object({
      action: z.enum(actions),
      profile: z.enum(profiles).optional(),
      browser: z.enum(browsers).optional(),
      workers: z.number().int().min(1).max(32).optional(),
      base: z.string().optional(),
      lines: z.number().int().min(1).max(10000).optional(),
      dryRun: z.boolean().optional(),
      withDeps: z.boolean().optional(),
      mode: z.enum(['managed']).optional(),
      url: z.string().optional(),
      interactions: z.array(z.object({ action: z.enum(['click']), accessible_name: z.string().min(1).max(256) })).max(5).optional(),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (params.action === 'version') return { content: [{ type: 'text', text: `SPECTRE ${PLUGIN_VERSION}; QA engine v${QA_ENGINE_VERSION}; extension=${fileURLToPath(import.meta.url)}; runnerPath=${script}; node=${nodeRuntime}` }], details: { pluginVersion: PLUGIN_VERSION, qaEngineVersion: QA_ENGINE_VERSION } };
      const result = await execute(ctx.cwd, runnerArgs(params.action, params), signal);
      if (result.code !== 0) throw new Error(`SPECTRE QA '${params.action}' exited ${result.code}.\n${result.output}`);
      return { content: [{ type: 'text', text: result.output }], details: { exitCode: 0, operation: params.action } };
    }
  });
  pi.registerCommand('spectre', {
    description: 'SPECTRE commands: /spectre [doctor|plan|setup|test|explore|debug|lab] ...',
    handler: async (input, ctx) => {
      const request = input.trim() || 'lab';
      const [action = 'lab', ...rest] = request.split(/\s+/);
      if (action === 'lab') {
        const workflow = rest.join(' ');
        pi.sendMessage({
          customType: 'spectre-lab-request',
          content: `Use spectre_lab for this typed workflow request: ${workflow || 'inspect the current workflow'}. Work in ${ctx.cwd}.`,
          display: true,
          attribution: 'user',
        });
        return;
      }
      const qaActions: readonly string[] = actions;
      if (!qaActions.includes(action)) {
        ctx.ui.notify('Use /spectre doctor|plan|setup|test|explore|debug or /spectre lab.', 'info');
        return;
      }
      pi.sendMessage({
        customType: 'spectre-manage-request',
        content: `Use spectre_manage to perform: ${request}. Work in ${ctx.cwd}. Report measured results and do not claim success on skipped runs.`,
        display: true,
        attribution: 'user',
      });
    },
  });
}
