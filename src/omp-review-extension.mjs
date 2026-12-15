import { readFileSync } from 'node:fs';
import { classifyOmpQuotaMessage } from './claude-credentials.mjs';

export const REVIEW_TOOLS = ['read', 'grep', 'glob', 'find', 'bash', 'final_review'];

function loadPriorIds() {
  const path = process.env.CODJIFLO_REVIEW_CONTRACT;
  if (!path) throw new Error('CODJIFLO_REVIEW_CONTRACT is required');
  const contract = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(contract?.priorIds) || new Set(contract.priorIds).size !== contract.priorIds.length
      || contract.priorIds.some(id => typeof id !== 'string' || !id)) {
    throw new Error('Invalid review contract priorIds');
  }
  return contract.priorIds;
}

export default function reviewExtension(pi) {
  const z = pi.zod;
  const priorIds = loadPriorIds();
  const priorIdSet = new Set(priorIds);
  let submitted = false;
  const activate = async () => { await pi.setActiveTools(REVIEW_TOOLS); };
  pi.on('session_start', activate);
  pi.on('before_agent_start', activate);
  pi.on('tool_call', event => {
    if (!REVIEW_TOOLS.includes(event.toolName)) {
      return { block: true, reason: 'Only source-inspection tools and final_review are permitted in a review.' };
    }
  });
  const resolutionEntry = () => z.object({
    status: z.enum(['resolved', 'unresolved']),
    reason: z.string().min(1).regex(/\S/).describe('Evidence-based reason for the status.'),
  }).strict();
  const resolutionsSchema = z.object(Object.fromEntries(priorIds.map(id => [id, resolutionEntry()]))).strict()
    .describe(priorIds.length
      ? `Object keyed by every supplied prior finding ID (${priorIds.length} required keys).`
      : 'Empty object {} because no prior findings were supplied.');
  pi.registerTool({
    name: 'final_review',
    label: 'Submit final review',
    description: 'Submit the completed review exactly once. Use INCOMPLETE only for an actual unrecoverable analysis blocker. After this tool succeeds, end with a short acknowledgement and no more tools.',
    parameters: z.object({
      verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'INCOMPLETE']),
      summary: z.string().describe('Human-readable summary of review scope, results and remaining limitations.'),
      resolutions: resolutionsSchema,
      findings: z.array(z.object({
        path: z.string().describe('Current PR filename.'),
        side: z.enum(['LEFT', 'RIGHT']).describe('LEFT for deleted lines, RIGHT for added or context lines.'),
        start_line: z.number().int().min(1).describe('First line of the range; equal to line for a single line.'),
        line: z.number().int().min(1).describe('Last line of the range.'),
        priority: z.enum(['P0', 'P1', 'P2', 'P3']).describe('P0 critical, P1 high, P2 normal, P3 low.'),
        disposition: z.enum(['blocking', 'advisory']),
        title: z.string().describe('Concise claim, at most 60 characters.'),
        body: z.string().describe('Explanation with the concrete failure scenario.'),
      }).strict()).describe('New findings only. These eight fields exactly; no other fields.'),
    }).strict(),
    async execute(_toolCallId, params) {
      if (submitted) throw new Error('final_review may only be submitted once');
      const entries = params?.resolutions;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
        throw new Error('resolutions must be an object keyed by every supplied prior finding ID');
      }
      const allowPartial = params?.verdict === 'INCOMPLETE';
      const unknown = Object.keys(entries).filter(id => !priorIdSet.has(id));
      const missing = allowPartial ? [] : priorIds.filter(id => !Object.hasOwn(entries, id));
      if (unknown.length || missing.length) {
        const parts = [
          unknown.length && `Unknown prior finding resolution IDs: ${unknown.join(', ')}`,
          missing.length && `Missing resolutions for prior finding IDs: ${missing.join(', ')}`,
        ].filter(Boolean);
        throw new Error(parts.join('; '));
      }
      for (const id of Object.keys(entries)) {
        const entry = entries[id];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)
            || Object.keys(entry).sort().join() !== 'reason,status'
            || !['resolved', 'unresolved'].includes(entry.status)
            || typeof entry.reason !== 'string' || !entry.reason.trim()) {
          throw new Error(`Resolution for prior finding ${id} must have a valid status and non-blank reason`);
        }
      }
      submitted = true;
      return { content: [{ type: 'text', text: 'Review captured. End now with a short acknowledgement.' }], details: { accepted: true } };
    },
  });
  // A provider failure that survives OMP's own retries gets one continuation in
  // case it was transient. Failing again (unavailable model, exhausted quota)
  // is terminal: refusing that stop would repeat the failed request until the
  // time limit instead of letting OMP exit with its error. Stops are counted,
  // not messages: each of OMP's internal retries also ends an assistant message.
  let lastAssistant = 'none';
  let lastErrorMessage;
  let failedStops = 0;
  pi.on('message_end', event => {
    if (event?.message?.role !== 'assistant') return;
    lastAssistant = event.message.stopReason === 'error' ? 'failed' : 'completed';
    lastErrorMessage = event.message.stopReason === 'error' ? event.message.errorMessage : undefined;
    if (lastAssistant === 'completed') failedStops = 0;
  });
  pi.on('session_stop', () => {
    if (submitted) return;
    if (lastAssistant === 'failed') {
      const terminalProviderError = classifyOmpQuotaMessage(lastErrorMessage) !== null
        || /^(?:API Error:\s*)?40[13]\b/i.test(typeof lastErrorMessage === 'string' ? lastErrorMessage.trim() : '');
      if (terminalProviderError || ++failedStops >= 2) return;
    }
    return { decision: 'block', reason: 'Submit your review using final_review before ending. Continue required analysis while evidence and tools remain available.' };
  });
}
