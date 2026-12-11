import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isValidPid, pidLiveness } from './file-lock.mjs';
import { runProcess } from './runner.mjs';

const DEFAULT_FETCH_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCAL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCK_POLL_MS = 200;
const DEFAULT_FETCH_ATTEMPTS = 2;
const MAX_CACHED_PR_REFS = 32;
const REPACK_PACK_THRESHOLD = 40;
const RECLAIM_STALE_MS = 2000;
const HTTP_LOW_SPEED_LIMIT = '1000';
const HTTP_LOW_SPEED_TIME = '120';

const FLAGS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const CACHE_ACCESS_BYPASS_CODES = new Set(['EACCES', 'EROFS', 'EPERM']);
const HARDLINK_UNSUPPORTED_CODES = new Set(['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV']);
const TOP_LEVEL_GIT_LOCKS = ['config.lock', 'packed-refs.lock', 'HEAD.lock', 'shallow.lock', 'gc.pid'];

const TRANSIENT_FETCH_ERROR = new RegExp([
  'operation too slow',
  'low speed limit',
  'rpc failed',
  'early eof',
  'unexpected disconnect',
  'remote end hung up unexpectedly',
  'connection reset',
  'connection timed out',
  'recv failure',
  'send failure',
  'ssl_read',
  'openssl ssl_',
  'gnutls',
  'schannel',
  'tls (?:handshake|connect|connection|alert|read|error|.*timeout)',
  'could not resolve host',
  'temporary failure in name resolution',
  'returned error: (?:429|5\\d\\d)',
  'http (?:429|5\\d\\d)',
].join('|'), 'i');

const LOCAL_CACHE_CORRUPTION = new RegExp([
  'object file .* is empty',
  'unable to read sha1',
  'unable to read tree',
  'unable to unpack',
  'missing (?:blob|tree|commit) object',
  'non-monotonic index',
  'bad index version',
  'packfile .* cannot be accessed',
  'packed object .* is corrupt',
  '(?:corrupt|broken) (?:loose object|pack|packfile|index|commit|tree|blob)',
  'inflate: data stream error',
  'incorrect data check',
  'invalid sha1 pointer',
  'unable to create .*\\.lock.*file exists',
  'could not lock config file',
].join('|'), 'i');

const NON_CACHE_LOCAL_ERROR = /no space left on device|enospc|permission denied|eacces|read-only file system|erofs/i;

export function gitSubcommand(args) {
  let subcommand = '';
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (FLAGS_WITH_VALUE.has(token)) {
      index++;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (!subcommand) {
      subcommand = token;
      if (subcommand !== 'submodule') return subcommand;
      continue;
    }
    return `${subcommand} ${token}`;
  }
  return subcommand;
}

export function normalizeGitStderr(text) {
  if (typeof text !== 'string' || !text) return '';
  const lines = text.split('\n').map(line => {
    const segments = line.split('\r').map(part => part.trimEnd()).filter(Boolean);
    return segments.at(-1) ?? '';
  }).filter(Boolean);
  return lines.join('\n').slice(-2000);
}

export async function runGit(args, options = {}) {
  try {
    return await runProcess('git', args, options);
  } catch (error) {
    const subcommand = gitSubcommand(args);
    const label = subcommand ? `git ${subcommand}` : 'git';
    const colon = error.message.indexOf(': ');
    const detail = colon >= 0 ? normalizeGitStderr(error.message.slice(colon + 2)) : '';
    const suffix = detail ? `: ${detail}` : '';
    if (error.termination === 'timeout') {
      error.message = `${label} timed out after ${options.timeoutMs}ms${suffix}`;
    } else if (error.termination === 'exit' || error.termination === 'signal') {
      error.message = `${label} failed (${error.signal ?? error.exitCode})${suffix}`;
    }
    throw error;
  }
}

export async function hasCommit(cwd, sha, env, timeoutMs = DEFAULT_LOCAL_TIMEOUT_MS) {
  try {
    await runGit(['cat-file', '-e', `${sha}^{commit}`], { cwd, env, timeoutMs });
    return true;
  } catch {
    return false;
  }
}

export function isTransientFetchError(error) {
  if (!error) return false;
  if (error.termination === 'timeout') return true;
  if (error.termination !== 'exit') return false;
  return TRANSIENT_FETCH_ERROR.test(error.message ?? '');
}

export function isLocalCacheCorruption(error) {
  if (!error || error.termination !== 'exit') return false;
  const message = error.message ?? '';
  const colon = message.indexOf(': ');
  const detail = colon >= 0 ? message.slice(colon + 2) : message;
  // Strip remote:-prefixed lines so remote stderr or repository URLs cannot trigger local cache wipes.
  const localLines = detail.split('\n').filter(line => !/^\s*remote:/i.test(line)).join('\n');
  return LOCAL_CACHE_CORRUPTION.test(localLines);
}

export async function fetchWithRetry({
  cwd,
  env,
  remote = 'origin',
  refspecs,
  cloneUrl = '',
  extraConfig = [],
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  delay = sleep,
  log = () => {},
}) {
  const httpFlags = /^https?:\/\//i.test(cloneUrl)
    ? ['-c', `http.lowSpeedLimit=${HTTP_LOW_SPEED_LIMIT}`, '-c', `http.lowSpeedTime=${HTTP_LOW_SPEED_TIME}`]
    : [];
  const args = [...extraConfig, ...httpFlags, 'fetch', '--no-tags', '--progress', remote, ...refspecs];
  for (let attempt = 1; ; attempt++) {
    try {
      return await runGit(args, { cwd, env, timeoutMs });
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientFetchError(error)) throw error;
      log(`Git fetch attempt ${attempt}/${maxAttempts} failed (${error.termination}); retrying`);
      await delay(2000 * attempt);
    }
  }
}

function safeHomedir() {
  try { return homedir(); }
  catch { return ''; }
}

export function resolveCacheDir(repo, cloneUrl, env = process.env) {
  const configured = env.CODJIFLO_GIT_CACHE_DIR?.trim();
  let cacheRoot;
  if (configured) {
    if (['off', 'none'].includes(configured.toLowerCase())) return null;
    cacheRoot = resolve(configured);
  } else {
    if (/^file:/i.test(cloneUrl)) return null;
    const rawXdg = env.XDG_CACHE_HOME?.trim();
    // Per the XDG Base Directory Specification, ignore non-absolute XDG_CACHE_HOME values.
    const xdg = rawXdg && isAbsolute(rawXdg) ? rawXdg : '';
    const rawHome = env.HOME?.trim() || env.USERPROFILE?.trim() || safeHomedir();
    const home = rawHome && isAbsolute(rawHome) ? rawHome : '';
    const base = xdg || (home ? join(home, '.cache') : '');
    if (!base) return null;
    cacheRoot = resolve(base, 'codjiflo-reviewer', 'repos');
  }
  const slug = String(repo || 'repo')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'repo';
  const hash = createHash('sha256').update(cloneUrl).digest('hex').slice(0, 16);
  const key = `${slug}-${hash}`;
  return {
    cacheRoot,
    cacheDir: join(cacheRoot, `${key}.git`),
    lockPath: join(cacheRoot, `${key}.lock`),
  };
}

async function createLockExclusive(lockPath, content) {
  const handle = await open(lockPath, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw error;
  }
  await handle.close();
}

async function createLockFile(lockPath, payload) {
  const content = `${JSON.stringify(payload)}\n`;
  if (process.platform === 'win32') {
    await createLockExclusive(lockPath, content);
    return;
  }
  const tmpPath = `${lockPath}.${process.pid}.${payload.nonce}.tmp`;
  await writeFile(tmpPath, content, { mode: 0o600 });
  try {
    await link(tmpPath, lockPath);
  } catch (error) {
    if (HARDLINK_UNSUPPORTED_CODES.has(error.code)) {
      await createLockExclusive(lockPath, content);
      return;
    }
    throw error;
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

async function readLockRecord(lockPath) {
  let info;
  let raw;
  try {
    [info, raw] = await Promise.all([stat(lockPath), readFile(lockPath, 'utf8')]);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing' };
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !isValidPid(parsed.pid)
        || typeof parsed.nonce !== 'string' || !/^[A-Za-z0-9-]+$/.test(parsed.nonce)) {
      return { state: 'invalid', raw, identity: `ino-${info.ino}` };
    }
    return { state: 'valid', pid: parsed.pid, nonce: parsed.nonce, raw, identity: parsed.nonce };
  } catch {
    return { state: 'invalid', raw, identity: `ino-${info.ino}` };
  }
}

async function releaseOwnedLock(lockPath, nonce) {
  const record = await readLockRecord(lockPath).catch(() => ({ state: 'missing' }));
  if (record.state !== 'valid' || record.nonce !== nonce) return;
  await unlink(lockPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function tryReclaimStaleLock(lockPath, staleRecord, staleReclaimObserved) {
  // Scope the reclaim lock to this specific dead lock's identity so it can never collide with a newer live lock.
  const reclaimPath = `${lockPath}.reclaim.${staleRecord.identity}`;
  const reclaimPayload = { pid: process.pid, nonce: randomUUID() };
  try {
    await createLockFile(reclaimPath, reclaimPayload);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const holder = await readLockRecord(reclaimPath);
    if (holder.state === 'missing') {
      staleReclaimObserved.delete(reclaimPath);
      return false;
    }
    if (holder.state === 'valid' && pidLiveness(holder.pid) === 'alive') {
      staleReclaimObserved.delete(reclaimPath);
      return false;
    }
    const observed = staleReclaimObserved.get(reclaimPath);
    if (!observed || observed.raw !== holder.raw) {
      staleReclaimObserved.set(reclaimPath, { raw: holder.raw, since: performance.now() });
      return false;
    }
    if (performance.now() - observed.since < RECLAIM_STALE_MS) return false;
    // Re-verify both the stale reclaim holder and the underlying stale lock before removing the abandoned reclaim file.
    const [recheckHolder, recheckLock] = await Promise.all([readLockRecord(reclaimPath), readLockRecord(lockPath)]);
    if (recheckHolder.state !== 'missing' && recheckHolder.raw === holder.raw
        && (recheckHolder.state !== 'valid' || pidLiveness(recheckHolder.pid) !== 'alive')
        && recheckLock.state !== 'missing' && recheckLock.raw === staleRecord.raw) {
      await unlink(reclaimPath).catch(unlinkError => { if (unlinkError.code !== 'ENOENT') throw unlinkError; });
    }
    staleReclaimObserved.delete(reclaimPath);
    return false;
  }
  try {
    const current = await readLockRecord(lockPath);
    if (current.state === 'missing') return true;
    if (current.raw !== staleRecord.raw) return false;
    if (current.state === 'valid' && pidLiveness(current.pid) === 'alive') return false;
    await unlink(lockPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return true;
  } finally {
    staleReclaimObserved.delete(reclaimPath);
    await releaseOwnedLock(reclaimPath, reclaimPayload.nonce);
  }
}

export async function withRepoLock(lockPath, {
  timeoutMs = 10 * 60 * 1000,
  pollMs = DEFAULT_LOCK_POLL_MS,
  delay = sleep,
  onWait = () => {},
} = {}, fn) {
  const payload = { pid: process.pid, nonce: randomUUID() };
  const deadline = performance.now() + timeoutMs;
  const staleReclaimObserved = new Map();
  let waiting = false;
  let invalidSince;
  while (true) {
    try {
      await createLockFile(lockPath, payload);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for Git cache lock after ${timeoutMs}ms`);
    }
    const record = await readLockRecord(lockPath);
    if (record.state === 'missing') {
      invalidSince = undefined;
      continue;
    }
    if (record.state === 'invalid') {
      invalidSince ??= performance.now();
      if (performance.now() - invalidSince >= 1000) {
        const reclaimed = await tryReclaimStaleLock(lockPath, record, staleReclaimObserved);
        if (reclaimed) {
          invalidSince = undefined;
          continue;
        }
      }
    } else {
      invalidSince = undefined;
      if (pidLiveness(record.pid) !== 'alive') {
        const reclaimed = await tryReclaimStaleLock(lockPath, record, staleReclaimObserved);
        if (reclaimed) continue;
      }
    }
    if (!waiting) {
      onWait();
      waiting = true;
    }
    const remaining = Math.max(0, deadline - performance.now());
    if (remaining === 0) throw new Error(`Timed out waiting for Git cache lock after ${timeoutMs}ms`);
    await delay(Math.min(pollMs, remaining));
  }
  try {
    return await fn();
  } finally {
    await releaseOwnedLock(lockPath, payload.nonce);
  }
}

async function removeLockfilesInTree(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      await removeLockfilesInTree(fullPath);
    } else if (entry.name.endsWith('.lock')) {
      await unlink(fullPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}

// Called only while holding the exclusive per-repo lock, so no live Git process owns cacheDir.
async function cleanStaleGitLockfiles(cacheDir) {
  await Promise.all([
    ...TOP_LEVEL_GIT_LOCKS.map(name => unlink(join(cacheDir, name)).catch(() => {})),
    removeLockfilesInTree(join(cacheDir, 'refs')).catch(() => {}),
  ]);
}

async function isValidBareRepo(cacheDir, env, timeoutMs) {
  try {
    const info = await stat(join(cacheDir, 'objects'));
    if (!info.isDirectory()) return false;
    const bare = (await runGit(['rev-parse', '--is-bare-repository'], { cwd: cacheDir, env, timeoutMs })).trim();
    return bare === 'true';
  } catch {
    return false;
  }
}

async function readNamedRefs(cacheDir, names, env, timeoutMs) {
  const map = new Map();
  try {
    const output = await runGit(['for-each-ref', '--format=%(refname) %(objectname)', ...names], { cwd: cacheDir, env, timeoutMs });
    for (const line of output.split('\n')) {
      const space = line.indexOf(' ');
      if (space > 0) map.set(line.slice(0, space), line.slice(space + 1));
    }
  } catch {
    // Missing refs are treated as absent.
  }
  return map;
}

async function maintainCache(cacheDir, activePrRef, env, timeoutMs) {
  try {
    const refs = (await runGit(['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/codjiflo/pr-*'], {
      cwd: cacheDir, env, timeoutMs,
    })).split('\n').filter(ref => ref && ref !== activePrRef);
    const keepOthers = Math.max(0, MAX_CACHED_PR_REFS - 1);
    for (const ref of refs.slice(keepOthers)) {
      await runGit(['update-ref', '-d', ref], { cwd: cacheDir, env, timeoutMs }).catch(() => {});
    }
    const packDir = join(cacheDir, 'objects', 'pack');
    const packCount = (await readdir(packDir).catch(() => [])).filter(name => name.endsWith('.pack')).length;
    if (packCount > REPACK_PACK_THRESHOLD) {
      await runGit(['-c', 'gc.autoDetach=false', 'gc', '--quiet'], { cwd: cacheDir, env, timeoutMs });
    }
  } catch {
    // Clean up any Git lockfiles if gc failed or timed out; maintenance must not fail a ready checkout.
    await cleanStaleGitLockfiles(cacheDir);
  }
}

// Fetch into a fresh staging directory first and swap atomically so failed fetches never destroy an existing cache.
async function buildColdCache({ cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log }) {
  const staging = `${cacheDir}.init-${randomUUID()}`;
  const backup = `${cacheDir}.old-${randomUUID()}`;
  let swappedExisting = false;
  try {
    await mkdir(staging, { mode: 0o700 });
    await runGit(['init', '--bare', staging], { env: gitEnv, timeoutMs: localTimeoutMs });
    await runGit(['config', 'gc.auto', '0'], { cwd: staging, env: gitEnv, timeoutMs: localTimeoutMs });
    await runGit(['config', 'gc.autoDetach', 'false'], { cwd: staging, env: gitEnv, timeoutMs: localTimeoutMs });
    await runGit(['remote', 'add', 'origin', cloneUrl], { cwd: staging, env: gitEnv, timeoutMs: localTimeoutMs });
    const refspecs = base === head
      ? [`+${base}:refs/codjiflo/base`]
      : [`+${base}:refs/codjiflo/base`, `+${head}:${prRef}`];
    const started = performance.now();
    await fetchWithRetry({
      cwd: staging, env: gitEnv, remote: cloneUrl, refspecs, cloneUrl,
      extraConfig: ['-c', 'gc.auto=0', '-c', 'gc.autoDetach=false'],
      timeoutMs: fetchTimeoutMs, delay, log,
    });
    const fetchMs = Math.round(performance.now() - started);
    try {
      await rename(cacheDir, backup);
      swappedExisting = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await rename(staging, cacheDir);
    } catch (error) {
      if (swappedExisting) await rename(backup, cacheDir).catch(() => {});
      throw error;
    }
    if (swappedExisting) await rm(backup, { recursive: true, force: true }).catch(() => {});
    return fetchMs;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function cloneFromCache({ cacheDir, cloneUrl, cwd, gitEnv, localTimeoutMs }) {
  const started = performance.now();
  await runGit(['-c', 'protocol.file.allow=always', 'clone', '--local', '--no-checkout', '--no-tags', '--origin', 'origin', cacheDir, cwd], {
    env: gitEnv, timeoutMs: localTimeoutMs,
  });
  await runGit(['remote', 'set-url', 'origin', cloneUrl], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  return Math.round(performance.now() - started);
}

function isNonCacheLocalFailure(error) {
  if (!error) return false;
  if (error.termination === 'timeout') return true;
  if (['ENOSPC', 'EACCES', 'EROFS', 'EPERM'].includes(error.code)) return true;
  return NON_CACHE_LOCAL_ERROR.test(error.message ?? '');
}

async function bypassedCheckout({ cloneUrl, base, head, cwd, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log }) {
  await runGit(['init', cwd], { env: gitEnv, timeoutMs: localTimeoutMs });
  await runGit(['remote', 'add', 'origin', cloneUrl], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  const fetchStart = performance.now();
  await fetchWithRetry({
    cwd, env: gitEnv, remote: 'origin', refspecs: base === head ? [base] : [base, head], cloneUrl,
    timeoutMs: fetchTimeoutMs, delay, log,
  });
  const fetchMs = Math.round(performance.now() - fetchStart);
  const checkoutStart = performance.now();
  await runGit(['checkout', '--detach', head], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  return { cacheState: 'bypassed', fetchMs, cloneMs: 0, checkoutMs: Math.round(performance.now() - checkoutStart) };
}

export async function prepareRepositoryCheckout({
  repo,
  number,
  cloneUrl,
  base,
  head,
  cwd,
  env = process.env,
  gitEnv,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  localTimeoutMs = DEFAULT_LOCAL_TIMEOUT_MS,
  delay = sleep,
  log = () => {},
}) {
  const prRef = Number.isSafeInteger(number) && number > 0 ? `refs/codjiflo/pr-${number}` : 'refs/codjiflo/head';
  const explicitCacheDir = Boolean(env.CODJIFLO_GIT_CACHE_DIR?.trim());
  let cache = resolveCacheDir(repo, cloneUrl, env);
  if (cache) {
    try {
      await mkdir(cache.cacheRoot, { recursive: true, mode: 0o700 });
      await access(cache.cacheRoot, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch (error) {
      if (explicitCacheDir || !CACHE_ACCESS_BYPASS_CODES.has(error.code)) throw error;
      log(`Git cache root unavailable (${error.code}); bypassing cache`);
      cache = null;
    }
  }
  if (!cache) {
    return bypassedCheckout({ cloneUrl, base, head, cwd, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log });
  }

  let cacheState = 'hit';
  let fetchMs = 0;
  let cloneMs = 0;

  const populateFromCache = async ({ forceCold = false } = {}) => withRepoLock(cache.lockPath, {
    timeoutMs: Math.max(fetchTimeoutMs * 2, 10 * 60 * 1000),
    delay,
    onWait: () => log('Git cache waiting for repository lock'),
  }, async () => {
    let fetchedDelta = false;
    const valid = !forceCold && await isValidBareRepo(cache.cacheDir, gitEnv, localTimeoutMs);
    if (!valid) {
      cacheState = 'cold';
      fetchMs += await buildColdCache({
        cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
      });
    } else {
      await cleanStaleGitLockfiles(cache.cacheDir);
      const [hasBase, hasHead, existingRefs] = await Promise.all([
        hasCommit(cache.cacheDir, base, gitEnv, localTimeoutMs),
        base === head ? Promise.resolve(true) : hasCommit(cache.cacheDir, head, gitEnv, localTimeoutMs),
        readNamedRefs(cache.cacheDir, ['refs/codjiflo/base', prRef], gitEnv, localTimeoutMs),
      ]);
      const headPresent = base === head ? hasBase : hasHead;
      const refspecs = [];
      if (!hasBase) refspecs.push(`+${base}:refs/codjiflo/base`);
      if (!headPresent && head !== base) refspecs.push(`+${head}:${prRef}`);
      if (refspecs.length) {
        cacheState = 'warm';
        const started = performance.now();
        try {
          await fetchWithRetry({
            cwd: cache.cacheDir, env: gitEnv, remote: cloneUrl, refspecs, cloneUrl,
            extraConfig: ['-c', 'gc.auto=0', '-c', 'gc.autoDetach=false'],
            timeoutMs: fetchTimeoutMs, delay, log,
          });
          fetchMs += Math.round(performance.now() - started);
          fetchedDelta = true;
        } catch (error) {
          if (!isLocalCacheCorruption(error)) throw error;
          log('Git cache appeared corrupted during fetch; rebuilding cold cache');
          cacheState = 'cold';
          fetchMs += await buildColdCache({
            cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
          });
        }
      }
      if (cacheState !== 'cold') {
        try {
          if (hasBase && existingRefs.get('refs/codjiflo/base') !== base) {
            await runGit(['update-ref', 'refs/codjiflo/base', base], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
          }
          if (headPresent && head !== base && existingRefs.get(prRef) !== head) {
            await runGit(['update-ref', prRef, head], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
          }
        } catch {
          log('Git cache ref update failed; rebuilding cold cache');
          cacheState = 'cold';
          fetchMs += await buildColdCache({
            cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
          });
        }
      }
    }
    try {
      cloneMs += await cloneFromCache({ cacheDir: cache.cacheDir, cloneUrl, cwd, gitEnv, localTimeoutMs });
    } catch (error) {
      if (cacheState === 'cold' || isNonCacheLocalFailure(error)) throw error;
      log('Git cache clone failed; rebuilding cold cache');
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      cacheState = 'cold';
      fetchMs += await buildColdCache({
        cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
      });
      cloneMs += await cloneFromCache({ cacheDir: cache.cacheDir, cloneUrl, cwd, gitEnv, localTimeoutMs });
    }
    if (fetchedDelta && cacheState === 'warm') {
      await maintainCache(cache.cacheDir, prRef, gitEnv, localTimeoutMs);
    }
  });

  try {
    await populateFromCache();
  } catch (error) {
    if (!explicitCacheDir && CACHE_ACCESS_BYPASS_CODES.has(error.code)) {
      log(`Git cache lock unavailable (${error.code}); bypassing cache`);
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      return bypassedCheckout({ cloneUrl, base, head, cwd, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log });
    }
    throw error;
  }

  let checkoutStart = performance.now();
  try {
    await runGit(['checkout', '--detach', head], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  } catch (error) {
    if (cacheState === 'cold' || isNonCacheLocalFailure(error)) throw error;
    log('Git checkout from cache failed; rebuilding cold cache');
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    await populateFromCache({ forceCold: true });
    checkoutStart = performance.now();
    await runGit(['checkout', '--detach', head], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  }
  const checkoutMs = Math.round(performance.now() - checkoutStart);
  return { cacheState, fetchMs, cloneMs, checkoutMs };
}
