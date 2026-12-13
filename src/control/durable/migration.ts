import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { works } from './work-record.js';
import { installation, type ControllerRunEnd, type Installation } from './documents.js';
import { defineDoc, type JsonObject } from '@earendil-works/pi-durable';
import {
  askedQuestions,
  cardMove,
  claimMove,
  claimedWork,
  currentFormat,
  inspectStorage,
  migrationPath,
  migrationPathId,
  movableWork,
  namedQuestionComment,
  preservedCanonical,
  questionMove,
  storedDocuments,
  storedKeys,
  storedSingleton,
  type StorageInspection,
} from './format.js';
import { currentQuestion, currentWork, divergenceMigration } from '../rules/divergence-records.js';
import { conversationMigration, strandedJiraComments } from '../rules/conversation-records.js';
import type { CardRefusal } from '../rules/card-comment-records.js';
import { questions } from './questions.js';
import { admissionRefusals } from './refusals.js';
import { openStore, type Session } from './store.js';

export type MigrationResult =
  | { kind: 'not-needed'; inspection: StorageInspection }
  | { kind: 'already-applied'; inspection: StorageInspection }
  | { kind: 'migrated'; migration: string; before: StorageInspection; after: StorageInspection }
  | {
      kind: 'refused';
      code: 'STORAGE_INCOMPATIBLE' | 'MIGRATION_NOT_SUPPORTED' | 'MIGRATION_VERIFICATION_FAILED' | 'MIGRATION_SLOTS_HELD' | 'MIGRATION_JIRA_COMMENTS_UNSETTLED';
      inspection: StorageInspection;
    };

/** Format 4's installation-wide Slots record, retired by factory-storage-4-to-5. */
const installationSlots = defineDoc<{ held: Record<string, string> }>({
  kind: 'factory.slots',
  version: 1,
  scope: 'session',
  initial: () => ({ held: {} }),
  checkpointWhen: () => true,
});

/** Format 8's Jira comment effects, retired by factory-storage-8-to-9 once each one moved onto its artifact. */
const jiraComments = defineDoc<{ effects: JsonObject; sequences?: Record<string, number> }>({
  kind: 'factory.jira-comment',
  version: 1,
  scope: 'session',
  initial: () => ({ effects: {} }),
  checkpointWhen: () => true,
});

/** What the migration commit refuses from inside, before anything is written. */
const refusedInCommit = ['MIGRATION_VERIFICATION_FAILED', 'MIGRATION_JIRA_COMMENTS_UNSETTLED'] as const;
const preserved = (inspection: StorageInspection) => (inspection.kind === 'storage' ? JSON.stringify(inspection.preserved) : null);
const applied = (inspection: StorageInspection, upgradeId: string) =>
  inspection.kind === 'storage' && (inspection.installation?.migrations ?? []).some(item => (item as { upgradeId?: unknown }).upgradeId === upgradeId);

const intoSlotsPerAdapter = (path: readonly { id: string }[]) => path.some(step => step.id === 'factory-storage-4-to-5');
/**
 * Format 6 holds no Work of version 1, format 7 none of version 2, format 8 none of version 3 nor any Question of version 1, and format 9
 * no Work of version 4: a path into any of them reads each one in its commit, which stores it converted.
 */
const rewritesWorks = new Set(['factory-storage-5-to-6', 'factory-storage-6-to-7', 'factory-storage-7-to-8', 'factory-storage-8-to-9']);
const worksToRewrite = (storagePath: string, path: readonly { id: string }[]) =>
  path.some(step => rewritesWorks.has(step.id)) ? storedKeys(storagePath, 'factory.work') : Promise.resolve([]);
/** Format 9 holds no admission refusal record of version 1: a path into it rewrites the record, when the storage holds one. */
const rewritesRefusals = (inspection: StorageInspection, path: readonly { id: string }[]) =>
  path.some(step => step.id === conversationMigration) && inspection.kind === 'storage' && (inspection.documents['factory.admission-refusal']?.count ?? 0) > 0;
const intoQuestionsTwo = (path: readonly { id: string }[]) => path.some(step => step.id === divergenceMigration);
/** Format 8 holds no Question of version 1 and format 9 none of version 2: a path into either reads each one in its commit. */
const rewritesQuestions = new Set([divergenceMigration, conversationMigration]);
const questionsToRewrite = (storagePath: string, path: readonly { id: string }[]) =>
  path.some(step => rewritesQuestions.has(step.id)) ? storedKeys(storagePath, 'factory.question') : Promise.resolve([]);
/**
 * What a Work's conversion reads of the other documents: on 7→8, the answer its divergence Question holds (a discard given before the
 * upgrade); on 8→9, the Jira comment of its Claim, which moves onto the Claim (`moved`: the effect ids that leave the Jira comment document,
 * `jiraComments`: that document as stored, null when there is none).
 */
async function workNeighbours(storagePath: string, path: readonly { id: string }[]) {
  const asked = intoQuestionsTwo(path)
    ? askedQuestions((await storedDocuments(storagePath, 'factory.question')).map(item => currentQuestion(item.version, item.value)))
    : undefined;
  const stored = await storedDocuments(storagePath, 'factory.work');
  const jira = path.some(step => step.id === conversationMigration) ? await storedSingleton(storagePath, 'factory.jira-comment') : null;
  const claimed = new Set(stored.flatMap(({ version, value }) => claimedWork('factory.work', version, value) ?? []));
  const claims = claimMove(jira, claimed);
  const cards = cardMove(jira, movableWorks(stored), jira ? await storedSingleton(storagePath, 'factory.jira-impediment') : null);
  const moved = new Set([...claims.moved, ...cards.moved]);
  return { stored, asked, claimComments: claims.claimComments, cardComments: cards.cardComments, cards: cards.cards, moved, jiraComments: jira };
}
/** The Works stored before the seam, by id: the ones the Jira comments of their Cards may move onto. */
const movableWorks = (stored: readonly { version: number; value: JsonObject }[]) =>
  new Map(
    stored.flatMap(({ version, value }) => {
      const work = movableWork('factory.work', version, value);
      return work ? [[work.work_id as string, work] as const] : [];
    }),
  );
/**
 * The Works whose conversion reads another document (see `workNeighbours`), in their current record: the definition converts a Work alone,
 * so the commit stores these as the preserved digest reads them.
 */
async function worksConvertedWithNeighbours(storagePath: string, path: readonly { id: string }[]) {
  const { stored, asked, claimComments, cardComments, cards, moved, jiraComments: jira } = await workNeighbours(storagePath, path);
  const converted = stored.flatMap(({ key, version, value }) => {
    const current = currentWork(version, value, asked, claimComments, cardComments);
    return JSON.stringify(current) === JSON.stringify(currentWork(version, value)) ? [] : [[key, current.work as JsonObject] as const];
  });
  return { works: new Map(converted), cards, moved, jiraComments: jira };
}
/**
 * 8→9: the Jira comment each Jira Question names moves onto it (`moved`: their effect ids). The Questions whose conversion reads it, in their
 * current record: the definition converts a Question alone, so the commit stores these as the preserved digest reads them.
 */
async function questionsConvertedWithComments(storagePath: string, jira: JsonObject | null) {
  if (!jira) return { questions: new Map<string, JsonObject>(), moved: new Set<string>() };
  const stored = await storedDocuments(storagePath, 'factory.question');
  const named = new Set(stored.flatMap(({ version, value }) => namedQuestionComment('factory.question', version, value) ?? []));
  const { questionComments, moved } = questionMove(jira, named);
  const converted = stored.flatMap(({ key, version, value }) => {
    const current = currentQuestion(version, value, questionComments);
    return JSON.stringify(current) === JSON.stringify(currentQuestion(version, value)) ? [] : [[key, current.question as JsonObject] as const];
  });
  return { questions: new Map(converted), moved };
}
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
/**
 * 8→9: the Jira comments of Claims and of the other artifacts of Works leave the Jira comment document for their artifacts, those of the
 * refused Cards for the admission refusal record, and its short references for the installation; then the document is retired, once
 * nothing unresolved is left in it (the published or withdrawn comments of artifacts the storage no longer holds leave with it).
 */
async function moveJiraComments(
  tx: Tx,
  current: { references?: Record<string, number> },
  neighbours: { moved: ReadonlySet<string>; cards: Record<string, CardRefusal>; jiraComments: JsonObject | null },
) {
  if (!neighbours.jiraComments) return;
  const comments = await tx.doc(jiraComments);
  if (Object.keys(strandedJiraComments(comments, neighbours.moved)).length) throw new Error('MIGRATION_JIRA_COMMENTS_UNSETTLED');
  current.references = { ...(comments.sequences ?? {}), ...(current.references ?? {}) };
  await tx.retireDoc(jiraComments);
  if (Object.keys(neighbours.cards).length) {
    const refusals = await tx.doc(admissionRefusals);
    refusals.cards = { ...(refusals.cards ?? {}), ...(neighbours.cards as unknown as NonNullable<typeof refusals.cards>) };
  }
}
/**
 * The supported path from `format` to the current one. Format 5 knows the adapter of every held Slot and an older one names none, so a
 * path into it is refused while a Slot is held: a held Slot is never given an adapter by guess.
 */
function plannedPath(format: number, activity: { heldSlots: number; jiraComments: number }) {
  const path = migrationPath(format, currentFormat);
  if (!path) return { refused: 'MIGRATION_NOT_SUPPORTED' as const };
  if (intoSlotsPerAdapter(path) && activity.heldSlots > 0) return { refused: 'MIGRATION_SLOTS_HELD' as const };
  // Format 9 retires the Jira comment document: an unresolved comment that moves onto no artifact is never dropped.
  const retiresJiraComments = path.some(step => step.id === conversationMigration);
  return retiresJiraComments && activity.jiraComments > 0 ? { refused: 'MIGRATION_JIRA_COMMENTS_UNSETTLED' as const } : { path };
}

/**
 * The supported migration path from the
 * detected format to the current one (7→8, 6→7 then 7→8, ..., or 1→2 first), executed only when the upgrade explicitly requests it, as ONE Session commit with one record per step (all or
 * nothing: an interruption leaves the older format untouched, or the current format complete with this upgrade's records). Idempotent per
 * `upgradeId`, so an interrupted upgrade can complete it. Afterwards the preserved documents (ids, index/cycles, FIFO sequence, Questions and
 * answers, Slots/reservations, limits, effects, history) must be EXACTLY those before (a Work compared in its current record), or the result is an error. The caller holds the flock.
 * A path into format 5 (Slots per Sandbox adapter) is refused while any Slot is held: no Execution is given an adapter by guess.
 */
export async function migrateStorage(
  storagePath: string,
  input: {
    upgradeId: string;
    release: string;
    previousRelease: string | null;
    /** The preserved digest the upgrade recorded before migrating: verified BEFORE the commit, and again for an already-applied migration. */
    expectedDigest?: string;
  },
): Promise<MigrationResult> {
  const before = await inspectStorage(storagePath);
  if (before.kind === 'storage' && before.operational === 'incompatible') return { kind: 'refused', code: 'STORAGE_INCOMPATIBLE', inspection: before };
  if (before.kind === 'absent' || before.format === null) return { kind: 'not-needed', inspection: before };
  const expected = (inspection: StorageInspection) =>
    input.expectedDigest === undefined || (inspection.kind === 'storage' && inspection.preserved?.digest === input.expectedDigest);
  if (before.format === currentFormat) {
    if (!applied(before, input.upgradeId)) return { kind: 'not-needed', inspection: before };
    return expected(before) ? { kind: 'already-applied', inspection: before } : { kind: 'refused', code: 'MIGRATION_VERIFICATION_FAILED', inspection: before };
  }
  const planned = plannedPath(before.format, before.activity);
  if ('refused' in planned) return { kind: 'refused', code: planned.refused, inspection: before };
  const { path } = planned;
  if (!expected(before)) return { kind: 'refused', code: 'MIGRATION_VERIFICATION_FAILED', inspection: before };
  const unchanged = before.installation?.preservedCanonical;
  const rewritten = await worksToRewrite(storagePath, path);
  const asked = await questionsToRewrite(storagePath, path);
  const neighbours = await worksConvertedWithNeighbours(storagePath, path);
  const jiraQuestions = await questionsConvertedWithComments(storagePath, neighbours.jiraComments);
  const store = await openStore(storagePath, { purpose: 'migration' });
  try {
    try {
      await store.session.commit(async tx => {
        // Read at its stored version and converted in memory by the definition; this commit is the only one that persists the current version.
        const current = await tx.doc(installation);
        // Verified BEFORE the commit: the converted document keeps exactly the preserved fields (only the Works and Questions are written besides it).
        if (preservedCanonical(JSON.parse(JSON.stringify(current)) as JsonObject) !== unchanged) throw new Error('MIGRATION_VERIFICATION_FAILED');
        if (intoSlotsPerAdapter(path)) await tx.retireDoc(installationSlots);
        for (const key of rewritten) {
          const document = await tx.doc(works, key, null);
          if (neighbours.works.has(key)) document.work = neighbours.works.get(key) as unknown as typeof document.work;
        }
        await moveJiraComments(tx, current, { ...neighbours, moved: new Set([...neighbours.moved, ...jiraQuestions.moved]) });
        for (const key of asked) {
          const document = await tx.doc(questions, key, null);
          if (jiraQuestions.questions.has(key)) document.question = jiraQuestions.questions.get(key) as unknown as typeof document.question;
        }
        if (rewritesRefusals(before, path)) await tx.doc(admissionRefusals);
        const at = new Date().toISOString();
        for (const step of path)
          current.storage.migrations.push({
            upgradeId: input.upgradeId,
            migration: step.id,
            from: step.from,
            to: step.to,
            at,
            release: input.release,
            previousRelease: input.previousRelease,
          });
      }, BACKGROUND_CONTEXT);
    } catch (error) {
      const code = error instanceof Error ? refusedInCommit.find(item => item === error.message) : undefined;
      if (code) return { kind: 'refused', code, inspection: before };
      throw error;
    }
  } finally {
    await store.close();
  }
  const after = await inspectStorage(storagePath);
  // Post-commit check: a mismatch here cannot be undone (no storage copy exists); the upgrade keeps the journal blocked (never selects).
  if (
    after.kind !== 'storage' ||
    after.format !== currentFormat ||
    after.operational !== 'ready' ||
    preserved(after) !== preserved(before) ||
    !applied(after, input.upgradeId)
  ) {
    return { kind: 'refused', code: 'MIGRATION_VERIFICATION_FAILED', inspection: after };
  }
  return { kind: 'migrated', migration: migrationPathId(path), before, after };
}

/** Ticket 33: the run of THIS owner begins (committed before polling or any dispatch). An earlier `current` left behind is a crash. */
export async function recordRunStart(session: Session, runId: string): Promise<ControllerRunEnd | { runId: string; startedAt: string; end: 'crash' } | null> {
  return session.commit(async tx => {
    const doc = await tx.doc(installation);
    // Plain copies: transaction documents are not readable after the commit.
    const previous = doc.lifecycle.current
      ? { runId: doc.lifecycle.current.runId, startedAt: doc.lifecycle.current.startedAt, end: 'crash' as const }
      : doc.lifecycle.last
        ? (JSON.parse(JSON.stringify(doc.lifecycle.last)) as ControllerRunEnd)
        : null;
    const pending = previous !== null && (previous.end !== 'clean' || (previous as ControllerRunEnd).reconciliationPending === true);
    doc.lifecycle.current = { runId, startedAt: new Date().toISOString(), pendingReconciliation: pending };
    // Spec #967: the automatic pause of a Factory definition application no longer exists. The record a former Release left is DISCARDED
    // here, at the start, so an upgrade from it leaves the Installation unpaused; the Operator's pause is never touched. Nothing is admitted
    // or dispatched before this run's boot reconciliation, so the start is still the normal one.
    delete (doc as Installation & { factoryDefinitionPause?: unknown }).factoryDefinitionPause;
    return previous;
  }, BACKGROUND_CONTEXT);
}

/** Ticket 33: the end of this run, recorded only after the cessation/persistence outcome is known; never written for a crash. */
export async function recordRunEnd(session: Session, runId: string, end: ControllerRunEnd['end'], facts: { reconciled: boolean } = { reconciled: false }) {
  await session.commit(async tx => {
    const doc = await tx.doc(installation);
    if (doc.lifecycle.current?.runId !== runId) return;
    const pending = (doc.lifecycle.current.pendingReconciliation === true && !facts.reconciled) || end !== 'clean';
    doc.lifecycle.last = {
      runId: doc.lifecycle.current.runId,
      startedAt: doc.lifecycle.current.startedAt,
      endedAt: new Date().toISOString(),
      end,
      reconciled: facts.reconciled,
      reconciliationPending: pending,
    };
    doc.lifecycle.current = null;
  }, BACKGROUND_CONTEXT);
}
