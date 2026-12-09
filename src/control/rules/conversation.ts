// Pure rules of the factory's conversation: the one publication state machine of every comment the factory publishes on a tracker
// (`src/control/durable/conversation.ts` drives it, an adapter per destination reports the facts). An effect is confirmed only by a read,
// never by the answer of the write. No I/O, clock or storage: the instant comes in as a parameter (ISO instants compare as text).

/**
 * `intended`: recorded, not sent yet. `attempting`: the attempt was recorded before the send. `uncertain`: the send may have gone out and no
 * read decided yet. `conflict`: several own copies, an edited own copy or a read the tracker denied; nothing is sent, the code says why.
 * `failed`: the tracker refused the send; sent again after the wait. `withdrawn`: its reason left before anything was sent; never sent.
 */
export type ConversationState = 'intended' | 'attempting' | 'uncertain' | 'conflict' | 'failed' | 'published' | 'withdrawn';

export type ConversationPublication = {
  effectId: string;
  state: ConversationState;
  /** The unsuccessful sends so far (refusals, uncertain sends a complete read found absent): they set the wait. The tracker's wait does not count. */
  failures: number;
  comment: { commentId: number | string; url: string } | null;
  code: string | null;
  updatedAt: string;
  /** Not read nor sent again before this instant: the tracker's wait, or the wait after a failure. */
  notBefore?: string | null;
};

/**
 * A fresh read of the destination's comments, as the adapter reports it: the own copies of the comment's reference, exact or edited, and
 * when the tracker created each, where it tells.
 */
export type ConversationRead =
  | { kind: 'complete'; copies: { comment: { commentId: number | string; url: string }; exact: boolean; createdAt?: string }[] }
  | { kind: 'incomplete'; code: string; waitSeconds?: number }
  | { kind: 'denied'; code: string };
/** What the tracker answered a send: `accepted` proves nothing until a read shows the comment. */
export type ConversationSent = { kind: 'accepted' } | { kind: 'failed'; code: string; waitSeconds?: number } | { kind: 'unknown'; code: string };

export type ConversationOutcome =
  | { kind: 'read'; read: ConversationRead }
  | { kind: 'sent'; sent: ConversationSent }
  /** Before the send, in the commit that re-reads the artifact: whether it is still owed and whether it fits the destination's limit. */
  | { kind: 'begin'; owed: boolean; fits: boolean };

/** Seconds to wait before the next send after `failures` unsuccessful ones: 0, 1, 3, 7, then 15 minutes (bounded, never abandoned). */
export const conversationBackoffSeconds = (failures: number) => (failures <= 0 ? 0 : Math.min(2 ** Math.min(failures - 1, 4) - 1, 15) * 60);

const due = (publication: ConversationPublication, at: string) => !publication.notBefore || publication.notBefore <= at;
/** A comment whose send may have gone out: only a read decides it. */
export const awaitsRead = (publication: ConversationPublication, at: string) =>
  ['attempting', 'uncertain', 'conflict'].includes(publication.state) && due(publication, at);
/** A comment never sent, or refused, may begin its send now: past its wait, or at once when it is no longer owed (it is withdrawn). */
export const mayBegin = (publication: ConversationPublication, at: string, owed: boolean) =>
  (publication.state === 'intended' || publication.state === 'failed') && (!owed || due(publication, at));
/** A comment still to publish or to decide: it keeps its Work from being forgotten while it is not settled. */
export const conversationUnsettled = (publication: Pick<ConversationPublication, 'state'> | null | undefined) =>
  !!publication && ['attempting', 'uncertain', 'conflict', 'failed'].includes(publication.state);
export const conversationPending = (publication: Pick<ConversationPublication, 'state'> | null | undefined) =>
  !!publication && publication.state !== 'published' && publication.state !== 'withdrawn';

/** The instant of a transition, and the instant `seconds` after it. */
export type ConversationClock = { at: string; after(seconds: number): string };
/** One more unsuccessful send: the wait grows with the count. */
const unsuccessful = (publication: ConversationPublication, state: ConversationState, code: string, now: ConversationClock): ConversationPublication => {
  const failures = publication.failures + 1;
  return { ...publication, state, failures, code, notBefore: now.after(conversationBackoffSeconds(failures)), updatedAt: now.at };
};

function afterRead(publication: ConversationPublication, read: ConversationRead, now: ConversationClock): ConversationPublication {
  const { at } = now;
  if (read.kind === 'denied') return { ...publication, state: 'conflict', code: read.code, notBefore: null, updatedAt: at };
  if (read.kind === 'incomplete') {
    // Nothing is decided; the tracker's wait holds the next read and is not a failure.
    const state = publication.state === 'attempting' ? 'uncertain' : publication.state;
    return { ...publication, state, code: read.code, notBefore: read.waitSeconds ? now.after(read.waitSeconds) : null, updatedAt: at };
  }
  const [copy, ...others] = read.copies;
  if (others.length) return { ...publication, state: 'conflict', code: 'COMMENT_MULTIPLE_COPIES', notBefore: null, updatedAt: at };
  if (copy && !copy.exact) return { ...publication, state: 'conflict', code: 'COMMENT_EDITED', notBefore: null, updatedAt: at };
  if (copy) return { ...publication, state: 'published', comment: copy.comment, code: null, notBefore: null, updatedAt: at };
  // A complete read without a copy: the same reference is sent again, after the wait.
  return unsuccessful(publication, 'intended', 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND', now);
}

function afterSend(publication: ConversationPublication, sent: ConversationSent, now: ConversationClock): ConversationPublication {
  const { at } = now;
  if (sent.kind === 'accepted') return { ...publication, updatedAt: at };
  if (sent.kind === 'unknown') return { ...publication, state: 'uncertain', code: sent.code, updatedAt: at };
  // The tracker's own wait comes first and counts as no failure.
  if (sent.waitSeconds) return { ...publication, state: 'failed', code: sent.code, notBefore: now.after(sent.waitSeconds), updatedAt: at };
  return unsuccessful(publication, 'failed', sent.code, now);
}

/**
 * The next publication of a comment after one outcome, or null when the outcome does not apply to its state (a stale turn). The read decides
 * only a comment whose send may have gone out; a send begins only from `intended` or `failed`, and a comment no longer owed is withdrawn
 * instead, a comment larger than the destination holds is refused and never sent.
 */
export function conversationTransition(
  publication: ConversationPublication,
  outcome: ConversationOutcome,
  now: ConversationClock,
): ConversationPublication | null {
  if (outcome.kind === 'read') return ['attempting', 'uncertain', 'conflict'].includes(publication.state) ? afterRead(publication, outcome.read, now) : null;
  if (outcome.kind === 'sent') return publication.state === 'attempting' ? afterSend(publication, outcome.sent, now) : null;
  if (publication.state !== 'intended' && publication.state !== 'failed') return null;
  if (!outcome.owed) return { ...publication, state: 'withdrawn', updatedAt: now.at };
  if (!outcome.fits) return unsuccessful(publication, 'failed', 'COMMENT_TOO_LARGE', now);
  return { ...publication, state: 'attempting', updatedAt: now.at };
}
