/**
 * The push a Builder activation may make (`PushPolicy`) and the exact text of that push (`pushCommand`): the one text the Builder Host
 * allows (`pushDenied` in Workers) and the one text every Factory instruction names for it, so an instruction never asks for a push its
 * Host refuses.
 */
/** `remote`: the exact token Control emitted in the instruction (`origin` or the configured `https://github.com/<owner>/<repo>.git`); absent = `origin`. */
/**
 * `ancestor` (with `wip` only): a commit someone else pushed to the Work branch, which the push must not replace. The allowed command
 * first checks in the guest that it is an ancestor of HEAD (`git merge-base --is-ancestor`), so a HEAD that dropped it is never sent.
 */
/**
 * `wip`: the push of an activation the preservation gate returned a refusal to. The Builder commits first, so no head
 * is known beforehand: the one push allowed sends HEAD to its own branch; `head` is not used. Without `expected` it goes WITHOUT force (a
 * fast-forward, or the creation of the branch). With `expected` (the origin tip Control read and recorded with the refusal) it replaces
 * exactly that tip (`--force-with-lease`), so a rebased repair can be published; a lease the Builder recaptured is refused.
 */
export type PushPolicy = {
  branch: string;
  expected: string | null;
  head: string;
  remote?: string | undefined;
  wip?: true | undefined;
  ancestor?: string | undefined;
  /** Visual evidence on: the Work id whose evidence ref (`refs/factory/evidence/<work>/<head>`) this publication activation may write. */
  visualEvidenceWork?: string | undefined;
};
/** The Builder's checkout in the guest, where every push of a Builder command runs, the Visual evidence one included. */
export const builderCheckout = '/workspace/checkout';
const hex40 = /^[0-9a-f]{40}$/;
/** The Publication push: the head to the Work branch, leased on `expected` (empty only to create the branch). */
const leasedCommand = (policy: Pick<PushPolicy, 'branch' | 'expected' | 'head' | 'remote'>) =>
  `git -C ${builderCheckout} push --force-with-lease=refs/heads/${policy.branch}:${policy.expected ?? ''} ${policy.remote ?? 'origin'} ${policy.head}:refs/heads/${policy.branch}`;
/** The push of work in progress: HEAD, leased only on a tip Control read, and after the guest checked a human ancestor when there is one. */
function wipCommand(policy: Pick<PushPolicy, 'branch' | 'expected' | 'remote' | 'ancestor'>) {
  const push = hex40.test(policy.expected ?? '')
    ? leasedCommand({ ...policy, head: 'HEAD' })
    : `git -C ${builderCheckout} push ${policy.remote ?? 'origin'} HEAD:refs/heads/${policy.branch}`;
  return hex40.test(policy.ancestor ?? '') ? `git -C ${builderCheckout} merge-base --is-ancestor ${policy.ancestor} HEAD && ${push}` : push;
}
/** The exact text of the one push `policy` allows, chosen by its family: the push of work in progress (`wip`) or the Publication push. */
export const pushCommand = (policy: PushPolicy): string => (policy.wip ? wipCommand(policy) : leasedCommand(policy));
