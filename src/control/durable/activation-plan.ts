import type { ChannelReport, LostSessionRequest } from '../../contracts/index.js';
import { executionSkillDirectory } from '../rules/skill-directory.js';
import { knownFormat } from '../rules/retro-index.js';
import type { BootRef, EnvironmentRef } from '../../sandbox/index.js';
import type { AdapterExecutionPorts, ConfiguredRepository, ExecutionView, SessionRef } from '../types.js';
import { preservedReviewContext } from '../rules/review-recovery.js';
import { answerAuthorLabel, recoveryPrompt, type KnownContext } from '../rules/questions.js';
import { withNotice, type RecreatedContext } from '../rules/boot-notice.js';
import {
  continuationPrompt,
  initialPrompt,
  recoveryContext,
  scopeSection,
  sessionDecision,
  ticketBriefSection,
  workflowsSection,
} from '../rules/continuation.js';
import { publicationFindings, publicationPrompt, publicationRepair, publicationReviewerNotes, usesVisualEvidence } from '../rules/publication.js';
import { pendingWorkflowPatchOf, repairWorkflowPatchOf } from '../rules/workflow-patch.js';
import { lostCommit, reconciliationDivergence, reconciliationInForce } from '../rules/reconciliation.js';
import { reconciliationNotice, reconciliationPrompt, reconciliationTip } from '../rules/divergence.js';
import {
  lostCommits,
  substituteEffects,
  substitutePackage,
  substituteVersions,
  substituteWindow,
  type LostCommits,
  type LostSession,
  type SubstituteBoot,
} from '../rules/substitute.js';
import { bootConsumption } from '../rules/inspection.js';
import { interruptionRecoveryPrompt, interruptionResumptionPrompt } from '../rules/recovery.js';
import { stateSummary, type AnsweredQuestion, type SummaryInput } from '../rules/budget-continuation.js';
import { repairSection, trunkMoveSection } from '../rules/repair.js';
import type { TrunkMove } from '../rules/base-merge.js';
import { fixedPrompt, type BuilderPrompt } from '../rules/builder-activation.js';
import { readWork, type WorkRecord } from './work-record.js';
import { ticketBriefOf } from './ticket-comments.js';
import { readQuestion, readQuestions } from './questions.js';
import { recordLostSessionUnread } from './channel-report.js';
import { publicationRemote } from './publication.js';
import { recordedSandbox, unreachableUsage, type RecordedSandbox } from './adapters.js';
import type { Session } from './store.js';

/** The divergence a reconciliation incorporates, as the Work records it. */
const divergenceOf = (work: WorkRecord | null | undefined, request: NonNullable<ExecutionView['request']['reconciliation']>) =>
  reconciliationDivergence(work?.publication, request);
/** The tip a reconciliation finds on origin (`reconciliationTip`); the human tip itself when the Work does not record its divergence. */
const originTipOf = (work: WorkRecord | null | undefined, request: NonNullable<ExecutionView['request']['reconciliation']>) =>
  reconciliationTip(divergenceOf(work, request), work?.preservation) ?? request.authorizedRemote;
const endCause = (execution: ExecutionView) => execution.end?.cause;
/** The adapter the Work's Execution `executionId` ran on. */
const adapterOfExecution = (work: WorkRecord, executionId: string) =>
  [...work.previousExecutions, work.execution].find(item => item?.executionId === executionId)?.adapter;
/** The environment `previous` worked on ended, or the Work recorded its loss: its session describes a workspace that is gone. */
const environmentLostOf = (previous: ExecutionView, work: WorkRecord | null | undefined) =>
  Boolean(previous.environmentEnd) || Boolean(work?.losses?.some(loss => loss.executionId === previous.executionId));
/** v2 ticket 13 (Operator decision 8): a branch that no longer continues what the recorded session knew. */
const originChangeOf = (continuity: string | undefined) =>
  continuity === 'rewritten' ? 'ORIGIN_HISTORY_REWRITTEN' : continuity === 'restarted' ? 'ORIGIN_BRANCH_ABSENT' : null;

/**
 * Where the Builder session of one Execution of a substitute's window is: its working copy the retention preserved, the session it
 * recorded, and the boot it was lost in (else the one it ran on) with its invocation, whose launch record names the one it never returned.
 */
function lostSessionRequest(work: WorkRecord, execution: ExecutionView): LostSessionRequest {
  const copy = work.retention?.sessions.find(
    item => item.id === `session:${execution.executionId}` && item.role === 'builder' && !item.invocationId && item.state === 'preserved',
  );
  const recorded = execution.end?.session;
  return {
    workId: work.work_id,
    executionId: execution.executionId,
    invocationId: execution.invocationId ?? null,
    boot: (work.losses ?? []).findLast(loss => loss.executionId === execution.executionId)?.boot ?? execution.dispatch.boot ?? null,
    recorded: recorded ? { ref: recorded.ref, sha256: recorded.sha256, format: knownFormat(recorded.format) } : null,
    copy: copy ? { sha256: copy.sha256 } : null,
  };
}

/** The policies of the next session a recorded session is checked against (only those the request sets). */
export function observedSessionPolicies(policies: ExecutionView['request']['policies']) {
  return {
    ...(policies.skillPack ? { skillPack: policies.skillPack } : {}),
    ...(policies.copyOutput === undefined ? {} : { copyOutput: policies.copyOutput }),
    ...(policies.editSourceMaxBytes === undefined ? {} : { editSourceMaxBytes: policies.editSourceMaxBytes }),
  };
}
/** Whether the configuration in force has Visual evidence on for the repository (a repository no longer configured has it off). */
export const visualEvidenceOf = (configured: ConfiguredRepository | undefined) => Boolean(configured) && usesVisualEvidence(configured?.visualEvidence);
/** Whether the configuration in force lets the Factory change workflows in the repository; unknown when it is no longer configured. */
const workflowsOf = (configured: ConfiguredRepository | undefined) => configured?.workflows;

/**
 * The activation plan of an Execution: it depends only on the dispatcher's dependencies, the store and the
 * dispatcher's read of a dropped tool channel's report and of the configured scope, never on the dispatcher's maps of running Executions.
 */
export function createActivationPlan(deps: {
  session: Session;
  ports: AdapterExecutionPorts;
  readChannelReport(
    work_id: string,
    executionId: string,
    environment: EnvironmentRef,
    boot: BootRef,
    adapter: string | undefined,
  ): Promise<{ report: ChannelReport | null; unread: string | null }>;
  /** The repository's scope in the configuration in force (none: no longer configured). */
  configuredScope(work: WorkRecord): ConfiguredRepository | undefined;
  /** What the Operator sees of the Work's runtime observations. */
  observe(work_id: string, outcome: string, reasons: string[]): void;
}) {
  const { session, ports, readChannelReport, configuredScope, observe } = deps;
  /** Ticket 48/53: every answered Question of the Work with its accepted answer, oldest first. */
  async function answeredOf(current: WorkRecord | null | undefined): Promise<AnsweredQuestion[]> {
    return current
      ? (await readQuestions(session, current))
          // A Factory Question is about the Work's budget, its cost ceiling or a stop, not the Ticket: nothing for the Builder.
          .filter(item => item.state === 'answered' && item.answer && !item.budget && !item.cost && !item.stop)
          .map(item => ({ questionId: item.questionId, question: item.content.question, answer: item.answer!.text }))
      : [];
  }
  /** Ticket 48/53: the bounded state summary of the Work (review rounds of its earlier Executions) for a new Builder session. */
  function workSummary(current: WorkRecord | null | undefined, execution: ExecutionView, input: Omit<SummaryInput, 'rounds'>): string {
    return stateSummary({
      ...input,
      rounds: [
        ...(current?.previousExecutions ?? []),
        ...(current?.execution && current.execution.executionId !== execution.executionId ? [current.execution] : []),
      ]
        .flatMap(item => item.review?.rounds ?? [])
        .map(round => ({
          round: round.round,
          state: round.state,
          closing: round.closing === true,
          conclusion: round.conclusion,
          head: round.handoff.summary?.head ?? null,
          gates: round.declarations?.gates ?? [],
        })),
    });
  }

  /**
   * What an activation is planned on. `recreated` (v2 ticket 08, V2-11): the sandbox keeps no disk, so the context of a resumption is the
   * continuity Control read on `origin`, never a reused checkout; `notice` is the fixed text when this boot differs from the last one the
   * session saw (null: no earlier boot, or the same one).
   */
  type Prepared = {
    checkout: { baseCommit: string; branch: string; path: string; reused: boolean };
    /** The repository's scope in the definition this Execution fixed (absent: the one in force now). */
    configured?: ConfiguredRepository | undefined;
    /** The move onto the trunk of a Work whose Base was delivered before its pull request existed: its checkout's base is the merge commit. */
    trunkMove?: TrunkMove | null;
    recreated?: {
      continuity: 'continuous' | 'unconfirmed' | 'rewritten' | 'restarted';
      notice: RecreatedContext | null;
      /** v2 ticket 13: what the substitute package names: the environment, the commit this boot cloned and whether an earlier boot took `/artifacts` versions with it. */
      environment?: EnvironmentRef;
      startCommit?: string;
      artifactsLost?: boolean;
    } | null;
  };
  /** The repository's scope in the definition the Execution fixed, or the one in force now (an activation asked outside an Execution). */
  const scopeFor = (prepared: Pick<Prepared, 'configured'>, work: WorkRecord) => prepared.configured ?? configuredScope(work);
  const recreatedOf = (prepared: Prepared, interruption = false) =>
    prepared.recreated ? { recreated: { continuity: prepared.recreated.continuity, interruption } } : {};
  type Plan =
    | {
        kind: 'ready';
        /** The first prompt, written for the push its activation receives (the conductor chooses that push and calls it). */
        prompt: BuilderPrompt;
        resume: ExecutionView['request']['resume'];
        decision: ExecutionView['request']['session'];
        continuation: SessionRef | null;
        /** A recovery that resumes the preserved session: the new-session plan used when the Workers refuse that session. */
        fallback?: { prompt: BuilderPrompt; decision: NonNullable<ExecutionView['request']['session']> };
      }
    | { kind: 'refused'; reasons: string[] }
    | { kind: 'insufficient'; reasons: string[] };
  /**
   * Whether the next activation continues the session `previous` recorded or replaces it (`sessionDecision`). A lost environment or a branch
   * that no longer continues what that session knew replaces it before any observation; otherwise the Host observes the session.
   */
  async function decideSession(
    work: WorkRecord,
    execution: ExecutionView,
    previous: ExecutionView,
    current: WorkRecord | null | undefined,
    prepared: Prepared,
    pack: ExecutionView['request']['skillPack'],
  ): Promise<NonNullable<ExecutionView['request']['session']>> {
    const recorded = previous.end?.session ?? null;
    const facts: Parameters<typeof sessionDecision>[0]['previous'] = {
      session: recorded,
      skillPack: previous.request.skillPack,
      policies: previous.request.policies,
      environmentLost: environmentLostOf(previous, current),
      originChanged: originChangeOf(prepared.recreated?.continuity),
    };
    const observation =
      recorded && ports.workers.observe && !facts.environmentLost && !facts.originChanged
        ? (
            await ports.workers
              .observe({
                workId: work.work_id,
                executionId: previous.executionId,
                invocationId: previous.invocationId,
                session: recorded,
                next: { ...observedSessionPolicies(execution.request.policies), handoff: Boolean(ports.reviews), ticket: !execution.request.publication },
              })
              .catch(() => ({ session: { state: 'unavailable' as const, code: 'SESSION_OBSERVATION_FAILED', differences: [] }, limitations: [] }))
          ).session
        : null;
    const decided = sessionDecision({ previous: facts, next: { skillPack: pack, policies: execution.request.policies }, observation });
    return { mode: decided.mode, reason: decided.reason, previousExecutionId: previous.executionId, previous: recorded, decidedAt: new Date().toISOString() };
  }
  /**
   * The section that moves onto the trunk the Work a Recovery or a resumption continues once the Base it
   * started over was delivered (none for a publication); empty when there is no such move.
   */
  const movedSection = (execution: ExecutionView, prepared: Prepared): string[] =>
    prepared.trunkMove && !execution.request.publication
      ? trunkMoveSection({ move: prepared.trunkMove, base: execution.request.base, branch: execution.request.branch, checkout: prepared.checkout.path })
      : [];
  /**
   * First prompt of a Builder activation: `/implement <ticket>` at the start (with any authorized scope change); after an answer, an
   * authorized scope change or a recovery on a preserved environment, `continue` in the previous session when it is recorded, intact and
   * compatible, or an explicit recovery instruction with the replacement reason and the recoverable context. Insufficient context blocks.
   */
  async function activationPlan(work: WorkRecord, execution: ExecutionView, prepared: Prepared, pack: ExecutionView['request']['skillPack']): Promise<Plan> {
    const recreated = prepared.recreated?.notice ?? null;
    const current = await readWork(session, work.work_id);
    const resume = execution.request.resume ?? null;
    const updates = (current?.scopeUpdates ?? [])
      .filter(update => (execution.request.scopeUpdateIds ?? []).includes(update.scopeUpdateId))
      .map(update => ({ scopeUpdateId: update.scopeUpdateId, reason: update.reason }));
    if ((execution.request.scopeUpdateIds ?? []).length !== updates.length) return { kind: 'insufficient', reasons: ['SCOPE_UPDATE_CONTENT_MISSING'] };
    const skillDirectory = executionSkillDirectory(execution, pack);
    const basis = execution.interruption ?? null;
    // Ticket 22: the effective impediments travel with the first prompt of the repair (and of its continuation after a Question).
    const repairRequest = execution.request.repair ?? null;
    const moved = movedSection(execution, prepared);
    const repair = repairRequest
      ? repairSection({
          correctionId: repairRequest.correctionId,
          base: execution.request.base,
          branch: execution.request.branch,
          checkout: prepared.checkout.path,
          reasons: repairRequest.reasons,
          repairUpdate: repairRequest.update,
          baseTip: repairRequest.baseTip,
          humanTip: repairRequest.humanTip,
          workflowPatch: repairWorkflowPatchOf(current, workflowsOf(scopeFor(prepared, work))),
        })
      : moved;
    // Ticket 23: a continuation of a CHARGED correction (human requests that entered during its activity) runs under its preserved charge.
    if (
      resume?.reason === 'REPAIR_REQUESTED' &&
      (!repairRequest ||
        current?.correction?.correctionId !== repairRequest.correctionId ||
        (current.correction.consumed && execution.charge?.state !== 'preserved'))
    ) {
      return { kind: 'refused', reasons: ['REPAIR_BASIS_CHANGED'] };
    }
    if (!resume && basis) {
      // Ticket 26: after an interrupted Execution, an explicit substitute instruction on the PRESERVED workspace (same base/branch/checkout,
      // reused environment) — the interruption is its trigger; never `/implement` again, never a blind replay of the last tool.
      const previous = current?.previousExecutions.find(item => item.executionId === basis.previousExecutionId) ?? null;
      if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
      const context = recoveryContext({
        previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
        prepared: {
          baseCommit: prepared.checkout.baseCommit,
          branch: prepared.checkout.branch,
          checkout: prepared.checkout.path,
          reused: prepared.checkout.reused,
          movedOntoTrunk: Boolean(prepared.trunkMove),
          ...recreatedOf(prepared, true),
        },
        trigger: { answer: true, scopeUpdates: updates.length },
      });
      if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
      const reconciling = execution.request.reconciliation
        ? reconciliationNotice(
            execution.request.reconciliation,
            originTipOf(current, execution.request.reconciliation),
            execution.request.branch,
            prepared.checkout.path,
            publicationRemote(work.repository.repository),
            lostCommit(divergenceOf(current, execution.request.reconciliation)),
          )
        : null;
      // Ticket 48: a continuation after a budget end gets the bounded state summary (last phase, gates, answered Questions); an operational
      // recovery gets it when the Work has answered Questions, so an answer already given is never asked again (ticket 45 seams). Ticket 53:
      // so does the continuation after an administrative stop.
      const answered = await answeredOf(current);
      const summary =
        basis.reason === 'BUDGET_CONTINUATION' || basis.reason === 'ADMINISTRATIVE_STOP' || (basis.reason === 'OPERATIONAL_RECOVERY' && answered.length)
          ? workSummary(current, execution, {
              previousExecutionId: basis.previousExecutionId,
              code: basis.code,
              progress:
                basis.reason === 'BUDGET_CONTINUATION' && previous.checkout?.progress
                  ? { decision: previous.checkout.progress, start: previous.checkout.atStart, end: previous.checkout.atEnd ?? null }
                  : null,
              answered,
            })
          : null;
      // v2 ticket 13 (V2-18, V2-19): after a LOSS on a sandbox without a persistent disk this new session is the SUBSTITUTE. Its instruction
      // is the package built from Control's records only (no transcript, no summary of the lost session) and the fixed conduct.
      const loss = prepared.recreated ? ((current?.losses ?? []).findLast(item => item.executionId === basis.previousExecutionId) ?? null) : null;
      const packaged = loss && current ? await substituteInstruction(current, execution, prepared, loss, skillDirectory) : null;
      // The reconciliation notice, the authorized scope changes and the repair surround either instruction.
      const framed = (instruction: string) =>
        [...(reconciling ? [reconciling, ''] : []), instruction, ...(updates.length ? ['', ...scopeSection(updates)] : []), ...(repair ?? [])].join('\n');
      const brief = ticketBriefSection(ticketBriefOf(work.ticket, execution.request));
      const prompt: BuilderPrompt = packaged
        ? push =>
            framed(
              withNotice(recreated, [
                packaged(push),
                ...brief,
                ...workflowsSection(workflowsOf(scopeFor(prepared, work))),
                ...(summary ? ['', summary] : []),
              ]).join('\n'),
            )
        : fixedPrompt(
            framed(
              interruptionRecoveryPrompt({
                ticketUrl: work.ticket.url,
                repository: work.repository.repository,
                base: execution.request.base,
                baseCommit: prepared.checkout.baseCommit,
                branch: execution.request.branch,
                checkout: prepared.checkout.path,
                workId: work.work_id,
                executionId: execution.executionId,
                skillDirectory,
                previousExecutionId: basis.previousExecutionId,
                reason: basis.reason,
                code: basis.code,
                reviews: Boolean(ports.reviews),
                summary,
                recreated,
                ticket: ticketBriefOf(work.ticket, execution.request),
                cause: endCause(previous),
                workflows: workflowsOf(scopeFor(prepared, work)),
              }),
            ),
          );
      // The preserved review state of the interrupted Execution, context only (a delivery to the old session is not proof it was consumed);
      // its valid opinions are carried at the next handoff when the proposal is unchanged. It always goes in.
      // (A substitute after a loss gets none: the captures those opinions were about died with the environment.)
      const review = ports.reviews?.partialRecovery && !packaged ? preservedReviewContext(previous.review?.rounds ?? [], 6000, { carry: true }) : null;
      const withReview = (text: BuilderPrompt): BuilderPrompt => (review ? push => `${text(push)}\n\n${review}` : text);
      // A preserved environment resumes the session the interrupted Execution recorded; a loss or a diverged `origin` replaces it.
      const decision = await decideSession(work, execution, previous, current, prepared, pack);
      if (decision.mode !== 'continue') return { kind: 'ready', prompt: withReview(prompt), resume: null, decision, continuation: null };
      // The same session resumes the Work, with the new-session instruction as its fallback if the Workers refuse that session.
      return {
        kind: 'ready',
        prompt: withReview(
          fixedPrompt(
            framed(
              interruptionResumptionPrompt({
                executionId: execution.executionId,
                previousExecutionId: basis.previousExecutionId,
                skillDirectory,
                reason: basis.reason,
                code: basis.code,
                recreated,
                cause: endCause(previous),
              }),
            ),
          ),
        ),
        resume: null,
        decision,
        continuation: decision.previous,
        fallback: { prompt: withReview(prompt), decision: { ...decision, mode: 'replace' as const } },
      };
    }
    if (!resume) {
      // The first prompt of the Work's start: the request, every authorized scope change and the Ticket's reference and summary, whole.
      const initial = initialPrompt({
        ticketUrl: work.ticket.url,
        repository: work.repository.repository,
        base: execution.request.base,
        baseCommit: prepared.checkout.baseCommit,
        branch: execution.request.branch,
        checkout: prepared.checkout.path,
        workId: work.work_id,
        executionId: execution.executionId,
        reviews: Boolean(ports.reviews),
        scopeUpdates: updates,
        reviewRounds: Boolean(ports.reviews?.rounds),
        ticket: ticketBriefOf(work.ticket, execution.request),
        visualEvidence: visualEvidenceOf(scopeFor(prepared, work)),
        workflows: workflowsOf(scopeFor(prepared, work)),
      });
      return { kind: 'ready', prompt: fixedPrompt(withNotice(recreated, [initial, ...moved]).join('\n')), resume: null, decision: null, continuation: null };
    }
    if (resume.reason === 'PUBLICATION_REQUESTED') return publicationPlan(work, execution, prepared, pack, current ?? null, skillDirectory);
    if (resume.reason === 'HUMAN_CHANGE_INCORPORATION') return reconciliationPlan(work, execution, prepared, current ?? null, skillDirectory);
    const answered = resume.questionId ? await readQuestion(session, resume.questionId) : null;
    if (
      resume.questionId &&
      (!answered?.answer ||
        answered.answer.sha256 !== resume.answerSha256 ||
        answered.workId !== work.work_id ||
        answered.executionId !== resume.previousExecutionId)
    )
      return { kind: 'refused', reasons: ['RESUME_BASIS_CHANGED'] };
    const previous = current?.previousExecutions.find(item => item.executionId === resume.previousExecutionId) ?? null;
    if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
    const context = recoveryContext({
      previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
      prepared: {
        baseCommit: prepared.checkout.baseCommit,
        branch: prepared.checkout.branch,
        checkout: prepared.checkout.path,
        reused: prepared.checkout.reused,
        movedOntoTrunk: Boolean(prepared.trunkMove),
        ...recreatedOf(prepared),
      },
      trigger: { answer: Boolean(answered?.answer), scopeUpdates: updates.length, repair: resume.reason === 'REPAIR_REQUESTED' },
    });
    if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
    const decision = await decideSession(work, execution, previous, current, prepared, pack);
    const recorded = decision.previous;
    const answer = answered?.answer
      ? { text: answered.answer.text, author: answerAuthorLabel(answered.answer.author), origin: answered.answer.origin.kind }
      : null;
    if (decision.mode === 'continue') {
      const continued = continuationPrompt({
        executionId: execution.executionId,
        previousExecutionId: previous.executionId,
        skillDirectory,
        answer: answered && answer ? { questionId: answered.questionId, ...answer } : null,
        scopeUpdates: updates,
        reviewRounds: Boolean(ports.reviews?.rounds),
        ...(repair ? { repair } : {}),
        recreated,
        workflows: workflowsOf(scopeFor(prepared, work)),
      });
      if (continued.kind === 'insufficient') return { kind: 'insufficient', reasons: continued.reasons };
      return { kind: 'ready', prompt: fixedPrompt(continued.prompt), resume, decision, continuation: recorded };
    }
    const allAnswered = await answeredOf(current);
    const lastRound =
      [...(current?.previousExecutions ?? [])]
        .reverse()
        .flatMap(item => [...(item.review?.rounds ?? [])].reverse())
        .find(round => round.handoff.summary) ?? null;
    const known: KnownContext = {
      previousExecutions: (current?.previousExecutions ?? []).map(item => ({
        executionId: item.executionId,
        outcome: item.end ? `${item.end.outcome}${item.end.code ? ` (${item.end.code})` : ''}` : item.held ? `released/held (${item.held.code})` : item.state,
        at: item.end?.at ?? item.held?.at ?? null,
      })),
      questions: (current ? await readQuestions(session, current) : []).map(item => ({
        questionId: item.questionId,
        state: item.state,
        comment: item.publication.comment?.url ?? null,
      })),
      versions: lastRound
        ? {
            spec: lastRound.versions.spec?.version ?? null,
            instructions: lastRound.versions.instructions?.version ?? null,
            head: lastRound.handoff.summary?.head ?? null,
          }
        : null,
      scopeUpdates: updates,
      // Ticket 28 (spec §5.6): the substitute session gets the preserved review state of the previous Execution as context only — a
      // delivery to the old session is not proof it was consumed. No carry here (the answer may change the context): both review again.
      ...(ports.reviews?.partialRecovery ? { review: preservedReviewContext(previous.review?.rounds ?? [], 6000, { carry: false }) } : {}),
    };
    const recovered = recoveryPrompt({
      ticketUrl: work.ticket.url,
      repository: work.repository.repository,
      base: execution.request.base,
      baseCommit: prepared.checkout.baseCommit,
      branch: execution.request.branch,
      checkout: prepared.checkout.path,
      workId: work.work_id,
      executionId: execution.executionId,
      skillDirectory,
      previousExecutionId: previous.executionId,
      question: answered ? { questionId: answered.questionId, question: answered.content.question, context: answered.content.context } : null,
      answer,
      replacement: { reason: decision.reason },
      known,
      reviewRounds: Boolean(ports.reviews?.rounds),
      ...(repair ? { repair } : {}),
      recreated,
      ticket: ticketBriefOf(work.ticket, execution.request),
      workflows: workflowsOf(scopeFor(prepared, work)),
      // Ticket 53: a replacement session gets EVERY answered Question of the Work (ticket 48's bounded block), not only the current answer.
      summary: allAnswered.length
        ? workSummary(current, execution, {
            previousExecutionId: previous.executionId,
            code: previous.end?.code ?? previous.end?.outcome ?? previous.state,
            progress: null,
            answered: allAnswered,
          })
        : null,
    });
    return { kind: 'ready', prompt: fixedPrompt(recovered), resume, decision, continuation: null };
  }
  /**
   * What the boots of each environment consumed, each read from the adapter its Execution ran on (the same Work's environment may exist
   * on two adapters), unavailable for an Execution that names no adapter or one the configuration no longer lists; null when no adapter
   * of the list reports usage.
   */
  async function environmentsUsage(owners: readonly { environment: string | null; adapter: string | undefined }[]) {
    const environments = new Map<string, { environment: EnvironmentRef } & RecordedSandbox>();
    for (const owner of owners)
      if (owner.environment)
        environments.set(`${owner.adapter}:${owner.environment}`, { environment: owner.environment as EnvironmentRef, ...recordedSandbox(ports, owner) });
    const reading = [...environments.values()].filter(item => !item.sandbox || item.sandbox.usage);
    const reports = await Promise.all(
      reading.map(item => (item.sandbox ? item.sandbox.usage!({ environment: item.environment }).catch(() => null) : unreachableUsage(item.unreachable))),
    );
    return ports.sandboxes.some(item => item.sandbox.usage) ? bootConsumption(reports, 1000) : null;
  }
  /**
   * The lost commits of a substitute's window, each Builder session read on the host by the trusted details port. A session that port
   * cannot read, or no port at all, is a code: the package then says the list is unknown, never empty, and the Operator sees it observed.
   */
  async function substituteLostCommits(work: WorkRecord, earlier: readonly ExecutionView[], lostExecutionId: string): Promise<LostCommits> {
    const window = substituteWindow(earlier, lostExecutionId);
    if (!window.length) return { state: 'unread', executionId: lostExecutionId, code: 'LOST_EXECUTION_UNKNOWN' };
    const read = ports.cleanup?.details?.lostSessionContent;
    const sessions: LostSession[] = [];
    for (const execution of window) {
      let cause: string | null = null;
      const result = read
        ? await read(lostSessionRequest(work, execution)).catch((error: unknown) => {
            cause = String(error);
            return { state: 'unread' as const, code: 'LOST_SESSION_READ_FAILED' };
          })
        : { state: 'unread' as const, code: 'LOST_SESSION_READER_ABSENT' };
      if (result.state === 'unread') await lostSessionUnread(work.work_id, execution.executionId, cause ? `${result.code}: ${cause}` : result.code);
      sessions.push({ executionId: execution.executionId, ...result });
    }
    return lostCommits(sessions);
  }
  /** An unread lost session is on the Work's history (with the error of a read that threw); a history that refuses it is observed. */
  async function lostSessionUnread(work_id: string, executionId: string, detail: string) {
    observe(work_id, 'lost-session-unread', [executionId, detail]);
    await recordLostSessionUnread(session, work_id, executionId, detail).catch(() =>
      observe(work_id, 'lost-session-unread-not-recorded', [executionId, detail]),
    );
  }
  /**
   * The package of the substitute session, from Control's records. The channel report of the LOST boot is read and
   * recorded first (only the live dispatch path reads it otherwise: a loss settled by a restarted controller never did); then the boots
   * with their reasons and the accumulated consumption as the sandbox reports them. Of the lost session, only its lost commits come here.
   */
  async function substituteInstruction(
    current: WorkRecord,
    execution: ExecutionView,
    prepared: Prepared,
    loss: NonNullable<WorkRecord['losses']>[number],
    skillDirectory: string,
  ): Promise<BuilderPrompt> {
    // Final review, standards 4: a report that cannot be read or recorded is never taken for "no uncertain effect". The package says so.
    const effectsUnread = loss.environment
      ? await readChannelReport(
          current.work_id,
          loss.executionId,
          loss.environment as EnvironmentRef,
          loss.boot as BootRef,
          adapterOfExecution(current, loss.executionId),
        ).then(read => read.unread)
      : null;
    const fresh = (await readWork(session, current.work_id)) ?? current;
    const earlier = [...fresh.previousExecutions, ...(fresh.execution && fresh.execution.executionId !== execution.executionId ? [fresh.execution] : [])];
    const usage = await environmentsUsage([
      ...earlier.map(item => ({ environment: item.dispatch.environment, adapter: item.adapter })),
      { environment: prepared.recreated?.environment ?? null, adapter: execution.adapter },
    ]);
    // Without a usage report, the boots are the ones Control itself recorded, with the reason it knows.
    const boots: SubstituteBoot[] =
      usage && usage.items.length
        ? usage.items.map(item => ({ boot: item.boot, begin: item.begin, end: item.end, seconds: item.seconds, state: item.state }))
        : earlier.flatMap(item =>
            item.dispatch.boot
              ? [
                  {
                    boot: item.dispatch.boot,
                    begin: 'start',
                    end: (fresh.losses ?? []).some(lost => lost.boot === item.dispatch.boot) ? 'loss' : 'end',
                    seconds: null,
                    state: 'unknown',
                  },
                ]
              : [],
          );
    const measured = earlier
      .map(item => (item.timing?.duration?.kind === 'measured' ? item.timing.duration.elapsedMs : null))
      .filter((item): item is number => item !== null);
    const recoveries = fresh.budget?.recoveries ?? null;
    const facts = {
      workId: current.work_id,
      executionId: execution.executionId,
      ticketUrl: current.ticket.url,
      repository: current.repository.repository,
      base: execution.request.base,
      branch: execution.request.branch,
      checkout: prepared.checkout.path,
      remote: publicationRemote(current.repository.repository),
      skillDirectory,
      loss,
      startCommit: prepared.recreated?.startCommit ?? null,
      boots,
      effects: substituteEffects(earlier, loss.executionId),
      effectsUnread,
      consumption: {
        executions: earlier.length + 1,
        executionMs: measured.length ? measured.reduce((sum, item) => sum + item, 0) : null,
        boots: usage ? { unit: usage.unit, seconds: usage.seconds, lowerBound: usage.lowerBound } : null,
        // The unit this Execution reserved counts: it is consumed when this session starts.
        recoveries: recoveries
          ? { consumed: recoveries.consumed + (recoveries.reserved === execution.executionId ? 1 : 0), limit: recoveries.limit + recoveries.granted }
          : null,
      },
      versions: substituteVersions(earlier),
      artifactsLost: prepared.recreated?.artifactsLost === true,
      reviews: Boolean(ports.reviews),
      lostCommits: await substituteLostCommits(fresh, earlier, loss.executionId),
    };
    return push => substitutePackage({ ...facts, push });
  }

  /**
   * Ticket 14 (spec §9.1): the publication activation's first prompt. The SAME compatible session is continued with a `publish` message, or
   * replaced by a self-contained publication instruction; the request (verified commit, branch/base, marker, lease expectation) is the one
   * recorded at admission and must still be the Work's requested publication. Insufficient context blocks before any credential.
   */
  async function publicationPlan(
    work: WorkRecord,
    execution: ExecutionView,
    prepared: Prepared,
    pack: ExecutionView['request']['skillPack'],
    current: WorkRecord | null,
    skillDirectory: string,
  ): Promise<Plan> {
    const request = execution.request.publication;
    const resume = execution.request.resume!;
    const requested = current?.publication;
    if (
      !request ||
      !requested?.verified ||
      requested.state !== 'requested' ||
      requested.basisExecutionId !== request.basisExecutionId ||
      requested.verified.head !== request.head
    ) {
      return { kind: 'refused', reasons: ['PUBLICATION_BASIS_CHANGED'] };
    }
    const previous = current?.previousExecutions.find(item => item.executionId === resume.previousExecutionId) ?? null;
    if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
    const context = recoveryContext({
      previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
      prepared: {
        baseCommit: prepared.checkout.baseCommit,
        branch: prepared.checkout.branch,
        checkout: prepared.checkout.path,
        reused: prepared.checkout.reused,
        movedOntoTrunk: Boolean(prepared.trunkMove),
        ...recreatedOf(prepared),
      },
      trigger: { answer: false, scopeUpdates: 0, publication: true },
    });
    if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
    // Publish-only (review HIGH 1): ALWAYS a new session without the handoff and edit tools; the implementation session is never continued
    // with a write grant. Its tools cannot make another content publishable: discovery accepts only the verified head.
    void pack;
    const decision = {
      mode: 'replace' as const,
      reason: 'PUBLISH_ONLY_SESSION',
      previousExecutionId: previous.executionId,
      previous: previous.end?.session ?? null,
      decidedAt: new Date().toISOString(),
    };
    const facts = {
      reason: decision.reason,
      executionId: execution.executionId,
      previousExecutionId: previous.executionId,
      skillDirectory,
      repository: work.repository.repository,
      base: request.base,
      branch: request.branch,
      head: request.head,
      marker: request.marker,
      ticket: work.ticket,
      workId: work.work_id,
      checkout: prepared.checkout.path,
      expectedRemote: request.expectedRemote,
      pullRequest: request.pullRequest ?? null,
      remote: publicationRemote(work.repository.repository),
      verified: { reviewedRound: requested.verified.reviewedRound, gates: requested.verified.gates, requiredChecks: requested.verified.requiredChecks },
      recreated: prepared.recreated?.notice ?? null,
      findings: publicationFindings(current, requested.verified.executionId),
      notes: publicationReviewerNotes(current, requested.verified.executionId),
      visualEvidence: visualEvidenceOf(scopeFor(prepared, work)),
      repair: publicationRepair(current, requested.verified.executionId),
      workflowPatch: pendingWorkflowPatchOf(current),
    };
    const prompt: BuilderPrompt = push => publicationPrompt({ ...facts, push });
    return { kind: 'ready', prompt, resume, decision, continuation: null };
  }

  /**
   * The reconciliation Execution's first prompt — ALWAYS a new session with a self-contained instruction carrying the one human change to
   * incorporate (expectation, remote tip, local result, the remote commits to preserve). Refused when the reconciliation in force changed
   * since admission; insufficient context blocks before any credential.
   */
  async function reconciliationPlan(
    work: WorkRecord,
    execution: ExecutionView,
    prepared: Prepared,
    current: WorkRecord | null,
    skillDirectory: string,
  ): Promise<Plan> {
    const request = execution.request.reconciliation;
    const resume = execution.request.resume!;
    const inForce = current?.publication ? reconciliationInForce(current.publication) : null;
    if (
      !request ||
      !inForce ||
      inForce.divergenceId !== request.divergenceId ||
      inForce.authorizedRemote !== request.authorizedRemote ||
      inForce.executionId !== execution.executionId
    )
      return { kind: 'refused', reasons: ['RECONCILIATION_BASIS_CHANGED'] };
    const previous = current?.previousExecutions.find(item => item.executionId === resume.previousExecutionId) ?? null;
    if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
    const context = recoveryContext({
      previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
      prepared: {
        baseCommit: prepared.checkout.baseCommit,
        branch: prepared.checkout.branch,
        checkout: prepared.checkout.path,
        reused: prepared.checkout.reused,
        movedOntoTrunk: Boolean(prepared.trunkMove),
        ...recreatedOf(prepared),
      },
      trigger: { answer: false, scopeUpdates: 0, reconciliation: true },
    });
    if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
    const divergence = divergenceOf(current, request) ?? null;
    // A lost commit's comparison lists the Factory's own commits that replaced it; the prompt names the lost commit itself.
    const commits =
      divergence?.comparison.state === 'complete' && !lostCommit(divergence)
        ? divergence.comparison.commits.map(commit => ({
            sha: commit.sha,
            label: `${commit.author ? `@${commit.author.login}` : 'account unproven'} ${commit.subject}`.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 140),
          }))
        : [];
    const decision = {
      mode: 'replace' as const,
      reason: 'RECONCILIATION_SESSION',
      previousExecutionId: previous.executionId,
      previous: previous.end?.session ?? null,
      decidedAt: new Date().toISOString(),
    };
    const prompt = reconciliationPrompt({
      executionId: execution.executionId,
      previousExecutionId: previous.executionId,
      skillDirectory,
      ticketUrl: work.ticket.url,
      workId: work.work_id,
      repository: work.repository.repository,
      base: execution.request.base,
      baseCommit: prepared.checkout.baseCommit,
      branch: execution.request.branch,
      checkout: prepared.checkout.path,
      pullRequest: current?.pullRequest ?? null,
      expected: request.expected,
      humanTip: request.authorizedRemote,
      originTip: originTipOf(current, request),
      lost: lostCommit(divergence),
      localHead: request.localHead,
      commits,
      recreated: prepared.recreated?.notice ?? null,
      ticket: ticketBriefOf(work.ticket, execution.request),
      workflows: workflowsOf(scopeFor(prepared, work)),
    });
    return { kind: 'ready', prompt: fixedPrompt(prompt), resume, decision, continuation: null };
  }

  return { activationPlan };
}
