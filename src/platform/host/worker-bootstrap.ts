import { z } from 'zod';
import {
  branchNamePattern,
  builderBudgetMaximumFactor,
  builderBudgetV1,
  opencodeGoModel,
  piProfileId,
  reviewerBudgetMaximumFactor,
  reviewerBudgetV1,
  skillPackGuestPathPattern,
  skillPackIdPattern,
  workerThinkingLevels,
  workIdPattern,
} from '../../contracts/index.js';
import { mcpSourcesSchema } from './mcp-sources.js';
import { sessionRefSchema } from './worker-session-ref.js';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
/** The name of the Model profile a role was configured from: the name the Factory definition gives it, for the records and views that show it. */
const modelProfileName = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
  .refine(value => !/(?:gh[pousr]_|github_pat_|sk-[a-zA-Z0-9]|ATATT[a-zA-Z0-9]|oc_sk_)/.test(value), 'Secret values are forbidden')
  .exactOptional();
const text = z.string().min(1).max(4096);
/** The Execution base and the Work branch of a handoff share the Factory's branch-name rule. */
const branchName = z.string().regex(branchNamePattern);
const cost = z.number().finite().nonnegative();
const deliveredFindingId = z.string().regex(/^[A-Za-z0-9_.-]{1,32}$/);
// The profile is discriminated by its Harness (absent: the Pi, the only one this release runs); the worker runs that Harness's session.
const publicProfile = {
  modelProfile: modelProfileName,
  harness: z.literal('pi').exactOptional(),
  id: z.literal(piProfileId),
  systemPrompt: text,
};
const oauthProfile = z.strictObject({
  ...publicProfile,
  auth: z.literal('factory-oauth'),
  providerId: z.literal('openai'),
  modelId: z.literal('gpt-6-luna'),
  api: z.literal('openai-responses'),
  // #48: the role's configured reasoning level (absent: the release default, the maximum).
  thinkingLevel: z.enum(workerThinkingLevels).exactOptional(),
});
// A Builder or Reviewer that reaches the opencode-go model of the Pi catalog with the API key its worker reads from the credential file.
const apiKeyProfile = z.strictObject({
  ...publicProfile,
  auth: z.literal(opencodeGoModel.auth),
  providerId: z.literal(opencodeGoModel.providerId),
  modelId: z.literal(opencodeGoModel.modelId),
  api: z.literal(opencodeGoModel.api),
  thinkingLevel: z.enum(workerThinkingLevels).exactOptional(),
  credentialFile: text.regex(/^\//),
});
const legacyProfile = z.strictObject({
  ...publicProfile,
  providerId: identifier,
  modelId: identifier,
  apiKey: text,
  provider: z.strictObject({
    api: z.literal('openai-completions'),
    baseUrl: z.url().max(4096),
    models: z
      .array(
        z.strictObject({
          id: identifier,
          name: text,
          reasoning: z.boolean(),
          input: z
            .array(z.enum(['text', 'image']))
            .min(1)
            .max(2),
          cost: z.strictObject({ input: cost, output: cost, cacheRead: cost, cacheWrite: cost }),
          contextWindow: z.number().int().positive(),
          maxTokens: z.number().int().positive(),
        }),
      )
      .min(1)
      .max(16),
  }),
});
// A role on the Claude Code Harness: the configuration admits it on the Builder and the Reviewers.
const claudeCodeProfile = z.strictObject({
  modelProfile: modelProfileName,
  harness: z.literal('claude-code'),
  systemPrompt: text,
  providerId: z.literal('anthropic'),
  modelId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  thinkingLevel: z.enum(workerThinkingLevels).exactOptional(),
  credentialFile: text.regex(/^\//),
  // The loopback double of the Anthropic API in tests: the credential never goes to any other address than the binary's own.
  baseUrl: z
    .string()
    .regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/)
    .exactOptional(),
});
/**
 * Every profile a worker runs, each with the fields `extra` adds. The launch request and the worker's bootstrap (which adds the worker's
 * profile directory) take them from this one list, so no profile the launch accepts is refused by the worker that runs it.
 */
const profileVariants = <Extra extends z.ZodRawShape>(extra: Extra) =>
  [legacyProfile.extend(extra), oauthProfile.extend(extra), apiKeyProfile.extend(extra), claudeCodeProfile.extend(extra)] as const;
const launchProfile = z.union(profileVariants({}));
const bootstrapProfile = z.union(profileVariants({ directory: text }));
/** A repository budget override in the worker's terms: whole numbers from 1 up to `factor` times the release, the timeout in whole minutes. */
const budgetOverride = (release: { requests: number; toolCalls: number; requestTimeoutMinutes: number }, factor: number) =>
  z
    .strictObject({
      requests: z
        .number()
        .int()
        .min(1)
        .max(release.requests * factor),
      tools: z
        .number()
        .int()
        .min(1)
        .max(release.toolCalls * factor),
      deadlineMs: z
        .number()
        .int()
        .min(60_000)
        .max(release.requestTimeoutMinutes * factor * 60_000)
        .multipleOf(60_000),
    })
    .optional();
const bootstrap = z.strictObject({
  version: z.literal(1),
  copyOutput: z.boolean().optional(),
  // Builder only: the Execution's base branch, delivered to its fixed Bash environment as `FACTORY_BASE`.
  factoryBase: branchName.optional(),
  // Host-selected Builder start policies (ticket 09): the Factory skill pack and the bounded Builder model budget.
  skillPack: z.string().regex(skillPackIdPattern).optional(),
  modelBudget: z.enum(['builder-v1', 'reviewer-v1']).optional(),
  // The repository's Builder budget adjustment of builder-v1 (never above 8x of 150 requests / 300 tools / 60 min per request).
  builderBudget: budgetOverride(builderBudgetV1, builderBudgetMaximumFactor),
  // The repository's adjustment of reviewer-v1, for Standards/Spec (never above 8x of 48 requests / 160 tools / 30 min per request).
  reviewerBudget: budgetOverride(reviewerBudgetV1, reviewerBudgetMaximumFactor),
  // Builder only: the sources of the repository's active MCP Profiles (each token stays in its file, read by the worker).
  mcp: mcpSourcesSchema.exactOptional(),
  // Builder and Standards/Spec: the Records capture of the whole Ticket the session serves with `read_ticket` (never its text).
  ticket: z
    .strictObject({ reference: z.strictObject({ workId: identifier, id: z.uuid() }), bytes: z.number().int().nonnegative().max(1_048_576) })
    .exactOptional(),
  deadlineMs: z.number().int().positive().max(86_400_000).optional(),
  // Ticket 37: how long the worker waits for the owner's ACK of a secret registration before failing closed. Absent (production) is
  // the publisher's 5000 ms default; a Host may only shorten it (a fixture proving the held-ACK path need not wait 5 s).
  secretAckTimeoutMs: z.number().int().positive().max(5000).optional(),
  // Host-derived exact guest paths of the seeded files of `skillPack` (Builder Read authority of the pack only).
  skillPackFiles: z
    .array(
      z
        .string()
        .max(512)
        .regex(skillPackGuestPathPattern)
        .refine(path => !path.split('/').some(part => part === '.' || part === '..')),
    )
    .min(1)
    .max(64)
    .readonly()
    .optional(),
  // Ticket 12 Host policies: the Builder handoff (base commit of the Execution) and the reviewer's round input; never model input.
  handoff: z
    .strictObject({
      baseCommit: z.string().regex(/^[0-9a-f]{40}$/),
      // The Work branch the checkout must be on when a capture is delivered for review.
      branch: branchName,
      // Ticket 13: repeated capture rounds of this invocation (first round number, at most `max` captures including the closing one).
      rounds: z
        .strictObject({
          first: z.number().int().min(1).max(98),
          max: z.number().int().min(2).max(8),
          // R-CAND v2: findings delivered in earlier rounds of the Executions this one continues after a Question (Control's record).
          delivered: z
            .array(
              z.strictObject({
                round: z.number().int().min(1).max(97),
                standards: z.array(deliveredFindingId).max(40).readonly(),
                spec: z.array(deliveredFindingId).max(40).readonly(),
              }),
            )
            .max(16)
            .readonly()
            .optional(),
        })
        .refine(value => value.first + value.max - 1 <= 99)
        .refine(value => (value.delivered ?? []).every(item => item.round < value.first), 'delivered rounds precede the first round')
        .optional(),
      // Ticket 21: the authorized remote tip the capture checks as an ancestor of HEAD (reconciliation Execution only).
      preserve: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .optional(),
    })
    .optional(),
  // The exact push of a publication activation (Builder only).
  pushPolicy: z
    .strictObject({
      // The Work branch: `factory/<number>-<work8>` for a GitHub issue, `factory/jira-<issueId>-<work8>` for a Jira Card.
      branch: z.string().regex(/^factory\/(?:jira-[1-9][0-9]{0,17}|[0-9]+)-[0-9a-f]{8}$/),
      expected: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .nullable(),
      head: z.string().regex(/^[0-9a-f]{40}$/),
      remote: z
        .string()
        .regex(/^(origin|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.git)$/)
        .optional(),
      // v2 ticket 07: the fast-forward push of HEAD an activation gets after a preservation gate refusal (`head`/`expected` unused).
      wip: z.literal(true).optional(),
      // The commit someone else pushed that a `wip` push checks as an ancestor of HEAD before it publishes over it.
      ancestor: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .optional(),
      // Visual evidence on: the Work id whose evidence ref the publication activation may write (never with a `wip` push).
      visualEvidenceWork: z.string().regex(workIdPattern).optional(),
    })
    .refine(policy => !(policy.wip && policy.visualEvidenceWork !== undefined), 'WORKER_POLICY_ROLE_DENIED')
    .optional(),
  review: z
    .strictObject({
      round: z.number().int().min(1).max(99),
      attempt: z.number().int().min(1).max(9),
      handoffIndexSha256: z.string().regex(/^[0-9a-f]{64}$/),
      required: z
        .array(
          z
            .string()
            .max(1024)
            .regex(/^\/(workspace|artifacts)\//),
        )
        .max(32)
        .readonly(),
      missing: z
        .array(z.enum(['handoff-index', 'spec-version', 'instructions-version']))
        .max(3)
        .readonly(),
      // Ticket 13: Control names the previous round's session of the same role; only the owner launcher turns it into `session`.
      continueFrom: z.string().max(4096).regex(/^\//).optional(),
      session: z
        .discriminatedUnion('mode', [
          z.strictObject({ mode: z.literal('continued'), from: z.string().max(4096), file: z.string().max(4096).regex(/^\//) }),
          z.strictObject({ mode: z.literal('replaced'), from: z.string().max(4096), code: z.string().regex(/^[A-Z_]{1,64}$/) }),
        ])
        .optional(),
    })
    .optional(),
  // Ticket 11, Builder only. Launch: the Host-observed preserved session to continue (copied by the owner before the worker exists).
  continueSession: sessionRefSchema.pick({ ref: true, sha256: true, sessionId: true, bytes: true }).strict().optional(),
  // Worker bootstrap: that owner copy inside this worker's own private sessions directory.
  continuedSession: z.strictObject({ file: text, sha256: z.string().regex(/^[0-9a-f]{64}$/), sessionId: z.string().regex(/^[A-Za-z0-9-]{1,128}$/) }).optional(),
  selectedOutputCopies: z
    .array(z.string().regex(/^\/artifacts\/factory-output-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.txt$/))
    .max(32)
    .readonly()
    .optional(),
  editSourceMaxBytes: z.number().int().nonnegative().max(8192).optional(),
  imageSourceMaxBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  context: z.strictObject({
    workId: identifier,
    executionId: identifier,
    invocationId: identifier,
    role: z.enum(['standards', 'spec', 'builder']),
    environmentRef: identifier,
    bootRef: identifier,
    phaseId: identifier,
  }),
  endpoint: text,
  recordsRoot: text,
  knownSecrets: z.array(text).max(128),
  prompt: z.string().min(1),
  profile: bootstrapProfile,
});

function rolePolicies(input: {
  context: { role: string };
  copyOutput?: boolean | undefined;
  selectedOutputCopies?: readonly string[] | undefined;
  skillPackFiles?: readonly string[] | undefined;
  skillPack?: string | undefined;
  modelBudget?: string | undefined;
  builderBudget?: unknown;
  handoff?: unknown;
  pushPolicy?: unknown;
  review?: unknown;
  continueSession?: unknown;
  continuedSession?: unknown;
}) {
  if (input.pushPolicy !== undefined && input.context.role !== 'builder') return false;
  if (input.builderBudget !== undefined && (input.context.role !== 'builder' || input.modelBudget !== 'builder-v1')) return false;
  // A session continuation is a Builder policy only, and never both the launch form and the bootstrap form.
  if (
    (input.continueSession !== undefined || input.continuedSession !== undefined) &&
    (input.context.role !== 'builder' || (input.continueSession !== undefined && input.continuedSession !== undefined))
  )
    return false;
  // Pack files: Builder only, with its pack, all under exactly that pack version's guest directory.
  if (
    input.skillPackFiles !== undefined &&
    (input.context.role !== 'builder' ||
      input.skillPack === undefined ||
      input.skillPackFiles.some(path => !path.startsWith(`/artifacts/factory/skill-pack/${input.skillPack}/`)))
  )
    return false;
  const builder = input.context.role === 'builder';
  return (
    !(builder && input.selectedOutputCopies !== undefined) &&
    !(!builder && (input.skillPack !== undefined || input.handoff !== undefined || input.modelBudget === 'builder-v1')) &&
    !(builder && (input.review !== undefined || input.modelBudget === 'reviewer-v1')) &&
    !(input.context.role !== 'builder' && input.copyOutput === true)
  );
}
/** MCP tools are a Builder's, never of the activation that publishes (its push is not the WIP one): that session reads nothing external. */
const mcpPolicy = (input: { context: { role: string }; mcp?: unknown; pushPolicy?: { wip?: true | undefined } | undefined }) =>
  input.mcp === undefined || (input.context.role === 'builder' && (input.pushPolicy === undefined || input.pushPolicy.wip === true));
/** The Ticket is the Work's own, and never served to the activation that publishes (like the MCP tools). */
const ticketPolicy = (input: {
  context: { role: string; workId: string };
  ticket?: { reference: { workId: string } } | undefined;
  pushPolicy?: { wip?: true | undefined } | undefined;
}) =>
  input.ticket === undefined || (input.ticket.reference.workId === input.context.workId && (input.pushPolicy === undefined || input.pushPolicy.wip === true));
/** The Execution base is a Builder policy: a Reviewer launch or bootstrap never carries it. */
const factoryBasePolicy = (input: { context: { role: string }; factoryBase?: string | undefined }) =>
  input.factoryBase === undefined || input.context.role === 'builder';
/** The Reviewers' budget adjustment is a Standards/Spec policy of `reviewer-v1` only. */
const reviewerBudgetPolicy = (input: { context: { role: string }; modelBudget?: string | undefined; reviewerBudget?: unknown }) =>
  input.reviewerBudget === undefined || (['standards', 'spec'].includes(input.context.role) && input.modelBudget === 'reviewer-v1');
export const workerBootstrapSchema = bootstrap
  .refine(rolePolicies, 'WORKER_POLICY_ROLE_DENIED')
  .refine(factoryBasePolicy, 'WORKER_POLICY_ROLE_DENIED')
  .refine(reviewerBudgetPolicy, 'WORKER_POLICY_ROLE_DENIED')
  .refine(mcpPolicy, 'WORKER_POLICY_ROLE_DENIED')
  .refine(ticketPolicy, 'WORKER_POLICY_ROLE_DENIED');
export const workerLaunchSchema = bootstrap
  .pick({
    context: true,
    knownSecrets: true,
    prompt: true,
    imageSourceMaxBytes: true,
    editSourceMaxBytes: true,
    copyOutput: true,
    selectedOutputCopies: true,
    factoryBase: true,
    skillPack: true,
    skillPackFiles: true,
    modelBudget: true,
    builderBudget: true,
    reviewerBudget: true,
    mcp: true,
    ticket: true,
    deadlineMs: true,
    secretAckTimeoutMs: true,
    handoff: true,
    pushPolicy: true,
    review: true,
    continueSession: true,
  })
  .extend({ profile: launchProfile })
  .strict()
  .refine(rolePolicies, 'WORKER_POLICY_ROLE_DENIED')
  .refine(factoryBasePolicy, 'WORKER_POLICY_ROLE_DENIED')
  .refine(mcpPolicy, 'WORKER_POLICY_ROLE_DENIED')
  .refine(ticketPolicy, 'WORKER_POLICY_ROLE_DENIED')
  // The continued session is resolved by the owner launcher from `continueFrom`, never supplied by the launch request.
  .refine(input => input.review?.session === undefined, 'WORKER_POLICY_ROLE_DENIED');
export type WorkerLaunch = z.infer<typeof workerLaunchSchema>;
