#!/usr/bin/env node
import { readFile, appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { COMMAND_SYNTAX, DEFAULT_PRESET, commentEvent, eventDecision, isApproved, normalizePreset, PRESETS, supersedingComment } from '../src/commands.mjs';
import { GitHub } from '../src/github.mjs';
import { review } from '../src/review.mjs';
import { publishReview, reportPublicationFailure } from '../src/publication.mjs';
import { repositorySettings } from '../src/repositories.mjs';

// Comments that may supersede a lost-runner retry. `since` filters on updated_at;
// a minute of slack keeps same-second and clock-edge comments, and the caller's
// id comparison stays exact. Transient failures get two more tries.
async function newerCommentLookup(github, repo, event) {
  const created = Date.parse(event.comment.created_at);
  if (Number.isNaN(created)) return { error: new Error('the dispatched comment has no created_at') };
  const path = `/repos/${repo}/issues/${event.issue.number}/comments?since=${encodeURIComponent(new Date(created - 60_000).toISOString())}`;
  for (let attempt = 1; ; attempt++) {
    const lookup = await github.list(path).then(comments => ({ comments }), error => ({ error }));
    const transient = lookup.error && (!lookup.error.status || lookup.error.status === 429 || lookup.error.status >= 500);
    if (!transient || attempt === 3) return lookup;
    await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function httpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function commentUrl(event, env = process.env) {
  const direct = httpUrl(event.comment?.html_url);
  if (direct) return direct;
  const id = String(event.comment?.id ?? '');
  if (!/^[1-9]\d*$/.test(id)) return null;
  const issueUrl = httpUrl(event.issue?.html_url);
  if (issueUrl) {
    const url = new URL(issueUrl);
    url.hash = `issuecomment-${id}`;
    return url.href;
  }
  const repo = event.repository?.full_name;
  const number = String(event.issue?.number ?? '');
  if (!repo || !/^[1-9]\d*$/.test(number)) return null;
  const server = httpUrl((env.GITHUB_SERVER_URL ?? '').trim() || 'https://github.com');
  if (!server) return null;
  const parsed = new URL(server);
  if (parsed.search || parsed.hash) return null;
  const base = parsed.href.replace(/\/+$/, '');
  const kind = event.issue?.pull_request ? 'pull' : 'issues';
  return httpUrl(`${base}/${repo}/${kind}/${number}#issuecomment-${id}`);
}

function commentLabel(event, url) {
  const repo = event.repository?.full_name;
  const number = event.issue?.number;
  const id = event.comment?.id;
  if (repo && number && id) return `${repo}#${number} (comment ${id})`;
  if (id) return `comment ${id}`;
  return url;
}

async function reportGate(event, decision, github) {
  const { request, reason } = decision;
  const provider = request ? PRESETS[request.preset].provider : 'none';
  const token = value => String(value ?? 'unknown').replace(/\s/g, '_');
  const line = `gate: allowed=${Boolean(request)} reason=${reason}${request ? ` provider=${provider} preset=${request.preset} mode=${request.mode}` : ''} author=${token(event.comment?.user?.login)} comment=${token(event.comment?.id)} pr=${event.issue?.pull_request ? `#${token(event.issue.number)}` : 'none'}`;
  console.log(line);
  const outputs = [`allowed=${Boolean(request)}`, `provider=${provider}`];
  if (request) {
    const settings = repositorySettings(JSON.parse(await readFile(new URL('../repositories.json', import.meta.url), 'utf8')), request.repo);
    // Anything but an explicit public answer keeps reviewed content out of this repository's logs and artifacts.
    const visibility = (await github.request(`/repos/${request.repo}`))?.private === false ? 'public' : 'private';
    outputs.push(`number=${request.number}`, `visibility=${visibility}`, `prepare-command=${settings.prepareCommand}`, `source-submodules=${JSON.stringify(settings.sourceSubmodules)}`);
  }
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${outputs.join('\n')}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const url = commentUrl(event);
    const link = url ? `\n<p>Originating comment: <a href="${escapeHtml(url)}">${escapeHtml(commentLabel(event, url))}</a></p>\n` : '';
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Codjiflo gate\n\n<pre>${escapeHtml(line)}</pre>\n${link}`);
  }
}

try {
  const { values } = parseArgs({ options: {
    gate: { type: 'boolean' }, help: { type: 'boolean' },
    repo: { type: 'string' }, pr: { type: 'string' }, requester: { type: 'string' }, comment: { type: 'string' },
    preset: { type: 'string' }, full: { type: 'boolean' },
    publish: { type: 'string' }, output: { type: 'string' },
  } });
  if (values.help) {
    console.log('Usage: node bin/codjiflo-reviewer.mjs\nMention mode: --repo owner/repo --comment ID [--gate] [--output FILE] (authorizes the comment author against CODJIFLO_APPROVED_USERS)\nLocal mode: --repo owner/repo --pr N --requester login [--preset neon-xhigh|neon-medium|neon|opus-xhigh|opus-medium|claude] [--full] [--output FILE]\nPublication-only recovery: --publish FILE');
  } else if (values.publish) {
    if (values.gate || values.repo || values.pr || values.requester || values.comment || values.full || values.output) throw new Error('--publish cannot be combined with review options');
    const envelope = JSON.parse(await readFile(values.publish, 'utf8'));
    const github = new GitHub({ token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN, url: process.env.GITHUB_API_URL });
    try { await publishReview({ envelope, github }); }
    catch (error) {
      if (envelope?.request && isApproved(envelope.request.requester, process.env.CODJIFLO_APPROVED_USERS)) await reportPublicationFailure({ request: envelope.request, github, error });
      throw error;
    }
  } else {
    const github = new GitHub({ token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN, url: process.env.GITHUB_API_URL });
    let request;
    if (values.comment) {
      if (values.pr || values.requester || values.preset || values.full) throw new Error('--comment cannot be combined with local review options');
      const event = await commentEvent(github, values.repo, values.comment);
      let decision = eventDecision(event, process.env.CODJIFLO_APPROVED_USERS);
      // Only the gate of a lost-runner retry looks for newer requests; ordinary mentions never wait on one.
      if (values.gate && process.env.CODJIFLO_REDISPATCH_OF && decision.request) {
        const lookup = await newerCommentLookup(github, values.repo, event);
        // Fail closed: a retry admitted blind could replace a newer request pending in the PR's concurrency group.
        if (lookup.error) {
          console.error(`Could not check for newer review requests: ${lookup.error.message}`);
          decision = { reason: 'superseded-check-failed' };
        }
        const newer = lookup.comments && supersedingComment(event, lookup.comments, process.env.CODJIFLO_APPROVED_USERS);
        if (newer) decision = { reason: `superseded-by-${newer.id}` };
      }
      if (values.gate) await reportGate(event, decision, github);
      // An approved author who mistyped a command gets the answer where they asked, not only in this run's log.
      // Best effort: the gate must still fail with the command error. Inline code keeps the syntax from mentioning anyone.
      if (values.gate && decision.error) {
        await github.request(`/repos/${values.repo}/issues/${event.issue.number}/comments`, { method: 'POST', body: { body: `Codjiflo Reviewer did not start: invalid review command. Use ${COMMAND_SYNTAX.map(form => `\`${form}\``).join(' or ')}.` } })
          .catch(error => console.error(`Could not post the invalid-command reply: ${error.message}`));
      }
      // The PR was told this retry is queued; say why it is not running. If even
      // this fails, the gate fails so the dropped retry is not a green run.
      if (decision.reason === 'superseded-check-failed') {
        await github.request(`/repos/${values.repo}/issues/${event.issue.number}/comments`, { method: 'POST', body: { body: 'Codjiflo Reviewer did not run the automatic retry: it could not check this PR for newer review requests. Re-request the review if it is still needed.' } });
      }
      if (decision.error) throw decision.error;
      request = decision.request;
    } else {
      if (values.gate) throw new Error('Gate requires --comment');
      const preset = normalizePreset(values.preset ?? DEFAULT_PRESET);
      if (!values.repo || !/^\d+$/.test(values.pr ?? '') || Number(values.pr) < 1 || !isApproved(values.requester, process.env.CODJIFLO_APPROVED_USERS) || !preset) throw new Error('Valid --repo, --pr, --requester and approved-user configuration required');
      request = { repo: values.repo, number: Number(values.pr), requester: values.requester, preset, mode: values.full ? 'full' : 'incremental' };
    }
    if (values.gate) {
      // The decision is already reported; nothing else runs in the gate.
    } else if (request) await review({ request, github, output: values.output });
    // The gate accepted this comment earlier: a different answer now means it was edited or deleted.
    else throw new Error('Comment no longer requests an approved review');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
