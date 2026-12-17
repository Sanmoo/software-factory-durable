import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { SqliteDatabase } from '@earendil-works/chord/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node';
import type { JsonValue } from '@earendil-works/chord';
import type { Cursor, DocumentRecord, JsonObject } from '@earendil-works/pi-durable';
import type { QuestionView } from '../types.js';
import { CURRENT_SQLITE_SCHEMA_VERSION, SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { controlStorageCompatibility } from '../../contracts/index.js';
import { unsettledExecutions, type SettlementFacts } from '../rules/quiescence.js';
import { triageSettlement, type TriageSettlement, type TriageSettlementFacts } from '../rules/triage-settlement.js';
import { currentQuestion, currentWork, type AskedQuestion } from '../rules/divergence-records.js';
import {
  strandedJiraComments,
  movedClaimComments,
  movedQuestionComments,
  refusalsOneToTwo,
  type ClaimComments,
  type QuestionComments,
  type StoredJiraComment,
} from '../rules/conversation-records.js';
import { movedCardComments, movedCardRefusals, type CardComments, type CardRefusal, type StoredCardComment } from '../rules/card-comment-records.js';

/**
 * Ticket 33 (spec §11.4): the Control storage FORMATS this release knows, read through the public Pi Durable Storage contract.
 * A format is the Pi Durable SQLite schema plus the exact version of every Factory document kind; the registry of Pi Durable tasks is
 * empty in every format (this MVP defines no task), so any persisted task is incompatible. Format 2 adds the storage identity and the
 * controller lifecycle to the installation document. Nothing here writes: an older Pi Durable schema is never opened (its open would
 * migrate it implicitly) and an older Factory document is never adopted lazily.
 */
export const currentFormat = controlStorageCompatibility.format;
/**
 * Format → document kind → version. Jira ticket 02: format 3 differs from format 2 only by `factory.installation` v3 (its format identity) and the
 * Jira kinds, so a format-2 release refuses a storage that may hold Jira-origin state. Triage: format 4 differs from format 3 only by
 * `factory.installation` v4 and the Triage request kinds, so a release that knows no Triage refuses it. Format 4 is still open while Triage is
 * integrated: a later ticket adds its new kinds to the contract's `documents` (format 4 only); a kind absent from the detected format makes the
 * storage mixed.
 */
export type FormatTable = Record<number, Record<string, number>>;
const questionOne = { 'factory.question': 1 };
const refusalOne = { 'factory.admission-refusal': 1 };
/** The Jira comment document of formats 3 to 8, retired by factory-storage-8-to-9 once each comment moved onto its artifact. */
const jiraCommentOne = { 'factory.jira-comment': 1 };
const original = { 'factory.request': 1, 'factory.ticket-index': 1, 'factory.work': 1, 'factory.slots': 1, 'factory.question': 1 };
/**
 * The document kinds the current format declares besides the Retro ones. Formats 4 to 9 know no Retro at all, so their matrix never inherits
 * `factory.retro`; only the current format adds them.
 */
const { 'factory.retro': _retro, 'factory.retro-index': _retroIndex, ...documentsBeforeRetro } = controlStorageCompatibility.documents;
const formats: FormatTable = {
  1: { 'factory.installation': 1, ...original },
  2: { 'factory.installation': 2, ...original },
  3: { 'factory.installation': 3, ...original, 'factory.jira-impediment': 1, 'factory.jira-comment': 1, 'factory.jira-link': 1 },
  // Format 5 differs from format 4 only by `factory.installation` v5 and the Slots as one record per Sandbox adapter (`factory.slots` v2);
  // format 6 differs from format 5 only by `factory.installation` v6 and `factory.work` v2 (Dependency evaluations in the current record);
  // format 7 differs from format 6 only by `factory.installation` v7 and `factory.work` v3 (access evidence as neutral text); format 8 differs
  // from format 7 only by `factory.installation` v8, `factory.work` v4 and `factory.question` v2 (no divergence waits for a Question).
  4: {
    ...documentsBeforeRetro,
    ...questionOne,
    ...refusalOne,
    ...jiraCommentOne,
    'factory.installation': 4,
    'factory.slots': 1,
    'factory.work': 1,
  },
  5: { ...documentsBeforeRetro, ...questionOne, ...refusalOne, ...jiraCommentOne, 'factory.installation': 5, 'factory.work': 1 },
  6: { ...documentsBeforeRetro, ...questionOne, ...refusalOne, ...jiraCommentOne, 'factory.installation': 6, 'factory.work': 2 },
  7: { ...documentsBeforeRetro, ...questionOne, ...refusalOne, ...jiraCommentOne, 'factory.installation': 7, 'factory.work': 3 },
  // Format 9 differs from format 8 only by `factory.installation` v9, `factory.work` v5, `factory.question` v3 and `factory.admission-refusal`
  // v2 (the conversation seam's publication states), and by no `factory.jira-comment` (each comment moved onto its artifact).
  8: { ...documentsBeforeRetro, ...refusalOne, ...jiraCommentOne, 'factory.installation': 8, 'factory.work': 4, 'factory.question': 2 },
  // Format 10 adds the Retro documents to format 9; their kinds are declared in the contract the release manifest publishes, with the rest.
  9: { ...documentsBeforeRetro, 'factory.installation': 9 },
  [currentFormat]: { ...controlStorageCompatibility.documents },
};
/** Every format this release knows. A test derives from it the table of a release that knew fewer formats. */
export const knownFormats: Readonly<FormatTable> = formats;
/** Supported migrations: explicit, whole-storage, one Session commit each (a path of several is still applied in ONE commit, see `migrationPath`). */
export const supportedMigrations = [
  {
    id: 'factory-storage-1-to-2',
    from: 1,
    to: 2,
    changes:
      'factory.installation v1 → v2: adds the storage format identity, the migration record and the controller lifecycle (clean-stop evidence); every other document is kept byte-for-byte.',
  },
  {
    id: 'factory-storage-2-to-3',
    from: 2,
    to: 3,
    changes:
      'factory.installation v2 → v3: the storage format identity becomes 3 (a format-2 release refuses it); pause, history, migration records and lifecycle are kept; every other document is kept byte-for-byte; nothing is published.',
  },
  {
    id: 'factory-storage-3-to-4',
    from: 3,
    to: 4,
    changes:
      'factory.installation v3 → v4: the storage format identity becomes 4 (a release that knows no Triage refuses it); pause, history, migration records and lifecycle are kept; every other document is kept byte-for-byte; no Triage request is created and nothing is published.',
  },
  {
    id: 'factory-storage-4-to-5',
    from: 4,
    to: 5,
    changes:
      'factory.installation v4 → v5: the storage format identity becomes 5; the installation-wide factory.slots v1 record is retired (refused while it holds a Slot) and each Sandbox adapter gets its own factory.slots v2 record at its next start; no Execution is given an adapter; every other document is kept byte-for-byte.',
  },
  {
    id: 'factory-storage-5-to-6',
    from: 5,
    to: 6,
    changes:
      "factory.installation v5 → v6 and factory.work v1 → v2: the storage format identity becomes 6; every Work is rewritten with its Dependency evaluation in the current record (the whole GitHub graph, its cycles and shared nodes dropped; each direct Dependency, reason and Base named by index key and label; a blocker's reason becomes its code); every other document is kept byte-for-byte.",
  },
  {
    id: 'factory-storage-6-to-7',
    from: 6,
    to: 7,
    changes:
      'factory.installation v6 → v7 and factory.work v2 → v3: the storage format identity becomes 7; every Work is rewritten with the GitHub principals of its Dependency evaluation as access evidence (a label and a description in text); every other document is kept byte-for-byte.',
  },
  {
    id: 'factory-storage-7-to-8',
    from: 7,
    to: 8,
    changes:
      'factory.installation v7 → v8, factory.work v3 → v4 and factory.question v1 → v2: the storage format identity becomes 8; every open divergence Question is withdrawn and its Work goes on without the answer (a human change is incorporated, a lost commit blocks the Work until it is pushed back); a discard already authorized is honoured until it ends; answers, authorizations and history are kept; every other document is kept byte-for-byte.',
  },
  {
    id: 'factory-storage-8-to-9',
    from: 8,
    to: 9,
    changes:
      "factory.installation v8 → v9, factory.work v4 → v5, factory.question v2 → v3 and factory.admission-refusal v1 → v2: the storage format identity becomes 9; every Work is rewritten with the publication of its Claim, Notices, replies to /factory commands and Incorporation reports in the conversation seam's states, every Question with its own, and the refusal record with its Notices' (a comment in doubt, or a Question a complete read did not show, becomes uncertain, so the next read decides it; its reference, wait, comment and code are kept, and its known failures, GitHub's own waits aside, become its failures; a refused one is sent again after the wait, never abandoned); the Jira comment of each Jira Work's Claim moves from factory.jira-comment onto the Claim, with its short reference, state, unsuccessful attempts, wait and diagnosis, and the Jira comment of each Jira Question onto the Question, keeping the Question's short reference and publication instant; the Jira comments of each Jira Work's Notices and Incorporation reports move onto them, those of the replies to its Card's /factory comments and of its delivery notice become the Work's Card replies and Delivery report, and those of the refused Cards' impediment notices become their Notices in the refusal record (one record per refused Card, with the impediment its latest evaluation tells), each with its reference, state, unsuccessful attempts, wait and diagnosis; the installation-wide short reference counters move from factory.jira-comment to the installation and continue from their value; factory.jira-comment is then retired, with the published or withdrawn comments of artifacts the storage no longer holds, and the migration is refused while such a comment is unresolved; nothing is published nor withdrawn; every other document is kept byte-for-byte.",
  },
  {
    id: 'factory-storage-9-to-10',
    from: 9,
    to: 10,
    changes:
      'factory.installation v9 → v10: the storage format identity becomes 10 (a release that knows no Retro refuses it); the Retro documents are added by this format and none is created by the migration; every other document is kept byte-for-byte.',
  },
] as const;
export type SupportedMigration = (typeof supportedMigrations)[number];
/**
 * The explicit chain of supported migrations from `from` to `to` (each step's `to` is the next step's `from`), or null when none exists. Format 1
 * reaches 4 only through the existing 1→2 step followed by 2→3 and 3→4; nothing is skipped or invented.
 */
export function migrationPath(from: number, to: number, available: readonly { id: string; from: number; to: number }[] = supportedMigrations) {
  const path: { id: string; from: number; to: number }[] = [];
  for (let at = from; at !== to;) {
    const step = available.find(item => item.from === at && item.to > at && item.to <= to);
    if (!step) return null;
    path.push(step);
    at = step.to;
  }
  return path.length ? path : null;
}
/** The id an operator requests for a path: one step's id, or the step ids in order joined by commas. */
export const migrationPathId = (path: readonly { id: string }[]) => path.map(step => step.id).join(',');

/**
 * Pure format decision (Jira ticket 02): the installation version names the format; every other document kind must exist in that format at
 * exactly its version (a kind another format defines but this one does not, or another version, is STORAGE_FORMAT_MIXED).
 */
export function decideFormat(installationVersion: number | null, versions: Record<string, Record<string, number>>, table: FormatTable = formats) {
  const found =
    installationVersion === null ? undefined : Object.entries(table).find(([, kinds]) => kinds['factory.installation'] === installationVersion)?.[0];
  const format = found === undefined ? null : Number(found);
  const problems: StorageProblem[] = format === null ? [] : mixedFormatProblems(format, versions, table);
  return { format, problems };
}
/** The documents whose kind belongs to some format but whose version does not belong to `format`. */
function mixedFormatProblems(format: number, versions: Record<string, Record<string, number>>, table: FormatTable) {
  const problems: StorageProblem[] = [];
  for (const [kind, entry] of Object.entries(versions)) {
    if (!Object.values(table).some(kinds => kind in kinds)) continue; // Unknown kinds are reported as STORAGE_DOCUMENT_UNKNOWN.
    for (const version of Object.keys(entry))
      if (table[format]![kind] !== Number(version)) {
        problems.push({
          code: 'STORAGE_FORMAT_MIXED',
          detail:
            table[format]![kind] === undefined ? `${kind} is not part of format ${format}.` : `${kind} version ${version} does not belong to format ${format}.`,
        });
      }
  }
  return problems;
}
export const durableSchemaVersion = CURRENT_SQLITE_SCHEMA_VERSION;

export type StorageProblem = {
  code:
    | 'STORAGE_BACKEND_INCOMPATIBLE'
    | 'STORAGE_DOCUMENT_UNKNOWN'
    | 'STORAGE_DOCUMENT_VERSION_UNSUPPORTED'
    | 'STORAGE_FORMAT_MIXED'
    | 'STORAGE_REGISTRY_INCOMPATIBLE'
    | 'STORAGE_UNREADABLE'
    | 'STORAGE_NOT_FACTORY'
    | 'STORAGE_INSTALLATION_MISSING';
  detail: string;
};
export type StorageInspection =
  | { kind: 'absent' }
  | {
      kind: 'storage';
      backend: { durableSchema: number | null; supported: number; sqliteVersion: string | null };
      /** Detected Factory format (null: not determinable, see problems). Empty storage (no document yet) is format null and compatible. */
      format: number | null;
      current: number;
      documents: Record<string, { count: number; versions: Record<string, number> }>;
      tasks: { count: number; kinds: string[] };
      problems: StorageProblem[];
      /** Installation facts, when the installation document is readable at a known version. */
      installation: {
        paused: boolean;
        migrations: unknown[];
        lifecycle: { current: unknown; last: unknown } | null;
        /** Canonical form of the installation fields every migration preserves (pause and history). */
        preservedCanonical: string;
      } | null;
      /**
       * Domain counts kept by any migration (ids, queues, Questions, reservations), and the digest of every preserved document; a Work is
       * digested and counted in its current record, and so is a Question, so the rewrites of factory-storage-5-to-6, 6-to-7 and 7-to-8 keep them.
       */
      preserved: { works: number; questions: { open: number; answered: number }; heldSlots: number; requests: number; sessions: number; digest: string } | null;
      /** Digest of EVERY document in full (lifecycle and migration records included): any write changes it. */
      stateDigest: string | null;
      /**
       * Durable activity evidence: Executions not settled (see rules/quiescence), Slots held, and the unresolved Jira comments of format 8
       * that move onto no artifact (they block factory-storage-8-to-9, which retires their document).
       */
      activity: { unsettled: string[]; heldSlots: number; jiraComments: number };
      /**
       * The Triage requests by situation, the units of Triage capacity held and the attempts holding them.
       * Metadata only (states and how attempts ended); all zero in a storage without Triage requests.
       */
      triage: TriageSettlement;
      /** What is needed before an operational open: nothing, an explicitly requested supported migration, or it is refused. */
      operational: 'ready' | 'migration-required' | 'incompatible';
    };

const canonical = (value: JsonValue | undefined): string =>
  value === null || typeof value !== 'object'
    ? JSON.stringify(value ?? null)
    : Array.isArray(value)
      ? `[${value.map(canonical).join(',')}]`
      : `{${Object.keys(value)
          .sort()
          .map(key => `${JSON.stringify(key)}:${canonical((value as JsonObject)[key])}`)
          .join(',')}}`;
/** Installation fields every migration preserves (the additions of format 2 and the format identity excluded). */
const preservedInstallation = (value: JsonObject) => ({ paused: value.paused ?? null, history: value.history ?? null });
export const preservedCanonical = (value: JsonObject) => canonical(preservedInstallation(value) as JsonObject);

/**
 * The Pi Durable schema version, `fresh` only for a provably empty database (no table at all), `foreign` for any other database without
 * the schema table and `unreadable` for any read error: neither is ever opened (SqliteStorage.open would create or migrate it).
 */
async function durableSchema(database: SqliteDatabase): Promise<number | 'fresh' | 'foreign' | 'unreadable'> {
  try {
    const tables = await database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table', 'view', 'index', 'trigger')");
    if (tables.length === 0) return 'fresh';
    if (!tables.some(table => table.name === 'durable_schema')) return 'foreign';
    const row = await database.get<{ version: number }>('SELECT version FROM durable_schema WHERE singleton = 1');
    return row && Number.isSafeInteger(row.version) ? row.version : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * What a preserved line reads of the other documents: the Questions (a Work's 7→8 conversion reads its divergence Question), and the Jira
 * comments that `factory-storage-8-to-9` moves onto their Works and Questions, of their Claims, Questions and other artifacts (`moved`: the
 * effect ids of every comment that leaves the Jira comment document, the refused Cards' too).
 */
export type Neighbours = {
  asked: AskedQuestion;
  claimComments: ClaimComments;
  questionComments: QuestionComments;
  cardComments: CardComments;
  moved: ReadonlySet<string>;
};
/**
 * The Jira comments of Claims that move onto their Works, from the stored Jira comment document and the Works stored before the seam that
 * hold a Claim (`claimed`).
 */
export function claimMove(jiraComments: JsonObject | null, claimed: ReadonlySet<string>): Pick<Neighbours, 'claimComments' | 'moved'> {
  const effects = Object.values((jiraComments?.effects ?? {}) as Record<string, StoredJiraComment>);
  const moved = movedClaimComments(effects, claimed);
  return { claimComments: workId => moved.get(workId), moved: new Set([...moved.values()].map(effect => effect.effectId)) };
}
/** The Jira comments of Questions that move onto their Questions, from the stored Jira comment document and the effect ids they name. */
export function questionMove(
  jiraComments: JsonObject | null,
  named: ReadonlySet<string>,
): Pick<Neighbours, 'questionComments'> & { moved: ReadonlySet<string> } {
  const effects = Object.values((jiraComments?.effects ?? {}) as Record<string, StoredJiraComment>);
  const moved = movedQuestionComments(effects, named);
  return { questionComments: effectId => moved.get(effectId), moved: new Set(moved.keys()) };
}
/** The Jira comment a Question stored before the seam names: the one that may move onto it. */
export const namedQuestionComment = (kind: string, version: number, value: JsonObject): string | null => {
  const question = kind === 'factory.question' && version <= 2 ? (value.question as { jira?: { effectId?: string } } | null) : null;
  return question?.jira?.effectId ?? null;
};
/** Everything `factory-storage-8-to-9` moves out of the Jira comment document, together. */
export const jiraMoves = (
  claims: Pick<Neighbours, 'claimComments' | 'moved'>,
  asked: ReturnType<typeof questionMove>,
  cards: Pick<ReturnType<typeof cardMove>, 'cardComments' | 'moved'>,
) => ({
  claimComments: claims.claimComments,
  questionComments: asked.questionComments,
  cardComments: cards.cardComments,
  moved: new Set([...claims.moved, ...asked.moved, ...cards.moved]),
});
/**
 * The other Jira comments that move out of the Jira comment document: those of the Works stored before the seam (`works`, by id) onto their
 * Notices, reports, replies and Delivery report, and the refused Cards' Notices onto the admission refusal record (`cards`), each Card with the
 * impediment its stored evaluation (`impediments`: `factory.jira-impediment`) still tells.
 */
export function cardMove(
  jiraComments: JsonObject | null,
  works: ReadonlyMap<string, JsonObject>,
  impediments: JsonObject | null,
): { cardComments: CardComments; cards: Record<string, CardRefusal>; moved: ReadonlySet<string> } {
  const effects = Object.values((jiraComments?.effects ?? {}) as Record<string, StoredCardComment>);
  const byWork = movedCardComments(effects, works as ReadonlyMap<string, never>);
  const cards = movedCardRefusals(effects, (impediments?.tickets ?? {}) as never);
  const moved = [
    ...[...byWork.values()].flat().map(effect => effect.effectId),
    ...Object.values(cards).flatMap(card => card.notices.map(notice => notice.noticeId as string)),
  ];
  return { cardComments: workId => byWork.get(workId), cards, moved: new Set(moved) };
}
/** A Work stored before the seam: the one the Jira comments of its Card may move onto. */
export const movableWork = (kind: string, version: number, value: JsonObject): JsonObject | null =>
  kind === 'factory.work' && version <= 4 ? ((value.work as JsonObject | null) ?? null) : null;
/** The Works stored before the seam that hold a Claim: the ones a Claim's Jira comment may move onto. */
export const claimedWork = (kind: string, version: number, value: JsonObject): string | null => {
  const work = kind === 'factory.work' && version <= 4 ? (value.work as JsonObject | null) : null;
  return work?.claim ? (work.work_id as string) : null;
};
/**
 * What the digest reads across the documents of a storage, seen one by one: the Claims' and the Questions' Jira comments that move onto them, and the
 * short references, counted by the installation or, before format 9, by the Jira comment document (one counter, wherever it is stored).
 */
function acrossDocuments() {
  const references: JsonObject = {};
  let jiraComments: JsonObject | null = null;
  const claimed = new Set<string>();
  const named = new Set<string>();
  const card = { works: new Map<string, JsonObject>(), impediments: null as JsonObject | null, refused: {} as JsonObject };
  return {
    see(kind: string, version: number, value: JsonObject) {
      const comment = namedQuestionComment(kind, version, value);
      if (comment) named.add(comment);
      if (kind === 'factory.installation') Object.assign(references, value.references ?? {});
      if (kind === 'factory.jira-comment') jiraComments = value;
      if (kind === 'factory.jira-comment') Object.assign(references, value.sequences ?? {});
      const work = claimedWork(kind, version, value);
      if (work) claimed.add(work);
      seeCards(card, kind, version, value);
    },
    moves() {
      const cards = cardMove(jiraComments, card.works, card.impediments);
      Object.assign(card.refused, cards.cards);
      return jiraMoves(claimMove(jiraComments, claimed), questionMove(jiraComments, named), cards);
    },
    /** The unresolved Jira comments that move onto no artifact (`moved`: what `moves` moves). */
    stranded: (moved: ReadonlySet<string>) => Object.keys(strandedJiraComments(jiraComments, moved)).length,
    referencesLine: () => `references:${canonical(references)}\n`,
    /** The refused Cards, held by the admission refusal record or, before format 9, by the Jira comment document (read after `moves`). */
    cardsLine: () => `refused-cards:${canonical(card.refused)}\n`,
  };
}
/** What the Cards' comments move reads of one document: the Works before the seam, the Cards' evaluations, the refused Cards recorded. */
function seeCards(
  card: { works: Map<string, JsonObject>; impediments: JsonObject | null; refused: JsonObject },
  kind: string,
  version: number,
  value: JsonObject,
) {
  const work = movableWork(kind, version, value);
  if (work) card.works.set(work.work_id as string, work);
  if (kind === 'factory.jira-impediment') card.impediments = value;
  if (kind === 'factory.admission-refusal') Object.assign(card.refused, value.cards ?? {});
}
/**
 * A preserved document as the digest reads it; a Work and a Question in their current record (the migrations that rewrite them keep it), a
 * Work converted with the documents stored next to it, and of the Jira comment document only what neither moves out of it nor leaves with it.
 */
const preservedLine = (kind: string, key: string | undefined, version: number, value: JsonObject, neighbours: Neighbours) => {
  const current = currentRecords[kind];
  // A refusal record without a refused Ticket is no line: factory-storage-8-to-9 writes one to hold the refused Cards.
  if (kind === 'factory.admission-refusal' && !Object.keys((value.tickets as JsonObject | undefined) ?? {}).length) return '';
  if (current) return `${kind}:${key ?? ''}:${canonical(current(version, value, neighbours))}\n`;
  if (kind !== 'factory.jira-comment') return `${kind}:${key ?? ''}:${version}:${canonical(value)}\n`;
  // factory-storage-8-to-9 retires it: only a comment it could not move nor drop (which refuses the migration) is a line.
  const stranded = strandedJiraComments(value, neighbours.moved);
  return Object.keys(stranded).length ? `${kind}:${key ?? ''}:${version}:${canonical(stranded as unknown as JsonObject)}\n` : '';
};
/** The kinds the digest compares in their current record, without their version: the migrations that rewrite them keep that record. */
const currentRecords: Record<string, (version: number, value: JsonObject, neighbours: Neighbours) => JsonObject> = {
  'factory.work': (version, value, neighbours) => currentWork(version, value, neighbours.asked, neighbours.claimComments, neighbours.cardComments),
  'factory.question': (version, value, neighbours) => currentQuestion(version, value, neighbours.questionComments),
  // The refused Cards are compared on a line of their own, wherever they are stored.
  'factory.admission-refusal': (version, value) => {
    const { cards: _cards, ...tickets } = version === 1 ? refusalsOneToTwo(value) : value;
    return tickets;
  },
};
/** Open and answered Questions, counted in their current record as the digest reads them: one factory-storage-7-to-8 withdraws is not open. */
const questionCounts = (stored: readonly JsonObject[]) => {
  const states = stored.map(value => (value.question as JsonObject | null)?.state);
  return { open: states.filter(state => state === 'open').length, answered: states.filter(state => state === 'answered').length };
};
/** The stored Questions, in their current record, by id: what a Work's conversion reads of them. */
export const askedQuestions = (stored: readonly JsonObject[]): AskedQuestion => {
  const questions = stored.flatMap(value => (value.question ? [value.question as unknown as QuestionView] : []));
  const byId = new Map(questions.map(question => [question.questionId, question]));
  return questionId => byId.get(questionId);
};

const empty = {
  format: null,
  documents: {},
  tasks: { count: 0, kinds: [] },
  installation: null,
  preserved: null,
  stateDigest: null,
  activity: { unsettled: [], heldSlots: 0, jiraComments: 0 },
  triage: triageSettlement([]),
};
/** The settlement facts of a stored Triage request (none for any other document): its state and its attempts, never its content. */
const triageRequestFacts = (kind: string, value: JsonObject): TriageSettlementFacts[] =>
  kind === 'factory.triage-request' && value.request ? [value.request as unknown as TriageSettlementFacts] : [];
/** Examines an open database. `storage` is returned only when the Pi Durable schema is exactly the supported one (opening never migrates). */
export async function examine(
  database: SqliteDatabase,
  options: { create: boolean; known: FormatTable },
): Promise<{ inspection: Extract<StorageInspection, { kind: 'storage' }>; storage?: SqliteStorage }> {
  const table = options.known;
  const found = await durableSchema(database);
  const schema = typeof found === 'number' ? found : null;
  const sqlite = await database.get<{ version: string }>('SELECT sqlite_version() AS version').then(
    row => row?.version ?? null,
    () => null,
  );
  const base = { backend: { durableSchema: schema, supported: durableSchemaVersion, sqliteVersion: sqlite }, current: currentFormat };
  // A provably empty database: compatible; only an operational open creates its schema.
  if (found === 'fresh' && !options.create) return { inspection: { kind: 'storage', ...base, ...empty, operational: 'ready', problems: [] } };
  if (found === 'foreign' || found === 'unreadable') {
    return {
      inspection: {
        kind: 'storage',
        ...base,
        ...empty,
        operational: 'incompatible',
        problems: [
          found === 'foreign'
            ? {
                code: 'STORAGE_NOT_FACTORY',
                detail: 'A non-empty SQLite database without the Pi Durable schema: not a Control storage; nothing is created in it.',
              }
            : { code: 'STORAGE_UNREADABLE', detail: 'The Pi Durable schema version could not be read; the storage is not opened.' },
        ],
      },
    };
  }
  if (schema !== null && schema !== durableSchemaVersion) {
    return {
      inspection: {
        kind: 'storage',
        ...base,
        ...empty,
        operational: 'incompatible',
        problems: [
          {
            code: 'STORAGE_BACKEND_INCOMPATIBLE',
            detail: `Pi Durable SQLite schema ${schema}; this release supports exactly ${durableSchemaVersion} and migrates no backend schema.`,
          },
        ],
      },
    };
  }
  const storage = await SqliteStorage.open(database);
  const documents: Record<string, { count: number; versions: Record<string, number> }> = {};
  const problems: StorageProblem[] = [];
  const digest = createHash('sha256');
  const full = createHash('sha256');
  const workFacts: SettlementFacts[] = [];
  const triageFacts: TriageSettlementFacts[] = [];
  let installation: Extract<StorageInspection, { kind: 'storage' }>['installation'] = null;
  const counts = { works: 0, open: 0, answered: 0, heldSlots: 0, requests: 0, sessions: 0 };
  let installationVersion: number | null = null;
  // In scan order, read once every Question is known: a Work's line reads its divergence Question.
  const lines: ((neighbours: Neighbours) => string)[] = [];
  const storedQuestions: JsonObject[] = [];
  const across = acrossDocuments();
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanDocuments({ scope: { kind: 'session' }, at: 'current' }, 200, cursor, BACKGROUND_CONTEXT);
    for (const record of page.items as DocumentRecord[]) {
      const stored = await storage.document(record.id, 'current', BACKGROUND_CONTEXT);
      if (!stored) {
        problems.push({ code: 'STORAGE_UNREADABLE', detail: `Document ${record.kind} ${record.key ?? ''} could not be read.` });
        continue;
      }
      const entry = (documents[record.kind] ??= { count: 0, versions: {} });
      entry.count++;
      entry.versions[String(stored.version)] = (entry.versions[String(stored.version)] ?? 0) + 1;
      const known = Object.entries(table)
        .filter(([, kinds]) => kinds[record.kind] === stored.version)
        .map(([format]) => Number(format));
      if (!Object.values(table).some(kinds => record.kind in kinds))
        problems.push({ code: 'STORAGE_DOCUMENT_UNKNOWN', detail: `Document kind ${record.kind} is not defined by any known format.` });
      else if (known.length === 0)
        problems.push({ code: 'STORAGE_DOCUMENT_VERSION_UNSUPPORTED', detail: `${record.kind} version ${stored.version} is not part of any known format.` });
      const value = stored.value;
      full.update(`${record.kind}:${record.key ?? ''}:${stored.version}:${canonical(value)}\n`);
      if (record.kind === 'factory.slots') {
        // Format 5 keeps one record per adapter and retires format 4's single one: the held Slots, not the records, are what a migration keeps.
        counts.heldSlots += Object.keys((value.held as JsonObject | undefined) ?? {}).length;
      } else if (record.kind === 'factory.installation') {
        installationVersion = stored.version;
        const lifecycle = value.lifecycle as { current: unknown; last: unknown } | undefined;
        installation = {
          paused: value.paused === true,
          migrations: ((value.storage as JsonObject | undefined)?.migrations as unknown[] | undefined) ?? [],
          lifecycle: lifecycle ?? null,
          preservedCanonical: preservedCanonical(value),
        };
        lines.push(() => `installation:${canonical(preservedInstallation(value))}\n`);
      } else lines.push(neighbours => preservedLine(record.kind, record.key, stored.version, value, neighbours));
      across.see(record.kind, stored.version, value);
      if (record.kind === 'factory.work' && value.work) {
        counts.works++;
        workFacts.push(value.work as SettlementFacts);
        // A preserved Builder session (ticket 11) that a later activation may continue when compatible, or replace with a recorded reason.
        if ((((value.work as JsonObject).execution as JsonObject | null)?.end as JsonObject | null)?.session) counts.sessions++;
      }
      if (record.kind === 'factory.request' && value.receipt) counts.requests++;
      triageFacts.push(...triageRequestFacts(record.kind, value));
      if (record.kind === 'factory.question') storedQuestions.push(currentQuestion(stored.version, value));
    }
    cursor = page.next;
  } while (cursor !== undefined);
  const neighbours = { asked: askedQuestions(storedQuestions), ...across.moves() };
  const stranded = across.stranded(neighbours.moved);
  for (const line of lines) digest.update(line(neighbours));
  digest.update(across.referencesLine());
  digest.update(across.cardsLine());
  Object.assign(counts, questionCounts(storedQuestions));
  const decided = decideFormat(installationVersion, Object.fromEntries(Object.entries(documents).map(([kind, entry]) => [kind, entry.versions])), table);
  const detected = decided.format;
  problems.push(...decided.problems);
  // Factory documents without the installation document: never adopted, never completed by a lazily created installation.
  if (installationVersion === null && Object.keys(documents).length > 0) {
    problems.push({ code: 'STORAGE_INSTALLATION_MISSING', detail: 'Factory documents exist without the installation document; the storage is not adopted.' });
  }
  const tasks = await storage.scanTasks({}, 100, undefined, BACKGROUND_CONTEXT);
  const taskKinds = [...new Set(tasks.items.map(task => String((task as { kind?: unknown }).kind)))].sort();
  if (tasks.items.length > 0)
    problems.push({
      code: 'STORAGE_REGISTRY_INCOMPATIBLE',
      detail: `Persisted Pi Durable task kinds ${taskKinds.join(', ')}; this release registers no task definition.`,
    });
  const operational =
    problems.length > 0
      ? 'incompatible'
      : detected === null || detected === currentFormat
        ? 'ready'
        : migrationPath(detected, currentFormat)
          ? 'migration-required'
          : 'incompatible';
  return {
    storage,
    inspection: {
      kind: 'storage',
      ...base,
      format: detected,
      documents,
      tasks: { count: tasks.items.length, kinds: taskKinds },
      problems,
      installation,
      preserved: {
        works: counts.works,
        questions: { open: counts.open, answered: counts.answered },
        heldSlots: counts.heldSlots,
        requests: counts.requests,
        sessions: counts.sessions,
        digest: digest.digest('hex'),
      },
      stateDigest: full.digest('hex'),
      activity: { unsettled: unsettledExecutions(workFacts), heldSlots: counts.heldSlots, jiraComments: stranded },
      triage: triageSettlement(triageFacts),
      operational,
    },
  };
}

/** The stored documents of one kind, each at its stored version (read-only; the caller holds the flock). */
export async function storedDocuments(storagePath: string, kind: string): Promise<{ key: string; version: number; value: JsonObject }[]> {
  const storage = await SqliteStorage.open(await openNodeSqliteDatabase(storagePath));
  try {
    const documents: { key: string; version: number; value: JsonObject }[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanDocuments({ scope: { kind: 'session' }, at: 'current', kind }, 200, cursor, BACKGROUND_CONTEXT);
      for (const record of page.items as DocumentRecord[]) {
        const stored = record.key === undefined ? null : await storage.document(record.id, 'current', BACKGROUND_CONTEXT);
        if (stored) documents.push({ key: record.key!, version: stored.version, value: stored.value });
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return documents;
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}
/** The stored value of one singleton document kind, read-only; null when the storage has none. */
export async function storedSingleton(storagePath: string, kind: string): Promise<JsonObject | null> {
  const storage = await SqliteStorage.open(await openNodeSqliteDatabase(storagePath));
  try {
    const page = await storage.scanDocuments({ scope: { kind: 'session' }, at: 'current', kind }, 200, undefined, BACKGROUND_CONTEXT);
    const record = (page.items as DocumentRecord[]).find(item => item.key === undefined);
    return record ? ((await storage.document(record.id, 'current', BACKGROUND_CONTEXT))?.value ?? null) : null;
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}
/** The keys of the stored documents of one family kind, read-only: what a migration that rewrites each of them must read. */
export const storedKeys = async (storagePath: string, kind: string) => (await storedDocuments(storagePath, kind)).map(item => item.key);

/**
 * Read-only compatibility inspection of the canonical Control storage (ticket 33). The caller must hold the canonical-storage flock, as
 * for any open. Never creates the storage, never migrates the Pi Durable schema, never writes a document. `known` is the format table the
 * storage is read with: this release's by default; a narrower one shows what a release that knew fewer formats finds in the same storage.
 */
export async function inspectStorage(storagePath: string, known: FormatTable = formats): Promise<StorageInspection> {
  try {
    await lstat(storagePath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return { kind: 'absent' };
    throw error;
  }
  const database = await openNodeSqliteDatabase(storagePath);
  try {
    const { inspection, storage } = await examine(database, { create: false, known });
    if (storage) await storage.close(BACKGROUND_CONTEXT);
    else await database.close();
    return inspection;
  } catch (error) {
    await database.close().catch(() => {
      // The error of the examination is the one thrown; a close that fails too adds nothing to it.
    });
    throw error;
  }
}
