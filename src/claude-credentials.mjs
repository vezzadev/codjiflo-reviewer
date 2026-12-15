import { constants } from 'node:fs';
import { mkdir, open, rename, rm, lstat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { acquireLock } from './file-lock.mjs';

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const REASON = /^[A-Za-z0-9_-]{1,80}$/;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const fingerprint = key => createHash('sha256').update(key).digest('hex');
const failure = message => new Error(`Claude credentials: ${message}`);

function locations(env) {
  const home = env.HOME || homedir();
  return {
    keysFile: path.resolve(env.CODJIFLO_ANTHROPIC_KEYS_FILE || path.join(home, '.config/codjiflo/anthropic-keys.json')),
    stateFile: path.resolve(env.CODJIFLO_CLAUDE_STATE_FILE || path.join(home, '.local/state/codjiflo/claude-routing.json')),
  };
}

function validateKeys(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(k => k !== 'keys')
      || !Array.isArray(value.keys) || value.keys.length < 1) {
    throw failure('configuration must contain at least one key');
  }
  const ids = new Set();
  const secrets = new Set();
  const credentials = value.keys.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some(k => !['id', 'apiKey', 'quotaGroup'].includes(k))
        || typeof entry.id !== 'string' || !LABEL.test(entry.id)
        || typeof entry.apiKey !== 'string' || entry.apiKey.length < 1
        || /\s|[\x00-\x1f\x7f]/.test(entry.apiKey)
        || (entry.quotaGroup !== undefined && (typeof entry.quotaGroup !== 'string' || !LABEL.test(entry.quotaGroup)))
        || ids.has(entry.id) || secrets.has(entry.apiKey)) {
      throw failure('invalid key configuration');
    }
    ids.add(entry.id);
    secrets.add(entry.apiKey);
    return {
      id: entry.id,
      apiKey: entry.apiKey,
      quotaGroup: entry.quotaGroup ?? entry.id,
      fingerprint: fingerprint(entry.apiKey),
    };
  });
  if (credentials.some(entry => credentials.some(key => entry.id === key.apiKey || entry.quotaGroup === key.apiKey))) {
    throw failure('key labels must not contain credentials');
  }
  return credentials;
}

async function readPrivate(file, kind) {
  let handle;
  try {
    // Refuse symlinks and check the opened inode, not a prior path stat.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || (process.getuid && stat.uid !== process.getuid())) {
      throw failure(`${kind} must be an owner-only regular file (0600)`);
    }
    const text = await handle.readFile('utf8');
    try { return JSON.parse(text); } catch { throw failure(`invalid ${kind} JSON`); }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error.message?.startsWith('Claude credentials:')) throw error;
    throw failure(`cannot read ${kind}`);
  } finally {
    await handle?.close();
  }
}

async function privateDirectory(directory) {
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('storage parent must be a directory');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(directory);
    if (parent !== directory) await privateDirectory(parent);
    try { await mkdir(directory, { mode: 0o700 }); } catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || (process.getuid && stat.uid !== process.getuid())) {
      throw failure('new storage directory must be private (0700)');
    }
  }
}

async function atomicWrite(file, value) {
  await privateDirectory(path.dirname(file));
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, file);
  } finally {
    await handle?.close();
    await rm(temporary, { force: true });
  }
}

export async function loadClaudeCredentials(env = process.env) {
  const files = locations(env);
  const value = await readPrivate(files.keysFile, 'configuration');
  return {
    ...files,
    mode: value === undefined ? 'oauth-only' : 'api-pool',
    credentials: value === undefined ? [] : validateKeys(value),
  };
}

export async function configureClaudeCredentials(env, value) {
  const files = locations(env ?? process.env);
  const credentials = validateKeys(value);
  await atomicWrite(files.keysFile, { keys: credentials.map(({ id, apiKey, quotaGroup }) => ({ id, apiKey, quotaGroup })) });
}

function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)
      || state.version !== 1
      || !Number.isSafeInteger(state.cursor) || state.cursor < 0
      || !state.keys || typeof state.keys !== 'object' || Array.isArray(state.keys)
      || Object.keys(state).some(k => !['version', 'cursor', 'keys'].includes(k))) {
    throw failure('corrupt routing state; use reset to recover');
  }
  for (const [id, entry] of Object.entries(state.keys)) {
    if (!LABEL.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some(k => !['fingerprint', 'quotaGroup', 'status', 'retryAt', 'reason'].includes(k))
        || typeof entry.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(entry.fingerprint)
        || typeof entry.quotaGroup !== 'string' || !LABEL.test(entry.quotaGroup)
        || !['ready', 'cooldown', 'exhausted'].includes(entry.status)
        || !(entry.retryAt === null || (Number.isSafeInteger(entry.retryAt) && entry.retryAt >= 0))
        || !(entry.reason === null || (typeof entry.reason === 'string' && REASON.test(entry.reason)))
        || (entry.status === 'ready' && (entry.retryAt !== null || entry.reason !== null))
        || (entry.status === 'cooldown' && entry.retryAt === null)) {
      throw failure('corrupt routing state; use reset to recover');
    }
  }
  return state;
}

const freshEntry = credential => ({
  fingerprint: credential.fingerprint,
  quotaGroup: credential.quotaGroup,
  status: 'ready',
  retryAt: null,
  reason: null,
});

async function withState(config, operation, { recover = false } = {}) {
  await privateDirectory(path.dirname(config.stateFile));
  const lock = `${config.stateFile}.lock`;
  const handle = await acquireLock(lock, { label: 'Claude routing', staleLabel: 'Claude routing', onWait: () => {} });
  try {
    await handle.writeFile(`pid=${process.pid}\n`);
    // Re-read credentials inside the critical section so old in-flight callers
    // cannot restore/disable credentials replaced by another process.
    const value = await readPrivate(config.keysFile, 'configuration');
    const credentials = value === undefined ? [] : validateKeys(value);
    config.credentials = credentials;
    config.mode = credentials.length ? 'api-pool' : 'oauth-only';
    let state;
    if (recover) {
      state = { version: 1, cursor: 0, keys: {} };
    } else {
      const stored = await readPrivate(config.stateFile, 'routing state');
      state = validateState(stored === undefined ? { version: 1, cursor: 0, keys: {} } : stored);
    }
    const current = {};
    for (const credential of credentials) {
      const previous = state.keys[credential.id];
      current[credential.id] = previous?.fingerprint === credential.fingerprint && previous?.quotaGroup === credential.quotaGroup
        ? previous
        : freshEntry(credential);
    }
    state.keys = current;
    state.cursor = credentials.length ? state.cursor % credentials.length : 0;
    const result = await operation(state, credentials);
    validateState(state);
    await atomicWrite(config.stateFile, state);
    return result;
  } finally {
    await handle.close();
    await rm(lock, { force: true });
  }
}

export async function claimClaudeCredential(config, excludedIds = [], now = Date.now()) {
  return withState(config, (state, credentials) => {
    for (let offset = 0; offset < credentials.length; offset++) {
      const index = (state.cursor + offset) % credentials.length;
      const credential = credentials[index];
      const entry = state.keys[credential.id];
      if (entry.retryAt !== null && entry.retryAt <= now) Object.assign(entry, freshEntry(credential));
      if (excludedIds.includes(credential.id) || entry.status !== 'ready') continue;
      state.cursor = (index + 1) % credentials.length;
      return credential;
    }
    return null;
  });
}

export async function markClaudeUnavailable(config, credential, { status, retryAt, reason }, now = Date.now()) {
  if (!['cooldown', 'exhausted'].includes(status)
      || !(retryAt === null || (Number.isSafeInteger(retryAt) && retryAt >= 0))
      || (status === 'cooldown' && (retryAt === null || retryAt <= now))) {
    throw failure('invalid unavailability update');
  }
  const safeReason = typeof reason === 'string' && REASON.test(reason)
    && !config.credentials.some(key => reason.includes(key.apiKey)) ? reason : 'unavailable';
  await withState(config, (state, credentials) => {
    const current = credentials.find(key => key.id === credential.id
      && key.fingerprint === credential.fingerprint
      && key.quotaGroup === credential.quotaGroup);
    if (!current) return;
    for (const key of credentials) {
      if (key.quotaGroup !== current.quotaGroup) continue;
      const entry = state.keys[key.id];
      // Never shorten a concurrent block, especially indefinite exhaustion.
      if (entry.status !== 'ready' && (entry.retryAt === null || (retryAt !== null && entry.retryAt > retryAt))) continue;
      Object.assign(entry, { status, retryAt, reason: safeReason });
    }
  });
}

export async function getClaudeCredentialStatus(config, now = Date.now()) {
  return withState(config, (state, credentials) => ({
    mode: credentials.length ? 'api-pool' : 'oauth-only',
    cursor: state.cursor,
    keys: credentials.map(credential => {
      const entry = state.keys[credential.id];
      if (entry.retryAt !== null && entry.retryAt <= now) Object.assign(entry, freshEntry(credential));
      return {
        id: credential.id,
        quotaGroup: credential.quotaGroup,
        status: entry.status,
        retryAt: entry.retryAt,
        reason: entry.reason,
      };
    }),
  }));
}

export async function resetClaudeCredentials(config, ids = []) {
  // Full reset deliberately recovers malformed state. Targeted reset fails closed.
  return withState(config, (state, credentials) => {
    if (ids.some(id => !credentials.some(key => key.id === id))) throw failure('unknown key id');
    for (const credential of credentials) {
      if (!ids.length || ids.includes(credential.id)) state.keys[credential.id] = freshEntry(credential);
    }
  }, { recover: ids.length === 0 });
}

function resetFromText(text, now) {
  // Anthropic's workspace/user-defined spend-limit response names a reset date.
  const regain = /\bYou will regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}) UTC\b/.exec(text);
  if (regain) {
    const value = Date.parse(`${regain[1]}T${regain[2]}:00Z`);
    return Number.isFinite(value) && value > now ? value : null;
  }
  const match = /(?:reset|resets|until|on|at)\s+(?:(?:at|on)\s+)?(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?)/i.exec(text);
  const value = match ? Date.parse(match[1]) : NaN;
  return Number.isFinite(value) && value > now ? value : null;
}

function parseAnthropicErrorPayload(text) {
  const firstLine = text.split('\n', 1)[0];
  const start = firstLine.indexOf('{');
  const end = firstLine.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(firstLine.slice(start, end + 1));
    if (parsed?.type === 'error' && parsed.error && typeof parsed.error === 'object') {
      return {
        type: typeof parsed.error.type === 'string' ? parsed.error.type : null,
        message: typeof parsed.error.message === 'string' ? parsed.error.message : null,
      };
    }
  } catch { /* non-JSON body */ }
  return null;
}

// Classify terminal Anthropic provider errorMessage strings emitted by OMP.
// Only provider quota/rate-limit errors authorize credential rotation or OAuth
// fallback; authentication/permission/config errors remain fatal.
export function classifyOmpQuotaMessage(errorMessage, now = Date.now()) {
  if (typeof errorMessage !== 'string' || !errorMessage.trim()) return null;
  const trimmed = errorMessage.trim();
  const statusMatch = /^(?:API Error:\s*)?(\d{3})\b/i.exec(trimmed);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
  const payload = parseAnthropicErrorPayload(trimmed);
  const errorType = payload?.type ?? null;
  const bodyText = payload?.message ?? trimmed.split('\n', 1)[0];
  if (httpStatus === 401 || httpStatus === 403
      || ['authentication_error', 'permission_error', 'oauth_not_allowed_for_organization'].includes(errorType)) {
    return null;
  }
  const spendEligible = httpStatus === 400 || httpStatus === 429
    || ['invalid_request_error', 'rate_limit_error', 'billing_error', 'enforced_spend_limit_reached'].includes(errorType);
  if (spendEligible && (errorType === 'enforced_spend_limit_reached'
      || /\benforced_spend_limit_reached\b/.test(bodyText)
      || /\bYou have reached your specified (?:workspace )?API usage limits\b/i.test(bodyText))) {
    return { status: 'exhausted', retryAt: resetFromText(bodyText, now), reason: 'spend-limit' };
  }
  const creditEligible = httpStatus === 400 || ['invalid_request_error', 'billing_error'].includes(errorType);
  if (creditEligible && (/\bYour credit balance is too low to access the Anthropic API\b/i.test(bodyText)
      || /\bCredit balance is too low\b/i.test(bodyText)
      || /\bInsufficient (?:API )?credits\b/i.test(bodyText))) {
    return { status: 'exhausted', retryAt: null, reason: 'credit-balance' };
  }
  if (httpStatus === 429 && (['rate_limit_error', 'rate_limit_reached'].includes(errorType)
      || /\brate[_ ]limit/i.test(bodyText) || /\btoo many requests\b/i.test(bodyText))) {
    const retryMatch = /\bretry-after-ms=(\d+)\b/.exec(trimmed);
    const retryMs = retryMatch ? Number(retryMatch[1]) : NaN;
    const cooldownMs = Number.isSafeInteger(retryMs) && retryMs > 0 ? retryMs : RATE_LIMIT_COOLDOWN_MS;
    return { status: 'cooldown', retryAt: now + cooldownMs, reason: 'rate-limit' };
  }
  return null;
}

// Inspect only the terminal agent_end protocol error, never assistant prose or tool output.
export function classifyOmpQuota(stdout, now = Date.now()) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  let terminal;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'agent_end') terminal = event;
  }
  const assistant = Array.isArray(terminal?.messages)
    ? terminal.messages.filter(message => message?.role === 'assistant').at(-1)
    : undefined;
  if (assistant?.stopReason !== 'error' || typeof assistant.errorMessage !== 'string') return null;
  return classifyOmpQuotaMessage(assistant.errorMessage, now);
}
