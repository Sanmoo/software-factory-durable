import type { GitHubTicketRef, IssueTracker } from '../../issue-tracker/index.js';
import { definitionRemovalImpeded } from '../rules/definition-removal.js';
import type { WorkRecord } from './work-record.js';
import { readQuestions, recordInputsCursor } from './questions.js';
import { ingestComment } from './feedback.js';
import type { Session } from './store.js';

/** Ticket 23: a Work that has run at least once (own PR, correction or Execution) may carry `/factory repair` on its Ticket. */
const hasRun = (work: WorkRecord) => Boolean(work.pullRequest || work.correction || work.execution);

/**
 * The Works whose Ticket comments this pass reads: an open GitHub Work that already ran. A Work the Factory definition in force no longer
 * serves is not read at all: its Ticket lives in that source, and its exit is the installation's (`factory cancel`), never a command on it.
 */
const readsTicketComments = (work: WorkRecord): work is WorkRecord & { ticket: GitHubTicketRef } =>
  work.result === 'open' && work.ticket.tracker === 'github' && !definitionRemovalImpeded(work);

/** The comment-listing cursor the Work recorded, when it is one. */
function inputsCursorOf(work: WorkRecord) {
  const cursor = work.inputs?.cursor ?? null;
  return typeof cursor === 'number' ? cursor : null;
}

/**
 * Answer ingestion inside the existing owner loop (after each polling iteration; no scheduler/broker); Questions, replies, Notices, refusals
 * and Incorporation reports are published by the conversation seam (`conversation.ts`). Ingestion: complete comment listings of Works with
 * open Questions; strict `/factory` prefix, developers' human accounts and this Work's own Ticket only. No path launches anything.
 */
export function createQuestionDesk(deps: { session: Session; tracker: IssueTracker; readWorks(): Promise<WorkRecord[]>; stopped(): boolean }) {
  const { session, tracker } = deps;
  let chain: Promise<void> = Promise.resolve();
  const unexpected = () => undefined;

  async function ingestAnswers() {
    for (const work of await deps.readWorks()) {
      if (deps.stopped()) return;
      if (!readsTicketComments(work)) continue;
      // Ticket 23: the Ticket also carries `/factory repair` once the Work has run at least once (answered, refused with its next step when
      // there is no own PR yet). A Work only admitted reads no comments (admission stays read-minimal); its later command is still eligible.
      const open = (await readQuestions(session, work)).some(question => question.state === 'open');
      if (!open && !hasRun(work)) continue;

      const inputs = await tracker.readInputs(work.ticket, inputsCursorOf(work)).catch(unexpected);
      // Unavailable/partial listing: no conclusion and the cursor does not move.
      if (!inputs || inputs.kind !== 'observed') continue;
      // The single ingestion of `/factory` comments (answers and repairs; ticket 23); unauthorized ones leave a bounded summary only.
      for (const comment of inputs.comments) await ingestComment(session, work, comment);
      await recordInputsCursor(session, work.work_id, inputs.cursor);
    }
  }

  // One pass at a time in this owner (chained, none skipped).
  function serial(task: () => Promise<void>) {
    const next = chain.then(() => (deps.stopped() ? undefined : task()));
    chain = next.catch(() => {
      // The chain only orders the passes: each caller of `serial` receives the failure of its own task.
    });
    return next;
  }
  return {
    /** Ingestion; persistence failures propagate (the owner fails), adapter failures stay observations. */
    cycle: () => serial(ingestAnswers),
    idle: () => chain,
  };
}
