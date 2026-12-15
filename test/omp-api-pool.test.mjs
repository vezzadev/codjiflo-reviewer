import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PRESETS } from '../src/commands.mjs';
import { hasAnthropicApiKeyOverride, OMP_REVIEW_CONFIG, runReviewer } from '../src/runner.mjs';
import { configureClaudeCredentials, getClaudeCredentialStatus, loadClaudeCredentials } from '../src/claude-credentials.mjs';
import reviewExtension from '../src/omp-review-extension.mjs';
import { isolatedGitEnv } from './fixture.mjs';

const okResult = { verdict: 'APPROVE', summary: 'Clean review.', findings: [], resolutions: {} };

async function setupPoolFixture(t, { keys, scriptBody, modelsYml } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'codjiflo-omp-pool-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = path.join(temp, 'repository');
  const home = path.join(temp, 'home');
  const hostAgentDir = path.join(home, '.omp', 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(hostAgentDir, { recursive: true });
  if (modelsYml !== undefined) {
    await writeFile(path.join(hostAgentDir, 'models.yml'), modelsYml, { mode: 0o600 });
  }
  const logFile = path.join(temp, 'invocations.jsonl');
  const cli = path.join(temp, 'fake-omp.mjs');
  await writeFile(cli, `#!/usr/bin/env node
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const args = process.argv.slice(2);
const configPath = args[args.indexOf('--config') + 1];
const config = JSON.parse(await readFile(configPath, 'utf8'));
let copiedModelsYml = null;
if (process.env.PI_CODING_AGENT_DIR) {
  try { copiedModelsYml = await readFile(join(process.env.PI_CODING_AGENT_DIR, 'models.yml'), 'utf8'); } catch {}
}
const record = {
  args,
  config,
  copiedModelsYml,
  env: {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_OAUTH_TOKEN: process.env.ANTHROPIC_OAUTH_TOKEN,
    OMP_PROFILE: process.env.OMP_PROFILE,
    PI_PROFILE: process.env.PI_PROFILE,
    OMP_AUTH_BROKER_URL: process.env.OMP_AUTH_BROKER_URL,
  },
};
await appendFile(${JSON.stringify(logFile)}, JSON.stringify(record) + '\\n');
${scriptBody}
`, { mode: 0o755 });
  const keysFile = path.join(home, '.config/codjiflo/anthropic-keys.json');
  const stateFile = path.join(home, '.local/state/codjiflo/claude-routing.json');
  const env = {
    ...process.env,
    HOME: home,
    CODJIFLO_OMP_BIN: cli,
    CODJIFLO_ANTHROPIC_KEYS_FILE: keysFile,
    CODJIFLO_CLAUDE_STATE_FILE: stateFile,
    ANTHROPIC_API_KEY: 'ambient-key-must-be-cleared',
    ANTHROPIC_OAUTH_TOKEN: 'ambient-oauth-must-be-cleared',
    OMP_PROFILE: 'host-profile',
    PI_PROFILE: 'host-pi-profile',
    OMP_AUTH_BROKER_URL: 'https://broker.invalid',
  };
  delete env.PI_CODING_AGENT_DIR;
  if (keys) await configureClaudeCredentials(env, { keys });
  const invocations = async () => {
    const raw = await readFile(logFile, 'utf8').catch(() => '');
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  return { temp, cwd, home, hostAgentDir, keysFile, stateFile, env, invocations };
}

test('API pool consumes keys round-robin with isolated PI_CODING_AGENT_DIR, models.yml copy, and no argv secrets', async t => {
  const keys = [
    { id: 'api-1', apiKey: 'sk-ant-test-key-one', quotaGroup: 'g1' },
    { id: 'api-2', apiKey: 'sk-ant-test-key-two', quotaGroup: 'g2' },
  ];
  const modelsYml = 'providers:\n  anthropic:\n    modelOverrides:\n      claude-opus-5-5:\n        contextWindow: 500000\n';
  const f = await setupPoolFixture(t, {
    keys,
    modelsYml,
    scriptBody: `
      console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'final_review', toolCallId: 'r1', args: ${JSON.stringify(okResult)} }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolName: 'final_review', toolCallId: 'r1', isError: false, result: { details: { accepted: true } } }));
      console.log(JSON.stringify({ type: 'agent_end', isTerminal: true, messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] }));
    `,
  });
  const first = await runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: f.env, logStream: 'withheld' });
  const second = await runReviewer({ preset: PRESETS['opus-medium'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: f.env, logStream: 'withheld' });
  assert.deepEqual(first, okResult);
  assert.deepEqual(second, okResult);
  const calls = await f.invocations();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].env.ANTHROPIC_API_KEY, 'sk-ant-test-key-one');
  assert.equal(calls[1].env.ANTHROPIC_API_KEY, 'sk-ant-test-key-two');
  for (const call of calls) {
    assert.ok(!call.args.includes('--api-key'));
    assert.ok(!call.args.join(' ').includes('sk-ant-test-key'));
    assert.ok(call.env.PI_CODING_AGENT_DIR && call.env.PI_CODING_AGENT_DIR !== f.hostAgentDir);
    assert.equal(call.copiedModelsYml, modelsYml);
    assert.equal(call.env.ANTHROPIC_OAUTH_TOKEN, undefined);
    assert.equal(call.env.OMP_PROFILE, undefined);
    assert.equal(call.env.PI_PROFILE, undefined);
    assert.equal(call.env.OMP_AUTH_BROKER_URL, undefined);
    assert.deepEqual(call.config, { ...OMP_REVIEW_CONFIG, retry: { enabled: false } });
  }
});

test('hasAnthropicApiKeyOverride scopes to active providers.anthropic.apiKey and supports OMP_AGENT_DIR', async t => {
  assert.equal(hasAnthropicApiKeyOverride('providers:\n  openai:\n    apiKey: sk-openai\n  anthropic:\n    # apiKey: commented-out\n    modelOverrides:\n      claude-opus-5-5:\n        contextWindow: 500000\n'), false);
  assert.equal(hasAnthropicApiKeyOverride('providers:\n  anthropic:\n    apiKey: sk-ant-override\n'), true);
  assert.equal(hasAnthropicApiKeyOverride('{"providers":{"anthropic":{"apiKey":"sk-ant-override"}}}'), true);
  assert.equal(hasAnthropicApiKeyOverride('{"providers":{"openai":{"apiKey":"sk-openai"}}}'), false);

  const modelsWithOtherKey = 'providers:\n  openai:\n    apiKey: sk-openai\n  anthropic:\n    # apiKey: ignored\n    modelOverrides:\n      claude-opus-5-5:\n        contextWindow: 500000\n';
  const f = await setupPoolFixture(t, {
    keys: [{ id: 'api-1', apiKey: 'sk-ant-test-key-one', quotaGroup: 'g1' }],
    scriptBody: `
      console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'final_review', toolCallId: 'r1', args: ${JSON.stringify(okResult)} }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolName: 'final_review', toolCallId: 'r1', isError: false, result: { details: { accepted: true } } }));
      console.log(JSON.stringify({ type: 'agent_end', isTerminal: true, messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] }));
    `,
  });
  const customAgentDir = path.join(f.temp, 'custom-omp-dir');
  await mkdir(customAgentDir, { recursive: true });
  await writeFile(path.join(customAgentDir, 'models.yml'), modelsWithOtherKey, { mode: 0o600 });
  await runReviewer({
    preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp,
    env: { ...f.env, OMP_AGENT_DIR: customAgentDir }, logStream: 'withheld',
  });
  assert.equal((await f.invocations())[0].copiedModelsYml, modelsWithOtherKey);

  // Skip copy when providers.anthropic.apiKey is set.
  await writeFile(path.join(customAgentDir, 'models.yml'), 'providers:\n  anthropic:\n    apiKey: sk-ant-override\n', { mode: 0o600 });
  await runReviewer({
    preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp,
    env: { ...f.env, OMP_AGENT_DIR: customAgentDir }, logStream: 'withheld',
  });
  assert.equal((await f.invocations())[1].copiedModelsYml, null);

  // isolatedGitEnv clears host CODJIFLO_ANTHROPIC_KEYS_FILE and CODJIFLO_CLAUDE_STATE_FILE.
  const iso = await isolatedGitEnv(f.temp, {
    ...process.env,
    CODJIFLO_ANTHROPIC_KEYS_FILE: '/host/prod-keys.json',
    CODJIFLO_CLAUDE_STATE_FILE: '/host/prod-state.json',
  });
  assert.equal(iso.CODJIFLO_ANTHROPIC_KEYS_FILE, undefined);
  assert.equal(iso.CODJIFLO_CLAUDE_STATE_FILE, undefined);
});

test('exhausts API pool across credit-balance, spend-limit (with quotaGroup), and 429 before falling back to OMP OAuth', async t => {
  const keys = [
    { id: 'api-1', apiKey: 'sk-ant-test-1', quotaGroup: 'g1' },
    { id: 'api-2', apiKey: 'sk-ant-test-2', quotaGroup: 'shared-g2' },
    { id: 'api-3', apiKey: 'sk-ant-test-3', quotaGroup: 'shared-g2' },
    { id: 'api-4', apiKey: 'sk-ant-test-4', quotaGroup: 'g4' },
  ];
  const f = await setupPoolFixture(t, {
    keys,
    scriptBody: `
      const key = process.env.ANTHROPIC_API_KEY;
      if (key === 'sk-ant-test-1') {
        console.log(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}' }] }));
        process.exit(1);
      }
      if (key === 'sk-ant-test-2') {
        console.log(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2099-01-01 at 00:00 UTC."}}' }] }));
        process.exit(1);
      }
      if (key === 'sk-ant-test-4') {
        console.log(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization rate limit."}} retry-after-ms=120000' }] }));
        process.exit(1);
      }
      if (key) { process.stderr.write('unexpected key ' + key); process.exit(2); }
      console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'final_review', toolCallId: 'r1', args: ${JSON.stringify(okResult)} }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolName: 'final_review', toolCallId: 'r1', isError: false, result: { details: { accepted: true } } }));
      console.log(JSON.stringify({ type: 'agent_end', isTerminal: true, messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] }));
    `,
  });
  const res = await runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: f.env, logStream: 'withheld' });
  assert.deepEqual(res, okResult);
  const calls = await f.invocations();
  // api-1 (credit), api-2 (spend-limit, also blocks api-3 via shared-g2), api-4 (429), then OAuth fallback.
  assert.deepEqual(calls.map(c => c.env.ANTHROPIC_API_KEY), ['sk-ant-test-1', 'sk-ant-test-2', 'sk-ant-test-4', undefined]);
  const oauthCall = calls[3];
  assert.equal(oauthCall.env.PI_CODING_AGENT_DIR, undefined);
  assert.equal(oauthCall.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(oauthCall.env.ANTHROPIC_OAUTH_TOKEN, undefined);
  assert.deepEqual(oauthCall.config, OMP_REVIEW_CONFIG);
  const status = await getClaudeCredentialStatus(await loadClaudeCredentials(f.env));
  assert.equal(status.keys[0].status, 'exhausted');
  assert.equal(status.keys[0].reason, 'credit-balance');
  assert.equal(status.keys[1].status, 'exhausted');
  assert.equal(status.keys[1].reason, 'spend-limit');
  assert.equal(status.keys[1].retryAt, Date.parse('2099-01-01T00:00:00Z'));
  assert.equal(status.keys[2].status, 'exhausted');
  assert.equal(status.keys[2].reason, 'spend-limit');
  assert.equal(status.keys[3].status, 'cooldown');
  assert.equal(status.keys[3].reason, 'rate-limit');
});

test('non-quota 401 auth errors and malformed results fail closed without rotating or falling back to OAuth', async t => {
  const keys = [
    { id: 'api-1', apiKey: 'sk-ant-bad-auth-key', quotaGroup: 'g1' },
    { id: 'api-2', apiKey: 'sk-ant-good-key', quotaGroup: 'g2' },
  ];
  const f = await setupPoolFixture(t, {
    keys,
    scriptBody: `
      console.log(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key ' + process.env.ANTHROPIC_API_KEY + '"}}' }] }));
      process.exit(1);
    `,
  });
  await assert.rejects(
    runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: f.env, logStream: 'withheld' }),
    error => /401/.test(error.message) && !error.message.includes('sk-ant-bad-auth-key') && error.message.includes('[REDACTED]'),
  );
  const calls = await f.invocations();
  assert.equal(calls.length, 1);
  const status = await getClaudeCredentialStatus(await loadClaudeCredentials(f.env));
  assert.equal(status.keys[0].status, 'ready');
  assert.equal(status.keys[1].status, 'ready');
});

test('redacts pool API keys echoed inside free-text review fields, preserves enums, and fails closed on insecure keys file', async t => {
  const secret = 'sk-ant-echoed-secret-value';
  const f = await setupPoolFixture(t, {
    keys: [{ id: 'api-1', apiKey: secret, quotaGroup: 'g1' }],
    scriptBody: `
      const review = {
        verdict: 'REQUEST_CHANGES',
        summary: 'Found key ' + process.env.ANTHROPIC_API_KEY,
        findings: [{ path: 'src/' + process.env.ANTHROPIC_API_KEY, side: 'RIGHT', start_line: 1, line: 1, priority: 'P1', disposition: 'blocking', title: 'Key ' + process.env.ANTHROPIC_API_KEY, body: 'Body ' + process.env.ANTHROPIC_API_KEY }],
        resolutions: {},
      };
      console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'final_review', toolCallId: 'r1', args: review }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolName: 'final_review', toolCallId: 'r1', isError: false, result: { details: { accepted: true } } }));
      console.log(JSON.stringify({ type: 'agent_end', isTerminal: true, messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] }));
    `,
  });
  const res = await runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: f.env, logStream: 'withheld' });
  assert.equal(res.verdict, 'REQUEST_CHANGES');
  assert.equal(res.summary, 'Found key [REDACTED]');
  assert.equal(res.findings[0].path, 'src/[REDACTED]');
  assert.equal(res.findings[0].title, 'Key [REDACTED]');
  assert.equal(res.findings[0].body, 'Body [REDACTED]');

  await chmod(f.keysFile, 0o644);
  await assert.rejects(
    runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: f.env, logStream: 'withheld' }),
    /Claude credentials:.*0600/,
  );
  assert.equal((await f.invocations()).length, 1);
});

test('omp-review-extension stops immediately on terminal Anthropic quota and auth errors', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'codjiflo-ext-quota-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const contractPath = path.join(temp, 'contract.json');
  await writeFile(contractPath, JSON.stringify({ priorIds: [] }), { mode: 0o600 });
  const prev = process.env.CODJIFLO_REVIEW_CONTRACT;
  process.env.CODJIFLO_REVIEW_CONTRACT = contractPath;
  try {
    for (const errorMessage of [
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited."}} retry-after-ms=60000',
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    ]) {
      const handlers = new Map();
      const shape = { strict() { return this; }, int() { return this; }, min() { return this; }, regex() { return this; }, describe() { return this; } };
      const zod = Object.fromEntries(['object', 'string', 'enum', 'array', 'number'].map(name => [name, () => shape]));
      reviewExtension({ zod, on: (name, handler) => handlers.set(name, handler), registerTool() {}, setActiveTools() {} });
      handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'error', errorMessage } });
      assert.equal(handlers.get('session_stop')(), undefined, `expected immediate stop for ${errorMessage}`);
    }
  } finally {
    if (prev === undefined) delete process.env.CODJIFLO_REVIEW_CONTRACT;
    else process.env.CODJIFLO_REVIEW_CONTRACT = prev;
  }
});
