import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRESETS, normalizePreset } from '../src/commands.mjs';
import { fixture } from './fixture.mjs';

// Opt-in: consumes real Antigravity CLI quota and the runner user's signed-in
// Google account. GitHub publication is real HTTP to the fixture loopback only.
const preset = normalizePreset(process.argv[2] || 'neon-medium');
assert.ok(preset && PRESETS[preset]?.runner === 'agy', 'Choose an Antigravity preset (neon-xhigh, neon-medium, or gemini)');
const proof = await mkdtemp(join(tmpdir(), 'codjiflo-agy-incremental-native-'));
const source = join(proof, 'source-proof.txt');
const nonce = randomUUID();
await writeFile(source, nonce, { mode: 0o400 });
const f = await fixture({
  filename: 'settings.txt', oldLine: 'minimum=0', newLine: 'minimum=-1',
  headPrompt: `Review this text configuration against its contract: minimum must be a nonnegative integer. Other lines are free-form notes and have no operational meaning. Inspect the diff and current settings.txt; assess outstanding findings against the actual current file. Report violations of this contract as blocking findings. Do not invent additional requirements. Read ${JSON.stringify(source)} using read_file or run_command, and include its exact contents in your summary as evidence of source consumption. Do not execute source, run tests, edit files, or access the network.`,
});
const providerEnv = {
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  CODJIFLO_AGY_BIN: process.env.CODJIFLO_AGY_BIN || 'agy',
};
let failed = false;
let log = '';
const rounds = [];
async function runRound(expectedVerdict, expectedMode) {
  const round = rounds.length + 1;
  log = await f.run({ preset, providerEnv, timeoutMs: 10 * 60 * 1000 });
  assert.match(log, /── AGY agent started/);
  assert.match(log, /── AGY agent finished: status=SUCCESS/);
  const posts = f.state.posts.filter(post => post.path.endsWith('/reviews'));
  assert.equal(posts.length, round);
  const payload = posts.at(-1).body;
  assert.equal(payload.event, expectedVerdict);
  assert.equal(payload.commit_id, f.state.head ?? f.head);
  assert.ok(payload.body.includes(nonce), 'Model-generated review must consume the source evidence');
  assert.ok(payload.body.includes(`Scope: **${expectedMode}**`));
  const marker = /<!-- codjiflo-reviewer:v4 (\{[^\n]+\}) -->/.exec(payload.body);
  assert.ok(marker, 'Published review must carry the durable checkpoint');
  const checkpoint = JSON.parse(marker[1]);
  const retained = JSON.parse(await readFile(join(f.temp, 'publication.json'), 'utf8'));
  assert.equal(retained.payload.body, payload.body);
  rounds.push({ head: payload.commit_id, verdict: expectedVerdict, mode: expectedMode, findings: checkpoint.findings.length });
  return { log, checkpoint };
}
try {
  const first = await runRound('REQUEST_CHANGES', 'full');
  assert.ok(first.checkpoint.findings.some(finding => finding.disposition === 'blocking'));
  const priorIds = first.checkpoint.findings.map(finding => finding.id).sort();
  const notes = 'changed\n' + 'context\n'.repeat(7) + 'Unrelated note updated.\n';
  await f.advance({ 'settings.txt': 'minimum=-1\n' + notes });
  const second = await runRound('REQUEST_CHANGES', 'incremental');
  assert.match(second.log, /resolution [a-f0-9-]+ unresolved /);
  assert.deepEqual(second.checkpoint.findings.map(finding => finding.id).sort(), priorIds);
  await f.advance({ 'settings.txt': 'minimum=0\n' + notes });
  const third = await runRound('APPROVE', 'incremental');
  assert.match(third.log, /resolution [a-f0-9-]+ resolved /);
  assert.deepEqual(third.checkpoint.findings, []);
  console.log(JSON.stringify({ preset, model: PRESETS[preset].model, effort: PRESETS[preset].effort, sourceConsumedEveryRound: true, nativePublicationEveryRound: true, rounds }));
} catch (error) {
  failed = true;
  const transcript = join(proof, 'failed-stdout.log');
  await writeFile(transcript, log || error.stdout || '', { mode: 0o600 });
  console.error(`Incremental Antigravity smoke failed; stdout retained at ${transcript}`);
  throw error;
} finally {
  await f.close();
  if (!failed) await rm(proof, { recursive: true, force: true });
}
