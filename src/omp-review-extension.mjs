export const REVIEW_TOOLS = ['read', 'grep', 'glob', 'find', 'bash', 'final_review'];

export default function reviewExtension(pi) {
  const z = pi.zod;
  let submitted = false;
  const activate = async () => { await pi.setActiveTools(REVIEW_TOOLS); };
  pi.on('session_start', activate);
  pi.on('before_agent_start', activate);
  pi.on('tool_call', event => {
    if (!REVIEW_TOOLS.includes(event.toolName)) {
      return { block: true, reason: 'Only source-inspection tools and final_review are permitted in a review.' };
    }
  });
  pi.registerTool({
    name: 'final_review',
    label: 'Submit final review',
    description: 'Submit the completed review exactly once. Use INCOMPLETE only for an actual unrecoverable analysis blocker. After this tool succeeds, end with a short acknowledgement and no more tools.',
    parameters: z.object({
      verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'INCOMPLETE']),
      summary: z.string().describe('Human-readable summary of review scope, results and remaining limitations.'),
      resolutions: z.array(z.object({
        id: z.string().describe('ID of a supplied prior finding.'),
        status: z.enum(['resolved', 'unresolved']),
        reason: z.string().min(1).describe('Evidence-based reason for the status.'),
      }).strict()).describe('Exactly one entry per supplied prior finding; [] when none were supplied.'),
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
    async execute() {
      if (submitted) throw new Error('final_review may only be submitted once');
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
  let failedStops = 0;
  pi.on('message_end', event => {
    if (event?.message?.role !== 'assistant') return;
    lastAssistant = event.message.stopReason === 'error' ? 'failed' : 'completed';
    if (lastAssistant === 'completed') failedStops = 0;
  });
  pi.on('session_stop', () => {
    if (submitted) return;
    if (lastAssistant === 'failed' && ++failedStops >= 2) return;
    return { decision: 'block', reason: 'Submit your review using final_review before ending. Continue required analysis while evidence and tools remain available.' };
  });
}
