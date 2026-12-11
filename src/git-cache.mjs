import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runProcess } from './runner.mjs';

const DEFAULT_FETCH_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCAL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_FETCH_ATTEMPTS = 2;
const MAX_CACHED_PR_REFS = 32;
const REPACK_PACK_THRESHOLD = 40;
const FLOCK_CONFLICT_EXIT = 75;
const HTTP_LOW_SPEED_LIMIT = '1000';
const HTTP_LOW_SPEED_TIME = '120';

const FLAGS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const CACHE_ACCESS_BYPASS_CODES = new Set(['EACCES', 'EROFS', 'EPERM']);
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
  '(?:packed|loose) object .* is corrupt',
  '(?:corrupt|broken) (?:loose object|pack|packfile|index|commit|tree|blob)',
  'sha1 mismatch',
  'inflate: data stream error',
  'incorrect data check',
  'invalid sha1 pointer',
  'unable to create .*\\.lock.*file exists',
  'could not lock config file',
].join('|'), 'i');

const CACHE_ACCESS_DENIED_MESSAGE = /permission denied|eacces|read-only file system|erofs/i;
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

function formatGitError(error, args, timeoutMs) {
  const subcommand = gitSubcommand(args);
  const label = subcommand ? `git ${subcommand}` : 'git';
  const colon = error.message.indexOf(': ');
  const detail = colon >= 0 ? normalizeGitStderr(error.message.slice(colon + 2)) : '';
  const suffix = detail ? `: ${detail}` : '';
  if (error.termination === 'timeout') {
    error.message = `${label} timed out after ${timeoutMs}ms${suffix}`;
  } else if (error.termination === 'exit' || error.termination === 'signal') {
    error.message = `${label} failed (${error.signal ?? error.exitCode})${suffix}`;
  }
  return error;
}

export async function runGit(args, options = {}) {
  try {
    return await runProcess('git', args, options);
  } catch (error) {
    throw formatGitError(error, args, options.timeoutMs);
  }
}

// Wrap cache-touching git subprocesses in a kernel flock so a detached git child that
// outlives a SIGKILLed Node process still holds opLockPath until it exits.
async function runCacheGit(opLockPath, args, options = {}) {
  try {
    return await runProcess('flock', ['-x', opLockPath, 'git', ...args], options);
  } catch (error) {
    throw formatGitError(error, args, options.timeoutMs);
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
  opLockPath,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  delay = sleep,
  log = () => {},
}) {
  const httpFlags = /^https?:\/\//i.test(cloneUrl)
    ? ['-c', `http.lowSpeedLimit=${HTTP_LOW_SPEED_LIMIT}`, '-c', `http.lowSpeedTime=${HTTP_LOW_SPEED_TIME}`]
    : [];
  const args = [...extraConfig, ...httpFlags, 'fetch', '--no-tags', remote, ...refspecs];
  const execGit = opLockPath
    ? () => runCacheGit(opLockPath, args, { cwd, env, timeoutMs })
    : () => runGit(args, { cwd, env, timeoutMs });
  for (let attempt = 1; ; attempt++) {
    try {
      return await execGit();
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
    key,
    cacheRoot,
    cacheDir: join(cacheRoot, `${key}.git`),
    lockPath: join(cacheRoot, `${key}.lock`),
    opLockPath: join(cacheRoot, `${key}.op.lock`),
  };
}

function flockTimeoutArg(timeoutMs) {
  return String(Math.max(0.01, timeoutMs / 1000));
}

// OS kernel advisory lock via util-linux `flock`: releases automatically on process exit,
// SIGKILL, OOM, or reboot with zero stale-lock files or PID/TOCTOU races.
export async function withRepoLock(lockPath, {
  timeoutMs = 10 * 60 * 1000,
  onWait = () => {},
} = {}, fn) {
  const holder = spawn('flock', [
    '-x', '-E', String(FLOCK_CONFLICT_EXIT), '-w', flockTimeoutArg(timeoutMs),
    lockPath, 'sh', '-c', 'printf "ACQUIRED\\n"; read -r _',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });

  let stdout = '';
  let stderr = '';
  holder.stdout.setEncoding('utf8');
  holder.stderr.setEncoding('utf8');
  holder.stderr.on('data', chunk => { stderr += chunk; });
  holder.stdin.on('error', () => {});

  const acquired = new Promise((resolveAcquire, rejectAcquire) => {
    let settled = false;
    const waitTimer = setTimeout(() => { if (!settled) onWait(); }, 200);
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(waitTimer);
      if (error) rejectAcquire(error);
      else resolveAcquire();
    };
    holder.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('ACQUIRED\n')) finish(null);
    });
    holder.once('error', error => finish(Object.assign(error, { termination: 'spawn' })));
    holder.once('close', (code, signal) => {
      if (code === FLOCK_CONFLICT_EXIT) {
        finish(Object.assign(new Error(`Timed out waiting for Git cache lock after ${timeoutMs}ms`), { termination: 'timeout' }));
      } else {
        const detail = stderr.trim();
        finish(Object.assign(new Error(`Git cache lock failed (${signal ?? code})${detail ? `: ${detail}` : ''}`), {
          termination: signal ? 'signal' : 'exit', exitCode: code, signal,
        }));
      }
    });
  });

  await acquired;
  try {
    return await fn();
  } finally {
    const closed = new Promise(resolveClose => {
      if (holder.exitCode !== null || holder.signalCode !== null) resolveClose();
      else holder.once('close', () => resolveClose());
    });
    holder.stdin.end();
    const killTimer = setTimeout(() => { holder.kill('SIGKILL'); }, 5000);
    await closed;
    clearTimeout(killTimer);
  }
}

// Block until any surviving detached git child from an abruptly killed prior holder exits.
async function waitForCacheOpDrain(opLockPath, timeoutMs) {
  try {
    await runProcess('flock', [
      '-x', '-E', String(FLOCK_CONFLICT_EXIT), '-w', flockTimeoutArg(timeoutMs), opLockPath, 'true',
    ], { timeoutMs: timeoutMs + 5000 });
  } catch (error) {
    if (error.exitCode === FLOCK_CONFLICT_EXIT) {
      throw Object.assign(new Error(`Timed out waiting for active Git cache operation after ${timeoutMs}ms`), { termination: 'timeout' });
    }
    throw error;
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

// Safe only after holding lockPath AND draining opLockPath so zero git processes touch cacheDir.
async function cleanStaleGitLockfiles(cacheDir) {
  await Promise.all([
    ...TOP_LEVEL_GIT_LOCKS.map(name => unlink(join(cacheDir, name)).catch(() => {})),
    removeLockfilesInTree(join(cacheDir, 'refs')).catch(() => {}),
  ]);
}

async function sweepOrphanedCacheDirs(cacheRoot, key) {
  const initPrefix = `${key}.git.init-`;
  const oldPrefix = `${key}.git.old-`;
  const entries = await readdir(cacheRoot).catch(() => []);
  await Promise.all(
    entries
      .filter(name => name.startsWith(initPrefix) || name.startsWith(oldPrefix))
      .map(name => rm(join(cacheRoot, name), { recursive: true, force: true }).catch(() => {})),
  );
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

async function maintainCache(cacheDir, opLockPath, activePrRef, env, timeoutMs) {
  try {
    const refs = (await runCacheGit(opLockPath, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/codjiflo/pr-*'], {
      cwd: cacheDir, env, timeoutMs,
    })).split('\n').filter(ref => ref && ref !== activePrRef);
    const keepOthers = Math.max(0, MAX_CACHED_PR_REFS - 1);
    for (const ref of refs.slice(keepOthers)) {
      await runCacheGit(opLockPath, ['update-ref', '-d', ref], { cwd: cacheDir, env, timeoutMs }).catch(() => {});
    }
    const packDir = join(cacheDir, 'objects', 'pack');
    const packCount = (await readdir(packDir).catch(() => [])).filter(name => name.endsWith('.pack')).length;
    if (packCount > REPACK_PACK_THRESHOLD) {
      await runCacheGit(opLockPath, ['-c', 'gc.autoDetach=false', 'gc', '--quiet'], { cwd: cacheDir, env, timeoutMs });
    }
  } catch {
    // Clean up any Git lockfiles if gc failed or timed out; maintenance must not fail a ready checkout.
    await cleanStaleGitLockfiles(cacheDir);
  }
}

// Fetch into a fresh staging directory first and swap atomically so failed fetches never destroy an existing cache.
async function buildColdCache({ cacheDir, opLockPath, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log }) {
  const staging = `${cacheDir}.init-${randomUUID()}`;
  const backup = `${cacheDir}.old-${randomUUID()}`;
  let swappedExisting = false;
  try {
    await mkdir(staging, { mode: 0o700 });
    await runCacheGit(opLockPath, ['init', '--bare', staging], { env: gitEnv, timeoutMs: localTimeoutMs });
    await runCacheGit(opLockPath, ['config', 'gc.auto', '0'], { cwd: staging, env: gitEnv, timeoutMs: localTimeoutMs });
    await runCacheGit(opLockPath, ['config', 'gc.autoDetach', 'false'], { cwd: staging, env: gitEnv, timeoutMs: localTimeoutMs });
    const refspecs = base === head
      ? [`+${base}:refs/codjiflo/base`]
      : [`+${base}:refs/codjiflo/base`, `+${head}:${prRef}`];
    const started = performance.now();
    await fetchWithRetry({
      cwd: staging, env: gitEnv, remote: cloneUrl, refspecs, cloneUrl, opLockPath,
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

async function cloneFromCache({ cacheDir, opLockPath, cloneUrl, cwd, gitEnv, localTimeoutMs }) {
  const started = performance.now();
  await runCacheGit(opLockPath, ['-c', 'protocol.file.allow=always', 'clone', '--local', '--no-checkout', '--no-tags', '--origin', 'origin', cacheDir, cwd], {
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

async function checkoutAndValidate({ cwd, base, head, gitEnv, localTimeoutMs }) {
  await runGit(['checkout', '--detach', head], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  if (base !== head) {
    await runGit(['merge-base', base, head], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
    await runGit(['diff', '--no-ext-diff', '--no-textconv', '--numstat', base, head, '--'], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  }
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
  const lockTimeoutMs = Math.max(fetchTimeoutMs * 2, 10 * 60 * 1000);

  const populateFromCache = async ({ forceCold = false } = {}) => withRepoLock(cache.lockPath, {
    timeoutMs: lockTimeoutMs,
    onWait: () => log('Git cache waiting for repository lock'),
  }, async () => {
    await waitForCacheOpDrain(cache.opLockPath, lockTimeoutMs);
    await sweepOrphanedCacheDirs(cache.cacheRoot, cache.key);
    let fetchedDelta = false;
    const valid = !forceCold && await isValidBareRepo(cache.cacheDir, gitEnv, localTimeoutMs);
    if (!valid) {
      cacheState = 'cold';
      fetchMs += await buildColdCache({
        cacheDir: cache.cacheDir, opLockPath: cache.opLockPath, cloneUrl, base, head, prRef,
        gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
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
            cwd: cache.cacheDir, env: gitEnv, remote: cloneUrl, refspecs, cloneUrl, opLockPath: cache.opLockPath,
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
            cacheDir: cache.cacheDir, opLockPath: cache.opLockPath, cloneUrl, base, head, prRef,
            gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
          });
        }
      }
      if (cacheState !== 'cold') {
        try {
          if (hasBase && existingRefs.get('refs/codjiflo/base') !== base) {
            await runCacheGit(cache.opLockPath, ['update-ref', 'refs/codjiflo/base', base], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
          }
          if (headPresent && head !== base && existingRefs.get(prRef) !== head) {
            await runCacheGit(cache.opLockPath, ['update-ref', prRef, head], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
          }
        } catch (error) {
          if (isNonCacheLocalFailure(error)) throw error;
          log('Git cache ref update failed; rebuilding cold cache');
          cacheState = 'cold';
          fetchMs += await buildColdCache({
            cacheDir: cache.cacheDir, opLockPath: cache.opLockPath, cloneUrl, base, head, prRef,
            gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
          });
        }
      }
    }
    try {
      cloneMs += await cloneFromCache({
        cacheDir: cache.cacheDir, opLockPath: cache.opLockPath, cloneUrl, cwd, gitEnv, localTimeoutMs,
      });
    } catch (error) {
      if (cacheState === 'cold' || isNonCacheLocalFailure(error)) throw error;
      log('Git cache clone failed; rebuilding cold cache');
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      cacheState = 'cold';
      fetchMs += await buildColdCache({
        cacheDir: cache.cacheDir, opLockPath: cache.opLockPath, cloneUrl, base, head, prRef,
        gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
      });
      cloneMs += await cloneFromCache({
        cacheDir: cache.cacheDir, opLockPath: cache.opLockPath, cloneUrl, cwd, gitEnv, localTimeoutMs,
      });
    }
    if (fetchedDelta && cacheState === 'warm') {
      await maintainCache(cache.cacheDir, cache.opLockPath, prRef, gitEnv, localTimeoutMs);
    }
  });

  try {
    await populateFromCache();
  } catch (error) {
    const flockMissing = error.termination === 'spawn' && error.code === 'ENOENT';
    const defaultAccessDenied = !explicitCacheDir && (CACHE_ACCESS_BYPASS_CODES.has(error.code) || CACHE_ACCESS_DENIED_MESSAGE.test(error.message ?? ''));
    if (flockMissing || defaultAccessDenied) {
      log(`Git cache unavailable (${flockMissing ? 'flock not found' : error.code || 'read-only'}); bypassing cache`);
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      return bypassedCheckout({ cloneUrl, base, head, cwd, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log });
    }
    throw error;
  }

  let checkoutStart = performance.now();
  try {
    await checkoutAndValidate({ cwd, base, head, gitEnv, localTimeoutMs });
  } catch (error) {
    if (cacheState === 'cold' || isNonCacheLocalFailure(error)) throw error;
    log('Git checkout validation from cache failed; rebuilding cold cache');
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    await populateFromCache({ forceCold: true });
    checkoutStart = performance.now();
    await checkoutAndValidate({ cwd, base, head, gitEnv, localTimeoutMs });
  }
  const checkoutMs = Math.round(performance.now() - checkoutStart);
  return { cacheState, fetchMs, cloneMs, checkoutMs };
}
