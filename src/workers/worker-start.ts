import { lstat, readFile } from 'node:fs/promises';
import type { TicketCapture } from './read-ticket.js';
import { basename, dirname } from 'node:path';
import { profileSessionsDirectory } from '../platform/host/index.js';
import type { ToolContext } from '../sandbox/index.js';
import type { createRecords } from '../records/index.js';
import { createHash } from 'node:crypto';
import { loadSkillPack, skillPacks, type SkillPackId } from './skill-pack.js';
import type { ReviewInput } from './review.js';
import type { WorkerSessionRef } from './session-ref.js';
import type { McpSources } from './mcp-selection.js';
import type { BuilderBudgetOverride, ReviewerBudgetOverride } from './oauth-qualification.js';
import { present } from './optional-field.js';
import { defaultWorkerThinkingLevel, harnessOf, piProfileId, type WorkerThinkingLevel } from '../contracts/index.js';

type ReviewerModel = {
  id: string;
  name: string;
  reasoning: boolean;
  input: ('text' | 'image')[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};
type LegacyProfile = {
  /** The profile's Harness (absent: the Pi, the only one this release runs). */
  harness?: 'pi';
  id: typeof piProfileId;
  directory: string;
  systemPrompt: string;
  providerId: string;
  modelId: string;
  apiKey: string;
  provider: { api: 'openai-completions'; baseUrl: string; models: ReviewerModel[] };
};
export type ReviewerProfile =
  | LegacyProfile
  | {
      harness?: 'pi';
      id: typeof piProfileId;
      directory: string;
      systemPrompt: string;
      auth: 'factory-oauth';
      providerId: 'openai';
      modelId: 'gpt-6-luna';
      api: 'openai-responses';
      /** #48: the role's configured reasoning level; absent means the release default (maximum). */
      thinkingLevel?: WorkerThinkingLevel;
    };
/** A Builder on the Claude Code Harness: an Anthropic model by id, with the credential the role's file holds. */
export type ClaudeCodeProfile = {
  harness: 'claude-code';
  directory: string;
  systemPrompt: string;
  providerId: 'anthropic';
  modelId: string;
  /** The role's configured reasoning level, sent as the effort level of the same name; absent means the release default (maximum). */
  thinkingLevel?: WorkerThinkingLevel;
  credentialFile: string;
  /** The loopback double of the Anthropic API that tests run against; absent, the binary's own API. */
  baseUrl?: string;
};
/** Optional tool policies are trusted Host inputs, never model/context claims. */
export type Invocation = {
  context: ToolContext;
  prompt: string;
  signal: AbortSignal;
  imageSourceMaxBytes?: number;
  editSourceMaxBytes?: number;
  copyOutput?: boolean;
  selectedOutputCopies?: readonly string[];
  /** Builder only: the Factory's own versioned skill pack (resource loader skills + /implement, /pr templates). */
  skillPack?: SkillPackId;
  /** Bounded OAuth budget instead of the 05 qualification envelope: `builder-v1` for the Builder, `reviewer-v1` for Standards/Spec. */
  modelBudget?: 'builder-v1' | 'reviewer-v1';
  /** Builder only: the repository's adjustment of `builder-v1` (requests, tool calls, per-request timeout; at most 8x). */
  builderBudget?: BuilderBudgetOverride;
  /** Standards/Spec only: the repository's adjustment of `reviewer-v1`, in the same form (at most 8x). */
  reviewerBudget?: ReviewerBudgetOverride;
  /** Builder and Standards/Spec: the whole Ticket the controller read with the Work's first Execution, served by `read_ticket` (data). The
   * Workers facade records it in the protected Records before the launch; only its capture travels. */
  ticketDocument?: string;
  /** Worker side of `ticketDocument`: its Records capture, which the session serves by pages. */
  ticket?: TicketCapture;
  /** Builder only: the sources of the repository's active MCP Profiles. Their client runs in this process; each token stays in its file. */
  mcp?: McpSources | undefined;
  /** Explicit invocational clock bound (ticket 19): only a Host policy may set it. Absent means NO implicit cut (spec §4.4);
   * the Execution-level clock is the repository's optional timeout, enforced by the controller. */
  deadlineMs?: number;
  /** Ticket 37: shorter secret-registration ACK wait (≤ 5000 ms); absent is the production 5000 ms. Only a Host policy may set it. */
  secretAckTimeoutMs?: number;
  /** Builder only (ticket 12): the Host handoff tool and suspension for the Factory reviews, with the Execution's base commit. */
  handoff?: {
    baseCommit: string;
    /** Ticket 13: repeated rounds (treatments, gates, closing capture); absent = the single ticket 12 round. */
    rounds?:
      { first: number; max: number; delivered?: readonly { round: number; standards: readonly string[]; spec: readonly string[] }[] | undefined } | undefined;
    /** Ticket 21: the authorized remote tip every capture checks as an ancestor of HEAD (reconciliation Execution only). */
    preserve?: string | undefined;
  };
  /** Builder only (ticket 21 review): the exact push Control allows in a publication activation; absent = no push. */
  pushPolicy?: {
    branch: string;
    expected: string | null;
    head: string;
    remote?: string | undefined;
    wip?: true | undefined;
    /** With `wip`: the commit someone else pushed that the push checks as an ancestor of HEAD before it publishes. */
    ancestor?: string | undefined;
    /** Visual evidence on: the Work id whose evidence ref the publication activation may write. */
    visualEvidenceWork?: string | undefined;
  };
  /** Standards/Spec only (ticket 12): the round/attempt, handoff identity and the inputs that must be read for a clean conclusion. */
  review?: ReviewInput;
  /** Builder only (ticket 11): continue THIS preserved compatible session (Host-copied before the worker exists); the prompt is `continue ...`. */
  continuation?: { session: WorkerSessionRef };
  /** Worker side of `continuation`: the owner's private copy of that session in THIS worker's profile (identity and hash re-checked). */
  continuedSession?: { file: string; sha256: string; sessionId: string };
};

/** The result of a call that had not started when the boot swap became due. */
export const bootSwapRefusal =
  'NOT EXECUTED: the Factory is replacing this environment (planned boot swap). This call had no effect; decide again after the Factory notice.';

/** The owner's copy of a preserved session is the expected file: in this worker's sessions directory, a private regular file, of that hash. */
export async function verifyContinuedCopy(sessionsDirectory: string, expected: { file: string; sha256: string }) {
  if (dirname(expected.file) !== sessionsDirectory || !/^[A-Za-z0-9._-]{1,200}\.jsonl$/.test(basename(expected.file)))
    throw new Error('WORKER_SESSION_INVALID');
  const info = await lstat(expected.file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error('WORKER_SESSION_INVALID');
  if (
    createHash('sha256')
      .update(await readFile(expected.file))
      .digest('hex') !== expected.sha256
  )
    throw new Error('WORKER_SESSION_INVALID');
}

const claudeCodeValid = (profile: ClaudeCodeProfile) =>
  profile.providerId === 'anthropic' && !!profile.modelId && !!profile.systemPrompt && !!profile.credentialFile;
const legacyValid = (profile: LegacyProfile) =>
  !!profile.apiKey &&
  !!profile.provider.models?.some(model => model.id === profile.modelId) &&
  Object.keys(profile.provider).every(key => ['api', 'baseUrl', 'models'].includes(key));
const oauthValid = (profile: Exclude<ReviewerProfile, LegacyProfile>) =>
  profile.auth === 'factory-oauth' && profile.providerId === 'openai' && profile.modelId === 'gpt-6-luna' && profile.api === 'openai-responses';
/** The profile names a model of its Harness and provider, with what that Harness needs to reach it. */
function profileValid(profile: ReviewerProfile | ClaudeCodeProfile): boolean {
  if (profile.harness === 'claude-code') return claudeCodeValid(profile);
  if (profile.id !== piProfileId || !profile.providerId || !profile.modelId || !profile.systemPrompt) return false;
  return 'apiKey' in profile ? legacyValid(profile) : oauthValid(profile);
}

/** What the start receipt says of the Harness: the Claude Code session runs the binary the release pins, not the Pi package. */
const harnessReceipt = (profile: ReviewerProfile | ClaudeCodeProfile) =>
  profile.harness === 'claude-code'
    ? { harness: 'claude-code' as const, profile: null, thinkingLevel: profile.thinkingLevel ?? defaultWorkerThinkingLevel, format: 'claude-code-native' }
    : { harness: harnessOf(profile.harness), profile: { id: piProfileId }, format: 'pi-session-jsonl-v3' };

/** Critical protected evidence, never admission or proof of group/FD isolation. */
export async function startWorker(profile: ReviewerProfile | ClaudeCodeProfile, records: Awaited<ReturnType<typeof createRecords>>, invocation: Invocation) {
  if (!profileValid(profile)) throw new Error('WORKER_PROFILE_INVALID');
  for (const path of [profile.directory, profileSessionsDirectory(profile.directory)]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error('WORKER_PROFILE_NOT_PRIVATE');
  }
  if (invocation.signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
  if (!['standards', 'spec', 'builder'].includes(invocation.context.role)) throw new Error('WORKER_ROLE_UNSUPPORTED');
  if ('apiKey' in profile) records.registerSecret(profile.apiKey);
  const reviewer = invocation.context.role !== 'builder';
  if (
    ((invocation.skillPack !== undefined ||
      invocation.handoff !== undefined ||
      invocation.modelBudget === 'builder-v1' ||
      invocation.builderBudget !== undefined ||
      invocation.continuedSession !== undefined) &&
      reviewer) ||
    ((invocation.review !== undefined || invocation.modelBudget === 'reviewer-v1') && !reviewer)
  )
    throw new Error('WORKER_POLICY_ROLE_DENIED');
  // The exact verified pack identity enters the start receipt; drift refuses the start before any model/tool.
  const pack = invocation.skillPack ? await loadSkillPack(skillPacks[invocation.skillPack].directory, invocation.skillPack) : undefined;
  if (pack && pack.id !== invocation.skillPack) throw new Error('WORKER_SKILL_PACK_DRIFT');
  const { phaseId, ...context } = invocation.context;
  const { format, ...harness } = harnessReceipt(profile);
  return records.record(
    { ...context, callId: 'worker-start' },
    {
      version: 1,
      kind: 'worker-start',
      suppliedContext: invocation.context,
      phaseId,
      ...harness,
      providerId: profile.providerId,
      modelId: profile.modelId,
      profileDirectory: profile.directory,
      promptSha256: createHash('sha256').update(invocation.prompt).digest('hex'),
      skillPack: pack ? { id: pack.id, version: pack.version, manifestSha256: pack.manifestSha256 } : null,
      modelBudget: invocation.modelBudget ?? null,
      ...(invocation.builderBudget ? { builderBudget: invocation.builderBudget } : {}),
      ...present('reviewerBudget', invocation.reviewerBudget),
      deadlineMs: invocation.deadlineMs ?? null,
      handoff: invocation.handoff
        ? { baseCommit: invocation.handoff.baseCommit, ...(invocation.handoff.preserve ? { preserve: invocation.handoff.preserve } : {}) }
        : null,
      // Ticket 11 (spec §6.1): the session format and whether this activation continues a preserved session (identity/hash) or starts one.
      session: {
        format,
        mode: invocation.continuedSession ? 'continue' : 'new',
        ...(invocation.continuedSession ? { sessionId: invocation.continuedSession.sessionId, sha256: invocation.continuedSession.sha256 } : {}),
      },
      review: invocation.review
        ? {
            round: invocation.review.round,
            attempt: invocation.review.attempt,
            handoffIndexSha256: invocation.review.handoffIndexSha256,
            required: [...invocation.review.required],
            missing: [...invocation.review.missing],
          }
        : null,
      startedAt: new Date().toISOString(),
      observedProcess: {
        pid: process.pid,
        parentPid: process.ppid,
        uid: process.getuid?.(),
        executable: process.execPath,
        nodeVersion: process.versions.node,
        timeOrigin: performance.timeOrigin,
        observedAt: new Date().toISOString(),
      },
    },
  );
}
