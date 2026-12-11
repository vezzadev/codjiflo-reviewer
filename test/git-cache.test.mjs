import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  fetchWithRetry,
  gitSubcommand,
  hasCommit,
  isLocalCacheCorruption,
  isTransientFetchError,
  normalizeGitStderr,
  prepareRepositoryCheckout,
  resolveCacheDir,
  runGit,
  withRepoLock,
} from '../src/git-cache.mjs';
import { review } from '../src/review.mjs';
import { fixture, isolatedGitEnv } from './fixture.mjs';

async function gitHttpServer(repoPath, { failFirstStatus, stallMs = 0, failAllStatus } = {}) {
  const calls = [];
  let failedOnce = false;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fixture.invalid').pathname;
    calls.push({ path, authorization: req.headers.authorization });
    if (stallMs > 0) {
      await new Promise(resolve => setTimeout(resolve, stallMs));
      if (res.destroyed) return;
    }
    if (failAllStatus) {
      res.writeHead(failAllStatus).end('upstream unavailable');
      return;
    }
    if (failFirstStatus && !failedOnce) {
      failedOnce = true;
      res.writeHead(failFirstStatus).end('transient upstream error');
      return;
    }
    const parts = path.slice(1).split('/');
    if (parts.some(part => part === '..' || part === '')) {
      res.writeHead(404).end();
      return;
    }
    try {
      const content = await readFile(join(repoPath, '.git', ...parts));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(content);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    setFailAllStatus(status) { failAllStatus = status; },
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

async function createSourceRepo(temp, env) {
  const repo = join(temp, 'remote');
  await mkdir(repo);
  const git = args => runGit(args, { cwd: repo, env });
  await git(['init', '-b', 'main']);
  await writeFile(join(repo, 'file.txt'), 'v1\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'base']);
  const base = (await git(['rev-parse', 'HEAD'])).trim();
  await writeFile(join(repo, 'file.txt'), 'v2\n');
  await git(['commit', '-am', 'round 1']);
  const head1 = (await git(['rev-parse', 'HEAD'])).trim();
  await git(['update-server-info']);
  return {
    repo,
    base,
    head1,
    async commit(text, message, extraEnv = {}) {
      await writeFile(join(repo, 'file.txt'), text);
      await runGit(['commit', '-am', message], { cwd: repo, env: { ...env, ...extraEnv } });
      await git(['update-server-info']);
      return (await git(['rev-parse', 'HEAD'])).trim();
    },
  };
}

test('gitSubcommand, normalizeGitStderr, and error classifiers avoid false positives on repo URLs', () => {
  assert.equal(gitSubcommand(['-c', 'core.quotePath=false', 'diff', '--unified=3']), 'diff');
  assert.equal(gitSubcommand(['--literal-pathspecs', 'submodule', 'update', '--init']), 'submodule update');
  assert.equal(gitSubcommand(['-c', 'http.lowSpeedLimit=1000', 'fetch', '--no-tags', 'origin']), 'fetch');
  assert.equal(gitSubcommand(['init', '/tmp/x']), 'init');
  assert.equal(
    normalizeGitStderr('Receiving objects:  10%\rReceiving objects:  50%\rReceiving objects: 100%, done.\nResolving deltas: 1%\rResolving deltas: 42%'),
    'Receiving objects: 100%, done.\nResolving deltas: 42%',
  );
  assert.equal(normalizeGitStderr(''), '');

  // URLs containing "tls" or "corrupt" must not be misclassified.
  assert.equal(isTransientFetchError({ termination: 'exit', message: "git fetch failed (128): fatal: repository 'https://github.com/org/tls-proxy.git/' not found" }), false);
  assert.equal(isTransientFetchError({ termination: 'exit', message: 'git fetch failed (128): fatal: unable to access: TLS handshake timeout' }), true);
  assert.equal(isLocalCacheCorruption({ termination: 'exit', message: "git fetch failed (128): fatal: repository 'https://github.com/org/corruption-detector.git/' not found" }), false);
  assert.equal(isLocalCacheCorruption({ termination: 'exit', message: 'git fetch failed (128): remote: corrupt pack on server' }), false);
  assert.equal(isLocalCacheCorruption({ termination: 'exit', message: 'git fetch failed (128): error: object file .git/objects/ab/cd is empty' }), true);
  assert.equal(isLocalCacheCorruption({ termination: 'exit', message: 'git fetch failed (128): fatal: packed object deadbeef is corrupt' }), true);
  assert.equal(isLocalCacheCorruption({ termination: 'exit', message: 'git fetch failed (128): fatal: loose object deadbeef (stored in .git/objects/de/adbeef) is corrupt' }), true);
  assert.equal(isLocalCacheCorruption({ termination: 'exit', message: 'git fetch failed (128): error: sha1 mismatch deadbeef' }), true);
});

test('resolveCacheDir respects off/none, file:// defaults, relative XDG_CACHE_HOME, explicit dirs, and URL isolation', () => {
  assert.equal(resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { CODJIFLO_GIT_CACHE_DIR: 'off' }), null);
  assert.equal(resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { CODJIFLO_GIT_CACHE_DIR: 'NONE' }), null);
  assert.equal(resolveCacheDir('org/repo', 'file:///tmp/repo', { HOME: '/tmp/h' }), null);
  const explicitFile = resolveCacheDir('org/repo', 'file:///tmp/repo', { CODJIFLO_GIT_CACHE_DIR: '/tmp/cache' });
  assert.ok(explicitFile.cacheDir.startsWith('/tmp/cache/org-repo-'));
  // Per XDG spec, relative XDG_CACHE_HOME must be ignored in favor of absolute HOME/.cache.
  const relXdg = resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { XDG_CACHE_HOME: '-relative/cache', HOME: '/tmp/abs-home' });
  assert.ok(isAbsolute(relXdg.cacheRoot));
  assert.ok(relXdg.cacheRoot.startsWith('/tmp/abs-home/.cache/codjiflo-reviewer/repos'));
  const a = resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { XDG_CACHE_HOME: '/tmp/xdg' });
  const b = resolveCacheDir('org/repo', 'https://ghes.example/org/repo.git', { XDG_CACHE_HOME: '/tmp/xdg' });
  assert.notEqual(a.cacheDir, b.cacheDir);
  assert.ok(a.cacheDir.startsWith('/tmp/xdg/codjiflo-reviewer/repos/org-repo-'));
});

test('prepareRepositoryCheckout progresses cold -> hit -> warm, stores no remote URL in bare cache, and honors custom clone.defaultRemoteName', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-cache-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  await writeFile(baseEnv.GIT_CONFIG_GLOBAL, '[clone]\n\tdefaultRemoteName = upstream\n');
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());
  const cacheRoot = join(temp, 'cache');
  const env = { ...baseEnv, CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  // 1. Cold fetch populates bare cache without storing remote URL in bare cache config
  const cwd1 = join(temp, 'work1');
  const m1 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 10, cloneUrl: server.url, base: src.base, head: src.head1, cwd: cwd1, env, gitEnv,
  });
  assert.equal(m1.cacheState, 'cold');
  assert.ok(server.calls.length > 0);
  const { cacheDir } = resolveCacheDir('org/repo', server.url, env);
  const bareConfig = await readFile(join(cacheDir, 'config'), 'utf8');
  assert.ok(!bareConfig.includes(server.url), 'bare cache config must not persist remote URL');
  assert.equal((await runGit(['rev-parse', 'HEAD'], { cwd: cwd1, env: gitEnv })).trim(), src.head1);
  assert.equal((await runGit(['remote', 'get-url', 'origin'], { cwd: cwd1, env: gitEnv })).trim(), server.url);
  assert.equal((await runGit(['for-each-ref'], { cwd: cwd1, env: gitEnv })).trim(), '');

  // 2. Identical commits hit cache with zero network requests
  const callsAfterCold = server.calls.length;
  const cwd2 = join(temp, 'work2');
  const m2 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 10, cloneUrl: server.url, base: src.base, head: src.head1, cwd: cwd2, env, gitEnv,
  });
  assert.equal(m2.cacheState, 'hit');
  assert.equal(m2.fetchMs, 0);
  assert.equal(server.calls.length, callsAfterCold, 'cache hit must not hit remote server');
  assert.equal((await runGit(['rev-parse', 'HEAD'], { cwd: cwd2, env: gitEnv })).trim(), src.head1);

  // 3. New commit triggers warm incremental fetch and keeps prior commit available locally
  const head2 = await src.commit('v3\n', 'round 2');
  const cwd3 = join(temp, 'work3');
  const m3 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 10, cloneUrl: server.url, base: src.base, head: head2, cwd: cwd3, env, gitEnv,
  });
  assert.equal(m3.cacheState, 'warm');
  assert.ok(server.calls.length > callsAfterCold);
  assert.equal((await runGit(['rev-parse', 'HEAD'], { cwd: cwd3, env: gitEnv })).trim(), head2);
  assert.equal(await hasCommit(cwd3, src.head1, gitEnv), true);
  assert.equal((await runGit(['merge-base', src.head1, head2], { cwd: cwd3, env: gitEnv })).trim(), src.head1);

  // 4. Bypassed mode skips cache cleanly
  const cwd4 = join(temp, 'work4');
  const m4 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 10, cloneUrl: server.url, base: src.base, head: head2, cwd: cwd4,
    env: { ...env, CODJIFLO_GIT_CACHE_DIR: 'off' }, gitEnv,
  });
  assert.equal(m4.cacheState, 'bypassed');
  assert.equal((await runGit(['rev-parse', 'HEAD'], { cwd: cwd4, env: gitEnv })).trim(), head2);
});

test('concurrent checkouts share one per-repo kernel lock and perform only one cold fetch', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-cache-conc-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo, { stallMs: 30 });
  t.after(() => server.close());
  const cacheRoot = join(temp, 'cache');
  const env = { ...baseEnv, CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const logs = [];

  const results = await Promise.all([1, 2, 3].map(index => prepareRepositoryCheckout({
    repo: 'org/repo', number: index, cloneUrl: server.url, base: src.base, head: src.head1,
    cwd: join(temp, `work-${index}`), env, gitEnv,
    log: message => logs.push(message),
  })));

  assert.equal(results.filter(result => result.cacheState === 'cold').length, 1);
  assert.equal(results.filter(result => result.cacheState === 'hit').length, 2);
  assert.ok(logs.some(line => line.includes('waiting for repository lock')));
});

test('withRepoLock releases automatically when holder is SIGKILLed and times out on live holders', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-lock-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const lockPath = join(temp, 'repo.lock');

  // Spawn a separate Node process holding withRepoLock, then SIGKILL it abruptly.
  const holderScript = `
    import { withRepoLock } from ${JSON.stringify(new URL('../src/git-cache.mjs', import.meta.url).href)};
    await withRepoLock(${JSON.stringify(lockPath)}, { timeoutMs: 5000 }, async () => {
      console.log('LOCKED');
      await new Promise(() => {});
    });
  `;
  const victim = spawn(process.execPath, ['--input-type=module', '-e', holderScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    let out = '';
    victim.stdout.on('data', chunk => {
      out += chunk.toString();
      if (out.includes('LOCKED')) resolve();
    });
    victim.once('exit', code => reject(new Error(`holder exited early: ${code}`)));
  });

  // While victim is alive, acquiring with a short timeout must fail cleanly.
  await assert.rejects(
    withRepoLock(lockPath, { timeoutMs: 150 }, async () => {
      throw new Error('must not acquire held lock');
    }),
    /Timed out waiting for Git cache lock/,
  );

  // SIGKILL the holder; OS kernel must release the lock immediately.
  victim.kill('SIGKILL');
  await new Promise(resolve => victim.once('close', resolve));

  let acquiredAfterKill = false;
  await withRepoLock(lockPath, { timeoutMs: 2000 }, async () => {
    acquiredAfterKill = true;
  });
  assert.equal(acquiredAfterKill, true);
});

test('prepareRepositoryCheckout drains surviving detached opLock holder before cleaning lockfiles or mutating cache', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-oplock-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());
  const cacheRoot = join(temp, 'cache');
  const env = { ...baseEnv, CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'w1'), env, gitEnv,
  });
  const { opLockPath } = resolveCacheDir('org/repo', server.url, env);

  // Simulate a detached git subprocess that outlived a SIGKILLed Node lock holder and still holds opLockPath.
  const survivingOp = spawn('flock', ['-x', opLockPath, 'sh', '-c', 'printf "OP_HELD\\n"; sleep 0.4'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const opClosed = new Promise(resolve => survivingOp.once('close', resolve));
  await new Promise((resolve, reject) => {
    let out = '';
    survivingOp.stdout.on('data', chunk => {
      out += chunk.toString();
      if (out.includes('OP_HELD')) resolve();
    });
    survivingOp.once('exit', code => reject(new Error(`op exited early: ${code}`)));
  });

  const started = performance.now();
  const m = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'w2'), env, gitEnv,
  });
  const elapsed = performance.now() - started;
  await opClosed;
  assert.equal(m.cacheState, 'hit');
  assert.ok(elapsed >= 300, `checkout must wait for active opLock drain (elapsed=${Math.round(elapsed)}ms)`);
});

test('stale Git lockfiles, orphaned staging dirs, corrupt head/base blobs, and failed cold rebuilds recover cleanly', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-corrupt-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());
  const cacheRoot = join(temp, 'cache');
  const env = { ...baseEnv, CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'w1'), env, gitEnv,
  });
  const { key, cacheDir } = resolveCacheDir('org/repo', server.url, env);

  // 1. Stale Git lockfiles AND orphaned .init-/.old- directories are cleaned automatically under lock.
  await writeFile(join(cacheDir, 'config.lock'), '');
  await writeFile(join(cacheDir, 'packed-refs.lock'), '');
  await writeFile(join(cacheDir, 'gc.pid'), '999999 host\n');
  await writeFile(join(cacheDir, 'refs', 'codjiflo', 'base.lock'), '');
  await mkdir(join(cacheRoot, `${key}.git.init-orphan`), { recursive: true });
  await mkdir(join(cacheRoot, `${key}.git.old-orphan`), { recursive: true });
  const head2 = await src.commit('v3\n', 'after killed git');
  const mLock = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: head2, cwd: join(temp, 'w-lock'), env, gitEnv,
  });
  assert.equal(mLock.cacheState, 'warm');
  const rootEntries = await readdir(cacheRoot);
  assert.ok(!rootEntries.some(name => name.includes('.init-') || name.includes('.old-')), 'orphaned staging/backup dirs must be swept');

  // 2. Corrupt head blob fails checkout validation and self-heals via atomic cold rebuild.
  const headBlobSha = (await runGit(['rev-parse', `${head2}:file.txt`], { cwd: cacheDir, env: gitEnv })).trim();
  const headBlobPath = join(cacheDir, 'objects', headBlobSha.slice(0, 2), headBlobSha.slice(2));
  await chmod(headBlobPath, 0o600);
  await writeFile(headBlobPath, 'corrupted-head-blob-bytes');
  const logsHead = [];
  const mHeadBlob = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: head2, cwd: join(temp, 'w-head-blob'), env, gitEnv,
    log: message => logsHead.push(message),
  });
  assert.equal(mHeadBlob.cacheState, 'cold');
  assert.ok(logsHead.some(line => line.includes('rebuilding cold cache')));
  assert.equal(await readFile(join(temp, 'w-head-blob', 'file.txt'), 'utf8'), 'v3\n');

  // 3. Corrupt base-only blob (checkout of head succeeds, diff base head fails) also self-heals!
  const baseBlobSha = (await runGit(['rev-parse', `${src.base}:file.txt`], { cwd: cacheDir, env: gitEnv })).trim();
  const baseBlobPath = join(cacheDir, 'objects', baseBlobSha.slice(0, 2), baseBlobSha.slice(2));
  await chmod(baseBlobPath, 0o600);
  await writeFile(baseBlobPath, 'corrupted-base-blob-bytes');
  const logsBase = [];
  const mBaseBlob = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: head2, cwd: join(temp, 'w-base-blob'), env, gitEnv,
    log: message => logsBase.push(message),
  });
  assert.equal(mBaseBlob.cacheState, 'cold');
  assert.ok(logsBase.some(line => line.includes('rebuilding cold cache')));
  assert.match(await runGit(['diff', src.base, head2, '--'], { cwd: join(temp, 'w-base-blob'), env: gitEnv }), /-v1\n\+v3/);

  // 4. Failed cold rebuild during a remote 503 outage must preserve the pre-existing cacheDir intact!
  await chmod(headBlobPath, 0o600);
  await writeFile(headBlobPath, 'corrupted-for-failed-rebuild');
  server.setFailAllStatus(503);
  await assert.rejects(
    prepareRepositoryCheckout({
      repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: head2, cwd: join(temp, 'w-outage'),
      env, gitEnv, delay: async () => {},
    }),
    /git fetch failed/,
  );
  server.setFailAllStatus(undefined);
  // Pre-existing cacheDir must still exist (not deleted before staging fetch succeeded) and no .init- dir leaked.
  assert.equal(await hasCommit(cacheDir, src.base, gitEnv), true, 'existing cacheDir must survive failed cold rebuild');
  const afterOutage = await readdir(cacheRoot);
  assert.ok(!afterOutage.some(name => name.includes('.init-')), 'failed staging dir must be cleaned up');
});

test('maintainCache keeps active prRef even when 32 newer PR refs already exist', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-prune-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());
  const cacheRoot = join(temp, 'cache');
  const env = { ...baseEnv, CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'w1'), env, gitEnv,
  });
  const { cacheDir } = resolveCacheDir('org/repo', server.url, env);
  const newerHead = await src.commit('newer\n', 'newer commit', {
    GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z',
    GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z',
  });
  await runGit(['fetch', '--no-tags', server.url, `+${newerHead}:refs/codjiflo/pr-100`], { cwd: cacheDir, env: gitEnv });
  for (let i = 101; i <= 135; i++) {
    await runGit(['update-ref', `refs/codjiflo/pr-${i}`, newerHead], { cwd: cacheDir, env: gitEnv });
  }
  const backdatedHead = await src.commit('backdated\n', 'backdated commit', {
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
  });
  await prepareRepositoryCheckout({
    repo: 'org/repo', number: 999, cloneUrl: server.url, base: src.base, head: backdatedHead, cwd: join(temp, 'w-backdated'), env, gitEnv,
  });
  const remainingRefs = (await runGit(['for-each-ref', '--format=%(refname)', 'refs/codjiflo/pr-*'], { cwd: cacheDir, env: gitEnv }))
    .split('\n').filter(Boolean);
  assert.ok(remainingRefs.includes('refs/codjiflo/pr-999'), 'active prRef must not be pruned');
  assert.ok(remainingRefs.length <= 32, `PR ref count must stay bounded (got ${remainingRefs.length})`);
});

test('fetchWithRetry retries transient HTTP 503 errors, does not retry 404, and labels git fetch timeouts', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-retry-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const gitEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: '0', NO_PROXY: '*', no_proxy: '*' };

  // 1. Transient 503 recovers on retry
  const flaky = await gitHttpServer(src.repo, { failFirstStatus: 503 });
  t.after(() => flaky.close());
  const cwd1 = join(temp, 'flaky');
  await runGit(['init', cwd1], { env: gitEnv });
  await runGit(['remote', 'add', 'origin', flaky.url], { cwd: cwd1, env: gitEnv });
  const logs = [];
  await fetchWithRetry({
    cwd: cwd1, env: gitEnv, remote: 'origin', refspecs: [src.head1], cloneUrl: flaky.url,
    delay: async () => {}, log: message => logs.push(message),
  });
  assert.ok(logs.some(line => line.includes('retrying')));
  assert.equal(await hasCommit(cwd1, src.head1, gitEnv), true);

  // 2. Deterministic 404 does not retry
  const missing = await gitHttpServer(src.repo);
  t.after(() => missing.close());
  const cwd2 = join(temp, 'missing');
  await runGit(['init', cwd2], { env: gitEnv });
  await runGit(['remote', 'add', 'origin', `${missing.url}/nonexistent`], { cwd: cwd2, env: gitEnv });
  const noRetryLogs = [];
  await assert.rejects(
    fetchWithRetry({
      cwd: cwd2, env: gitEnv, remote: 'origin', refspecs: [src.head1], cloneUrl: `${missing.url}/nonexistent`,
      delay: async () => {}, log: message => noRetryLogs.push(message),
    }),
    error => {
      assert.equal(isTransientFetchError(error), false);
      assert.match(error.message, /^git fetch failed/);
      return true;
    },
  );
  assert.deepEqual(noRetryLogs, []);

  // 3. Stalled server triggers labeled timeout error
  const slow = await gitHttpServer(src.repo, { stallMs: 4000 });
  t.after(() => slow.close());
  const cwd3 = join(temp, 'slow');
  await runGit(['init', cwd3], { env: gitEnv });
  await runGit(['remote', 'add', 'origin', slow.url], { cwd: cwd3, env: gitEnv });
  await assert.rejects(
    fetchWithRetry({
      cwd: cwd3, env: gitEnv, remote: 'origin', refspecs: [src.head1], cloneUrl: slow.url,
      timeoutMs: 300, maxAttempts: 1,
    }),
    error => {
      assert.equal(error.termination, 'timeout');
      assert.match(error.message, /^git fetch timed out after 300ms/);
      return true;
    },
  );
});

test('read-only default cache root (both absent and pre-existing) falls back gracefully to bypassed checkout', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-ro-cache-'));
  t.after(async () => {
    await chmod(join(temp, 'ro-parent'), 0o700).catch(() => {});
    await chmod(join(temp, 'ro-existing', 'codjiflo-reviewer', 'repos'), 0o700).catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());

  // 1. Read-only parent directory (cache root does not exist yet)
  const roParent = join(temp, 'ro-parent');
  await mkdir(roParent, { mode: 0o500 });
  const logs1 = [];
  const m1 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'work1'),
    env: { ...baseEnv, XDG_CACHE_HOME: roParent, NO_PROXY: '*', no_proxy: '*' },
    gitEnv: { ...baseEnv, GIT_TERMINAL_PROMPT: '0', NO_PROXY: '*', no_proxy: '*' },
    log: message => logs1.push(message),
  });
  assert.equal(m1.cacheState, 'bypassed');
  assert.ok(logs1.some(line => line.includes('bypassing cache')));

  // 2. Pre-existing read-only cache root directory (mkdir succeeds, access/lock fails)
  const roExisting = join(temp, 'ro-existing');
  const existingRepos = join(roExisting, 'codjiflo-reviewer', 'repos');
  await mkdir(existingRepos, { recursive: true, mode: 0o700 });
  await chmod(existingRepos, 0o500);
  const logs2 = [];
  const m2 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'work2'),
    env: { ...baseEnv, XDG_CACHE_HOME: roExisting, NO_PROXY: '*', no_proxy: '*' },
    gitEnv: { ...baseEnv, GIT_TERMINAL_PROMPT: '0', NO_PROXY: '*', no_proxy: '*' },
    log: message => logs2.push(message),
  });
  assert.equal(m2.cacheState, 'bypassed');
  assert.ok(logs2.some(line => line.includes('bypassing cache')));
});

test('incremental review orchestration skips redundant remote fetch for local previous.head', async t => {
  const f = await fixture();
  t.after(() => f.close());
  await runGit(['update-server-info'], { cwd: f.repo, env: f.env });
  const server = await gitHttpServer(f.repo);
  t.after(() => server.close());
  const cacheRoot = join(f.temp, 'git-cache');
  const env = { ...f.env, CODJIFLO_APPROVED_USERS: 'alice', CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };

  // Pre-warm cache with base and head (which has f.previous as an ancestor).
  await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: f.base, head: f.head,
    cwd: join(f.temp, 'prewarm'), env, gitEnv: { ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  const callsAfterWarm = server.calls.length;

  const posts = [];
  const reviews = [{
    user: { type: 'Bot' },
    state: 'APPROVED',
    commit_id: f.previous,
    body: `<!-- codjiflo-reviewer:v4 ${JSON.stringify({ head: f.previous, base: f.base, preset: 'neon-xhigh', findings: [], kickoffId: 1 })} -->`,
  }];
  const github = {
    token: 'fixture-token-not-real',
    async request(path, options) {
      if (options?.method === 'POST') {
        posts.push({ path, body: options.body });
        return { id: 100 + posts.length, commit_id: f.head, body: options.body.body, state: 'APPROVED' };
      }
      return {
        state: 'open',
        changed_files: f.state.files.length,
        head: { sha: f.head },
        base: { sha: f.base, repo: { clone_url: server.url } },
      };
    },
    async list(path) {
      return path.endsWith('/reviews') ? reviews : f.state.files;
    },
  };
  await review({
    request: { repo: 'org/repo', number: 1, requester: 'Alice', preset: 'neon-xhigh', mode: 'incremental' },
    github,
    env,
    output: join(f.temp, 'result.json'),
    reviewer: async () => ({ verdict: 'APPROVE', summary: 'Incremental review clean.', findings: [], resolutions: {} }),
  });
  const verdict = posts.find(post => post.path.endsWith('/reviews')).body;
  assert.match(verdict.body, /Scope: \*\*incremental\*\*/);
  assert.equal(server.calls.length, callsAfterWarm, 'incremental review with cached head must make zero remote git calls for base, head, or previous.head');
});
