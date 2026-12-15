import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  claimClaudeCredential,
  classifyOmpQuota,
  classifyOmpQuotaMessage,
  configureClaudeCredentials,
  getClaudeCredentialStatus,
  loadClaudeCredentials,
  markClaudeUnavailable,
  resetClaudeCredentials,
} from '../src/claude-credentials.mjs';

const moduleURL = new URL('../src/claude-credentials.mjs', import.meta.url).href;
const cli = fileURLToPath(new URL('../scripts/claude-keys.mjs', import.meta.url));
const sample = (count = 4) => ({
  keys: Array.from({ length: count }, (_, index) => ({
    id: `api-${index + 1}`,
    apiKey: `fixture-secret-value-${index + 1}`,
    quotaGroup: `group-${index + 1}`,
  })),
});

async function fixture(t, value = sample()) {
  const home = await mkdtemp(path.join(tmpdir(), 'claude-credentials-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    CODJIFLO_ANTHROPIC_KEYS_FILE: path.join(home, 'config/keys.json'),
    CODJIFLO_CLAUDE_STATE_FILE: path.join(home, 'state/routing.json'),
  };
  if (value) await configureClaudeCredentials(env, value);
  return { home, env, config: await loadClaudeCredentials(env) };
}

function subprocess(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

const claimCode = `import {loadClaudeCredentials,claimClaudeCredential} from ${JSON.stringify(moduleURL)}; const key=await claimClaudeCredential(await loadClaudeCredentials()); console.log(key?.id ?? 'none');`;

test('missing config is OAuth-only; private directories and files are created atomically', async t => {
  const f = await fixture(t, null);
  assert.equal(f.config.mode, 'oauth-only');
  await configureClaudeCredentials(f.env, sample(4));
  const config = await loadClaudeCredentials(f.env);
  assert.equal(config.mode, 'api-pool');
  assert.equal(config.credentials.length, 4);
  await claimClaudeCredential(config);
  for (const file of [config.keysFile, config.stateFile]) assert.equal((await stat(file)).mode & 0o777, 0o600);
  for (const directory of [path.dirname(config.keysFile), path.dirname(config.stateFile)]) assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const persisted = await readFile(config.stateFile, 'utf8');
  for (const key of sample(4).keys) assert.equal(persisted.includes(key.apiKey), false);
  assert.equal(persisted.includes('apiKey'), false);
});

test('supports variable key counts (1, 3, 4) and rotates round-robin across processes', async t => {
  for (const count of [1, 3, 4]) {
    const f = await fixture(t, sample(count));
    const actual = [];
    for (let index = 0; index < count + 1; index++) {
      const result = await subprocess(['--input-type=module', '-e', claimCode], f.env);
      assert.equal(result.code, 0, result.stderr);
      actual.push(result.stdout.trim());
    }
    const expected = [...Array.from({ length: count }, (_, i) => `api-${i + 1}`), 'api-1'];
    assert.deepEqual(actual, expected);
  }
});

test('concurrent processes lose neither cursor advances nor unavailability updates', async t => {
  const f = await fixture(t, sample(4));
  const results = await Promise.all(Array.from({ length: 13 }, () => subprocess(['--input-type=module', '-e', claimCode], f.env)));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const counts = results.map(result => result.stdout.trim());
  assert.equal(counts.filter(id => id === 'api-1').length, 4);
  assert.equal(counts.filter(id => id === 'api-2').length, 3);
  assert.equal(counts.filter(id => id === 'api-3').length, 3);
  assert.equal(counts.filter(id => id === 'api-4').length, 3);
  assert.equal((await getClaudeCredentialStatus(f.config)).cursor, 1);
  const updates = await Promise.all([0, 1, 2, 3].map(index => subprocess([
    '--input-type=module', '-e',
    `import {loadClaudeCredentials,markClaudeUnavailable} from ${JSON.stringify(moduleURL)}; const c=await loadClaudeCredentials(); await markClaudeUnavailable(c,c.credentials[${index}],{status:'exhausted',retryAt:null,reason:'credit-balance'});`,
  ], f.env)));
  for (const result of updates) assert.equal(result.code, 0, result.stderr);
  assert.equal(await claimClaudeCredential(f.config), null);
});

test('cooldown expires at reset boundary, exclusions skip attempts, exhaustion needs reset', async t => {
  const { config } = await fixture(t, sample(3));
  const first = await claimClaudeCredential(config, [], 1000);
  await markClaudeUnavailable(config, first, { status: 'cooldown', retryAt: 2000, reason: 'rate-limit' }, 1000);
  assert.equal(await claimClaudeCredential(config, ['api-2', 'api-3'], 1999), null);
  assert.equal((await claimClaudeCredential(config, ['api-2', 'api-3'], 2000)).id, 'api-1');
  await markClaudeUnavailable(config, first, { status: 'exhausted', retryAt: null, reason: 'spend-limit' }, 2000);
  assert.equal(await claimClaudeCredential(config, ['api-2', 'api-3'], 999999), null);
  await resetClaudeCredentials(config, ['api-1']);
  assert.equal((await claimClaudeCredential(config, ['api-2', 'api-3'], 999999)).id, 'api-1');
});

test('quota groups propagate blocks, never shorten longer blocks, and ignore stale rotated keys', async t => {
  const f = await fixture(t, {
    keys: [
      { id: 'api-1', apiKey: 'secret-1', quotaGroup: 'shared' },
      { id: 'api-2', apiKey: 'secret-2', quotaGroup: 'shared' },
      { id: 'api-3', apiKey: 'secret-3', quotaGroup: 'solo' },
    ],
  });
  const first = await claimClaudeCredential(f.config, [], 1000);
  assert.equal(first.id, 'api-1');
  await markClaudeUnavailable(f.config, first, { status: 'exhausted', retryAt: null, reason: 'credit-balance' }, 1000);
  // Shorter cooldown cannot weaken indefinite exhaustion.
  await markClaudeUnavailable(f.config, first, { status: 'cooldown', retryAt: 5000, reason: 'rate-limit' }, 1000);
  const status = await getClaudeCredentialStatus(f.config, 6000);
  assert.equal(status.keys[0].status, 'exhausted');
  assert.equal(status.keys[0].retryAt, null);
  assert.equal(status.keys[1].status, 'exhausted');
  assert.equal(status.keys[2].status, 'ready');
  // Replacing api-1 with a new key resets its state and ignores stale blocks from the old fingerprint.
  await configureClaudeCredentials(f.env, {
    keys: [
      { id: 'api-1', apiKey: 'secret-1-rotated', quotaGroup: 'shared' },
      { id: 'api-2', apiKey: 'secret-2', quotaGroup: 'shared' },
      { id: 'api-3', apiKey: 'secret-3', quotaGroup: 'solo' },
    ],
  });
  await markClaudeUnavailable(f.config, first, { status: 'exhausted', retryAt: null, reason: 'credit-balance' }, 6000);
  const afterRotate = await getClaudeCredentialStatus(f.config, 6000);
  assert.equal(afterRotate.keys[0].status, 'ready');
  assert.equal(afterRotate.keys[1].status, 'exhausted');
});

test('rejects invalid configuration, wrong permissions, symlinks, and corrupt state', async t => {
  const f = await fixture(t, sample(2));
  for (const bad of [
    { keys: [] },
    { keys: [{ id: 'api-1', apiKey: 'secret-1' }], extra: true },
    { keys: [{ id: 'api-1', apiKey: 'short' }] },
    { keys: [{ id: 'api-1', apiKey: 'has space key' }] },
    { keys: [{ id: 'api-1', apiKey: 'duplicate-key' }, { id: 'api-2', apiKey: 'duplicate-key' }] },
    { keys: [{ id: 'api-1', apiKey: 'unique-key-1' }, { id: 'api-1', apiKey: 'unique-key-2' }] },
    { keys: [{ id: 'prefix-secret-1234', apiKey: 'secret-1234' }] },
    { keys: [{ id: 'api-1', apiKey: 'secret-1234', quotaGroup: 'grp-secret-1234' }] },
  ]) {
    await assert.rejects(configureClaudeCredentials(f.env, bad), /Claude credentials:/);
  }
  await chmod(f.config.keysFile, 0o644);
  await assert.rejects(loadClaudeCredentials(f.env), /0600/);
  await chmod(f.config.keysFile, 0o600);
  const link = path.join(f.home, 'link.json');
  await symlink(f.config.keysFile, link);
  await assert.rejects(loadClaudeCredentials({ ...f.env, CODJIFLO_ANTHROPIC_KEYS_FILE: link }), /Claude credentials:/);
  await claimClaudeCredential(f.config);
  await writeFile(f.config.stateFile, '{"version":1,"cursor":-1,"keys":{}}\n', { mode: 0o600 });
  await assert.rejects(claimClaudeCredential(f.config), /corrupt routing state/);
  await assert.rejects(resetClaudeCredentials(f.config, ['api-1']), /corrupt routing state/);
  await resetClaudeCredentials(f.config);
  assert.equal((await claimClaudeCredential(f.config)).id, 'api-1');
});

test('claude-keys CLI configures via stdin, reports status without secrets, and resets blocks', async t => {
  const f = await fixture(t, null);
  const payload = sample(4);
  const configure = await subprocess([cli, 'configure', '--stdin'], f.env, JSON.stringify(payload));
  assert.equal(configure.code, 0, configure.stderr);
  assert.match(configure.stdout, /Configured 4 Anthropic API keys/);
  const statusRes = await subprocess([cli, 'status'], f.env);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  for (const key of payload.keys) assert.equal(statusRes.stdout.includes(key.apiKey), false);
  const parsed = JSON.parse(statusRes.stdout);
  assert.equal(parsed.mode, 'api-pool');
  assert.equal(parsed.keys.length, 4);
  const config = await loadClaudeCredentials(f.env);
  const claimed = await claimClaudeCredential(config);
  await markClaudeUnavailable(config, claimed, { status: 'exhausted', retryAt: null, reason: 'credit-balance' });
  const reset = await subprocess([cli, 'reset', 'api-1'], f.env);
  assert.equal(reset.code, 0, reset.stderr);
  const after = JSON.parse((await subprocess([cli, 'status'], f.env)).stdout);
  assert.equal(after.keys[0].status, 'ready');
  const badInteractive = await subprocess([cli, 'configure'], f.env, '');
  assert.equal(badInteractive.code, 1);
  assert.match(badInteractive.stderr, /--stdin/);
});

test('classifyOmpQuota classifies Anthropic quota errors and rejects auth or prose', () => {
  const now = Date.parse('2026-12-15T16:00:00Z');
  const wrap = errorMessage => JSON.stringify({
    type: 'agent_end',
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage }],
  }) + '\n';

  assert.deepEqual(
    classifyOmpQuota(wrap('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing."}}\nraw-http-request=/tmp/req.json'), now),
    { status: 'exhausted', retryAt: null, reason: 'credit-balance' },
  );
  assert.deepEqual(
    classifyOmpQuota(wrap('400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-20 at 00:00 UTC."}}\nraw-http-request=/tmp/req.json'), now),
    { status: 'exhausted', retryAt: Date.parse('2026-12-20T00:00:00Z'), reason: 'spend-limit' },
  );
  assert.deepEqual(
    classifyOmpQuota(wrap('400 {"type":"error","error":{"type":"enforced_spend_limit_reached","message":"Workspace limit reached."}}'), now),
    { status: 'exhausted', retryAt: null, reason: 'spend-limit' },
  );
  assert.deepEqual(
    classifyOmpQuota(wrap('429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization rate limit."}} retry-after-ms=180000'), now),
    { status: 'cooldown', retryAt: now + 180000, reason: 'rate-limit' },
  );
  assert.deepEqual(
    classifyOmpQuota(wrap('429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited."}}'), now),
    { status: 'cooldown', retryAt: now + 60_000, reason: 'rate-limit' },
  );
  // Auth/permission/server errors and normal prose never authorize rotation.
  assert.equal(classifyOmpQuotaMessage('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key; credit balance is too low"}}', now), null);
  assert.equal(classifyOmpQuotaMessage('403 {"type":"error","error":{"type":"permission_error","message":"Your credit balance is too low"}}', now), null);
  assert.equal(classifyOmpQuotaMessage('500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', now), null);
  const prose = JSON.stringify({
    type: 'agent_end',
    messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Your credit balance is too low to access the Anthropic API.' }] }],
  }) + '\n';
  assert.equal(classifyOmpQuota(prose, now), null);
});

test('handles short/overflowing retry-after-ms, elapsed cooldowns, multiline JSON, bare 429 type, and RFC3339/timed resets', async t => {
  const now = Date.parse('2026-12-15T16:00:00Z');
  const shortCooldown = classifyOmpQuotaMessage('429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited."}} retry-after-ms=10', now);
  assert.deepEqual(shortCooldown, { status: 'cooldown', retryAt: now + 1000, reason: 'rate-limit' });
  const hugeCooldown = classifyOmpQuotaMessage(`429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited."}} retry-after-ms=${Number.MAX_SAFE_INTEGER}`, now);
  assert.equal(hugeCooldown.status, 'cooldown');
  assert.equal(Number.isSafeInteger(hugeCooldown.retryAt), true);
  assert.equal(hugeCooldown.retryAt, now + 30 * 24 * 60 * 60 * 1000);

  // Elapsed cooldown passed to markClaudeUnavailable is a no-op instead of aborting rotation.
  const f = await fixture(t, sample(2));
  const claimed = await claimClaudeCredential(f.config, [], now);
  await markClaudeUnavailable(f.config, claimed, { status: 'cooldown', retryAt: now - 5, reason: 'rate-limit' }, now);
  assert.equal((await getClaudeCredentialStatus(f.config, now)).keys[0].status, 'ready');

  // Bare rate_limit_error and multiline JSON payloads classify cleanly.
  assert.deepEqual(
    classifyOmpQuotaMessage('Error: 429\n{\n  "type": "error",\n  "error": {\n    "type": "rate_limit_error",\n    "message": "Limit exceeded"\n  }\n}\nretry-after-ms=5000', now),
    { status: 'cooldown', retryAt: now + 5000, reason: 'rate-limit' },
  );
  assert.deepEqual(
    classifyOmpQuotaMessage('{"type":"error","error":{"type":"rate_limit_error","message":"Limit exceeded"}}', now),
    { status: 'cooldown', retryAt: now + 60_000, reason: 'rate-limit' },
  );
  // RFC 3339 offset and timed UTC resets preserve time-of-day rather than truncating to midnight.
  assert.deepEqual(
    classifyOmpQuotaMessage('400 {"type":"error","error":{"type":"enforced_spend_limit_reached","message":"You have reached your specified API usage limits. You will regain access on 2026-12-15 at 20:30:15 UTC."}}', now),
    { status: 'exhausted', retryAt: Date.parse('2026-12-15T20:30:15Z'), reason: 'spend-limit' },
  );
  assert.deepEqual(
    classifyOmpQuotaMessage('400 {"type":"error","error":{"type":"enforced_spend_limit_reached","message":"Resets at 2026-12-15T20:30:00+00:00."}}', now),
    { status: 'exhausted', retryAt: Date.parse('2026-12-15T20:30:00Z'), reason: 'spend-limit' },
  );
});

test('status is read-only, ancestor symlinks are permitted, and CLI surfaces stale-lock diagnostics', async t => {
  const f = await fixture(t, null);
  const statusEmpty = await getClaudeCredentialStatus(f.config);
  assert.deepEqual(statusEmpty, { mode: 'oauth-only', cursor: 0, keys: [] });
  await assert.rejects(stat(f.config.stateFile), { code: 'ENOENT' });

  // Symlinked ancestor directory succeeds while leaf directory remains private (0700).
  const realRoot = path.join(f.home, 'real-root');
  const linkedRoot = path.join(f.home, 'linked-root');
  await mkdir(realRoot, { mode: 0o755 });
  await symlink(realRoot, linkedRoot);
  const linkedEnv = {
    ...f.env,
    CODJIFLO_ANTHROPIC_KEYS_FILE: path.join(linkedRoot, 'codjiflo/keys.json'),
    CODJIFLO_CLAUDE_STATE_FILE: path.join(linkedRoot, 'state/routing.json'),
  };
  await configureClaudeCredentials(linkedEnv, sample(2));
  const linkedConfig = await loadClaudeCredentials(linkedEnv);
  assert.equal((await getClaudeCredentialStatus(linkedConfig)).keys.length, 2);
  await assert.rejects(stat(linkedConfig.stateFile), { code: 'ENOENT' });

  // Stale lock error surfaces the lock path through scripts/claude-keys.mjs.
  await mkdir(path.dirname(linkedConfig.stateFile), { recursive: true, mode: 0o700 });
  const staleLock = `${linkedConfig.stateFile}.lock`;
  await writeFile(staleLock, 'pid=999999\n', { mode: 0o600 });
  const resetRes = await subprocess([cli, 'reset'], linkedEnv);
  assert.equal(resetRes.code, 1);
  assert.ok(resetRes.stderr.includes(staleLock), `expected lock path in stderr: ${resetRes.stderr}`);
  assert.match(resetRes.stderr, /confirm no review or claude-keys process is running/);
});
