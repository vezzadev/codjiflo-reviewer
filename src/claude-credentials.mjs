import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { acquireLock } from './file-lock.mjs';

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const REASON = /^[A-Za-z0-9_-]{1,80}$/;
const MIN_API_KEY_LENGTH = 8;
const MIN_RATE_LIMIT_COOLDOWN_MS = 1_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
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
        || typeof entry.apiKey !== 'string' || entry.apiKey.length < MIN_API_KEY_LENGTH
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
  if (credentials.some(entry => credentials.some(key => entry.id.includes(key.apiKey) || entry.quotaGroup.includes(key.apiKey)))) {
    throw failure('key labels must not contain credentials');
  }
  return credentials;
}

async function readPrivate(file, kind) {
  let handle;
  try {
    // Refuse symlinks and check the opened inode, not a prior path stat.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || (process.getuid && info.uid !== process.getuid())) {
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

async function privateDirectory(directory, leaf = true) {
  try {
    // Allow symlinked ancestor directories (e.g. dotfiles or volume mounts),
    // but refuse a symlinked leaf storage directory itself.
    const info = leaf ? await lstat(directory) : await stat(directory);
    if (!info.isDirectory() || (leaf && info.isSymbolicLink())) throw failure('storage parent must be a directory');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      if (error.message?.startsWith('Claude credentials:')) throw error;
      throw failure('storage parent must be a directory');
    }
    const parent = path.dirname(directory);
    if (parent !== directory) await privateDirectory(parent, false);
    try { await mkdir(directory, { mode: 0o700 }); } catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700 || (process.getuid && info.uid !== process.getuid())) {
      throw failure('new storage directory must be private (0700)');
    }
  }
}

async function atomicWrite(file, value) {
  await privateDirectory(path.dirname(file));
  const stagingPath = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(stagingPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(stagingPath, file);
  } finally {
    try { await handle?.close(); } finally { await rm(stagingPath, { force: true }); }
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

function reconcileState(stored, credentials, recover = false) {
  const state = recover
    ? { version: 1, cursor: 0, keys: {} }
    : validateState(stored === undefined ? { version: 1, cursor: 0, keys: {} } : stored);
  const current = {};
  for (const credential of credentials) {
    const previous = state.keys[credential.id];
    current[credential.id] = previous?.fingerprint === credential.fingerprint && previous?.quotaGroup === credential.quotaGroup
      ? { ...previous }
      : freshEntry(credential);
  }
  return {
    version: 1,
    cursor: credentials.length ? state.cursor % credentials.length : 0,
    keys: current,
  };
}

async function acquireRoutingLock(lock) {
  try {
    return await acquireLock(lock, { label: 'Claude routing', staleLabel: 'Claude routing', onWait: () => {} });
  } catch (error) {
    const message = String(error?.message ?? 'could not acquire routing lock')
      .replace('confirm no preparation is running', 'confirm no review or claude-keys process is running');
    throw failure(message);
  }
}

async function withState(config, operation, { recover = false } = {}) {
  await privateDirectory(path.dirname(config.stateFile));
  const lock = `${config.stateFile}.lock`;
  const handle = await acquireRoutingLock(lock);
  try {
    await handle.writeFile(`pid=${process.pid}\n`);
    // Re-read credentials inside the critical section so old in-flight callers
    // cannot restore/disable credentials replaced by another process.
    const value = await readPrivate(config.keysFile, 'configuration');
    const credentials = value === undefined ? [] : validateKeys(value);
    config.credentials = credentials;
    config.mode = credentials.length ? 'api-pool' : 'oauth-only';
    const stored = recover ? undefined : await readPrivate(config.stateFile, 'routing state');
    const state = reconcileState(stored, credentials, recover);
    const result = await operation(state, credentials);
    validateState(state);
    await atomicWrite(config.stateFile, state);
    return result;
  } finally {
    try { await handle.close(); } finally { await rm(lock, { force: true }); }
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
      || (status === 'cooldown' && retryAt === null)) {
    throw failure('invalid unavailability update');
  }
  // A short cooldown can elapse during attempt cleanup before state persistence.
  if (status === 'cooldown' && retryAt <= now) return;
  await withState(config, (state, credentials) => {
    const safeReason = typeof reason === 'string' && REASON.test(reason)
      && !credentials.some(key => reason.includes(key.apiKey)) ? reason : 'unavailable';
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

// Read-only status inspection: never creates directories, acquires locks, or rewrites state.
export async function getClaudeCredentialStatus(config, now = Date.now()) {
  const value = await readPrivate(config.keysFile, 'configuration');
  const credentials = value === undefined ? [] : validateKeys(value);
  config.credentials = credentials;
  config.mode = credentials.length ? 'api-pool' : 'oauth-only';
  if (!credentials.length) return { mode: 'oauth-only', cursor: 0, keys: [] };
  const stored = await readPrivate(config.stateFile, 'routing state');
  const state = reconcileState(stored, credentials);
  return {
    mode: 'api-pool',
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
  };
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
  // Anthropic's workspace/user-defined spend-limit response names a UTC reset date/time.
  const regain = /\bYou will regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}(?::\d{2})?) UTC\b/i.exec(text);
  if (regain) {
    const time = regain[2].length === 5 ? `${regain[2]}:00` : regain[2];
    const value = Date.parse(`${regain[1]}T${time}Z`);
    return Number.isFinite(value) && value > now ? value : null;
  }
  const datedUtc = /\b(?:reset|resets|until|on|at)\s+(?:(?:at|on)\s+)?(\d{4}-\d{2}-\d{2})\s+at\s+(\d{2}:\d{2}(?::\d{2})?)\s*UTC\b/i.exec(text);
  if (datedUtc) {
    const time = datedUtc[2].length === 5 ? `${datedUtc[2]}:00` : datedUtc[2];
    const value = Date.parse(`${datedUtc[1]}T${time}Z`);
    return Number.isFinite(value) && value > now ? value : null;
  }
  const iso = /\b(?:reset|resets|until|on|at)\s+(?:(?:at|on)\s+)?(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?)(?!\s+at\s+\d{2}:\d{2})\b/i.exec(text);
  const value = iso ? Date.parse(iso[1]) : NaN;
  return Number.isFinite(value) && value > now ? value : null;
}

function parseAnthropicErrorPayload(text) {
  // Scan balanced JSON objects across the entire error message so multiline /
  // pretty-printed bodies and trailing metadata segments still parse cleanly.
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = index;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        try {
          const parsed = JSON.parse(text.slice(start, index + 1));
          if (parsed?.type === 'error' && parsed.error && typeof parsed.error === 'object') {
            return {
              type: typeof parsed.error.type === 'string' ? parsed.error.type : null,
              message: typeof parsed.error.message === 'string' ? parsed.error.message : null,
            };
          }
        } catch { /* keep scanning */ }
        start = -1;
      }
    }
  }
  return null;
}

// Classify terminal Anthropic provider errorMessage strings emitted by OMP.
// Only provider quota/rate-limit errors authorize credential rotation or OAuth
// fallback; authentication/permission/config errors remain fatal.
export function classifyOmpQuotaMessage(errorMessage, now = Date.now()) {
  if (typeof errorMessage !== 'string' || !errorMessage.trim()) return null;
  const trimmed = errorMessage.trim();
  const statusMatch = /^(?:(?:API\s+)?Error:\s*)?(\d{3})\b/i.exec(trimmed);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
  const payload = parseAnthropicErrorPayload(trimmed);
  const errorType = payload?.type ?? null;
  const bodyText = payload?.message
    ?? trimmed.split('\n').filter(line => !/^raw-http-request=/i.test(line.trim())).join('\n');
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
  const rateLimitType = ['rate_limit_error', 'rate_limit_reached'].includes(errorType);
  if (rateLimitType || (httpStatus === 429 && (/\brate[_ ]limit/i.test(bodyText) || /\btoo many requests\b/i.test(bodyText)))) {
    const retryMatch = /\bretry-after-ms=(\d+)\b/.exec(trimmed);
    const retryMs = retryMatch ? Number(retryMatch[1]) : NaN;
    const cooldownMs = Number.isFinite(retryMs) && retryMs > 0
      ? Math.min(Math.max(Math.trunc(retryMs), MIN_RATE_LIMIT_COOLDOWN_MS), MAX_RATE_LIMIT_COOLDOWN_MS)
      : RATE_LIMIT_COOLDOWN_MS;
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
