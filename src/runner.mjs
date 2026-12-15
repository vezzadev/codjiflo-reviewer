import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { presetRunner } from './commands.mjs';
import { describeResolutionMismatch, reviewSchema } from './prompt.mjs';
import { envSecrets, secretRedactor } from './redaction.mjs';
import { ompLogFormatter } from './omp-log.mjs';
import { agyLogFormatter } from './agy-log.mjs';
import { MAX_INLINE_INPUT } from './input-budget.mjs';
import {
  claimClaudeCredential,
  classifyOmpQuota,
  loadClaudeCredentials,
  markClaudeUnavailable,
} from './claude-credentials.mjs';

const REVIEW_TIMEOUT_MS = 45 * 60 * 1000;

const CONVERSATION_ID_FIELD = /"conversation_id"\s*:\s*"([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})"/gi;
const AGY_MODEL_SLUG = /^[a-z0-9][a-z0-9._-]*$/i;
const AGY_EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i;

// Only protocol error fields are diagnostics; never publish raw model/tool
// output or stderr. Intermediate provider failures may recover inside OMP.
function ompDiagnostics(stdout, redact) {
  const messages = [];
  for (const line of (stdout ?? '').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const assistant = event?.type === 'agent_end' && Array.isArray(event.messages)
      ? event.messages.filter(message => message?.role === 'assistant').at(-1) : undefined;
    const message = assistant?.errorMessage;
    if (typeof message === 'string') messages.push(redact(message));
  }
  return messages.join('\n').slice(-1200);
}

// Only terminal protocol error fields are diagnostics; never publish raw model
// responses, tool output or stderr.
function agyDiagnostics(stdout, redact) {
  const messages = [];
  for (const line of (stdout ?? '').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const message = event?.event === 'result' ? event.result?.error : undefined;
    if (typeof message === 'string' && message.trim()) messages.push(redact(message));
  }
  return messages.join('\n').slice(-1200);
}

// Validate against the same closed JSON schema used by the review contract,
// independently of OMP's extension-side validation.
function matchesSchema(value, definition) {
  if (definition.enum && !definition.enum.includes(value)) return false;
  if (definition.type === 'object') {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && definition.required.every(key => Object.hasOwn(value, key))
      && Object.keys(value).every(key => Object.hasOwn(definition.properties, key) && matchesSchema(value[key], definition.properties[key]));
  }
  if (definition.type === 'array') return Array.isArray(value) && value.every(item => matchesSchema(item, definition.items));
  if (definition.type === 'integer') return Number.isInteger(value) && value >= definition.minimum;
  if (definition.type === 'string') {
    if (typeof value !== 'string') return false;
    if (definition.minLength !== undefined) {
      // JSON Schema counts Unicode code points, not UTF-16 code units.
      let length = 0;
      for (const character of value) length++;
      if (length < definition.minLength) return false;
    }
    if (definition.pattern !== undefined && !new RegExp(definition.pattern).test(value)) return false;
    return true;
  }
  return typeof value === definition.type;
}

// Leak-free top-level schema mismatch summary for public diagnostics (never includes values or unknown key names).
function schemaMismatchDetail(value, definition, priorIds, allowPartial) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'missing or non-object';
  const problems = [];
  for (const key of definition.required) {
    if (!Object.hasOwn(value, key)) problems.push(`missing ${key}`);
    else if (!matchesSchema(value[key], definition.properties[key])) {
      if (key === 'resolutions') {
        const detail = describeResolutionMismatch(value.resolutions, priorIds, { allowPartial });
        problems.push(detail ? `invalid resolutions: ${detail.message}` : 'invalid resolutions');
      } else {
        problems.push(`invalid ${key}`);
      }
    }
  }
  if (Object.keys(value).some(key => !Object.hasOwn(definition.properties, key))) problems.push('unexpected fields');
  return problems.join(', ') || 'schema mismatch';
}

export function parseOmpReview(stdout, priorIds = []) {
  let events;
  try { events = stdout.split('\n').filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch { throw new Error('OMP review failed: invalid JSONL protocol output. See process logs for details.'); }
  if (events.some(event => !event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string')) {
    throw new Error('OMP review failed: invalid JSONL protocol output.');
  }
  const terminalIndex = events.findLastIndex(event => event.type === 'agent_end');
  const terminal = events[terminalIndex];
  const assistant = Array.isArray(terminal?.messages) ? terminal.messages.filter(message => message?.role === 'assistant').at(-1) : undefined;
  if (!terminal || terminal.isTerminal === false || assistant?.stopReason !== 'stop' || assistant.errorMessage
      || events.slice(terminalIndex + 1).some(event => ['agent_start', 'message_start', 'message_end', 'tool_execution_start', 'tool_execution_end'].includes(event.type))) {
    throw new Error('OMP review did not complete successfully (missing terminal agent_end or unsuccessful last assistant).');
  }
  const calls = type => events.filter(event => event.type === type && event.toolName === 'final_review');
  const allStarts = calls('tool_execution_start'), allEnds = calls('tool_execution_end');
  // A call the tool rejected (unparseable or invalid arguments) captured
  // nothing, so the model may correct it. Only a rejection the model saw is
  // a retry: an assistant message must end between it and the accepted call.
  // A rejected call beside or after the accepted one is a second review.
  const acceptedEnd = allEnds.find(event => event.isError === false);
  const acceptedStart = events.indexOf(allStarts.find(event => event.toolCallId === acceptedEnd?.toolCallId));
  const seen = events.slice(0, Math.max(acceptedStart, 0)).findLastIndex(event => event.type === 'message_end' && event.message?.role === 'assistant');
  // Events are classified by position, not by call ID alone: an ID reused
  // after the accepted call must not hide a later attempt.
  const early = event => events.indexOf(event) < seen;
  const retriedIds = new Set(allEnds.filter(event => event.isError === true && typeof event.toolCallId === 'string' && early(event)).map(event => event.toolCallId));
  const retried = event => early(event) && retriedIds.has(event.toolCallId);
  const starts = allStarts.filter(event => !retried(event)), ends = allEnds.filter(event => !retried(event));
  const singleAcceptedCall = starts.length === 1 && ends.length === 1 && ends[0].isError === false;
  const allowPartial = singleAcceptedCall && starts[0].args?.verdict === 'INCOMPLETE';
  const expectedSchema = reviewSchema(priorIds, { allowPartialResolutions: allowPartial });
  const schemaValid = singleAcceptedCall && matchesSchema(starts[0].args, expectedSchema);
  if (!singleAcceptedCall || typeof starts[0].toolCallId !== 'string' || !starts[0].toolCallId
      || ends[0].toolCallId !== starts[0].toolCallId
      || events.indexOf(ends[0]) <= events.indexOf(starts[0]) || events.indexOf(ends[0]) >= terminalIndex
      || !schemaValid) {
    // Counts only: with withheld logs this message is the sole diagnostic, and call arguments are review content.
    const failed = allEnds.filter(event => event.isError !== false).length;
    // OMP 19.1+ tool commands run inside bash and never reach this parser as tools; the bash
    // result lists each one in details.toolCommands ({ tool, mode, exitCode, args }).
    const viaShell = events.filter(event => event.type === 'tool_execution_end' && event.toolName === 'bash')
      .flatMap(event => Array.isArray(event.result?.details?.toolCommands) ? event.result.details.toolCommands : [])
      .filter(command => command?.tool === 'final_review' && command.mode === 'execute').length;
    const mismatch = singleAcceptedCall && !schemaValid ? ` (${schemaMismatchDetail(starts[0].args, expectedSchema, priorIds, allowPartial)})` : '';
    const detail = `${allStarts.length} started, ${allEnds.length} completed, ${failed} rejected${singleAcceptedCall ? `, arguments or ordering invalid${mismatch}` : ''}${viaShell ? `; final_review ran ${viaShell}x as a bash tool command` : ''}`;
    throw new Error(`OMP review failed: missing, duplicate, failed or malformed final_review result (final_review calls: ${detail}).`);
  }
  return starts[0].args;
}

export function parseAgyReview(stdout, priorIds = []) {
  let events;
  try { events = stdout.split('\n').filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch { throw new Error('Antigravity review failed: invalid JSONL protocol output. See process logs for details.'); }
  if (events.some(event => !event || typeof event !== 'object' || Array.isArray(event) || typeof event.event !== 'string')) {
    throw new Error('Antigravity review failed: invalid JSONL protocol output.');
  }
  const results = events.filter(event => event.event === 'result');
  const terminal = results[0];
  const terminalIndex = terminal ? events.indexOf(terminal) : -1;
  const result = terminal?.result;
  const badFinish = result?.finished_reason != null && result.finished_reason !== ''
    && (typeof result.finished_reason !== 'string' || !['stop', 'success'].includes(result.finished_reason.toLowerCase()));
  if (results.length !== 1 || !result || typeof result !== 'object' || Array.isArray(result)
      || result.status !== 'SUCCESS' || result.error || badFinish
      || events.slice(terminalIndex + 1).some(event => ['init', 'step_update', 'result'].includes(event.event))) {
    throw new Error('Antigravity review did not complete successfully (missing, duplicate, or unsuccessful terminal result).');
  }
  const allowPartial = result.structured_output?.verdict === 'INCOMPLETE';
  const expectedSchema = reviewSchema(priorIds, { allowPartialResolutions: allowPartial });
  if (!matchesSchema(result.structured_output, expectedSchema)) {
    throw new Error(`Antigravity review failed: missing or malformed structured_output result (${schemaMismatchDetail(result.structured_output, expectedSchema, priorIds, allowPartial)}).`);
  }
  return result.structured_output;
}

export const HINDSIGHT_DISABLED_CONFIG = { disabled: true };

export const AGY_REVIEW_SETTINGS = {
  agentMode: 'auto',
  enableTerminalSandbox: true,
  allowNonWorkspaceAccess: false,
  disableSlashCommands: true,
  showTips: false,
  showFeedbackSurvey: false,
  notifications: false,
  permissions: {
    allow: ['read_file(*)', 'command(*)'],
    deny: ['write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
  },
};

// Disable capability discovery, not model providers or the shared auth store.
// These are exact OMP settings (docs/context-files.md and domain settings.ts).
export const OMP_REVIEW_CONFIG = {
  disabledProviders: ['native', 'claude', 'codex', 'gemini', 'opencode', 'github', 'agents', 'agents-md', 'claude-md', 'cursor', 'windsurf', 'cline', 'vscode', 'mcp-json', 'claude-plugins', 'omp-plugins', 'agent-plugins', 'ssh-json', 'builtin-defaults', 'omp-managed'],
  extensions: [],
  mcp: { enableProjectConfig: false, notifications: false },
  advisor: { enabled: false },
  memory: { backend: 'off' },
  autolearn: { enabled: false, autoContinue: false },
  prewalk: { enabled: false },
  plan: { enabled: false },
  todo: { enabled: false },
  // OMP 19 adds the goal and report_issue (Auto-QA) tools outside --tools and setActiveTools.
  goal: { enabled: false },
  dev: { autoqa: false },
  // OMP 19.1 renamed tools.xdev; enabled, it mounts final_review as a bash command the runner cannot observe.
  tools: { commands: false },
  providers: { cacheWarming: 'off' },
  read: { summarize: { enabled: false } },
  bash: { direnv: 'off', autoBackground: { enabled: false } },
  glob: { enabled: true },
  grep: { enabled: true },
  find: { enabled: 'on' },
};

export async function runProcess(command, args, { cwd, env = process.env, input, stream = false, streamOutput, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    // A separate process group lets a timeout stop CLI-spawned tools as well.
    const processGroup = process.platform !== 'win32';
    let child;
    try {
      child = spawn(command, args, { cwd, env, detached: processGroup, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      reject(Object.assign(error, { termination: 'spawn' }));
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      if (processGroup) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
      } else {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', data => { stdout += data; if (stream) (streamOutput?.stdout ?? (text => process.stdout.write(text)))(data); });
    child.stderr.on('data', data => { stderr += data; if (stream) (streamOutput?.stderr ?? (text => process.stderr.write(text)))(data); });
    child.on('error', error => { clearTimeout(timer); reject(Object.assign(error, { stdout, termination: 'spawn' })); });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(Object.assign(error, { stdout, termination: 'spawn' })); });
    child.stdin.end(input);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(Object.assign(new Error(`${command} timed out after ${timeoutMs}ms: ${stderr.slice(-2000)}`), { stdout, termination: 'timeout', exitCode: code, signal }));
      else if (code !== 0) reject(Object.assign(new Error(`${command} failed (${signal ?? code}): ${stderr.slice(-2000)}`), { stdout, termination: signal ? 'signal' : 'exit', exitCode: code, signal }));
      else resolve(stdout);
    });
  });
}

async function validateEvidenceDir(evidenceDir, parent) {
  if (evidenceDir === undefined) return undefined;
  if (typeof evidenceDir !== 'string' || !evidenceDir) {
    throw new Error('Staged evidence directory must be a non-empty path inside the review temp directory');
  }
  const resolved = await realpath(evidenceDir);
  if (dirname(resolved) !== parent || !basename(resolved).startsWith('review-evidence-')) {
    throw new Error('Staged evidence directory must be a direct review-evidence-* child of the review temp directory');
  }
  return resolved;
}

async function cleanupAgyConversations(stdout, env) {
  if (typeof stdout !== 'string' || !stdout) return;
  let home;
  try { home = env?.HOME || env?.USERPROFILE || homedir(); }
  catch { return; }
  if (typeof home !== 'string' || !home) return;
  const ids = new Set();
  for (const match of stdout.matchAll(CONVERSATION_ID_FIELD)) ids.add(match[1]);
  if (!ids.size) return;
  const root = join(home, '.gemini', 'antigravity-cli');
  await Promise.all([...ids].flatMap(id => [
    rm(join(root, 'brain', id), { recursive: true, force: true }).catch(() => {}),
    rm(join(root, 'conversations', `${id}.db`), { force: true }).catch(() => {}),
    rm(join(root, 'conversations', `${id}.db-wal`), { force: true }).catch(() => {}),
    rm(join(root, 'conversations', `${id}.db-shm`), { force: true }).catch(() => {}),
    rm(join(root, 'presence', `${id}.lock`), { force: true }).catch(() => {}),
  ]));
}

function runtimeScratchEnv(base) {
  return {
    TMPDIR: join(base, 'tmp'), TMP: join(base, 'tmp'), TEMP: join(base, 'tmp'),
    XDG_CACHE_HOME: join(base, 'cache'), UV_CACHE_DIR: join(base, 'uv-cache'),
    UV_PROJECT_ENVIRONMENT: join(base, 'venv'), PYTHONPYCACHEPREFIX: join(base, 'pycache'),
  };
}

function reviewerEnv(env, runtimeEnv, hindsightConfigPath, contractPath) {
  const inherited = Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const upper = key.toUpperCase();
      return !upper.startsWith('HINDSIGHT_') && upper !== 'CODJIFLO_REVIEW_CONTRACT';
    }),
  );
  return {
    ...inherited,
    ...runtimeEnv,
    HINDSIGHT_DISABLED: 'true',
    HINDSIGHT_DISABLE_HOOKS: '1',
    HINDSIGHT_CONFIG: hindsightConfigPath,
    ...(contractPath ? { CODJIFLO_REVIEW_CONTRACT: contractPath } : {}),
  };
}

function ompAttemptEnv(env, runtimeEnv, hindsightConfigPath, contractPath, { authMode, apiAgentDir, apiKey }) {
  const base = reviewerEnv(env, runtimeEnv, hindsightConfigPath, contractPath);
  for (const key of Object.keys(base)) {
    const upper = key.toUpperCase();
    if (['ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN'].includes(upper)) delete base[key];
    if (authMode === 'api-key' && (
      ['ANTHROPIC_FOUNDRY_API_KEY', 'CLAUDE_CODE_USE_FOUNDRY', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CODING_AGENT_DIR', 'OMP_AGENT_DIR'].includes(upper)
      || upper.startsWith('OMP_AUTH_BROKER')
    )) {
      delete base[key];
    }
  }
  if (authMode === 'api-key') {
    base.PI_CODING_AGENT_DIR = apiAgentDir;
    base.ANTHROPIC_API_KEY = apiKey;
  }
  return base;
}

function stripYamlComment(line) {
  let quote = null;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const ch = line[index];
    if (quote) {
      if (quote === '"' && escaped) { escaped = false; continue; }
      if (quote === '"' && ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

// Detect an active (non-comment) providers.anthropic.apiKey entry in models.yml
// without dropping the file for other providers' apiKey settings or comments.
export function hasAnthropicApiKeyOverride(content) {
  const trimmed = content.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Boolean(parsed?.providers?.anthropic && Object.hasOwn(parsed.providers.anthropic, 'apiKey'));
    } catch { /* fall through to line scanner for flow YAML */ }
  }
  const lines = content.split(/\r?\n/).map(stripYamlComment);
  let providersIndent = null;
  let anthropicIndent = null;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const indent = raw.match(/^\s*/)[0].length;
    const text = raw.trim();
    if (providersIndent === null) {
      if (/^["']?providers["']?\s*:/.test(text)) {
        providersIndent = indent;
        const inline = text.replace(/^["']?providers["']?\s*:/, '').trim();
        if (inline && /["']?anthropic["']?\s*:[\s\S]*["']?apiKey["']?\s*:/.test(inline)) return true;
      }
      continue;
    }
    if (indent <= providersIndent) {
      providersIndent = null;
      anthropicIndent = null;
      if (/^["']?providers["']?\s*:/.test(text)) providersIndent = indent;
      continue;
    }
    if (anthropicIndent !== null && indent <= anthropicIndent) anthropicIndent = null;
    if (anthropicIndent === null) {
      if (/^["']?anthropic["']?\s*:/.test(text)) {
        anthropicIndent = indent;
        const inline = text.replace(/^["']?anthropic["']?\s*:/, '').trim();
        if (inline && /(?:^|[{,\s])["']?apiKey["']?\s*:/.test(inline)) return true;
      }
      continue;
    }
    if (/^["']?apiKey["']?\s*:/.test(text)) return true;
  }
  return false;
}

async function prepareApiAgentDir(env, scratch) {
  const apiAgentDir = join(scratch, 'omp-api-agent');
  await mkdir(apiAgentDir, { mode: 0o700 });
  let sourceDir = env.PI_CODING_AGENT_DIR || env.OMP_AGENT_DIR;
  if (!sourceDir) {
    let home;
    try { home = env.HOME || env.USERPROFILE || homedir(); } catch { home = undefined; }
    if (typeof home === 'string' && home) sourceDir = join(home, '.omp', 'agent');
  }
  if (!sourceDir) return apiAgentDir;
  let handle;
  try {
    handle = await open(join(sourceDir, 'models.yml'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return apiAgentDir;
    const content = await handle.readFile('utf8');
    // A models.yml providers.anthropic.apiKey override outranks ANTHROPIC_API_KEY in OMP.
    if (hasAnthropicApiKeyOverride(content)) return apiAgentDir;
    await writeFile(join(apiAgentDir, 'models.yml'), content, { mode: 0o600 });
  } catch {
    // models.yml is optional; missing or unreadable files fall back to OMP defaults.
  } finally {
    await handle?.close();
  }
  return apiAgentDir;
}

function failureStatus(error) {
  return error.termination === 'timeout' ? 'timed out'
    : error.termination === 'exit' ? `failed (exit ${error.exitCode})`
    : error.termination === 'signal' ? `failed (${error.signal})`
    : 'could not run';
}

async function runAgyReviewer({ preset, prompt, evidenceDir, priorIds = [], cwd, parent, env, logStream }) {
  const model = env.CODJIFLO_NEON_MODEL || preset.model;
  if (preset.provider !== 'antigravity' || typeof model !== 'string'
      || !AGY_MODEL_SLUG.test(model) || AGY_EFFORT_SUFFIX.test(model)) {
    throw new Error('Antigravity review model must be a base Antigravity model slug without provider prefix or effort suffix');
  }
  const activeSchema = reviewSchema(priorIds);
  const verifiedEvidence = await validateEvidenceDir(evidenceDir, parent);
  const scratch = await mkdtemp(join(parent, 'review-runtime-'));
  // Isolate writable tool caches/temp dirs from the ephemeral schema/settings files,
  // and pass workScratch via --add-dir so --sandbox mounts it writable even when temp is outside /tmp.
  const workScratch = join(scratch, 'work');
  const runtimeEnv = runtimeScratchEnv(workScratch);
  const secrets = envSecrets(env);
  if (logStream === 'withheld') console.log('Antigravity output withheld from logs: the reviewed repository is private.');
  const out = secretRedactor(secrets, text => { if (logStream === 'live') process.stdout.write(text); });
  const err = secretRedactor(secrets, text => { if (logStream === 'live') process.stderr.write(text); });
  const transcript = logStream === 'live' ? agyLogFormatter(text => out.write(text), secrets) : undefined;
  let stdout = '';
  try {
    await mkdir(workScratch, { mode: 0o700 });
    await Promise.all([...new Set(Object.values(runtimeEnv))].map(directory => mkdir(directory, { mode: 0o700 })));
    const schemaPath = join(scratch, 'schema.json');
    const settingsPath = join(scratch, 'settings.json');
    const hindsightConfigPath = join(scratch, 'hindsight.json');
    await Promise.all([
      writeFile(schemaPath, JSON.stringify(activeSchema), { mode: 0o600 }),
      writeFile(settingsPath, JSON.stringify(AGY_REVIEW_SETTINGS), { mode: 0o600 }),
      writeFile(hindsightConfigPath, JSON.stringify(HINDSIGHT_DISABLED_CONFIG), { mode: 0o600 }),
    ]);
    const input = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
    // Do not override HOME or copy credentials: agy owns its signed-in Google
    // account session and token refresh. Ephemeral settings and schema stay in scratch.
    stdout = await runProcess(env.CODJIFLO_AGY_BIN || 'agy', [
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', model, '--effort', preset.effort,
      '--json-schema', schemaPath, '--settings', settingsPath,
      '--disable-slash-commands', '--sandbox', '--print-timeout', '45m',
      '--add-dir', workScratch,
      ...(verifiedEvidence ? ['--add-dir', verifiedEvidence] : []),
    ], { cwd, env: reviewerEnv(env, runtimeEnv, hindsightConfigPath), input, stream: true,
      streamOutput: { stdout: chunk => transcript?.write(chunk), stderr: chunk => err.write(chunk) }, timeoutMs: 45 * 60 * 1000 });
  } catch (error) {
    stdout = error.stdout ?? stdout;
    const diagnostic = agyDiagnostics(stdout, out.redact);
    const logs = logStream === 'live' ? 'See process logs for details.' : 'Antigravity output was withheld from the logs; rerun the review locally for details.';
    throw new Error(`Antigravity review ${failureStatus(error)}.${diagnostic ? `\n${diagnostic}` : ` ${logs}`}`);
  } finally {
    transcript?.end();
    out.end();
    err.end();
    await cleanupAgyConversations(stdout, env).catch(() => {});
    await rm(scratch, { recursive: true, force: true });
  }
  try { return parseAgyReview(stdout, priorIds); }
  catch (error) {
    const diagnostic = agyDiagnostics(stdout, out.redact);
    throw new Error(`${error.message}${diagnostic ? `\n${diagnostic}` : ''}`);
  }
}

async function runOmpAttempt({
  model, effort, prompt, priorIds, cwd, parent, env, logStream,
  authMode, apiKey, remainingMs, out, err, currentSecrets,
}) {
  const timeoutMs = remainingMs();
  const scratch = await mkdtemp(join(parent, 'review-runtime-'));
  const runtimeEnv = runtimeScratchEnv(scratch);
  const transcript = logStream === 'live' ? ompLogFormatter(text => out.write(text), currentSecrets) : undefined;
  const ompConfig = authMode === 'api-key' ? { ...OMP_REVIEW_CONFIG, retry: { enabled: false } } : OMP_REVIEW_CONFIG;
  const maxTimeArg = timeoutMs >= REVIEW_TIMEOUT_MS ? '45m' : `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`;
  let stdout;
  try {
    await Promise.all([...new Set(Object.values(runtimeEnv))].map(directory => mkdir(directory, { mode: 0o700 })));
    const config = join(scratch, 'config.json');
    const hindsightConfigPath = join(scratch, 'hindsight.json');
    const contractPath = join(scratch, 'contract.json');
    const [apiAgentDir] = await Promise.all([
      authMode === 'api-key' ? prepareApiAgentDir(env, scratch) : Promise.resolve(undefined),
      writeFile(config, JSON.stringify(ompConfig), { mode: 0o600 }),
      writeFile(hindsightConfigPath, JSON.stringify(HINDSIGHT_DISABLED_CONFIG), { mode: 0o600 }),
      writeFile(contractPath, JSON.stringify({ priorIds }), { mode: 0o600 }),
    ]);
    // API-key attempts isolate PI_CODING_AGENT_DIR so OMP cannot silently spill
    // onto OAuth quota; OAuth runs keep the runner's shared OMP store.
    const attemptEnv = ompAttemptEnv(env, runtimeEnv, hindsightConfigPath, contractPath, { authMode, apiAgentDir, apiKey });
    stdout = await runProcess(env.CODJIFLO_OMP_BIN || 'omp', [
      '-p', '--mode', 'json', '--no-session', '--no-title', '--no-lsp', '--no-pty',
      '--no-extensions', '--no-skills', '--no-rules', '--tools', 'read,grep,glob,find,bash',
      '--model', model, '--thinking', effort, '--max-time', maxTimeArg,
      '--config', config, '--extension', fileURLToPath(new URL('./omp-review-extension.mjs', import.meta.url)),
    ], { cwd, env: attemptEnv, input: prompt, stream: true,
      streamOutput: { stdout: chunk => transcript?.write(chunk), stderr: chunk => err.write(chunk) }, timeoutMs });
  } catch (error) {
    if (authMode === 'api-key' && error.termination === 'exit') {
      const quota = classifyOmpQuota(error.stdout);
      if (quota) return { quota };
    }
    const diagnostic = ompDiagnostics(error.stdout, out.redact);
    const logs = logStream === 'live' ? 'See process logs for details.' : 'OMP output was withheld from the logs; rerun the review locally for details.';
    throw new Error(out.redact(`OMP review ${failureStatus(error)}.${diagnostic ? `\n${diagnostic}` : ` ${logs}`}`));
  } finally {
    transcript?.end();
    out.end();
    err.end();
    await rm(scratch, { recursive: true, force: true });
  }
  try {
    return { result: parseOmpReview(stdout, priorIds) };
  } catch (error) {
    if (authMode === 'api-key') {
      const quota = classifyOmpQuota(stdout);
      if (quota) return { quota };
    }
    const diagnostic = ompDiagnostics(stdout, out.redact);
    throw new Error(out.redact(`${error.message}${diagnostic ? `\n${diagnostic}` : ''}`));
  }
}

// Redact only free-text fields in the validated review payload so closed schema
// enum fields (verdict, side, priority, disposition, resolution status) are never altered.
function redactReviewResult(review, redact) {
  if (!review || typeof review !== 'object' || Array.isArray(review)) return review;
  return {
    ...review,
    summary: typeof review.summary === 'string' ? redact(review.summary) : review.summary,
    findings: Array.isArray(review.findings)
      ? review.findings.map(finding => (finding && typeof finding === 'object' ? {
        ...finding,
        path: typeof finding.path === 'string' ? redact(finding.path) : finding.path,
        title: typeof finding.title === 'string' ? redact(finding.title) : finding.title,
        body: typeof finding.body === 'string' ? redact(finding.body) : finding.body,
      } : finding))
      : review.findings,
    resolutions: review.resolutions && typeof review.resolutions === 'object' && !Array.isArray(review.resolutions)
      ? Object.fromEntries(Object.entries(review.resolutions).map(([id, entry]) => [
        id,
        entry && typeof entry === 'object'
          ? { ...entry, reason: typeof entry.reason === 'string' ? redact(entry.reason) : entry.reason }
          : entry,
      ]))
      : review.resolutions,
  };
}

export async function runReviewer({ preset, prompt, evidenceDir, priorIds = [], cwd, temp, env = process.env, logStream = 'live', timeoutMs = REVIEW_TIMEOUT_MS }) {
  if (prompt.length > MAX_INLINE_INPUT) throw new Error('Review input exceeds inline budget; structured evidence preparation is required');
  const parent = await realpath(temp), checkout = await realpath(cwd);
  const fromCheckout = relative(checkout, parent);
  if (fromCheckout === '' || (fromCheckout !== '..' && !fromCheckout.startsWith('..' + sep) && !isAbsolute(fromCheckout))) {
    throw new Error('Reviewer runtime scratch must be outside the checkout');
  }
  if (presetRunner(preset) === 'agy') {
    return runAgyReviewer({ preset, prompt, evidenceDir, priorIds, cwd, parent, env, logStream });
  }
  const model = env.CODJIFLO_OPUS_MODEL || preset.model;
  if (preset.provider !== 'anthropic' || !model.startsWith(`${preset.provider}/`) || !model.slice(preset.provider.length + 1)) {
    throw new Error('OMP review model must be explicitly provider-qualified and match its preset provider');
  }
  reviewSchema(priorIds);
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('OMP review timed out (total provider deadline).');
    return remaining;
  };
  const credentialPool = await loadClaudeCredentials(env);
  const knownSecrets = new Set([...envSecrets(env), ...credentialPool.credentials.map(credential => credential.apiKey)]);
  if (logStream === 'withheld') console.log('OMP output withheld from logs: the reviewed repository is private.');
  const out = secretRedactor([...knownSecrets], text => { if (logStream === 'live') process.stdout.write(text); });
  const err = secretRedactor([...knownSecrets], text => { if (logStream === 'live') process.stderr.write(text); });
  const rememberSecrets = extra => {
    const fresh = extra.filter(Boolean);
    for (const secret of fresh) knownSecrets.add(secret);
    out.add(fresh);
    err.add(fresh);
  };
  try {
    if (credentialPool.mode === 'api-pool') {
      const attempted = [];
      while (true) {
        remainingMs();
        const credential = await claimClaudeCredential(credentialPool, attempted);
        rememberSecrets([
          ...credentialPool.credentials.map(value => value.apiKey),
          ...(credential ? [credential.apiKey] : []),
        ]);
        if (!credential) break;
        attempted.push(credential.id);
        console.log(`OMP route: API credential ${credential.id}`);
        const attempt = await runOmpAttempt({
          model, effort: preset.effort, prompt, priorIds, cwd, parent, env, logStream,
          authMode: 'api-key', apiKey: credential.apiKey, remainingMs, out, err,
          currentSecrets: [...knownSecrets],
        });
        if (attempt.result) return redactReviewResult(attempt.result, out.redact);
        await markClaudeUnavailable(credentialPool, credential, attempt.quota);
        console.log(`OMP route: API credential ${credential.id} unavailable (${attempt.quota.reason})`);
      }
      console.log('OMP route: eligible API credentials unavailable; falling back to OMP OAuth quota');
    }
    const fallback = await runOmpAttempt({
      model, effort: preset.effort, prompt, priorIds, cwd, parent, env, logStream,
      authMode: 'oauth', remainingMs, out, err, currentSecrets: [...knownSecrets],
    });
    return redactReviewResult(fallback.result, out.redact);
  } catch (error) {
    throw new Error(out.redact(error?.message ?? 'OMP review failed'));
  } finally {
    out.end();
    err.end();
  }
}
