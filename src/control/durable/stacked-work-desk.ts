import type { StackMove, StackMoveInput } from '../../code-repository/index.js';
import type { GitHubScope } from '../../contracts/index.js';
import { impediment } from '../rules/impediment-owner.js';
import { baseOfOthers, pileMoveStop, publishedOverTrunk, stackedBase, startBranch, trunkPlace } from '../rules/dependencies.js';
import { arrangedByPerson, pileStop, rightAbove, sameStop, stackStopImpediment, stackStopStep } from '../rules/stack-stops.js';
import { baseMergeCommitUnread, sameBaseMergeCommitUnread } from '../rules/base-merge.js';
import { retargetedJoin } from '../rules/stack-rebase.js';
import type { AccessDependencies, ObservedStackStop, StackStop } from '../types.js';
import { completeBaseMerges as completeBaseMergesOf, recordBaseMergeWait } from './base-merge.js';
import { configuredRepositoryOf } from './own-merge.js';
import { readOriginOf } from './origin-read.js';
import { liftBaseAbsent } from './execution.js';
import { baseHeadOf, settledOf } from './repair.js';
import { guardedChange, openCurrentWork, readWork, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

/** At most this many deliveries read again per tick to complete a Base's merge commit (one GitHub request each). */
const completionsPerPass = 4;

/** The Work's own published pull request in its configured repository. */
type OwnPull = { configured: GitHubScope; pullRequest: number };
/** The top of a stack as another Work of the Factory: its work_id, Ticket, pull request and branch. */
type Top = { base: string; ticket: string; basePullRequest: number; branch: string };

const history = (work: WorkRecord, event: Extract<WorkRecord['history'][number], { origin: 'controller-publication' }>['event'], detail: string) =>
  work.history.push({ at: new Date().toISOString(), event, origin: 'controller-publication', executionId: null, detail: detail.slice(0, 512) });

/**
 * The Stacked Work and Base desk: on each publication pass it reads GitHub for the Base's branch and for the stack of a Work, makes the
 * changes (join the stack, retarget, move the pile) and records the result on the Work. The dispatcher calls it in its publication loop
 * and counts its GitHub reads.
 */
export function createStackedWorkDesk(deps: {
  session: Session;
  /** The repository port and the configured repositories: the scope of a Work is the configured repository of its destination. */
  access: Pick<AccessDependencies, 'repository' | 'repositories'>;
  /** The dispatcher's observation sink. */
  observe(work_id: string | null, outcome: string, reasons?: string[]): void;
}) {
  const { session, access, observe } = deps;
  const onOpenWork = <T>(work_id: string, change: (work: WorkRecord) => T | Promise<T>) => guardedChange(session, work_id, openCurrentWork, change);
  /**
   * Records the wait of a Work whose publication targets the branch of a Delivered Base without a known merge commit, and lifts it once the
   * commit is known: written only when it changes, so a repeated pass commits nothing.
   */
  async function settleBaseMergeWait(work: WorkRecord, listing: readonly WorkRecord[]) {
    const unread = work.result === 'open' ? baseMergeCommitUnread(work, listing) : null;
    if (sameBaseMergeCommitUnread(unread, work.baseMergeCommitUnread ?? null)) return;
    const recorded = await recordBaseMergeWait(session, work.work_id, unread);
    if (recorded === 'waiting' || recorded === 'lifted') observe(work.work_id, `base-merge-unread-${recorded}`, unread ? [unread.branch] : []);
  }

  /**
   * A Stacked Work's published own pull request not yet on its native stack, and the Base it goes right above: the Base it started over,
   * or, once retargeted to the stack's top, that top as soon as the Work contains the top's current head. A Base that is itself stacked
   * joins first (`baseOnStack` once it did): until then nothing is put at the bottom of a new stack with it.
   */
  const stackToJoin = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const publication = work.publication;
    const pull = work.result === 'open' && publication?.state === 'published' ? publication.pullRequest : null;
    if (!pull || work.stack?.stack != null) return null;
    const base = joinTarget(work, listing, pull.headSha);
    const baseOnStack = base ? joinedBelow(listing, base.work_id) : null;
    return base && baseOnStack !== null ? { base, pullRequest: pull.number, baseOnStack } : null;
  };
  /** The Base the Work goes right above: the top it was retargeted to, once it contains that top's head, else the Base it started over. */
  const joinTarget = (work: WorkRecord, listing: readonly WorkRecord[], head: string) =>
    work.stack ? retargetedJoin(work.stack, baseHeadOf(listing.find(item => item.work_id === work.stack!.base)), head) : startedJoin(work);
  /** Whether the Base joined a stack itself; null while it is stacked and has not joined yet. */
  const joinedBelow = (listing: readonly WorkRecord[], work_id: string): boolean | null => {
    const below = listing.find(item => item.work_id === work_id);
    if (!below || below.stack?.stack != null) return Boolean(below);
    return stackedBase(below) === null ? false : null;
  };
  /** The Base the Work started over, while its pull request still targets that Base's branch. */
  const startedJoin = (work: WorkRecord) => {
    const base = work.dependencies?.latest?.stackedOn;
    return base && work.publication?.base === base.branch ? { work_id: base.work_id, pullRequest: base.pullRequest, ticket: base.label } : null;
  };
  /**
   * The native stack a Stacked Work's own pull request joined, right above its Base's: recorded once, while that pull request is still its
   * own and, after a retarget to the stack's top, while that top is still the recorded Base.
   */
  async function recordStack(
    work_id: string,
    input: { base: string; ticket: string; basePullRequest: number; pullRequest: number; stack: number },
  ): Promise<'recorded' | 'stale'> {
    return onOpenWork(work_id, work => {
      if ((work.stack && (work.stack.stack !== null || work.stack.base !== input.base)) || work.publication?.pullRequest?.number !== input.pullRequest)
        return 'stale' as const;
      work.stack = {
        ...work.stack,
        base: input.base,
        ticket: input.ticket,
        basePullRequest: input.basePullRequest,
        stack: input.stack,
        at: new Date().toISOString(),
      };
      history(work, 'stack-joined', `#${input.pullRequest} on #${input.basePullRequest} in stack ${input.stack}`);
      return 'recorded' as const;
    });
  }

  /**
   * The own pull request retargeted to the branch of the stack's top, another Work of the Factory, which becomes its Base: it joins the stack
   * once it contains that top's head (the stack rebase Repair takes it there). Recorded while the pull request is still its own, off any stack.
   */
  async function retargetStack(
    work_id: string,
    input: { base: string; ticket: string; basePullRequest: number; branch: string; pullRequest: number },
  ): Promise<'recorded' | 'stale'> {
    return onOpenWork(work_id, work => {
      const publication = work.publication;
      const pull = publication?.pullRequest;
      if (work.stack?.stack != null || !publication || pull?.number !== input.pullRequest) return 'stale' as const;
      const at = new Date().toISOString();
      history(work, 'stack-retargeted', `#${input.pullRequest}:${publication.base}->${input.branch} (top #${input.basePullRequest})`);
      publication.base = input.branch;
      publication.pullRequest = { ...pull, base: input.branch };
      publication.updatedAt = at;
      work.stack = { base: input.base, ticket: input.ticket, basePullRequest: input.basePullRequest, stack: null, at };
      return 'recorded' as const;
    });
  }

  /**
   * A Work above in a pile its Base moved: its pull request left native stack `stack` with the pile, so it joins again right above its Base
   * once it contains that Base's head, as a retargeted one does. Recorded only while it is still recorded on that stack.
   */
  async function leaveStack(work_id: string, stack: number): Promise<'recorded' | 'stale'> {
    return onOpenWork(work_id, work => {
      if (work.stack?.stack !== stack) return 'stale' as const;
      work.stack = { ...work.stack, stack: null };
      return 'recorded' as const;
    });
  }

  /**
   * The stop of an open Stacked Work, with its `STACK_STOPPED` Impediment, or none: a stop that persists keeps its instant (and so its
   * Notice); `null` lifts only a stop of one of the `lifts` causes, the ones the caller's read can see gone.
   */
  async function recordStackStop(
    work_id: string,
    stop: ObservedStackStop | null,
    lifts: readonly StackStop['cause'][],
  ): Promise<'stopped' | 'resumed' | 'unchanged' | 'stale'> {
    return onOpenWork(work_id, work => {
      const at = new Date().toISOString();
      const current = work.stackStop ?? null;
      const others = work.impediments.filter(item => item.code !== stackStopImpediment);
      if (stop) {
        const next = { ...stop, since: at } as StackStop;
        if (sameStop(current, next)) return 'unchanged' as const;
        work.stackStop = next;
        work.impediments = [...others, impediment({ code: stackStopImpediment, scope: 'work', since: at, nextStep: stackStopStep(next) })];
        history(work, 'stack-stopped', stackStopStep(next));
        return 'stopped' as const;
      }
      if (!current || !lifts.includes(current.cause)) return 'unchanged' as const;
      work.stackStop = null;
      work.impediments = others;
      history(work, 'stack-resumed', current.cause);
      return 'resumed' as const;
    });
  }

  /**
   * A Stacked Work on each pass, before anything of its publication: a Work below it closed without merge or cancelled stops it, and nothing
   * of it joins meanwhile; once on its stack, it stops while a person keeps it off that stack; before, it joins (or is refused by a stack a
   * person arranged). Nothing is ever taken off a stack. Returns whether GitHub was read for a join.
   */
  async function superviseStack(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    if (work.result !== 'open') return false;
    const latest = work.dependencies?.latest;
    const pile = pileStop(work, listing, [...(latest?.blockers ?? []), ...(latest?.reasons ?? [])]);
    await settleStackStop(work, pile, ['base-closed', 'base-cancelled']);
    if (pile) return false;
    if (work.stack?.stack != null) {
      await checkOnStack(work, listing);
      return false;
    }
    return joinStack(work, listing);
  }
  /**
   * Whether the Work is still on its stack in the record (this pass's listing may predate a move of its pile), with no Work below it that
   * stopped such a move: the stack a move left midway was not undone by a person.
   */
  async function keptOnStack(work: WorkRecord): Promise<boolean> {
    let item = await readWork(session, work.work_id);
    if (item?.stack?.stack == null) return false;
    const seen = new Set<string>();
    while (item && !seen.has(item.work_id)) {
      if (item.stackStop?.cause === 'pile-not-moved') return false;
      seen.add(item.work_id);
      const base = stackedBase(item);
      item = base ? await readWork(session, base) : undefined;
    }
    return true;
  }
  /**
   * A Work blocked because its Base's branch is gone from `origin`, on each pass: the block lifts once the Work starts over another branch
   * (its Dependencies changed, its Base Delivered) or once that branch is back. Returns whether `origin` was asked.
   */
  async function superviseBaseAbsent(work: WorkRecord): Promise<boolean> {
    const absent = work.baseAbsent;
    if (work.result !== 'open' || !absent) return false;
    const moved = startBranch(work) !== absent.branch;
    const back = !moved && (await readOriginOf(access, work, absent.branch, undefined, absent.branch).catch(() => null))?.kind === 'observed';
    if (moved || back) observe(work.work_id, `base-absent-${await liftBaseAbsent(session, work.work_id, absent.branch)}`, [absent.branch]);
    return !moved;
  }
  /** Records the Work's stop (a new one, or `null` lifting one of the `lifts` causes), only when it changes. */
  async function settleStackStop(work: WorkRecord, stop: ObservedStackStop | null, lifts: readonly StackStop['cause'][]) {
    const current = work.stackStop ?? null;
    if (stop ? sameStop(current, { ...stop, since: '' } as StackStop) : !current || !lifts.includes(current.cause)) return;
    const recorded = await recordStackStop(work.work_id, stop, lifts);
    if (recorded === 'stopped' || recorded === 'resumed') observe(work.work_id, `stack-${recorded}`, stop ? [stop.cause] : []);
  }
  /**
   * Whether the joined Work's pull request is still right above its Base's on a stack: off it (a person's unstack), the Work stops until a
   * person stacks it there again; the Factory never does. Not read once its Base is Delivered: GitHub moved it onto the trunk.
   * shortcut: one stacks read per joined Work and pass, outside the discovery reads; space them out if many Works stay stacked for long.
   */
  async function checkOnStack(work: WorkRecord, listing: readonly WorkRecord[]) {
    const target = stackReadTarget(work, listing);
    if (!target || !(await keptOnStack(work))) return;
    const read = await target.readStack(target.configured, target.pullRequest).catch(() => null);
    if (read?.kind !== 'observed') return observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
    const { pullRequest, basePullRequest } = target;
    const onStack = rightAbove(read.stack?.pullRequests ?? [], pullRequest, basePullRequest);
    await settleStackStop(work, onStack ? null : { cause: 'unstacked', pullRequest, basePullRequest }, ['unstacked']);
  }
  /** What the stack read of a joined Work needs, or null when it is not read (no published pull request, or its Base Delivered). */
  const stackReadTarget = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const stack = work.stack!;
    const pull = work.publication?.state === 'published' ? work.publication.pullRequest : null;
    const configured = configuredRepositoryOf(work, access.repositories);
    const readStack = access.repository.readStack?.bind(access.repository);
    const delivered = listing.some(item => item.work_id === stack.base && item.result === 'delivered');
    if (!pull || !configured || !readStack || delivered) return null;
    return { readStack, configured, pullRequest: pull.number, basePullRequest: stack.basePullRequest };
  };
  /**
   * Puts the Stacked Work's pull request on its native stack, right above its Base; returns whether GitHub was read. When the stack's top
   * is another Work of the Factory, the pull request is retargeted to that top's branch, which becomes its Base: the stack rebase Repair
   * takes it over the top's head, and it joins on a later pass (a new top meanwhile repeats this). A refusal by a stack a person arranged
   * stops the Work until it is arranged (read again on each pass); any other failure is observed and tried again on a later tick.
   */
  async function joinStack(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    const join = stackToJoin(work, listing);
    if (!join) return joinFromTrunk(work, listing);
    const configured = configuredRepositoryOf(work, access.repositories);
    if (!configured || !access.repository.joinStack) return false;
    const joined = await access.repository
      .joinStack(configured, { basePullRequest: join.base.pullRequest, pullRequest: join.pullRequest, baseOnStack: join.baseOnStack })
      .catch(() => ({ kind: 'unknown' as const, code: 'STACK_JOIN_FAILED', top: undefined }));
    if (joined.kind === 'joined') {
      const recorded = await recordStack(work.work_id, {
        base: join.base.work_id,
        ticket: join.base.ticket,
        basePullRequest: join.base.pullRequest,
        pullRequest: join.pullRequest,
        stack: joined.stack,
      });
      observe(work.work_id, recorded === 'stale' ? 'stack-stale' : 'stack-joined', []);
      await settleStackStop(work, null, ['join-refused']);
      return true;
    }
    await refusedJoin(work, listing, { configured, pullRequest: join.pullRequest, basePullRequest: join.base.pullRequest }, joined);
    return true;
  }
  /**
   * A Work published over the trunk that may stack on its Dependency goes onto the top of that Dependency's pile, between its Executions:
   * the stack is read again and the pull request retargeted to its top, as a sibling refused on it is; the stack rebase Repair and the
   * join follow; a Work that is the Base of others takes its whole pile there (`movePile`). A person's pull request on top stops the Work, as
   * a refused join does. Returns whether GitHub was read.
   */
  async function joinFromTrunk(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    const join = trunkJoin(work);
    if (!join || !access.repository.readStack) return false;
    const { base, pullRequest, configured } = join;
    const number = await stackTop(work, configured, base.pullRequest);
    const top = number === null ? null : ownTop(work, listing, number);
    if (top) {
      if (await placeOnTop(work, listing, { configured, pullRequest }, top)) await settleStackStop(work, null, ['join-refused']);
    } else if (number !== null)
      await settleStackStop(work, { cause: 'join-refused', code: 'BASE_NOT_STACK_TOP', pullRequest, basePullRequest: base.pullRequest, top: number }, []);
    return true;
  }
  /** The top pull request of the native stack the Base's is on, or the Base's own when on none; null when not read (observed). */
  async function stackTop(work: WorkRecord, configured: GitHubScope, basePullRequest: number): Promise<number | null> {
    const read = await access.repository.readStack!(configured, basePullRequest).catch(() => null);
    if (read?.kind === 'observed') return read.stack?.pullRequests.at(-1) ?? basePullRequest;
    observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
    return null;
  }
  /** The Base a Work published over the trunk may stack on, its pull request and scope, while nothing of its own is under way. */
  const trunkJoin = (work: WorkRecord) => {
    const base = work.dependencies?.latest?.stackedOn;
    const pull = work.publication?.state === 'published' ? work.publication.pullRequest : null;
    const configured = configuredRepositoryOf(work, access.repositories);
    return base && pull && configured && movable(work) ? { base, pullRequest: pull.number, configured } : null;
  };
  /** Whether the Work may leave the trunk for a pile now: published over it, settled between Executions, and its pile never refused a move. */
  const movable = (work: WorkRecord) => publishedOverTrunk(work) && settledOf(work) && work.stackStop?.cause !== 'pile-not-moved';
  /**
   * The Work goes onto the top alone, or with the pile it is the Base of (its stack read again); a pile holding a person's pull request
   * stops it. Returns whether its pull request was retargeted to the top.
   */
  async function placeOnTop(work: WorkRecord, listing: readonly WorkRecord[], own: OwnPull, top: Top): Promise<boolean> {
    let stack: { number: number; pullRequests: number[] } | null = null;
    if (baseOfOthers(work.work_id, listing)) {
      const read = await access.repository.readStack!(own.configured, own.pullRequest).catch(() => null);
      if (read?.kind !== 'observed') {
        observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
        return false;
      }
      stack = read.stack;
    }
    const isOwn = (number: number) => Boolean(ownWorkOf(work.repository.repositoryId, listing, number));
    const place = trunkPlace({ pullRequest: own.pullRequest, pile: stack?.pullRequests ?? null, own: isOwn });
    if (place.place === 'enter') return retargetToTop(work, own.configured, own.pullRequest, top);
    const stop = { cause: 'pile-not-moved' as const, pullRequest: own.pullRequest, pile: stack!.pullRequests, top: top.basePullRequest };
    if (place.place === 'not-stacked') {
      await settleStackStop(work, { ...stop, code: place.code }, []);
      return false;
    }
    return movePile(work, listing, { ...own, stack: stack!.number, pile: place.pile }, top, stop);
  }
  /**
   * A Work published over the trunk that is the Base of others moves its whole pile onto the top of its Dependency's (ADR 0024): its stack is
   * undone and its pull request retargeted to the top's branch; the Works above leave that stack in the record, and the Work records the top
   * as its Base, as a retargeted sibling does. Each then joins the top's stack once it contains the head below it, after the stack rebase
   * Repair and its cascade. A stack GitHub keeps (queued for merge) or a move that stops midway stops the Work, which waits for the Done of
   * its Dependencies: nothing tries the move again.
   */
  async function movePile(
    work: WorkRecord,
    listing: readonly WorkRecord[],
    own: OwnPull & { stack: number; pile: number[] },
    top: Top,
    stop: Omit<Extract<ObservedStackStop, { cause: 'pile-not-moved' }>, 'code'>,
  ): Promise<boolean> {
    const moved = await moveStack(own.configured, { stack: own.stack, pullRequests: own.pile, base: top.branch });
    if (moved.kind === 'moved') {
      for (const number of own.pile.slice(1)) {
        const above = ownWorkOf(work.repository.repositoryId, listing, number);
        if (above) await leaveStack(above.work_id, own.stack);
      }
      return retargeted(work, own.pullRequest, top);
    }
    const stopped = pileMoveStop(moved);
    if (stopped) await settleStackStop(work, { ...stop, ...stopped }, []);
    else observe(work.work_id, 'stack-not-moved', [moved.code]);
    return false;
  }
  /** The move of a pile through the repository port; a throw is an outcome not known from its first write on. */
  const moveStack = (configured: GitHubScope, input: StackMoveInput): Promise<StackMove> =>
    access.repository.moveStack
      ? access.repository
          .moveStack(configured, input)
          .catch(() => ({ kind: 'unknown', observedAt: '', code: 'STACK_MOVE_FAILED', nextStep: '', step: 'unstack' }))
      : Promise.resolve({ kind: 'known-failure', observedAt: '', code: 'STACK_MOVE_NOT_COMPOSED', nextStep: '', step: 'unstack' });
  /** A refused join: retargeted to a top of the Factory, stopped by a stack a person arranged, or observed to be tried again. */
  async function refusedJoin(
    work: WorkRecord,
    listing: readonly WorkRecord[],
    join: { configured: GitHubScope; pullRequest: number; basePullRequest: number },
    joined: { kind: string; code: string; top?: number | undefined },
  ) {
    const top = joined.code === 'BASE_NOT_STACK_TOP' ? ownTop(work, listing, joined.top) : null;
    if (top) {
      if (await retargetToTop(work, join.configured, join.pullRequest, top)) await settleStackStop(work, null, ['join-refused']);
      return;
    }
    const code = joined.code;
    if (joined.kind !== 'known-failure' || !arrangedByPerson(code)) return observe(work.work_id, 'stack-not-joined', [code]);
    const named = joined.top === undefined ? {} : { top: joined.top };
    await settleStackStop(work, { cause: 'join-refused', code, pullRequest: join.pullRequest, basePullRequest: join.basePullRequest, ...named }, []);
  }
  /**
   * Retargets the Work's own pull request to the branch of the stack's top, and records that top as its Base. A crash or an unknown outcome
   * between the PATCH and the record leaves nothing recorded: the next pass, before any discovery or start of this Work, is refused on the
   * same top and repeats the same PATCH.
   */
  async function retargetToTop(work: WorkRecord, configured: GitHubScope, pullRequest: number, top: Top): Promise<boolean> {
    const changed = access.repository.changePullBase
      ? await access.repository
          .changePullBase(configured, { pullRequest, base: top.branch })
          .catch(() => ({ kind: 'unknown' as const, code: 'PULL_BASE_CHANGE_FAILED' }))
      : { kind: 'known-failure' as const, code: 'PULL_BASE_CHANGE_NOT_COMPOSED' };
    if (changed.kind === 'changed') return retargeted(work, pullRequest, top);
    observe(work.work_id, 'stack-not-retargeted', [changed.code]);
    return false;
  }
  /** Records the top the Work's pull request now targets as its Base; returns whether it was recorded. */
  async function retargeted(work: WorkRecord, pullRequest: number, top: Top): Promise<boolean> {
    const recorded = await retargetStack(work.work_id, { ...top, pullRequest });
    observe(work.work_id, recorded === 'stale' ? 'stack-stale' : 'stack-retargeted', []);
    return recorded === 'recorded';
  }
  /** The stack's top pull request as another open Work of the Factory in the same repository; null when it is not (a person's pull request, left as it is). */
  const ownTop = (work: WorkRecord, listing: readonly WorkRecord[], number: number | undefined) => {
    const found = ownWorkOf(work.repository.repositoryId, listing, number);
    const top = found?.work_id === work.work_id ? undefined : found;
    const pull = top?.publication?.pullRequest;
    if (!top || !pull) return null;
    const ticket = top.ticket.tracker === 'github' ? `#${top.ticket.number}` : top.ticket.key;
    return { base: top.work_id, ticket, basePullRequest: pull.number, branch: pull.headRef };
  };
  /** The open Work of the Factory in the repository whose published pull request is `number`. */
  const ownWorkOf = (repositoryId: number, listing: readonly WorkRecord[], number: number | undefined) =>
    listing.find(
      item =>
        item.result === 'open' &&
        item.repository.repositoryId === repositoryId &&
        item.publication?.state === 'published' &&
        item.publication.pullRequest?.number === number,
    );
  return {
    /**
     * The merge commit of a Delivered Base an open Stacked Work depends on is completed on demand, before anything is decided from it;
     * true when a commit was recorded (the dispatcher reads the Works again).
     */
    async completeBaseMerges(listing: readonly WorkRecord[]): Promise<boolean> {
      return (await completeBaseMergesOf({ session, access, works: listing, limit: completionsPerPass })) > 0;
    },
    /**
     * The Base and stack steps of one Work on a pass, in the order of the publication loop: the absent Base branch, the wait for the
     * Base's merge commit and the stack (join, check, retarget, move the pile, stops). Returns how many GitHub reads it made (0, 1 or 2).
     */
    async supervise(work: WorkRecord, listing: readonly WorkRecord[]): Promise<number> {
      let reads = 0;
      if (await superviseBaseAbsent(work)) reads++;
      await settleBaseMergeWait(work, listing);
      if (await superviseStack(work, listing)) reads++;
      return reads;
    },
  };
}
