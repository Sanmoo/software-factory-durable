import { z } from 'zod';
import type { ClosureEvent, CommentAuthorRef, LabelEvent, TicketCommentFact, TrackerComment } from './tracker-types.js';

// The pure reading of a GitHub Ticket's comments and timeline into facts: who wrote or changed what, and whether it was this
// installation's App. No request; which comment counts for what is decided by the Control.

export const commentSchema = z.object({
  id: z.number().int().positive().safe(),
  node_id: z.string().min(1).max(256),
  html_url: z.string().url(),
  user: z.object({ id: z.number().int().positive().safe(), login: z.string().min(1).max(256), type: z.string().min(1).max(64) }),
  body: z.string().max(262144).nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  performed_via_github_app: z.object({ id: z.number().int().positive().safe() }).passthrough().nullable().optional(),
  author_association: z.string().min(1).max(64).optional(),
});
/** A timeline entry that changes a label; every other kind of entry is skipped unread. */
const labelEventSchema = z.object({
  id: z.number().int().positive().safe(),
  event: z.enum(['labeled', 'unlabeled']),
  label: z.object({ name: z.string().min(1).max(256) }),
  created_at: z.iso.datetime(),
  actor: z
    .object({ id: z.number().int().positive().safe(), login: z.string().min(1).max(256), type: z.string().min(1).max(64) })
    .nullable()
    .optional(),
  performed_via_github_app: z.object({ id: z.number().int().positive().safe() }).passthrough().nullable().optional(),
});
const closureEventSchema = labelEventSchema.omit({ label: true }).extend({ event: z.enum(['closed', 'reopened']) });
/** This installation's App as a timeline author: its id and, when it could be read, the user id of its bot. */
export type OwnApp = { appId: number; botId: number | null };
/**
 * Who made a timeline change: the actor GitHub names, the App it was performed through, and whether that is this installation's bot.
 * GitHub leaves `performed_via_github_app` null on the label and closing events of an installation token, so the bot's own user id
 * (which no person and no other App can act as) identifies them.
 */
function eventAuthor(event: { actor?: CommentAuthorRef | null | undefined; performed_via_github_app?: { id: number } | null | undefined }, own: OwnApp) {
  const actor = event.actor ? { id: event.actor.id, login: event.actor.login, type: event.actor.type } : null;
  const viaApp = event.performed_via_github_app?.id ?? null;
  const byOwnBot = viaApp === own.appId || (viaApp === null && own.botId !== null && actor?.id === own.botId);
  return { actor, viaApp, ownApp: byOwnBot && actor?.type === 'Bot' };
}
/** A label change or a closing/reopening of the timeline; undefined for another kind of entry, null when it cannot be verified. */
function eventOf(entry: unknown, own: OwnApp): { label: LabelEvent } | { closure: ClosureEvent } | undefined | null {
  const kind = z.object({ event: z.string() }).safeParse(entry);
  if (!kind.success) return null;
  if (kind.data.event === 'labeled' || kind.data.event === 'unlabeled') {
    const data = labelEventSchema.safeParse(entry);
    if (!data.success) return null;
    const action = data.data.event === 'labeled' ? 'added' : 'removed';
    return { label: { eventId: String(data.data.id), action, label: data.data.label.name, at: data.data.created_at, ...eventAuthor(data.data, own) } };
  }
  if (kind.data.event !== 'closed' && kind.data.event !== 'reopened') return undefined;
  const data = closureEventSchema.safeParse(entry);
  if (!data.success) return null;
  return { closure: { eventId: String(data.data.id), action: data.data.event, at: data.data.created_at, ...eventAuthor(data.data, own) } };
}
/**
 * The label changes and the closings of a timeline, in its order. One such entry that cannot be verified makes the whole history null
 * (never a shorter one); every other kind of entry is skipped unread.
 */
export function timelineEvents(timeline: unknown[], own: OwnApp): { events: LabelEvent[]; closures: ClosureEvent[] } | null {
  const events: LabelEvent[] = [];
  const closures: ClosureEvent[] = [];
  for (const entry of timeline) {
    const event = eventOf(entry, own);
    if (event === null) return null;
    if (event && 'label' in event) events.push(event.label);
    if (event && 'closure' in event) closures.push(event.closure);
  }
  return { events, closures };
}
/** One validated comment payload as a fact; `ownApp`: performed through `appId` by a bot author (this installation's App). */
export function commentFact(comment: z.infer<typeof commentSchema>, appId: number): TicketCommentFact {
  const viaApp = comment.performed_via_github_app?.id ?? null;
  return {
    commentId: comment.id,
    nodeId: comment.node_id,
    url: comment.html_url,
    author: { id: comment.user.id, login: comment.user.login, type: comment.user.type },
    body: comment.body ?? '',
    createdAt: comment.created_at,
    updatedAt: comment.updated_at,
    viaApp,
    authorAssociation: comment.author_association ?? 'NONE',
    ownApp: viaApp === appId && comment.user.type === 'Bot',
  };
}
/** The comments this installation's App made with `marker` as their first line (a person quoting the marker, or another App, never counts). */
export const ownMarked = (list: TrackerComment[], marker: string, appId: number) =>
  list.filter(comment => comment.viaApp === appId && comment.author.type === 'Bot' && comment.body.startsWith(`${marker}\n`));

/** The comments of a complete listing (ascending ids) after `cursor` (null: all), and the cursor that follows them. */
export const commentsAfter = <T extends { commentId: number }>(list: T[], cursor: number | null) => ({
  comments: list.filter(comment => cursor === null || comment.commentId > cursor),
  cursor: list.length ? Math.max(cursor ?? 0, list.at(-1)!.commentId) : cursor,
});
