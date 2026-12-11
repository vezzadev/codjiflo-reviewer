import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  fetchWithRetry,
  gitSubcommand,
  hasCommit,
  isTransientFetchError,
  normalizeGitStderr,
  prepareRepositoryCheckout,
  resolveCacheDir,
  runGit,
  withRepoLock,
} from '../src/git-cache.mjs';
import { review } from '../src/review.mjs';
import { fixture, isolatedGitEnv } from './fixture.mjs';

async function gitHttpServer(repoPath, { failFirstStatus, stallMs = 0 } = {}) {
  const calls = [];
  let failedOnce = false;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://fixture.invalid').pathname;
    calls.push({ path, authorization: req.headers.authorization });
    if (stallMs > 0) {
      await new Promise(resolve => setTimeout(resolve, stallMs));
      if (res.destroyed) return;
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
    async commit(text, message) {
      await writeFile(join(repo, 'file.txt'), text);
      await git(['commit', '-am', message]);
      await git(['update-server-info']);
      return (await git(['rev-parse', 'HEAD'])).trim();
    },
  };
}

async function deadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise(resolve => child.on('close', resolve));
  return pid;
}

test('gitSubcommand and normalizeGitStderr format subcommands and carriage-return progress cleanly', () => {
  assert.equal(gitSubcommand(['-c', 'core.quotePath=false', 'diff', '--unified=3']), 'diff');
  assert.equal(gitSubcommand(['--literal-pathspecs', 'submodule', 'update', '--init']), 'submodule update');
  assert.equal(gitSubcommand(['-c', 'http.lowSpeedLimit=1000', 'fetch', '--no-tags', 'origin']), 'fetch');
  assert.equal(gitSubcommand(['init', '/tmp/x']), 'init');
  assert.equal(
    normalizeGitStderr('Receiving objects:  10%\rReceiving objects:  50%\rReceiving objects: 100%, done.\nResolving deltas: 1%\rResolving deltas: 42%'),
    'Receiving objects: 100%, done.\nResolving deltas: 42%',
  );
  assert.equal(normalizeGitStderr(''), '');
});

test('resolveCacheDir respects off/none, file:// defaults, explicit dirs, and URL isolation', () => {
  assert.equal(resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { CODJIFLO_GIT_CACHE_DIR: 'off' }), null);
  assert.equal(resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { CODJIFLO_GIT_CACHE_DIR: 'NONE' }), null);
  assert.equal(resolveCacheDir('org/repo', 'file:///tmp/repo', { HOME: '/tmp/h' }), null);
  const explicitFile = resolveCacheDir('org/repo', 'file:///tmp/repo', { CODJIFLO_GIT_CACHE_DIR: '/tmp/cache' });
  assert.ok(explicitFile.cacheDir.startsWith('/tmp/cache/org-repo-'));
  const a = resolveCacheDir('org/repo', 'https://github.com/org/repo.git', { XDG_CACHE_HOME: '/tmp/xdg' });
  const b = resolveCacheDir('org/repo', 'https://ghes.example/org/repo.git', { XDG_CACHE_HOME: '/tmp/xdg' });
  assert.notEqual(a.cacheDir, b.cacheDir);
  assert.ok(a.cacheDir.startsWith('/tmp/xdg/codjiflo-reviewer/repos/org-repo-'));
});

test('prepareRepositoryCheckout progresses cold -> hit -> warm with zero network on cache hit and no leaked cache paths', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-cache-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());
  const cacheRoot = join(temp, 'cache');
  const env = { ...baseEnv, CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  // 1. Cold fetch populates bare cache
  const cwd1 = join(temp, 'work1');
  const m1 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 10, cloneUrl: server.url, base: src.base, head: src.head1, cwd: cwd1, env, gitEnv,
  });
  assert.equal(m1.cacheState, 'cold');
  assert.ok(server.calls.length > 0);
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

test('concurrent checkouts share one per-repo lock and perform only one cold fetch', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-cache-conc-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo, { stallMs: 15 });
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

test('withRepoLock reclaims a dead-PID stale lock and rejects on timeout for a live holder', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-lock-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const lockPath = join(temp, 'repo.lock');

  const stalePid = await deadPid();
  await writeFile(lockPath, `${JSON.stringify({ pid: stalePid, nonce: 'dead-owner', createdAt: Date.now() - 5000 })}\n`, { mode: 0o600 });

  let entered = false;
  await withRepoLock(lockPath, { timeoutMs: 3000, pollMs: 25 }, async () => {
    entered = true;
    // A nested waiter against our live PID must time out cleanly without stealing our lock.
    await assert.rejects(
      withRepoLock(lockPath, { timeoutMs: 150, pollMs: 25 }, async () => {
        throw new Error('must not steal live lock');
      }),
      /Timed out waiting for Git cache lock/,
    );
  });
  assert.equal(entered, true);
});

test('corrupted bare cache self-heals by rebuilding cold without breaking remote error handling', async t => {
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
  const { cacheDir } = resolveCacheDir('org/repo', server.url, env);

  // Corrupt the bare repository so isValidBareRepo returns false.
  await rm(join(cacheDir, 'objects'), { recursive: true, force: true });
  const m2 = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd: join(temp, 'w2'), env, gitEnv,
  });
  assert.equal(m2.cacheState, 'cold');
  assert.equal((await runGit(['rev-parse', 'HEAD'], { cwd: join(temp, 'w2'), env: gitEnv })).trim(), src.head1);

  // A deterministic missing-commit remote error must fail cleanly and NOT wipe the healthy cache.
  await assert.rejects(
    prepareRepositoryCheckout({
      repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: 'f'.repeat(40), cwd: join(temp, 'w3'),
      env, gitEnv, delay: async () => {},
    }),
    /git fetch failed/,
  );
  assert.equal(await hasCommit(cacheDir, src.head1, gitEnv), true, 'healthy cache must survive remote missing-ref error');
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

test('read-only default cache root falls back gracefully to bypassed checkout', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-ro-cache-'));
  t.after(async () => {
    await chmod(join(temp, 'ro'), 0o700).catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });
  const baseEnv = await isolatedGitEnv(temp);
  const src = await createSourceRepo(temp, baseEnv);
  const server = await gitHttpServer(src.repo);
  t.after(() => server.close());
  const ro = join(temp, 'ro');
  await mkdir(ro, { mode: 0o500 });
  const env = { ...baseEnv, XDG_CACHE_HOME: ro, NO_PROXY: '*', no_proxy: '*' };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const logs = [];
  const cwd = join(temp, 'work');
  const metrics = await prepareRepositoryCheckout({
    repo: 'org/repo', number: 1, cloneUrl: server.url, base: src.base, head: src.head1, cwd, env, gitEnv,
    log: message => logs.push(message),
  });
  assert.equal(metrics.cacheState, 'bypassed');
  assert.ok(logs.some(line => line.includes('bypassing cache')));
});

test('incremental review orchestration skips redundant remote fetch for local previous.head', async t => {
  const f = await fixture();
  t.after(() => f.close());
  await runGit(['update-server-info'], { cwd: f.repo, env: f.env });
  const server = await gitHttpServer(f.repo);
  t.after(() => server.close());
  const cacheRoot = join(f.temp, 'git-cache');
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
    env: { ...f.env, CODJIFLO_APPROVED_USERS: 'alice', CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' },
    output: join(f.temp, 'result.json'),
    reviewer: async () => ({ verdict: 'APPROVE', summary: 'Incremental review clean.', findings: [], resolutions: {} }),
  });
  const verdict = posts.find(post => post.path.endsWith('/reviews')).body;
  assert.match(verdict.body, /Scope: \*\*incremental\*\*/);
  // Second run at the same head hits cache with zero remote requests at all.
  const callsAfterFirst = server.calls.length;
  await review({
    request: { repo: 'org/repo', number: 1, requester: 'Alice', preset: 'neon-xhigh', mode: 'full' },
    github,
    env: { ...f.env, CODJIFLO_APPROVED_USERS: 'alice', CODJIFLO_GIT_CACHE_DIR: cacheRoot, NO_PROXY: '*', no_proxy: '*' },
    output: join(f.temp, 'result2.json'),
    reviewer: async () => ({ verdict: 'APPROVE', summary: 'Full review from warm cache clean.', findings: [], resolutions: {} }),
  });
  assert.equal(server.calls.length, callsAfterFirst, 'second review of cached head must make zero remote git calls');
});
