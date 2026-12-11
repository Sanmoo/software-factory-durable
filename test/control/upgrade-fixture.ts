import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node';
import { createSession, defineDoc, defineDocFamily, type Cursor, type DocumentRecord, type JsonObject } from '@earendil-works/pi-durable';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { openControl } from '../../src/control/index.js';
import { openStore } from '../../src/control/durable/store.js';
import { recordRunStart } from '../../src/control/durable/migration.js';
import type { Control, ControlReceipt, AdapterExecutionPorts, ListView, ShowView } from '../../src/control/types.js';
import type { WorkerQuestion } from '../../src/workers/index.js';
import { dependencyPrincipal, githubDoubles, lambdaSandbox, manualClock, remoteIssue, scope, type Remote, writtenContext } from './doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow-level fixture (ticket 33): a REAL Control + Pi Durable + SQLite storage holding a Work whose Builder asked a Question (open, published),
// produced through the public Control boundaries with doubled GitHub/Sandbox/Workers/credentials, paused and stopped cleanly. `writeFormatOne`
// re-expresses that exact state as a pre-ticket-33 (format 1) storage: every document value is copied unchanged through the public Pi Durable
// API with version-1 definitions; the installation keeps only its format-1 fields. NOT evidence of a real VM, worker, model or GitHub.
export const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000033';
const sha = (question: string, context: string) => createHash('sha256').update(JSON.stringify({ question, context })).digest('hex');

function ports(world: Remote, cessation: boolean, live = false): AdapterExecutionPorts {
  let asked = false;
  return {
    builder: { skillPack: 'factory-skills-v2', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: 1,
        configuration: { schemaVersion: 1 },
        sandbox: {
          ...lambdaSandbox(world),
          async prepare(input) {
            return {
              status: 'success',
              environment: `env-${'c'.repeat(64)}` as never,
              seeds: [{ name: 'factory/skill-pack/factory-skills-v2', manifestSha256: 'f'.repeat(64), reused: false }],
              checkout: {
                path: '/workspace/checkout',
                repository: input.checkout.repository,
                repositoryId: input.checkout.repositoryId,
                base: 'main',
                branch: input.checkout.branch,
                baseCommit: 'a'.repeat(40),
                origin: 'https://github.com/acme/project.git',
                reused: false,
                preparedAt: new Date().toISOString(),
              },
            };
          },
          async start() {
            return { status: 'success', boot: 'boot-11111111-2222-4333-8444-555555555555' as never };
          },
          async stop() {
            return cessation
              ? { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' }
              : { status: 'indeterminate', code: 'STOP_UNCONFIRMED', cessationConfirmed: false };
          },
        },
      },
    ],
    credentials: {
      async issue() {
        return {
          delivery: { token: 'synthetic-grant' },
          metadata: {
            role: 'builder',
            purpose: 'builder-start',
            repository: 'acme/project',
            repositoryId: 3,
            installationId: 2,
            permissions: { metadata: 'read', contents: 'read', issues: 'read' },
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      },
      async revoke() {
        return { kind: 'not-attempted', nextStep: 'synthetic' };
      },
    },
    workers: {
      async activate(invocation, _delivery, events) {
        const receipt = { workId: invocation.context.workId, id: '99999999-2222-4333-8444-555555555555' };
        const started = Promise.resolve({
          receipt,
          invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
        });
        // `live`: the activation never ends by itself (a Builder still running when the owner stops).
        let end: (value: { status: 'failure'; code: string }) => void = () => {};
        const completed = live
          ? new Promise<{ status: 'failure'; code: string }>(resolve => {
              end = resolve;
            })
          : started.then(async () => {
              if (asked) return { status: 'success' as const, receipt };
              asked = true;
              const question: WorkerQuestion = {
                questionId,
                question: 'Which file name should the doc use?',
                context: 'Ticket names none.',
                sha256: sha('Which file name should the doc use?', 'Ticket names none.'),
                reference: { workId: invocation.context.workId, id: '77777777-2222-4333-8444-555555555555' },
              };
              const ack = await events!.question!(question);
              return { status: 'question' as const, receipt, question: { ...question, acknowledged: ack.status === 'recorded' } };
            });
        return {
          worker: invocation.context.invocationId,
          started,
          completed,
          close() {
            end({ status: 'failure', code: 'WORKER_EXECUTION_UNCERTAIN' });
          },
        };
      },
      writeReviewContext: writtenContext,
      async deliver(_worker, directive) {
        return { status: directive.kind === 'credential' ? ('delivered' as const) : ('withdrawn' as const) };
      },
    },
  };
}

/** A storage with one Work waiting on a published open Question and a second Work queued behind it; installation paused; clean stop. */
/** `cessation: false`: the boot of the asking Execution is never confirmed ceased (its Slot stays held: an unsettled activity). */
export async function storageWithPendingQuestion(storagePath: string, options: { cessation?: boolean } = {}) {
  const cessation = options.cessation ?? true;
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3), remoteIssue(4)] };
  const github = githubDoubles(remote);
  const time = manualClock();
  const control: Control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    execution: ports(remote, cessation),
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  const show = async () => ((await control.inspect({ kind: 'list' })) as ListView).works.find(work => work.ticket.number === 3);
  await untilHolds(
    'Question published (and the second Work admitted)',
    async () => {
      const work = await show();
      const question = work
        ? ((await control.inspect({ kind: 'show', work_id: work.work_id })) as Extract<ShowView, { kind: 'work' }>).questions[0]
        : undefined;
      if (question?.publication.state === 'published' && (!cessation || ((await control.inspect({ kind: 'list' })) as ListView).works.length === 2))
        return true;
      if (time.isSleeping()) time.advance();
      return false;
    },
    5,
  );
  const pause = (await control.accept({ request_id: 'pause-before-upgrade', operation: 'pause', origin: 'local-cli' })) as ControlReceipt;
  assert.equal(pause.kind, 'durable');
  const list = (await control.inspect({ kind: 'list' })) as ListView;
  stop.abort();
  // Ticket 26: an earlier Execution ended with unconfirmed cessation is not a live activity of THIS stop (its next boot reconciles it).
  assert.deepEqual(await running, { kind: 'clean' });
  const waiting = list.works.find(work => work.ticket.number === 3)!;
  assert.ok(!cessation || waiting.impediments.some(item => item.code === 'QUESTION_PENDING'), 'the fixture holds a pending Question');
  return { list, waiting, remote };
}

const singletons = ['factory.installation', 'factory.ticket-index', 'factory.slots', 'factory.admission-refusal'];
async function documentsOf(storage: SqliteStorage) {
  const result: { kind: string; key?: string; value: JsonObject; version: number }[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanDocuments({ scope: { kind: 'session' }, at: 'current' }, 200, cursor, BACKGROUND_CONTEXT);
    for (const record of page.items as DocumentRecord[]) {
      const stored = (await storage.document(record.id, 'current', BACKGROUND_CONTEXT))!;
      result.push({ kind: record.kind, ...(record.key !== undefined ? { key: record.key } : {}), value: stored.value, version: stored.version });
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return result;
}

/** Every stored document of the storage at `path` (kind, key, version and value), read through the public Pi Durable API. */
export async function storedDocuments(path: string) {
  const storage = await SqliteStorage.open(await openNodeSqliteDatabase(path));
  try {
    return await documentsOf(storage);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

/**
 * The stored bytes of every document that is not the installation: its row and each of its revisions exactly as SQLite holds them (TEXT
 * columns, not re-serialized). Read straight from the Pi Durable tables because "byte for byte" is a claim about what is stored, which a
 * parsed value cannot show.
 */
/** `except`: other kinds left out too (the Slots record factory-storage-4-to-5 retires). */
export function storedBytesExceptInstallation(path: string, except: readonly string[] = []) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    // Pi Durable stores the kind as a JSON string; the installation is told apart after parsing, never by a hand-written encoding.
    const rows = database
      .prepare('SELECT * FROM documents ORDER BY id')
      .all()
      .map(row => ({ ...row, id: row.id as number, kind: JSON.parse(row.kind as string) as string }))
      .filter(row => row.kind !== 'factory.installation' && !except.includes(row.kind));
    const kept = new Set(rows.map(row => row.id));
    const revisions = database
      .prepare('SELECT * FROM document_revisions ORDER BY document_id, seq')
      .all()
      .map(row => ({ ...row }))
      .filter(row => kept.has(row.document_id as number));
    return { rows, revisions };
  } finally {
    database.close();
  }
}

/** The installation document as an older format writes it: format 1 keeps only pause/history; formats 2 to 8 add their storage identity and lifecycle. */
function olderInstallation(value: JsonObject, format: OlderFormat): JsonObject {
  if (format === 1) return { paused: value.paused, history: value.history } as JsonObject;
  const storage = value.storage as JsonObject | undefined;
  return {
    paused: value.paused,
    history: value.history,
    storage: { format, migrations: (storage?.migrations ?? []) as JsonObject[] },
    lifecycle: (value.lifecycle ?? { current: null, last: null }) as JsonObject,
  } as JsonObject;
}

/** Before format 5 an Execution names no Sandbox adapter. */
function withoutAdapter(execution: JsonObject | null | undefined) {
  if (!execution) return execution;
  const { adapter: _adapter, ...older } = execution;
  return older;
}
/** A Work as a format before 5 writes it: no Execution names its adapter. */
const olderWork = (value: JsonObject): JsonObject => {
  const work = value.work as JsonObject | null;
  if (!work) return value;
  const previous = (work.previousExecutions ?? []) as JsonObject[];
  return {
    ...value,
    work: { ...work, execution: withoutAdapter(work.execution as JsonObject | null), previousExecutions: previous.map(withoutAdapter) },
  } as JsonObject;
};
/**
 * A Work as a format before 7 writes it: its Dependency evaluation carries GitHub's principals, the read of the doubled tracker
 * (`dependencyPrincipal`) for each access the adapter wrote. A record that already carries principals (an older source) is kept.
 */
const withPrincipals = (value: JsonObject): JsonObject => {
  const work = value.work as JsonObject | null;
  const dependencies = work?.dependencies as JsonObject | null | undefined;
  const latest = dependencies?.latest as JsonObject | null | undefined;
  if (!work || !dependencies || !latest || !('access' in latest)) return value;
  const { access, ...rest } = latest;
  const principals = (access as JsonObject[]).map(() => dependencyPrincipal);
  return { ...value, work: { ...work, dependencies: { ...dependencies, latest: { ...rest, principals } } } } as JsonObject;
};
type OlderFormat = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
/**
 * Before format 3 there is no Jira comment record, where the short references of Questions (`Q-17`) are numbered: a GitHub Question
 * written then has none.
 */
function beforeJira<T extends { kind: string; value: JsonObject }>(documents: T[], format: OlderFormat): T[] {
  if (format >= 3) return documents;
  return documents
    .filter(item => item.kind !== 'factory.jira-comment')
    .map(item => {
      const question = item.kind === 'factory.question' ? (item.value.question as JsonObject | null) : null;
      if (!question || !('github' in question)) return item;
      const { github: _github, ...rest } = question;
      return { ...item, value: { ...item.value, question: rest } };
    });
}
/** The version of a Work in each format before 9: 4 in format 8, 3 in format 7, 2 in format 6, 1 before. */
const workVersion = (format: OlderFormat) => (format === 8 ? 4 : format === 7 ? 3 : format === 6 ? 2 : 1);
/**
 * Before format 8 a Question is version 1 (its value is a valid version-1 one); before format 7 a Work records GitHub's principals; format 8
 * stores a Work as version 4, format 7 as version 3, format 6 as version 2, and before format 6 a Work is version 1 (its value is then a valid
 * version-1 one). Before format 5 the Slots are ONE installation-wide record (v1, no key): the held Slots of every adapter record, together.
 */
/** A Question as a format before 9 writes it: its publication in the states of before the conversation seam, with its attempts and next step. */
const olderQuestion = (value: JsonObject): JsonObject => {
  const question = value.question as (JsonObject & { publication: JsonObject }) | null;
  if (!question) return value;
  const { failures: _failures, code: _code, state, ...publication } = question.publication;
  const older = { ...publication, state: state === 'uncertain' ? 'ambiguous' : state, attempts: [], nextStep: null };
  return { ...value, question: { ...question, publication: older } } as JsonObject;
};
/** Before format 9 the installation's short references are counted in the Jira comment document (format 3 on), as `sequences`. */
function referencesInJiraComments<T extends { kind: string; value: JsonObject; version: number }>(documents: T[], format: OlderFormat): T[] {
  const references = documents.find(item => item.kind === 'factory.installation')?.value.references as JsonObject | undefined;
  if (format < 3 || !references) return documents;
  const jira = documents.find(item => item.kind === 'factory.jira-comment');
  if (jira) return documents.map(item => (item === jira ? { ...item, value: { ...item.value, sequences: references } } : item));
  return [...documents, { kind: 'factory.jira-comment', version: 1, value: { effects: {}, sequences: references } } as unknown as T];
}
function olderDocuments(documents: { kind: string; key?: string; value: JsonObject; version: number }[], format: OlderFormat) {
  const work = (value: JsonObject) => (format >= 7 ? value : withPrincipals(format < 5 ? olderWork(value) : value));
  const older = beforeJira(referencesInJiraComments(documents, format), format).map(item =>
    item.kind === 'factory.work'
      ? { ...item, version: workVersion(format), value: work(item.value) }
      : item.kind === 'factory.question'
        ? { ...item, version: format < 8 ? 1 : 2, value: olderQuestion(item.value) }
        : item.kind === 'factory.admission-refusal' && format < 9
          ? { ...item, version: 1 }
          : item,
  );
  if (format >= 5) return older;
  const held = Object.assign({}, ...documents.filter(item => item.kind === 'factory.slots').map(item => item.value.held as JsonObject)) as JsonObject;
  return [...older.filter(item => item.kind !== 'factory.slots'), { kind: 'factory.slots', version: 1, value: { held } as JsonObject }];
}

/**
 * Copies `source` (any format) into a NEW storage at `target` as an OLDER format (1 to 8), through the public Pi Durable API with the
 * definitions of that format (every kind except the installation is v1 in formats 1 to 4; format 5 differs only by its Slots records). `extra` adds documents of the given kind/version
 * (used to build incompatible storages); `patch` rewrites the value of a copied kind (e.g. a forgotten Work in the Ticket index). Test fixture only.
 */
export async function writeOlderFormat(
  format: OlderFormat,
  source: string,
  target: string,
  options: {
    extra?: { kind: string; version: number; key?: string; value: JsonObject }[];
    omit?: string[];
    patch?: Record<string, (value: JsonObject) => JsonObject>;
  } = {},
) {
  const from = await SqliteStorage.open(await openNodeSqliteDatabase(source));
  const documents = olderDocuments(await documentsOf(from), format);
  await from.close(BACKGROUND_CONTEXT);
  const session = createSession(await SqliteStorage.open(await openNodeSqliteDatabase(target)));
  const all = [
    ...documents
      .filter(item => !(options.omit ?? []).includes(item.kind))
      .map(item => {
        const value = item.kind === 'factory.installation' ? olderInstallation(item.value, format) : item.value;
        return { ...item, version: item.kind === 'factory.installation' ? format : item.version, value: options.patch?.[item.kind]?.(value) ?? value };
      }),
    ...(options.extra ?? []),
  ];
  for (const item of all) {
    await session.commit(async tx => {
      if (item.key === undefined && (singletons.includes(item.kind) || !item.kind.startsWith('factory.') || item.kind === 'factory.future')) {
        const doc = await tx.doc(
          defineDoc<JsonObject>({ kind: item.kind, version: item.version, scope: 'session', initial: () => ({}), checkpointWhen: () => true }),
        );
        Object.assign(doc, item.value);
      } else {
        const doc = await tx.doc(
          defineDocFamily<JsonObject, null>({
            kind: item.kind,
            version: item.version,
            scope: 'session',
            family: true,
            initial: () => ({}),
            checkpointWhen: () => true,
          }),
          item.key!,
          null,
        );
        Object.assign(doc, item.value);
      }
    }, BACKGROUND_CONTEXT);
  }
  await session.close(BACKGROUND_CONTEXT);
}
/** `source` re-expressed as a pre-ticket-33 (format 1) storage. */
export const writeFormatOne = (
  source: string,
  target: string,
  extra: { kind: string; version: number; key?: string; value: JsonObject }[] = [],
  omit: string[] = [],
) => writeOlderFormat(1, source, target, { extra, omit });
/** `source` re-expressed as a format-2 storage (the format of every release before the Jira origin). */
export const writeFormatTwo = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(2, source, target, options);
/** `source` re-expressed as a format-3 storage (the format of every release that knows the Jira origin and no Triage). */
export const writeFormatThree = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(3, source, target, options);
/** `source` re-expressed as a format-4 storage (the format of every release that knows Triage and a single Sandbox adapter). */
export const writeFormatFour = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(4, source, target, options);
/** `source` re-expressed as a format-8 storage (the format of every release before the conversation seam). */
export const writeFormatEight = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(8, source, target, options);
/** `source` re-expressed as a format-7 storage (the format of every release that asks a Question about a divergence). */
export const writeFormatSeven = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(7, source, target, options);
/** `source` re-expressed as a format-6 storage (the format of every release whose Dependency evaluations carry GitHub's principals). */
export const writeFormatSix = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(6, source, target, options);
/** `source` re-expressed as a format-5 storage (the format of every release whose Works may hold a Dependency evaluation of an older record). */
export const writeFormatFive = (source: string, target: string, options: Parameters<typeof writeOlderFormat>[3] = {}) =>
  writeOlderFormat(5, source, target, options);

/** Ticket 33 + 26: the owner is stopped while its Builder still runs and the boot stop cannot be confirmed: the run ends `uncertain`. */
export async function storageStoppedWithLiveActivity(storagePath: string) {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(remote);
  const time = manualClock();
  const control: Control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    execution: ports(remote, false, true),
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  await untilHolds(
    'Builder Execution started',
    async () => {
      const work = ((await control.inspect({ kind: 'list' })) as ListView).works[0];
      if (work?.execution?.state === 'started') return true;
      if (time.isSleeping()) time.advance();
      return false;
    },
    5,
  );
  stop.abort();
  return running;
}

/** One owner run with the execution boundaries composed and a listed (empty) inventory: ticket 26's boot reconciliation runs; clean stop. */
export async function reconcilingRun(storagePath: string) {
  const remote: Remote = { pulls: {}, issues: [] };
  const github = githubDoubles(remote);
  const time = manualClock();
  const control: Control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    execution: ports(remote, true),
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  await time.sleeping();
  const status = (await control.inspect({ kind: 'status' })) as { recovery: unknown };
  stop.abort();
  return { end: await running, recovery: status.recovery };
}

/** The durable state a controller killed right after its start commit leaves behind (no end is ever recorded). */
export async function crashAfterStart(storagePath: string, runId: string) {
  const store = await openStore(storagePath);
  await recordRunStart(store.session, runId);
  await store.close();
}
