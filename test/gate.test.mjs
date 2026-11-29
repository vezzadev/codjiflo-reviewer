import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/runner.mjs';
import { repositorySettings } from '../src/repositories.mjs';

const cli = fileURLToPath(new URL('../bin/codjiflo-reviewer.mjs', import.meta.url));

// Loopback GitHub serving the one comment the dispatch inputs point at.
async function gate({ repo = 'org/repo', author = 'alice', type = 'User', body = '@codjiflo-reviewer review', approved = 'alice', pr = true, visibility = { private: false }, args, redispatchOf = '', prComments = [], createdAt = '2026-11-17T03:20:00Z', lookupStatuses = [], postStatus = 200, commentHtmlUrl, issueHtmlUrl, serverUrl = '' } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-gate-'));
  const requests = [];
  const comments = [];
  const failures = [...lookupStatuses];
  const defaultHtmlUrl = `https://github.example/${repo}/${pr ? 'pull' : 'issues'}/2025#issuecomment-6451172747`;
  const resolvedCommentHtmlUrl = commentHtmlUrl === undefined ? defaultHtmlUrl : commentHtmlUrl;
  const server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
    response.setHeader('Content-Type', 'application/json');
    const url = new URL(request.url, 'http://fixture');
    if (request.method === 'POST' && request.url === `/repos/${repo}/issues/2025/comments`) {
      let posted = ''; for await (const chunk of request) posted += chunk;
      comments.push(JSON.parse(posted).body);
      response.statusCode = postStatus;
      return response.end('{"id":1}');
    }
    // GitHub documents `since` as "updated after"; the fixture takes the strict reading.
    if (url.pathname === `/repos/${repo}/issues/2025/comments` && prComments) {
      if (failures.length) { response.statusCode = failures.shift(); return response.end('{"message":"Server Error"}'); }
      const since = Date.parse(url.searchParams.get('since'));
      return response.end(JSON.stringify(prComments.filter(comment => Date.parse(comment.updated_at ?? '2026-11-17T03:25:00Z') > since)));
    }
    const found = {
      [`/repos/${repo}/issues/comments/6451172747`]: { id: 6451172747, created_at: createdAt, user: { login: author, type }, body, issue_url: `https://api.github.example/repos/${repo}/issues/2025`, ...(resolvedCommentHtmlUrl !== null ? { html_url: resolvedCommentHtmlUrl } : {}) },
      [`/repos/${repo}/issues/2025`]: { number: 2025, ...(pr ? { pull_request: {} } : {}), ...(issueHtmlUrl !== undefined ? { html_url: issueHtmlUrl } : {}) },
      [`/repos/${repo}`]: visibility,
    }[request.url];
    if (!found) response.statusCode = 404;
    response.end(JSON.stringify(found ?? { message: 'Not Found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const outputPath = join(temp, 'output');
  const summaryPath = join(temp, 'summary');
  const running = runProcess(process.execPath, [cli, ...(args ?? ['--gate', '--repo', repo, '--comment', '6451172747'])], {
    env: {
      ...process.env, GITHUB_OUTPUT: outputPath, GITHUB_STEP_SUMMARY: summaryPath, GITHUB_SERVER_URL: serverUrl,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_TOKEN: 'fixture-token-not-real', GH_TOKEN: '',
      CODJIFLO_APPROVED_USERS: approved, CODJIFLO_OMP_BIN: '/nonexistent-reviewer', CODJIFLO_AGY_BIN: '/nonexistent-reviewer', CODJIFLO_REDISPATCH_OF: redispatchOf,
    },
  });
  const read = path => readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return ''; });
  return {
    running, requests, comments,
    output: () => read(outputPath), summary: () => read(summaryPath),
    async close() { await running.catch(() => {}); await new Promise(resolve => server.close(resolve)); await rm(temp, { recursive: true, force: true }); },
  };
}

test('gate authorizes only the fetched comment author against the allowlist', async t => {
  for (const [author, approved, expected] of [
    ['ALICE', 'alice,bob', 'true'],
    ['stranger', 'alice,bob', 'false'],
    ['alice', '', 'false'],
  ]) await t.test(`${author} with ${approved || 'empty allowlist'}`, async () => {
    const g = await gate({ author, approved });
    try {
      await g.running;
      assert.equal((await g.output()).split('\n')[0], `allowed=${expected}`);
    } finally { await g.close(); }
  });
});

test('gate explains every decision in logs and the Actions summary without starting review work', async t => {
  const cases = [
    { name: 'default review command uses neon-xhigh', body: '@codjiflo-reviewer review', allowed: true, reason: 'approved', provider: 'antigravity', preset: 'neon-xhigh', mode: 'incremental' },
    { name: 'Neon alias full command', body: 'Please @codjiflo neon full', allowed: true, reason: 'approved', provider: 'antigravity', preset: 'neon-xhigh', mode: 'full' },
    { name: 'Neon medium command', body: '@codjiflo neon-medium', allowed: true, reason: 'approved', provider: 'antigravity', preset: 'neon-medium', mode: 'incremental' },
    { name: 'embedded command', body: 'Owner authorized option (A). @codjiflo opus-medium', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-medium', mode: 'incremental' },
    { name: 'Claude full command', body: 'Please @codjiflo claude full', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-xhigh', mode: 'full' },
    { name: 'embedded command ends paragraph', body: 'Owner authorized option (A). @codjiflo opus-medium\n\nThanks for taking another look.', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-medium', mode: 'incremental' },
    { name: 'explicit Claude command ends paragraph', body: 'Please @codjiflo-reviewer review claude full\n\nFurther context below.', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-xhigh', mode: 'full' },
    { name: 'ordinary comment', body: 'Thanks @codjiflo for reviewing', reason: 'not-a-command' },
    { name: 'quoted command', body: '> @codjiflo opus-medium', reason: 'not-a-command' },
    { name: 'casual review question', body: 'Could @codjiflo review this?', reason: 'not-a-command' },
    { name: 'casual known profile', body: 'Thanks @codjiflo claude did great', reason: 'not-a-command' },
    { name: 'soft-wrapped review prose', body: 'I think the earlier pass by @codjiflo review\nmissed this', reason: 'not-a-command' },
    { name: 'soft-wrapped profile prose', body: 'Thanks to @codjiflo claude\nfor the review', reason: 'not-a-command' },
    { name: 'inline code prefix before malformed mention', body: '`x` @codjiflo review turbo', reason: 'not-a-command' },
    { name: 'soft-wrapped prose before standalone command', body: 'Thanks to @codjiflo claude\nfor the review\n\n@codjiflo opus-medium', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-medium', mode: 'incremental' },
    { name: 'casual mention before valid command', body: 'Could @codjiflo review this?\n@codjiflo opus-medium', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-medium', mode: 'incremental' },
    { name: 'indented code command', body: 'Example:\n\n    @codjiflo opus-medium', reason: 'not-a-command' },
    { name: 'paragraph continuation command', body: 'Owner authorized:\n    @codjiflo opus-medium', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-medium', mode: 'incremental' },
    { name: 'unmatched backticks in separate paragraphs', body: '`example\n\n@codjiflo opus-medium\n\n`', allowed: true, reason: 'approved', provider: 'anthropic', preset: 'opus-medium', mode: 'incremental' },
    { name: 'bot kickoff', author: 'codjiflo[bot]', type: 'Bot', body: 'Starting review', reason: 'bot-author' },
    { name: 'allowlisted bot command', author: 'codjiflo[bot]', type: 'Bot', approved: 'codjiflo[bot]', body: '@codjiflo opus-medium', reason: 'bot-author' },
    { name: 'bot login without type', author: 'codjiflo[bot]', type: undefined, body: '@codjiflo opus-medium', reason: 'bot-author' },
    { name: 'unapproved command', author: 'stranger', body: '@codjiflo opus-medium', reason: 'not-approved' },
    { name: 'unapproved malformed command', author: 'stranger', body: '@codjiflo review turbo', reason: 'not-approved' },
    { name: 'issue command', pr: false, body: '@codjiflo opus-medium', reason: 'not-a-pr' },
    { name: 'invalid standalone command', body: '@codjiflo review turbo', reason: 'invalid-command', fails: true },
    { name: 'codex shorthand is not a command', body: '@codjiflo codex', reason: 'not-a-command' },
    { name: 'standalone codex preset is invalid', body: '@codjiflo review codex', reason: 'invalid-command', fails: true },
    { name: 'malformed prose mention', body: 'Please @codjiflo review turbo', reason: 'not-a-command' },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const author = scenario.author ?? 'alice';
    const g = await gate({ author, ...('type' in scenario ? { type: scenario.type } : {}), body: scenario.body, approved: scenario.approved ?? 'alice', pr: scenario.pr !== false });
    try {
      const allowed = Boolean(scenario.allowed);
      const line = `gate: allowed=${allowed} reason=${scenario.reason}${allowed ? ` provider=${scenario.provider} preset=${scenario.preset} mode=${scenario.mode}` : ''} author=${author} comment=6451172747 pr=${scenario.pr === false ? 'none' : '#2025'}`;
      if (scenario.fails) await assert.rejects(g.running, /Invalid review command/);
      else assert.equal(await g.running, `${line}\n`);
      assert.equal(await g.output(), `allowed=${allowed}\nprovider=${scenario.provider ?? 'none'}\n${allowed ? 'number=2025\nvisibility=public\nprepare-command=\nsource-submodules=[]\n' : ''}`);
      const commentUrl = `https://github.example/org/repo/${scenario.pr === false ? 'issues' : 'pull'}/2025#issuecomment-6451172747`;
      assert.equal(await g.summary(), `## Codjiflo gate\n\n<pre>${line}</pre>\n\n<p>Originating comment: <a href="${commentUrl}">org/repo#2025 (comment 6451172747)</a></p>\n`);
      // Denials never spend the repository lookup. Only an approved author's
      // malformed command is answered on the PR, without echoing the comment.
      assert.equal(g.requests.filter(request => request.startsWith('GET ')).length, allowed ? 3 : 2);
      assert.ok(g.requests.every(request => request.endsWith(' Bearer fixture-token-not-real')));
      assert.deepEqual(g.comments, scenario.fails ? ['Codjiflo Reviewer did not start: invalid review command. Use `@codjiflo review [neon-xhigh|neon-medium|neon|opus-xhigh|opus-medium|claude] [full|incremental]` or `@codjiflo <preset> [full|incremental]`.'] : []);
    } finally { await g.close(); }
  });
});

test('a lost-runner retry gate yields only to a newer comment that would start a review', async t => {
  const user = login => ({ login, type: 'User' });
  const older = { id: 6451172700, user: user('alice'), body: '@codjiflo review full' };
  const ignored = [
    older,
    { id: 6451172800, user: user('alice'), body: 'Is @codjiflo stuck?' },
    { id: 6451172801, user: user('alice'), body: '> @codjiflo opus-medium' },
    { id: 6451172802, user: user('stranger'), body: '@codjiflo opus-medium' },
    { id: 6451172803, user: { login: 'codjiflo[bot]', type: 'Bot' }, body: '@codjiflo opus-medium' },
  ];
  const newer = { id: 6451172900, user: user('ALICE'), body: 'Rebased. @codjiflo opus-medium' };
  // Posted in the dispatched comment's second: a `since` equal to its created_at would drop it.
  const sameSecond = { ...newer, updated_at: '2026-11-17T03:20:00Z' };
  const approved = 'reason=approved provider=antigravity preset=neon-xhigh mode=incremental';
  const retry = { redispatchOf: '44009512925' };
  const notice = 'Codjiflo Reviewer did not run the automatic retry: it could not check this PR for newer review requests. Re-request the review if it is still needed.';
  for (const [name, options, reason, lookups, posted = []] of [
    ['prose, quotes, strangers, bots and older commands', { ...retry, prComments: ignored }, approved, 1],
    ['a newer approved command', { ...retry, prComments: [...ignored, newer] }, 'reason=superseded-by-6451172900', 1],
    ['a newer approved command from the same second', { ...retry, prComments: [sameSecond] }, 'reason=superseded-by-6451172900', 1],
    ['an ordinary mention ignores newer commands', { prComments: [newer] }, approved, 0],
    ['a transient lookup failure that recovers', { ...retry, prComments: [newer], lookupStatuses: [502] }, 'reason=superseded-by-6451172900', 2],
    // The PR was told a retry is queued. Admitting it blind could replace a newer
    // pending request in the concurrency group, so it declines and says so.
    ['a lookup that keeps failing', { ...retry, prComments: [newer], lookupStatuses: [503, 503, 503] }, 'reason=superseded-check-failed', 3, [notice]],
    ['a non-transient lookup failure', { ...retry, prComments: null }, 'reason=superseded-check-failed', 1, [notice]],
    ['a dispatched comment without created_at', { ...retry, createdAt: null }, 'reason=superseded-check-failed', 0, [notice]],
  ]) await t.test(name, async () => {
    const g = await gate(options);
    try {
      const log = await g.running;
      assert.equal((await g.output()).split('\n')[0], `allowed=${reason === approved}`);
      assert.match(log, new RegExp(`allowed=${reason === approved} ${reason} `));
      assert.deepEqual(g.comments, posted);
      assert.equal(g.requests.filter(request => request.startsWith('GET /repos/org/repo/issues/2025/comments?')).length, lookups);
    } finally { await g.close(); }
  });
  await t.test('a skipped retry whose notice cannot be posted fails the gate', async () => {
    const g = await gate({ ...retry, prComments: null, postStatus: 500 });
    try {
      await assert.rejects(g.running);
      assert.deepEqual(g.comments, [notice]);
    } finally { await g.close(); }
  });
});

test('repository settings match the repository case-insensitively and reject malformed entries', () => {
  const config = { 'Org/Repo': { prepareCommand: 'node prepare.mjs', sourceSubmodules: ['sdk'] } };
  assert.deepEqual(repositorySettings(config, 'org/REPO'), { prepareCommand: 'node prepare.mjs', sourceSubmodules: ['sdk'] });
  assert.deepEqual(repositorySettings(config, 'org/other'), { prepareCommand: '', sourceSubmodules: [] });
  for (const entry of [{ prepareCommand: 'a\nb' }, { sourceSubmodules: 'sdk' }, { sourceSubmodules: [1] }, { prepareComand: 'typo' }]) {
    assert.throws(() => repositorySettings({ 'org/repo': entry }, 'org/repo'), /repositories\.json org\/repo/);
  }
  assert.throws(() => repositorySettings([], 'org/repo'), /must be an object/);
});

for (const [name, visibility] of [['private', { private: true }], ['unstated', {}]]) {
  test(`gate keeps a repository with ${name} visibility out of public retention`, async () => {
    const g = await gate({ visibility });
    try {
      await g.running;
      assert.match(await g.output(), /\nvisibility=private\n/);
    } finally { await g.close(); }
  });
}

for (const args of [
  ['--gate', '--repo', '../admin', '--comment', '1'],
  ['--gate', '--repo', 'org/repo/extra', '--comment', '1'],
  ['--gate', '--repo', 'org/repo', '--comment', '1/../../pulls'],
  ['--gate', '--repo', 'org/repo', '--comment', '0'],
]) test(`gate rejects malformed dispatch inputs before any request: ${args.slice(2).join(' ')}`, async () => {
  const g = await gate({ args });
  try {
    await assert.rejects(g.running, /Valid --repo owner\/repo and --comment ID required/);
    assert.deepEqual(g.requests, []);
    assert.equal(await g.output(), '');
  } finally { await g.close(); }
});

test('gate summary resolves originating comment URL fallbacks and escapes or rejects unsafe URLs', async t => {
  const line = (pr = true) => `gate: allowed=${pr} reason=${pr ? 'approved provider=antigravity preset=neon-xhigh mode=incremental' : 'not-a-pr'} author=alice comment=6451172747 pr=${pr ? '#2025' : 'none'}`;
  const cases = [
    {
      name: 'uses issue html_url when comment html_url is omitted',
      options: { commentHtmlUrl: null, issueHtmlUrl: 'https://ghes.example/org/repo/pull/2025' },
      expectedHref: 'https://ghes.example/org/repo/pull/2025#issuecomment-6451172747',
    },
    {
      name: 'falls back to GITHUB_SERVER_URL for a PR comment when html_url is absent',
      options: { commentHtmlUrl: null, serverUrl: 'https://ghes.example/sub/' },
      expectedHref: 'https://ghes.example/sub/org/repo/pull/2025#issuecomment-6451172747',
    },
    {
      name: 'falls back to github.com for an issue comment when html_url and GITHUB_SERVER_URL are absent',
      options: { pr: false, commentHtmlUrl: null, serverUrl: '' },
      expectedHref: 'https://github.com/org/repo/issues/2025#issuecomment-6451172747',
    },
    {
      name: 'rejects non-http(s) and credential-bearing html_url and falls back safely',
      options: { commentHtmlUrl: 'javascript:alert(1)', issueHtmlUrl: 'https://user:pass@ghes.example/org/repo/pull/2025', serverUrl: 'https://ghes.example' },
      expectedHref: 'https://ghes.example/org/repo/pull/2025#issuecomment-6451172747',
    },
    {
      name: 'HTML-escapes query parameters in comment html_url',
      options: { commentHtmlUrl: 'https://github.example/org/repo/pull/2025?a=1&b=2#issuecomment-6451172747' },
      expectedHref: 'https://github.example/org/repo/pull/2025?a=1&amp;b=2#issuecomment-6451172747',
    },
    {
      name: 'omits the link when no valid http(s) URL is available',
      options: { commentHtmlUrl: 'javascript:alert(1)', serverUrl: 'javascript:alert(1)' },
      expectedHref: null,
    },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const g = await gate(scenario.options);
    try {
      await g.running;
      const expectedLink = scenario.expectedHref
        ? `\n<p>Originating comment: <a href="${scenario.expectedHref}">org/repo#2025 (comment 6451172747)</a></p>\n`
        : '';
      assert.equal(await g.summary(), `## Codjiflo gate\n\n<pre>${line(scenario.options.pr !== false)}</pre>\n${expectedLink}`);
    } finally { await g.close(); }
  });
});
