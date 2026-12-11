import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runProcess } from './runner.mjs';

const DEFAULT_FETCH_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCAL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCK_POLL_MS = 200;
const DEFAULT_FETCH_ATTEMPTS = 2;
const MAX_CACHED_PR_REFS = 32;
const REPACK_PACK_THRESHOLD = 40;
const HTTP_LOW_SPEED_LIMIT = '1000';
const HTTP_LOW_SPEED_TIME = '120';

const FLAGS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);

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
  'tls',
  'could not resolve host',
  'temporary failure in name resolution',
  'returned error: (?:429|5\\d\\d)',
  'http (?:429|5\\d\\d)',
].join('|'), 'i');

const LOCAL_CACHE_CORRUPTION = new RegExp([
  'corrupt',
  'unable to read sha1',
  'object file .* is empty',
  'non-monotonic index',
  'bad index version',
  'packfile .* cannot be accessed',
].join('|'), 'i');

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

export async function fetchWithRetry({
  cwd,
  env,
  remote = 'origin',
  refspecs,
  cloneUrl = '',
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxAttempts = DEFAULT_FETCH_ATTEMPTS,
  delay = sleep,
  log = () => {},
}) {
  const httpFlags = /^https?:\/\//i.test(cloneUrl)
    ? ['-c', `http.lowSpeedLimit=${HTTP_LOW_SPEED_LIMIT}`, '-c', `http.lowSpeedTime=${HTTP_LOW_SPEED_TIME}`]
    : [];
  const args = [...httpFlags, 'fetch', '--no-tags', '--progress', remote, ...refspecs];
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
    const xdg = env.XDG_CACHE_HOME?.trim();
    const home = env.HOME?.trim() || env.USERPROFILE?.trim() || safeHomedir();
    const base = xdg || (home ? join(home, '.cache') : '');
    if (!base) return null;
    cacheRoot = join(base, 'codjiflo-reviewer', 'repos');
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

function pidLiveness(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return 'invalid';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (error.code === 'ESRCH') return 'dead';
    if (error.code === 'EPERM') return 'alive';
    throw error;
  }
}

async function createLockFile(lockPath, payload) {
  const content = `${JSON.stringify(payload)}\n`;
  if (process.platform === 'win32') {
    const handle = await open(lockPath, 'wx', 0o600);
    try { await handle.writeFile(content, 'utf8'); }
    finally { await handle.close(); }
    return;
  }
  const tmpPath = `${lockPath}.${process.pid}.${payload.nonce}.tmp`;
  await writeFile(tmpPath, content, { mode: 0o600 });
  try {
    await link(tmpPath, lockPath);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

async function readLockRecord(lockPath) {
  let raw;
  try { raw = await readFile(lockPath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing' };
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.nonce !== 'string') return { state: 'invalid', raw };
    return { state: 'valid', pid: parsed.pid, nonce: parsed.nonce, createdAt: parsed.createdAt, raw };
  } catch {
    return { state: 'invalid', raw };
  }
}

async function releaseOwnedLock(lockPath, nonce) {
  const record = await readLockRecord(lockPath).catch(() => ({ state: 'missing' }));
  if (record.state !== 'valid' || record.nonce !== nonce) return;
  await unlink(lockPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

async function tryReclaimStaleLock(lockPath, staleRecord) {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimPayload = { pid: process.pid, nonce: randomUUID(), createdAt: Date.now() };
  try {
    await createLockFile(reclaimPath, reclaimPayload);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const holder = await readLockRecord(reclaimPath);
    const holderStale = holder.state === 'valid'
      ? pidLiveness(holder.pid) === 'dead' && Date.now() - Number(holder.createdAt || 0) > 10_000
      : holder.state === 'invalid' && await stat(reclaimPath).then(info => Date.now() - info.mtimeMs > 10_000, () => false);
    if (holderStale) await unlink(reclaimPath).catch(() => {});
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
    await releaseOwnedLock(reclaimPath, reclaimPayload.nonce);
  }
}

export async function withRepoLock(lockPath, {
  timeoutMs = 10 * 60 * 1000,
  pollMs = DEFAULT_LOCK_POLL_MS,
  delay = sleep,
  onWait = () => {},
} = {}, fn) {
  const payload = { pid: process.pid, nonce: randomUUID(), createdAt: Date.now() };
  const deadline = performance.now() + timeoutMs;
  let waiting = false;
  let invalidSince;
  while (true) {
    try {
      await createLockFile(lockPath, payload);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const record = await readLockRecord(lockPath);
    if (record.state === 'missing') {
      invalidSince = undefined;
      continue;
    }
    if (record.state === 'invalid') {
      invalidSince ??= performance.now();
      if (performance.now() - invalidSince >= 1000) {
        await tryReclaimStaleLock(lockPath, record);
        invalidSince = undefined;
        continue;
      }
    } else {
      invalidSince = undefined;
      if (pidLiveness(record.pid) !== 'alive') {
        const reclaimed = await tryReclaimStaleLock(lockPath, record);
        if (reclaimed) continue;
      }
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for Git cache lock after ${timeoutMs}ms`);
    }
    if (!waiting) {
      onWait();
      waiting = true;
    }
    await delay(pollMs);
  }
  try {
    return await fn();
  } finally {
    await releaseOwnedLock(lockPath, payload.nonce);
  }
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

async function maintainCache(cacheDir, env, timeoutMs) {
  try {
    const refs = (await runGit(['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/codjiflo/pr-*'], {
      cwd: cacheDir, env, timeoutMs,
    })).split('\n').filter(Boolean);
    for (const ref of refs.slice(MAX_CACHED_PR_REFS)) {
      await runGit(['update-ref', '-d', ref], { cwd: cacheDir, env, timeoutMs }).catch(() => {});
    }
    const packDir = join(cacheDir, 'objects', 'pack');
    const packCount = (await readdir(packDir).catch(() => [])).filter(name => name.endsWith('.pack')).length;
    if (packCount > REPACK_PACK_THRESHOLD) {
      await runGit(['-c', 'gc.autoDetach=false', 'gc', '--quiet'], { cwd: cacheDir, env, timeoutMs });
    }
  } catch {
    // Best-effort maintenance must not fail a ready checkout.
  }
}

async function buildColdCache({ cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log }) {
  await rm(cacheDir, { recursive: true, force: true });
  const staging = `${cacheDir}.init-${randomUUID()}`;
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
    await fetchWithRetry({ cwd: staging, env: gitEnv, remote: 'origin', refspecs, cloneUrl, timeoutMs: fetchTimeoutMs, delay, log });
    const fetchMs = Math.round(performance.now() - started);
    await rename(staging, cacheDir);
    return fetchMs;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function cloneFromCache({ cacheDir, cloneUrl, cwd, gitEnv, localTimeoutMs }) {
  const started = performance.now();
  await runGit(['-c', 'protocol.file.allow=always', 'clone', '--local', '--no-checkout', '--no-tags', cacheDir, cwd], {
    env: gitEnv, timeoutMs: localTimeoutMs,
  });
  await runGit(['remote', 'set-url', 'origin', cloneUrl], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  return Math.round(performance.now() - started);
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
  let cache = resolveCacheDir(repo, cloneUrl, env);
  if (cache) {
    try {
      await mkdir(cache.cacheRoot, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (env.CODJIFLO_GIT_CACHE_DIR?.trim() || !['EACCES', 'EROFS', 'EPERM'].includes(error.code)) throw error;
      log(`Git cache root unavailable (${error.code}); bypassing cache`);
      cache = null;
    }
  }
  if (!cache) {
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

  let cacheState = 'hit';
  let fetchMs = 0;
  let cloneMs = 0;

  await withRepoLock(cache.lockPath, {
    timeoutMs: Math.max(fetchTimeoutMs * 2, 10 * 60 * 1000),
    delay,
    onWait: () => log('Git cache waiting for repository lock'),
  }, async () => {
    const valid = await isValidBareRepo(cache.cacheDir, gitEnv, localTimeoutMs);
    if (!valid) {
      cacheState = 'cold';
      fetchMs = await buildColdCache({
        cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
      });
    } else {
      await runGit(['config', 'gc.auto', '0'], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
      await runGit(['config', 'gc.autoDetach', 'false'], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
      await runGit(['remote', 'set-url', 'origin', cloneUrl], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
      const hasBase = await hasCommit(cache.cacheDir, base, gitEnv, localTimeoutMs);
      const hasHead = base === head ? hasBase : await hasCommit(cache.cacheDir, head, gitEnv, localTimeoutMs);
      const refspecs = [];
      if (!hasBase) refspecs.push(`+${base}:refs/codjiflo/base`);
      if (!hasHead && head !== base) refspecs.push(`+${head}:${prRef}`);
      if (refspecs.length) {
        cacheState = 'warm';
        const started = performance.now();
        try {
          await fetchWithRetry({
            cwd: cache.cacheDir, env: gitEnv, remote: 'origin', refspecs, cloneUrl,
            timeoutMs: fetchTimeoutMs, delay, log,
          });
          fetchMs = Math.round(performance.now() - started);
        } catch (error) {
          if (!LOCAL_CACHE_CORRUPTION.test(error.message ?? '')) throw error;
          log('Git cache appeared corrupted during fetch; rebuilding cold cache');
          cacheState = 'cold';
          fetchMs = await buildColdCache({
            cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
          });
        }
      }
      if (cacheState !== 'cold') {
        if (hasBase) await runGit(['update-ref', 'refs/codjiflo/base', base], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
        if (hasHead && head !== base) await runGit(['update-ref', prRef, head], { cwd: cache.cacheDir, env: gitEnv, timeoutMs: localTimeoutMs });
        await maintainCache(cache.cacheDir, gitEnv, localTimeoutMs);
      }
    }
    try {
      cloneMs = await cloneFromCache({ cacheDir: cache.cacheDir, cloneUrl, cwd, gitEnv, localTimeoutMs });
    } catch (error) {
      if (cacheState === 'cold') throw error;
      log('Git cache clone failed; rebuilding cold cache');
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      cacheState = 'cold';
      fetchMs += await buildColdCache({
        cacheDir: cache.cacheDir, cloneUrl, base, head, prRef, gitEnv, fetchTimeoutMs, localTimeoutMs, delay, log,
      });
      cloneMs = await cloneFromCache({ cacheDir: cache.cacheDir, cloneUrl, cwd, gitEnv, localTimeoutMs });
    }
  });

  const checkoutStart = performance.now();
  await runGit(['checkout', '--detach', head], { cwd, env: gitEnv, timeoutMs: localTimeoutMs });
  const checkoutMs = Math.round(performance.now() - checkoutStart);
  return { cacheState, fetchMs, cloneMs, checkoutMs };
}
