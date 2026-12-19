import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Type } from 'typebox';
import type { ToolDefinition } from '#factory-pi';
import { reviewContextPath, reviewContextPathPattern, type HandoffDeclarations, type ProposalHandoff } from '../contracts/index.js';
import type { reviewContextWriteSchema } from '../platform/host/index.js';
import type { ToolContext, ToolProjection } from '../sandbox/index.js';
import { handoffBranchRefusal, parseHandoffSummary, summaryRefusalDetail } from './handoff.js';
import { handoffCommand } from './handoff-program.js';
import { declaredHandoff, declarationsMaxBytes, declarationsSchema, type Declarations } from './declarations.js';

/**
 * A suspended capture of the Builder proposal. `declarations` are the treatments and declared gates of this handoff, as the
 * Builder gave them; `closing` marks the Host's own capture after the Builder session ended (no model request), so Control can verify the
 * content the last reviews (or exemption) apply to.
 */
export type HandoffEvent = { round: number; closing?: true; declarations?: HandoffDeclarations } & (
  { status: 'captured'; summary: ProposalHandoff } | { status: 'failure'; code: string; detail?: string }
);
/**
 * Host directive to a suspended Builder: the effective review results of that round, as the continuation of the SAME session.
 * `end` (ticket 13, closing capture only): nothing more for the Builder; the activation completes without another model request.
 */
export type BuilderDirective = {
  kind: 'review-results';
  round: number;
  prompt: string;
  end?: true | undefined;
  /** Ticket 13: the finding ids each reviewer's effective opinion of that round listed (empty for a role without findings or an exemption).
   * The handoff refuses a treatment of a finding that is not listed, before any capture. */
  findings?: ListedFindings | undefined;
};
export type ListedFindings = { standards: string[]; spec: string[] };
/** Ticket 13 multi-round policy: round numbers start at `first` (continuing earlier Executions of the Work) and at most `max` captures
 * (handoffs plus the closing capture) happen in this invocation; one capture is always kept for the closing. */
export type HandoffRounds = {
  first: number;
  max: number;
  /** Real run R-CAND v2: the findings delivered in rounds BEFORE `first` by the Executions this one continues after a Question; the
   * continued session may treat them, so the handoff knows them from the start (Control's durable record, never the model). */
  delivered?: readonly { round: number; standards: readonly string[]; spec: readonly string[] }[] | undefined;
};

const suspendedResult = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { suspended: true }, isError: true, terminate: true });

/**
 * Host-owned handoff state of one Builder invocation. One review round per invocation in this Factory version (ticket 12); a second
 * request is refused with an explicit result, never silently accepted.
 */
export function builderHandoff(policy?: HandoffRounds) {
  let suspended = false,
    pending = false,
    rounds = 0,
    batch = 0;
  // The model's declarations are stored as the Builder gave them and recorded with the capture; nothing is resolved against the Host's
  // own record of the Builder's Bash calls.
  let declarations: Declarations | undefined;
  // Ticket 13: findings delivered per round (null = a round delivered without a Host list: only the end-of-Execution check applies).
  const listed = new Map<number, { standards: Set<string>; spec: Set<string> } | null>();
  for (const item of policy?.delivered ?? [])
    if (item.round < policy!.first) listed.set(item.round, { standards: new Set(item.standards), spec: new Set(item.spec) });
  const unknownTreatments = (treatments: NonNullable<Declarations['treatments']>) =>
    treatments.flatMap(item => {
      if (!listed.has(item.round)) return [`${item.round}/${item.role}/${item.findingId}`];
      const known = listed.get(item.round);
      return known && !known[item.role].has(item.findingId) ? [`${item.round}/${item.role}/${item.findingId}`] : [];
    });
  const legacy: ToolDefinition = {
    name: 'handoff',
    label: 'handoff',
    executionMode: 'sequential',
    description:
      'Factory review handoff. Call it exactly once, alone, when your proposal is complete in /workspace/checkout (committed or not; a clean ' +
      'tree is not required). The Factory then suspends ALL your tools and turns, records the proposal (index and diffs under /artifacts/review/r<N>/) ' +
      'and runs independent Standards and Spec reviewers. Their effective results (or failures) arrive as your next message; then treat each finding ' +
      '(fix it, or justify not adopting it) and finish. Do not simulate the reviews.',
    promptSnippet: 'handoff: request the Factory Standards/Spec reviews of the complete proposal (once).',
    parameters: Type.Object({}),
    async execute() {
      if (suspended) return suspendedResult('The Factory already suspended your tools for review. Stop now.');
      if (batch !== 1)
        return {
          content: [
            { type: 'text' as const, text: 'HANDOFF_MUST_BE_ALONE: no handoff happened. Call handoff alone, with no other tool call in the same turn.' },
          ],
          details: { refused: true },
          isError: true,
        };
      if (rounds >= 1)
        return {
          content: [{ type: 'text' as const, text: 'Only one review round is available in this Factory version. Finish with your final message.' }],
          details: { refused: true },
          isError: true,
        };
      rounds++;
      suspended = true;
      pending = true;
      return {
        content: [
          { type: 'text' as const, text: `Handoff accepted for review round ${rounds}. Your tools are suspended; stop now and wait for the review results.` },
        ],
        details: { round: rounds },
        terminate: true,
      };
    },
  };
  const refused = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { refused: true }, isError: true });
  // Repeated rounds with treatments and the gates the Builder declares with them.
  const multi: ToolDefinition = {
    ...legacy,
    description:
      'Factory review handoff. Call it alone, when your proposal is complete in /workspace/checkout (committed or not). Arguments: `gates` (every gate ' +
      'the repository or the Ticket documents, as YOUR DECLARATION: id, source document#section, the exact command, its cwd, status passed|failed|not-run, ' +
      'the reason you give when it failed or you did not run it, requiredCheck when it is a GitHub required check; the Factory trusts the declaration and never ' +
      'verifies that the command ran, and a declared failure or a gate not run never blocks the publication — the PR lists it for the human reviewer; ' +
      'when a test report has a line `excluded, this host lacks <capability> (not coverage): <files>`, declare one more gate `not-run` for EACH capability, ' +
      'its id naming the gate and the capability, the command and cwd of the test gate, and the `reason` quotes that line of the report and says those ' +
      'files did not run in this guest; without that line, no extra gate) and ' +
      '`treatments` (recommended for every finding the delivered results listed: they go to the pull request and never block the publication; ' +
      'not adopting a requirement needs no question; only for listed findings, never a placeholder for a reviewer without findings: round, role, findingId, outcome fixed|not-adopted, justification, ' +
      'optional evidence/authorization) and, only in a Factory reconciliation, `incorporation` (strategy rebase|merge, conflictsResolved: what you decided for each ' +
      'conflict, humanFilesChanged: the paths of human files you changed), told to the developer in the Incorporation report. The Factory suspends ALL your tools and turns, ' +
      'records the proposal and decides whether Standards and Spec review it again (any change of content or context) or whether no new round is needed ' +
      '(unchanged content, or a commit holding exactly the reviewed content). Its answer arrives as your next message.',
    promptSnippet: 'handoff: request the Factory Standards/Spec reviews of the complete proposal, with gates and treatments.',
    parameters: Type.Object(
      {
        gates: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
        treatments: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
        incorporation: Type.Optional(Type.Object({}, { additionalProperties: true })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, args) {
      if (suspended) return suspendedResult('The Factory already suspended your tools for review. Stop now.');
      if (batch !== 1) return refused('HANDOFF_MUST_BE_ALONE: no handoff happened. Call handoff alone, with no other tool call in the same turn.');
      if (rounds >= policy!.max - 1)
        return refused('HANDOFF_ROUND_LIMIT: no more review rounds are available in this activation. Finish with your final message.');
      const parsed = declarationsSchema.safeParse(args ?? {});
      if (!parsed.success)
        return refused(
          `HANDOFF_DECLARATIONS_INVALID: no handoff happened. Fix and call handoff again: ${parsed.error.issues
            .slice(0, 5)
            .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ')
            .slice(0, 1500)}`,
        );
      if (Buffer.byteLength(JSON.stringify(parsed.data)) > declarationsMaxBytes)
        return refused('HANDOFF_DECLARATIONS_TOO_LARGE: no handoff happened. Shorten justifications, reasons and commands.');
      const unknown = [...new Set(unknownTreatments(parsed.data.treatments ?? []))];
      if (unknown.length)
        return refused(
          `HANDOFF_TREATMENT_UNKNOWN_FINDING: no handoff happened and no review round was used. Declare treatments ONLY for ` +
            `findings the delivered review results listed (exact round, role and findingId); omit reviewers and rounds without findings. Unknown: ${unknown.slice(0, 16).join(', ')}`.slice(
              0,
              1500,
            ),
        );
      declarations = parsed.data;
      rounds++;
      suspended = true;
      pending = true;
      return {
        content: [
          { type: 'text' as const, text: `Handoff accepted for capture round ${policy!.first + rounds - 1}. Your tools are suspended; stop now and wait.` },
        ],
        details: { round: policy!.first + rounds - 1 },
        terminate: true,
      };
    },
  };
  return {
    tool: policy ? multi : legacy,
    suspended: () => suspended,
    pending: () => pending,
    round: () => (policy?.first ?? 1) + rounds - 1,
    /** The declarations of the pending handoff, consumed once and recorded as the Builder's word with the capture. */
    declarations() {
      const value = declarations;
      declarations = undefined;
      return value;
    },
    /** A capture refused before any review round releases the round and the pending handoff it took. */
    discard() {
      if (rounds > 0) rounds--;
      pending = false;
      suspended = false;
    },
    /** Ticket 13: the Host's closing capture after the session ended, while a capture is left; suspends the tools meanwhile. */
    closing(): number | null {
      if (!policy || pending || rounds >= policy.max) return null;
      rounds++;
      suspended = true;
      return policy.first + rounds - 1;
    },
    /** Ticket 13: the findings the Host delivered for a round (from its directive), before the Builder resumes. */
    listed(round: number, findings: ListedFindings | undefined) {
      listed.set(round, findings ? { standards: new Set(findings.standards), spec: new Set(findings.spec) } : null);
    },
    /** Tool calls of the assistant message being executed (from its message_end, before its tools run). */
    batch(count: number) {
      batch = count;
    },
    resume() {
      pending = false;
      suspended = false;
    },
  };
}

/** Whether a review round is due once the Builder's turn ended: the pending handoff's (closing null), the Host's closing capture, or none. */
export function dueRound(gate: ReturnType<typeof builderHandoff>): { closing: number | null } | undefined {
  if (gate.pending()) return { closing: null };
  const closing = gate.closing();
  return closing === null ? undefined : { closing };
}

/** The handoff event of a capture, carrying the Builder's declarations of that capture exactly as it gave them. */
function handoffEvent(captured: HandoffEvent, closing: number | null, raw: Declarations | undefined) {
  const declarations = raw ? declaredHandoff(raw) : undefined;
  return { ...captured, ...(closing === null ? {} : { closing: true as const }), ...(declarations ? { declarations } : {}) };
}

/**
 * One review round of a suspended Builder, whatever its Harness: the Host (not the model) captures the proposal through the Builder's own
 * binding, for the pending handoff or the closing capture, resolves the declared gates against that capture, and waits for Control's
 * directive. Null when the directive does not answer this round: the activation is interrupted.
 */
export async function reviewRound(round: {
  gate: ReturnType<typeof builderHandoff>;
  closing: number | null;
  context: ToolContext;
  sandbox: ToolProjection;
  handoff: { baseCommit: string; branch: string; preserve?: string | undefined };
  /** The most bytes of a line the Reviewer's read shows: the capture breaks the patch lines longer than that. */
  readLineBytes: number;
  signal: AbortSignal;
  onHandoff: (event: HandoffEvent) => Promise<BuilderDirective>;
}): Promise<BuilderDirective | null> {
  const { gate, closing, handoff, signal } = round;
  const number = closing ?? gate.round();
  const raw = closing === null ? gate.declarations() : undefined;
  const captured = await captureHandoff(
    round.context,
    round.sandbox,
    number,
    handoff.baseCommit,
    round.readLineBytes,
    signal,
    handoff.preserve,
    handoff.branch,
  );
  if (captured.status === 'captured') {
    const refusal = handoffBranchRefusal(handoff.branch, captured.summary, closing !== null);
    if (refusal) {
      gate.discard();
      return { kind: 'review-results', round: number, prompt: refusal };
    }
  }
  const directive = await round.onHandoff(handoffEvent(captured, closing, raw));
  const answers = directive.kind === 'review-results' && directive.round === number && !(directive.end && closing === null);
  return answers && !signal.aborted ? directive : null;
}

/** Every Builder tool refuses (and ends the batch) while suspended, before any Sandbox call. */
export function suspendable(tool: ToolDefinition, gate: ReturnType<typeof builderHandoff>): ToolDefinition {
  return {
    ...tool,
    async execute(...args: Parameters<ToolDefinition['execute']>) {
      if (gate.suspended()) return suspendedResult('BUILDER_SUSPENDED_FOR_REVIEW: the Factory suspended your tools for review. Stop now.');
      return tool.execute(...args);
    },
  };
}

/** Host-originated fixed capture through the Builder's own binding (no model input); output reaches the Host only via filtered progress. */
export async function captureHandoff(
  context: ToolContext,
  sandbox: ToolProjection,
  round: number,
  baseCommit: string,
  lineBytes: number,
  signal: AbortSignal,
  preserve?: string,
  branch?: string,
): Promise<HandoffEvent> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    const result = await sandbox.executeTool(
      context,
      { name: 'bash', command: handoffCommand(round, baseCommit, lineBytes, preserve, branch), timeout: 300, callId: `handoff-${randomUUID()}` },
      data => {
        bytes += data.length;
        if (bytes <= 65536) chunks.push(Buffer.from(data));
      },
      signal,
    );
    if (result.status !== 'success' || result.format !== 'text' || result.exitCode !== 0) {
      // The constant program always writes one machine line on failure; surface its code/stage (never free text).
      const line = /FACTORY_HANDOFF_ERROR ([A-Z_]{1,32}) ([a-z-]{1,32})/.exec(Buffer.concat(chunks).toString('utf8'));
      return { round, status: 'failure', code: 'HANDOFF_CAPTURE_FAILED', ...(line ? { detail: `${line[1]}:${line[2]}` } : {}) };
    }
    if (bytes > 65536) return { round, status: 'failure', code: 'HANDOFF_CAPTURE_TOO_LARGE' };
    return { round, status: 'captured', summary: parseHandoffSummary(Buffer.concat(chunks).toString('utf8'), round, baseCommit, preserve) };
  } catch (error) {
    // A refused summary names the field and the problem; the constant program's own failures carry their code line instead.
    const detail = summaryRefusalDetail(error);
    return { round, status: 'failure', code: 'HANDOFF_CAPTURE_INVALID', ...(detail === undefined ? {} : { detail }) };
  }
}

/**
 * GUEST-ONLY constant program: writes one part of the review context file `<artifacts>/review/r<N>/context-a<K>.md` of a round
 * the capture already opened. The first part creates the file exclusively (an existing file is never overwritten); each later part appends
 * at exactly the offset the Host expects; the last part reads the whole file back and prints its size and sha256. The content arrives as
 * base64 on stdin, never as code. argv: artifacts round attempt offset more|last bytes sha256.
 */
export const reviewContextProgram = String.raw`import base64, hashlib, json, os, re, sys
def fail(code):
    sys.stderr.write("FACTORY_CONTEXT_ERROR " + code + "\n")
    raise SystemExit(3)
if len(sys.argv) != 8:
    fail("INPUT_INVALID")
artifacts, rnd, attempt, offset, last, size, digest = sys.argv[1:]
if (not re.fullmatch(r"[1-9][0-9]?", rnd) or not re.fullmatch(r"[1-9]", attempt) or not re.fullmatch(r"[0-9]{1,9}", offset)
        or last not in ("more", "last") or not re.fullmatch(r"[0-9]{1,9}", size) or not re.fullmatch(r"[0-9a-f]{64}", digest)):
    fail("INPUT_INVALID")
try:
    data = base64.b64decode(sys.stdin.buffer.read().strip(), validate=True)
except Exception:
    fail("INPUT_INVALID")
os.umask(0o022)
name = "context-a" + attempt + ".md"
try:
    directory = os.open(os.path.join(artifacts, "review", "r" + rnd), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
except OSError:
    fail("ROUND_MISSING")
flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC
try:
    if offset == "0":
        fd = os.open(name, flags | os.O_CREAT | os.O_EXCL, 0o644, dir_fd=directory)
    else:
        fd = os.open(name, flags | os.O_APPEND, dir_fd=directory)
except FileExistsError:
    fail("CONTEXT_EXISTS")
except OSError:
    fail("OPEN_FAILED")
if os.fstat(fd).st_size != int(offset):
    fail("OFFSET_MISMATCH")
while data:
    data = data[os.write(fd, data):]
os.close(fd)
if last == "last":
    reader = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
    h, count = hashlib.sha256(), 0
    for chunk in iter(lambda: os.read(reader, 1048576), b""):
        h.update(chunk)
        count += len(chunk)
    if count != int(size) or h.hexdigest() != digest:
        fail("CONTENT_MISMATCH")
    sys.stdout.write(json.dumps({"bytes": count, "sha256": h.hexdigest()}))
`;
/** Bytes of content each guest command carries: its base64 plus the program stay within the binding's Bash command bound. */
const reviewContextPartBytes = 9000;
export type ReviewContextWrite = z.infer<typeof reviewContextWriteSchema>;
const contextFailure = (code = 'REVIEW_CONTEXT_WRITE_FAILED'): ReviewContextWrite => ({ status: 'failure', code });
const contextReceiptSchema = z.strictObject({ bytes: z.number().int(), sha256: z.string() });
/** Whether the last part's output is exactly the receipt of the content the Host sent (any other output throws or is false). */
const receiptOf = (output: string, expected: { bytes: number; sha256: string }) =>
  JSON.stringify(contextReceiptSchema.parse(JSON.parse(output))) === JSON.stringify(expected);

/** The parts of the content, one guest command each: at least one, so an empty content still creates its file. */
function contextParts(data: Buffer) {
  const offsets = Array.from({ length: Math.max(1, Math.ceil(data.length / reviewContextPartBytes)) }, (_, i) => i * reviewContextPartBytes);
  return offsets.map(offset => ({
    offset,
    data: data.subarray(offset, offset + reviewContextPartBytes),
    last: offset + reviewContextPartBytes >= data.length,
  }));
}

/** The fixed command of one part: the constant program, Host-validated numbers and hash, and the content only as base64 on a quoted heredoc. */
function contextCommand(input: { round: number; attempt: number }, part: ReturnType<typeof contextParts>[number], bytes: number, sha256: string) {
  return (
    `exec /usr/bin/python3 -I -S -c '${reviewContextProgram}' /artifacts ${input.round} ${input.attempt} ${part.offset} ${part.last ? 'last' : 'more'} ${bytes} ${sha256} ` +
    `<<'FACTORY_CONTEXT_EOF'\n${part.data.toString('base64')}\nFACTORY_CONTEXT_EOF\n`
  );
}

/** One guest command through the Builder's binding: whether it succeeded, and its first output bytes (the program's receipt or error line). */
async function runContextPart(context: ToolContext, sandbox: ToolProjection, command: string, signal: AbortSignal) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const result = await sandbox.executeTool(
    context,
    { name: 'bash', command, timeout: 30, callId: `review-context-${randomUUID()}` },
    chunk => {
      bytes += chunk.length;
      if (bytes <= 4096) chunks.push(Buffer.from(chunk));
    },
    signal,
  );
  const ok = result.status === 'success' && result.format === 'text' && result.exitCode === 0 && bytes <= 4096;
  return { ok, output: Buffer.concat(chunks).toString('utf8') };
}

/**
 * The Host writes the review context of one attempt of a round through the suspended Builder's own binding, with the constant
 * program above (no model input), in parts the binding's Bash command bound allows. Any failure is a failed write, never a guessed one.
 */
export async function writeReviewContext(
  context: ToolContext,
  sandbox: ToolProjection,
  input: { round: number; attempt: number; content: string },
  signal: AbortSignal,
): Promise<ReviewContextWrite> {
  const { round, attempt } = input;
  // Round and attempt reach the guest command line: only those whose path the Host accepts.
  const path = reviewContextPath(round, attempt);
  if (!reviewContextPathPattern.test(path)) return contextFailure();
  const data = Buffer.from(input.content, 'utf8');
  const sha256 = createHash('sha256').update(data).digest('hex');
  try {
    for (const part of contextParts(data)) {
      const ran = await runContextPart(context, sandbox, contextCommand(input, part, data.length, sha256), signal);
      if (!ran.ok) return contextFailure(ran.output.includes('FACTORY_CONTEXT_ERROR CONTEXT_EXISTS') ? 'REVIEW_CONTEXT_EXISTS' : undefined);
      if (part.last && !receiptOf(ran.output, { bytes: data.length, sha256 })) return contextFailure();
    }
    return { status: 'written', path, sha256 };
  } catch {
    return contextFailure();
  }
}
