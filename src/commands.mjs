export const DEFAULT_PRESET = 'neon-xhigh';
export const COMMAND_SYNTAX = ['@codjiflo review [neon-xhigh|neon-medium|gemini|opus-xhigh|opus-medium|claude] [full|incremental]', '@codjiflo <preset> [full|incremental]'];
export const PRESETS = {
  'neon-xhigh': { provider: 'antigravity', runner: 'agy', model: 'gemini-4-neon', effort: 'high', level: 'xhigh' },
  'neon-medium': { provider: 'antigravity', runner: 'agy', model: 'gemini-4-neon', effort: 'medium', level: 'high' },
  'opus-xhigh': { provider: 'anthropic', runner: 'omp', model: 'anthropic/claude-opus-5-5', effort: 'high', level: 'xhigh' },
  'opus-medium': { provider: 'anthropic', runner: 'omp', model: 'anthropic/claude-opus-5-5', effort: 'medium', level: 'high' },
};

export function normalizePreset(value) {
  const name = value.toLowerCase();
  if (name === 'gemini') return 'neon-xhigh';
  if (name === 'claude') return 'opus-xhigh';
  return Object.hasOwn(PRESETS, name) ? name : null;
}

export function presetRunner(preset) {
  return preset?.runner ?? (preset?.provider === 'antigravity' ? 'agy' : 'omp');
}

export function isApproved(login, configured = '') {
  const users = configured.split(/[,\s]+/).filter(Boolean).map(value => value.toLowerCase());
  return typeof login === 'string' && users.includes(login.toLowerCase());
}

// Ignore Markdown examples while allowing explicit commands after ordinary prose.
function commandText(body) {
  let fence;
  let paragraph = [];
  const blocks = [];
  const flush = () => {
    // Code spans may wrap lines, but never cross a Markdown paragraph boundary.
    // Keep a non-whitespace prefix so code cannot turn prose into a standalone command.
    blocks.push(paragraph.join('\n').replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, match => match.replace(/[^\n]/g, '#')));
    paragraph = [];
  };
  for (const line of (body ?? '').split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^\s*$/.test(line.slice(marker[0].length))) fence = undefined;
      continue;
    }
    if (marker) {
      flush();
      fence = marker[1];
    } else if (!line.trim() || /^\s*>/.test(line)) {
      flush();
    } else if (paragraph.length || !/^(?: {4}| {0,3}\t)/.test(line)) {
      // Indented code cannot interrupt an existing ordinary paragraph.
      paragraph.push(line);
    }
  }
  flush();
  return blocks.join('\n\n');
}

export function parseCommand(body) {
  const text = commandText(body);
  const mentions = /(?:^|[^\w@])@codjiflo(?:-reviewer)?[^\S\n]+(\S+)/gi;
  for (const match of text.matchAll(mentions)) {
    const first = match[1].toLowerCase();
    if (first !== 'review' && !normalizePreset(first)) continue;
    const mentionIndex = match.index + match[0].indexOf('@');
    const prefix = text.slice(text.lastIndexOf('\n', mentionIndex - 1) + 1, mentionIndex);
    const suffix = text.slice(match.index + match[0].length);
    const rest = suffix.split('\n', 1)[0];
    // After-prose commands must end their paragraph, not just a soft-wrapped line.
    // Standalone command lines keep their existing grammar and error handling.
    if (prefix.trim() && suffix.split('\n\n', 1)[0].slice(rest.length).trim()) continue;
    const words = (first === 'review' ? rest : `${first}${rest}`).trim().split(/\s+/).filter(Boolean);
    let preset = DEFAULT_PRESET;
    let mode = 'incremental';
    const seen = new Set();
    let invalid = false;
    for (const word of words) {
      const value = word.toLowerCase();
      const canonical = normalizePreset(value);
      const kind = canonical ? 'preset' : ['full', 'incremental'].includes(value) ? 'mode' : null;
      if (!kind || seen.has(kind)) {
        invalid = true;
        break;
      }
      seen.add(kind);
      if (kind === 'preset') preset = canonical;
      else mode = value;
    }
    if (invalid) {
      // Prose mentions must match the complete grammar to count as commands.
      // Standalone commands retain actionable errors for malformed options.
      // The comment body stays out of the message: it is printed in public gate logs.
      if (!prefix.trim()) throw new Error(`Invalid review command. Use ${COMMAND_SYNTAX.join(' or ')}`);
      continue;
    }
    return { preset, mode };
  }
  return null;
}

// The comment is re-read from GitHub: dispatch inputs only locate it, so its
// author and body never depend on the relay that reported the mention.
export async function commentEvent(github, repo, commentId) {
  const parts = (repo ?? '').split('/');
  if (parts.length !== 2 || parts.some(part => !/^[\w.-]+$/.test(part) || /^\.+$/.test(part)) || !/^[1-9]\d*$/.test(commentId ?? '')) {
    throw new Error('Valid --repo owner/repo and --comment ID required');
  }
  const comment = await github.request(`/repos/${repo}/issues/comments/${commentId}`);
  const number = /\/issues\/([1-9]\d*)$/.exec(comment?.issue_url ?? '')?.[1];
  if (!number) throw new Error('Comment response must identify its issue');
  const issue = await github.request(`/repos/${repo}/issues/${number}`);
  return { comment, issue, repository: { full_name: repo } };
}

export function eventDecision(event, approved) {
  if (!event.issue?.pull_request) return { reason: 'not-a-pr' };
  const author = event.comment?.user;
  if (author?.type === 'Bot' || /\[bot\]$/i.test(author?.login ?? '')) return { reason: 'bot-author' };
  // The original comment author, never the workflow rerunner, is authoritative.
  if (!isApproved(author?.login, approved)) return { reason: 'not-approved' };
  let command;
  try {
    command = parseCommand(event.comment?.body);
  } catch (error) {
    return { reason: 'invalid-command', error };
  }
  if (!command) return { reason: 'not-a-command' };
  return { reason: 'approved', request: { ...command, repo: event.repository.full_name, number: event.issue.number, requester: author.login } };
}

// A lost-runner retry re-runs an older generation. A later comment that would
// itself start a review supersedes it; prose mentions and denied authors do not.
export function supersedingComment(event, comments, approved) {
  return comments.find(comment => comment.id > event.comment.id &&
    eventDecision({ ...event, comment }, approved).reason === 'approved') ?? null;
}

