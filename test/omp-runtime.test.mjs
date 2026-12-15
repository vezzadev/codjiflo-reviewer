import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join, dirname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { runReviewer, parseOmpReview, OMP_REVIEW_CONFIG, HINDSIGHT_DISABLED_CONFIG } from '../src/runner.mjs';
import { PRESETS } from '../src/commands.mjs';
import { validateResult } from '../src/review.mjs';
import reviewExtension, { REVIEW_TOOLS } from '../src/omp-review-extension.mjs';
import { secretRedactor } from '../src/redaction.mjs';

const runtimeNames = ['TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', 'UV_CACHE_DIR', 'UV_PROJECT_ENVIRONMENT', 'PYTHONPYCACHEPREFIX'];
const result = { verdict: 'INCOMPLETE', summary: 'Required source unavailable.', findings: [], resolutions: {} };
const rejectedCall = id => [
  { type: 'tool_execution_start', toolName: 'final_review', toolCallId: id, args: { __parseError: "Expected ',' or '}' in object" } },
  { type: 'tool_execution_end', toolName: 'final_review', toolCallId: id, isError: true, result: { content: [{ type: 'text', text: 'Validation failed' }] } },
];
// The model's next message ends after it has seen the rejection.
const rejected = id => [...rejectedCall(id), { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', content: [] } }];
const events = () => [
  { type: 'tool_execution_start', toolName: 'final_review', toolCallId: 'review-1', args: structuredClone(result) },
  { type: 'tool_execution_end', toolName: 'final_review', toolCallId: 'review-1', isError: false, result: { details: { accepted: true } } },
  { type: 'agent_end', isTerminal: true, messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] },
];
const encode = value => value.map(event => JSON.stringify(event)).join('\n') + '\n';

async function setup(mode = 'complete') {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-runtime-test-'));
  const cwd = join(temp, 'repository');
  await mkdir(cwd);
  const capture = join(temp, 'capture.json');
  const cli = join(temp, 'omp.mjs');
  await writeFile(cli, `#!/usr/bin/env node
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const args = process.argv.slice(2);
const names = ${JSON.stringify(runtimeNames)};
const configPath = args[args.indexOf('--config') + 1];
const hindsightConfigPath = process.env.HINDSIGHT_CONFIG;
const contractPath = process.env.CODJIFLO_REVIEW_CONTRACT;
await writeFile(process.env.CAPTURE, JSON.stringify({
  args, input,
  config: JSON.parse(await readFile(configPath, 'utf8')),
  configMode: (await stat(configPath)).mode & 511,
  hindsightConfig: JSON.parse(await readFile(hindsightConfigPath, 'utf8')),
  hindsightConfigMode: (await stat(hindsightConfigPath)).mode & 511,
  contract: JSON.parse(await readFile(contractPath, 'utf8')),
  contractMode: (await stat(contractPath)).mode & 511,
  env: Object.fromEntries([...names, 'HOME', 'PI_CODING_AGENT_DIR', 'OMP_AGENT_DIR', 'HINDSIGHT_DISABLED', 'HINDSIGHT_DISABLE_HOOKS', 'HINDSIGHT_CONFIG', 'HINDSIGHT_API_TOKEN', 'HINDSIGHT_API_URL', 'CODJIFLO_REVIEW_CONTRACT'].map(name => [name, process.env[name]])),
  cwd: process.cwd(),
}));
for (const name of names) await writeFile(join(process.env[name], 'runtime-lock'), 'private');
if (process.env.MODE === 'exit') process.exit(7);
const events = ${JSON.stringify(events())};
if (process.env.MODE === 'missing-completion') events.pop();
console.log(events.map(event => JSON.stringify(event)).join('\\n'));
`);
  await chmod(cli, 0o755);
  const env = {
    ...process.env,
    CODJIFLO_OMP_BIN: cli,
    CODJIFLO_ANTHROPIC_KEYS_FILE: join(temp, 'no-anthropic-keys.json'),
    CODJIFLO_CLAUDE_STATE_FILE: join(temp, 'no-claude-routing.json'),
    CAPTURE: capture,
    MODE: mode,
    HINDSIGHT_DISABLED: 'false',
    HINDSIGHT_DISABLE_HOOKS: '',
    HINDSIGHT_CONFIG: '/host/hindsight-must-not-be-used.json',
    HINDSIGHT_API_TOKEN: 'host-hindsight-token',
    HINDSIGHT_API_URL: 'https://hindsight.invalid',
    CODJIFLO_REVIEW_CONTRACT: '/host/contract-must-not-be-used.json',
    ...Object.fromEntries(runtimeNames.map(name => [name, '/host/runtime-must-not-be-used'])),
  };
  return { temp, cwd, capture, env, run: (preset = PRESETS['opus-xhigh'], extra = {}) => runReviewer({ preset, prompt: 'Review completely or submit INCOMPLETE.', cwd, temp, env, ...extra }) };
}

for (const name of Object.keys(PRESETS).filter(name => PRESETS[name].runner === 'omp')) test(`OMP ${name} uses shared auth, explicit model, private scratch and cleanup`, async () => {
  const f = await setup();
  try {
    const originalEnv = { ...f.env };
    assert.deepEqual(await f.run(PRESETS[name]), result);
    assert.throws(() => validateResult(result, new Map(), 15), /Review incomplete/);
    assert.deepEqual(f.env, originalEnv);
    const capture = JSON.parse(await readFile(f.capture, 'utf8'));
    assert.equal(capture.cwd, await realpath(f.cwd));
    assert.equal(capture.input, 'Review completely or submit INCOMPLETE.');
    assert.equal(capture.args[capture.args.indexOf('--model') + 1], PRESETS[name].model);
    assert.equal(capture.args[capture.args.indexOf('--thinking') + 1], PRESETS[name].effort);
    for (const flag of ['-p', '--no-session', '--no-title', '--no-lsp', '--no-pty', '--no-extensions', '--no-skills', '--no-rules', '--extension']) assert.ok(capture.args.includes(flag));
    assert.ok(!capture.args.includes('-'));
    assert.ok(!capture.args.includes('--output-last-message'));
    assert.deepEqual(capture.config, OMP_REVIEW_CONFIG);
    assert.equal(capture.configMode, 0o600);
    assert.deepEqual(capture.hindsightConfig, HINDSIGHT_DISABLED_CONFIG);
    assert.equal(capture.hindsightConfigMode, 0o600);
    assert.deepEqual(capture.contract, { priorIds: [] });
    assert.equal(capture.contractMode, 0o600);
    assert.equal(capture.env.HINDSIGHT_DISABLED, 'true');
    assert.equal(capture.env.HINDSIGHT_DISABLE_HOOKS, '1');
    assert.equal(capture.env.HINDSIGHT_API_TOKEN, undefined);
    assert.equal(capture.env.HINDSIGHT_API_URL, undefined);
    for (const key of ['HOME', 'PI_CODING_AGENT_DIR', 'OMP_AGENT_DIR']) assert.equal(capture.env[key], f.env[key]);
    const scratch = dirname(capture.env.TMPDIR);
    assert.ok(scratch.startsWith((await realpath(f.temp)) + sep));
    assert.equal(dirname(capture.env.HINDSIGHT_CONFIG), scratch);
    assert.equal(dirname(capture.env.CODJIFLO_REVIEW_CONTRACT), scratch);
    for (const key of runtimeNames) assert.ok(capture.env[key].startsWith(scratch + sep));
    await assert.rejects(readFile(join(capture.env.UV_CACHE_DIR, 'runtime-lock')), { code: 'ENOENT' });
    await assert.rejects(readFile(capture.env.HINDSIGHT_CONFIG), { code: 'ENOENT' });
    await assert.rejects(readFile(capture.env.CODJIFLO_REVIEW_CONTRACT), { code: 'ENOENT' });
    await f.run(PRESETS[name]);
    const next = JSON.parse(await readFile(f.capture, 'utf8'));
    assert.notEqual(next.env.TMPDIR, capture.env.TMPDIR);
  } finally { await rm(f.temp, { recursive: true, force: true }); }
});

for (const mode of ['exit', 'missing-completion']) test(`OMP cleans scratch on ${mode}`, async () => {
  const f = await setup(mode);
  try {
    await assert.rejects(f.run(), mode === 'exit' ? /failed \(exit 7\)/ : /terminal agent_end/);
    const capture = JSON.parse(await readFile(f.capture, 'utf8'));
    await assert.rejects(readFile(join(capture.env.TMPDIR, 'runtime-lock')), { code: 'ENOENT' });
  } finally { await rm(f.temp, { recursive: true, force: true }); }
});

test('OMP rejects scratch inside checkout including symlink aliases and unqualified model overrides', async () => {
  const f = await setup();
  try {
    const nested = join(f.cwd, 'nested'); await mkdir(nested);
    const alias = join(f.temp, 'alias'); await symlink(nested, alias, 'dir');
    for (const temp of [f.cwd, nested, alias]) await assert.rejects(runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp, env: f.env }), /outside the checkout/);
    for (const model of ['claude-opus-5-5', 'google/gemini-3-pro', 'anthropic/']) await assert.rejects(runReviewer({ preset: PRESETS['opus-xhigh'], prompt: 'Review.', cwd: f.cwd, temp: f.temp, env: { ...f.env, CODJIFLO_OPUS_MODEL: model } }), /provider-qualified/);
    await assert.rejects(readFile(f.capture), { code: 'ENOENT' });
  } finally { await rm(f.temp, { recursive: true, force: true }); }
});

test('OMP accepts recovered provider attempts, not failed terminal output', () => {
  const stream = events();
  stream.unshift({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'retryable quota' } });
  assert.deepEqual(parseOmpReview(encode(stream)), result);
});

test('OMP accepts a review submitted after rejected final_review attempts', () => {
  assert.deepEqual(parseOmpReview(encode([...rejected('retry-1'), ...rejected('retry-2'), ...events()])), result);
});

for (const [name, mutate] of [
  ['missing result', value => value.splice(0, 2)],
  ['missing end', value => value.splice(1, 1)],
  ['duplicate result', value => value.splice(1, 0, structuredClone(value[0]))],
  ['duplicate end', value => value.splice(2, 0, structuredClone(value[1]))],
  ['rejected resubmission after the accepted result', value => value.splice(2, 0, ...rejected('late'))],
  ['rejected attempt overlapping the accepted call', value => value.splice(1, 0, ...rejected('overlap'))],
  ['rejected attempt in the same message as the accepted call', value => value.unshift(...rejectedCall('batch'))],
  ['rejected attempt whose result ends after the accepted call starts', value => { const [start, end, seen] = rejected('batch'); value.splice(0, 0, start); value.splice(2, 0, end, seen); }],
  ['rejected resubmission reusing a retried call ID', value => { value.unshift(...rejected('reused')); value.splice(5, 0, ...rejectedCall('reused')); }],
  ['only rejected attempts', value => value.splice(0, 2, ...rejected('retry-1'))],
  ['two accepted results', value => value.splice(2, 0, ...events().slice(0, 2).map(event => ({ ...event, toolCallId: 'review-2' })))],
  ['mismatched call', value => { value[1].toolCallId = 'other'; }],
  ['failed result', value => { value[1].isError = true; }],
  ['end before start', value => { [value[0], value[1]] = [value[1], value[0]]; }],
  ['extra output fields', value => { value[0].args.extra = true; }],
  ['invalid finding', value => { value[0].args.findings = [{ path: 'a' }]; }],
  ['missing resolutions', value => { delete value[0].args.resolutions; }],
  ['array resolutions', value => { value[0].args.resolutions = []; }],
  ['unexpected resolution key', value => { value[0].args.resolutions = { prior: { status: 'resolved', reason: 'Fixed.' } }; }],
  ['missing terminal', value => value.pop()],
  ['nonterminal', value => { value[2].isTerminal = false; }],
  ['error assistant', value => { value[2].messages[0].stopReason = 'error'; }],
  ['aborted assistant', value => { value[2].messages[0].stopReason = 'aborted'; }],
  ['unfulfilled tools', value => { value[2].messages[0].stopReason = 'toolUse'; }],
  ['terminal error message', value => { value[2].messages[0].errorMessage = 'failure'; }],
  ['missing assistant', value => { value[2].messages = []; }],
  ['activity after terminal', value => value.push({ type: 'agent_start' })],
]) test(`OMP fails closed on ${name}`, () => {
  const stream = events(); mutate(stream);
  assert.throws(() => parseOmpReview(encode(stream)), /OMP review/);
});

test('OMP rejects malformed JSONL records', () => {
  for (const output of [encode(events()) + '{', encode(events()) + 'null\n', encode(events()) + '[]\n']) assert.throws(() => parseOmpReview(output), /invalid JSONL/);
});

test('OMP validates priorIds resolutions in contract, parser, and extension retry path', async () => {
  const priorIds = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
  // INCOMPLETE allows empty/partial resolutions so validateResult reports the incomplete blocker instead of a schema error.
  assert.deepEqual(parseOmpReview(encode(events()), priorIds), result);
  const valid = events();
  valid[0].args.verdict = 'REQUEST_CHANGES';
  valid[0].args.resolutions = {
    [priorIds[0]]: { status: 'resolved', reason: 'Fixed.' },
    [priorIds[1]]: { status: 'unresolved', reason: 'Still fails.' },
  };
  assert.deepEqual(parseOmpReview(encode(valid), priorIds), valid[0].args);
  for (const [label, resolutions, pattern] of [
    ['missing id', { [priorIds[0]]: { status: 'resolved', reason: 'Fixed.' } }, /invalid resolutions: 1 missing; got 1, expected 2/],
    ['unknown id', { [priorIds[0]]: { status: 'resolved', reason: 'Fixed.' }, other: { status: 'resolved', reason: 'Typo.' } }, /invalid resolutions: 1 unknown id, 1 missing id \(got 2, expected 2\)/],
    ['invalid status', { [priorIds[0]]: { status: 'ignored', reason: 'Fixed.' }, [priorIds[1]]: { status: 'resolved', reason: 'Fixed.' } }, /invalid resolutions: 1 invalid entry \(got 2, expected 2\)/],
    ['empty reason', { [priorIds[0]]: { status: 'resolved', reason: '' }, [priorIds[1]]: { status: 'resolved', reason: 'Fixed.' } }, /invalid resolutions: 1 blank reason \(got 2, expected 2\)/],
    ['whitespace reason', { [priorIds[0]]: { status: 'resolved', reason: '   ' }, [priorIds[1]]: { status: 'resolved', reason: 'Fixed.' } }, /invalid resolutions: 1 blank reason \(got 2, expected 2\)/],
  ]) {
    const bad = events();
    bad[0].args.verdict = 'APPROVE';
    bad[0].args.resolutions = resolutions;
    assert.throws(() => parseOmpReview(encode(bad), priorIds), pattern, label);
  }
  const f = await setup();
  try {
    const incomplete = await f.run(PRESETS['opus-xhigh'], { priorIds });
    assert.deepEqual(incomplete, result);
    const capture = JSON.parse(await readFile(f.capture, 'utf8'));
    assert.deepEqual(capture.contract, { priorIds });
    // Missing CODJIFLO_REVIEW_CONTRACT fails closed rather than defaulting to [].
    const previous = process.env.CODJIFLO_REVIEW_CONTRACT;
    delete process.env.CODJIFLO_REVIEW_CONTRACT;
    const shape = { strict() { return this; }, int() { return this; }, min() { return this; }, regex() { return this; }, describe() { return this; } };
    const noopZod = { object: () => shape, string: () => shape, enum: () => shape, array: () => shape, number: () => shape };
    try {
      assert.throws(() => reviewExtension({ zod: noopZod, on() {}, registerTool() {}, setActiveTools() {} }), /CODJIFLO_REVIEW_CONTRACT is required/);
      // Verify extension reads CODJIFLO_REVIEW_CONTRACT, registers exact keys with regex, and rejects bad submissions without marking submitted.
      const contractPath = join(f.temp, 'ext-contract.json');
      await writeFile(contractPath, JSON.stringify({ priorIds }), { mode: 0o600 });
      process.env.CODJIFLO_REVIEW_CONTRACT = contractPath;
      const objectShapes = [];
      let regexCalls = 0;
      let tool;
      const trackedShape = { strict() { return this; }, int() { return this; }, min() { return this; }, regex() { regexCalls++; return this; }, describe() { return this; } };
      const zod = {
        object(fields) { objectShapes.push(Object.keys(fields)); return trackedShape; },
        string: () => trackedShape, enum: () => trackedShape, array: () => trackedShape, number: () => trackedShape,
      };
      reviewExtension({ zod, on() {}, registerTool: definition => { tool = definition; }, setActiveTools() {} });
      assert.ok(objectShapes.some(keys => JSON.stringify(keys) === JSON.stringify(priorIds)));
      assert.equal(regexCalls, priorIds.length);
      await assert.rejects(tool.execute('c0'), /resolutions must be an object/);
      await assert.rejects(tool.execute('c1', { verdict: 'APPROVE', resolutions: { [priorIds[0]]: { status: 'resolved', reason: 'ok' } } }), /Missing resolutions/);
      await assert.rejects(tool.execute('c2', { verdict: 'APPROVE', resolutions: { [priorIds[0]]: { status: 'resolved', reason: 'ok' }, extra: { status: 'resolved', reason: 'ok' } } }), error => /Unknown prior finding/.test(error.message) && /Missing resolutions/.test(error.message));
      await assert.rejects(tool.execute('c3', { verdict: 'APPROVE', resolutions: { [priorIds[0]]: { status: 'resolved', reason: '   ' }, [priorIds[1]]: { status: 'resolved', reason: 'ok' } } }), /non-blank reason/);
      // A rejected submission does not lock out the corrected retry.
      assert.equal((await tool.execute('c4', { verdict: 'REQUEST_CHANGES', resolutions: valid[0].args.resolutions })).details.accepted, true);
      await assert.rejects(tool.execute('c5', { verdict: 'REQUEST_CHANGES', resolutions: valid[0].args.resolutions }), /only be submitted once/);
      // INCOMPLETE accepts empty resolutions without a schema/missing-key rejection.
      let incompleteTool;
      reviewExtension({ zod, on() {}, registerTool: definition => { incompleteTool = definition; }, setActiveTools() {} });
      assert.equal((await incompleteTool.execute('c6', { verdict: 'INCOMPLETE', resolutions: {} })).details.accepted, true);
    } finally {
      if (previous === undefined) delete process.env.CODJIFLO_REVIEW_CONTRACT;
      else process.env.CODJIFLO_REVIEW_CONTRACT = previous;
    }
  } finally { await rm(f.temp, { recursive: true, force: true }); }
});

test('OMP names a final_review that OMP ran as a bash tool command', () => {
  const bash = (id, command, toolCommands) => [
    { type: 'tool_execution_start', toolName: 'bash', toolCallId: id, args: { command } },
    { type: 'tool_execution_end', toolName: 'bash', toolCallId: id, isError: false, result: { content: [{ type: 'text', text: '' }], ...(toolCommands ? { details: { toolCommands } } : {}) } },
  ];
  const shell = [
    // Mentions are not runs: no toolCommands record.
    ...bash('g1', 'rg final_review src'),
    ...bash('h1', 'final_review --help', [{ tool: 'final_review', mode: 'help', exitCode: 0 }]),
    ...bash('x1', 'final_review @"$TMPDIR/r.json"', [{ tool: 'final_review', mode: 'execute', exitCode: 0, args: {} }]),
    events().at(-1),
  ];
  assert.throws(() => parseOmpReview(encode(shell)), /0 started, 0 completed, 0 rejected; final_review ran 1x as a bash tool command/);
  assert.throws(() => parseOmpReview(encode([...bash('g1', 'rg final_review src'), events().at(-1)])), error => !/bash tool command/.test(error.message));
});

test('trusted extension narrows active tools, blocks mutation and requires unique submission', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'codjiflo-ext-test-'));
  const contractPath = join(temp, 'contract.json');
  await writeFile(contractPath, JSON.stringify({ priorIds: [] }), { mode: 0o600 });
  const previous = process.env.CODJIFLO_REVIEW_CONTRACT;
  process.env.CODJIFLO_REVIEW_CONTRACT = contractPath;
  try {
    const handlers = new Map(); let tool; const active = [];
    const shape = { strict() { return this; }, int() { return this; }, min() { return this; }, regex() { return this; }, describe() { return this; } };
    const zod = Object.fromEntries(['object', 'string', 'enum', 'array', 'number'].map(name => [name, () => shape]));
    reviewExtension({ zod, on: (name, handler) => handlers.set(name, handler), registerTool: definition => { tool = definition; }, setActiveTools: names => active.push(names) });
    await handlers.get('session_start')(); await handlers.get('before_agent_start')();
    assert.deepEqual(active, [REVIEW_TOOLS, REVIEW_TOOLS]);
    for (const name of ['write', 'edit', 'task', 'eval', 'manage_skill', 'mcp__external']) assert.equal(handlers.get('tool_call')({ toolName: name }).block, true);
    for (const name of REVIEW_TOOLS) assert.equal(handlers.get('tool_call')({ toolName: name }), undefined);
    assert.equal(handlers.get('session_stop')().decision, 'block');
    // A failed provider request gets one continuation however many internal
    // retries it took; failing again ends the session. A completed message in
    // between restores the guard.
    const failed = { message: { role: 'assistant', stopReason: 'error', errorMessage: 'model is not supported' } };
    for (let retry = 0; retry < 4; retry++) handlers.get('message_end')(failed);
    assert.equal(handlers.get('session_stop')().decision, 'block');
    handlers.get('message_end')({ message: { role: 'custom', customType: 'session-stop-continuation' } });
    handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'stop' } });
    assert.equal(handlers.get('session_stop')().decision, 'block');
    for (let retry = 0; retry < 4; retry++) handlers.get('message_end')(failed);
    assert.equal(handlers.get('session_stop')().decision, 'block');
    handlers.get('message_end')(failed);
    assert.equal(handlers.get('session_stop')(), undefined);
    handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'stop' } });
    assert.equal(handlers.get('session_stop')().decision, 'block');
    await assert.rejects(tool.execute('c0'), /resolutions must be an object/);
    assert.equal((await tool.execute('c1', { verdict: 'APPROVE', resolutions: {} })).details.accepted, true);
    await assert.rejects(tool.execute('c2', { verdict: 'APPROVE', resolutions: {} }), /only be submitted once/);
    assert.equal(handlers.get('session_stop')(), undefined);
  } finally {
    if (previous === undefined) delete process.env.CODJIFLO_REVIEW_CONTRACT;
    else process.env.CODJIFLO_REVIEW_CONTRACT = previous;
    await rm(temp, { recursive: true, force: true });
  }
});

test('shared redactor handles chunk splits, overlaps and newly added secrets', () => {
  let output = '';
  const redact = secretRedactor(['abc-secret', 'secret'], chunk => { output += chunk; });
  redact.write('before abc-'); redact.write('secret after '); redact.add(['new-key']);
  redact.write('new-'); redact.write('key'); redact.end();
  assert.equal(output, 'before [REDACTED] after [REDACTED]');
  assert.equal(redact.redact('abc-secret and new-key'), '[REDACTED] and [REDACTED]');
});
