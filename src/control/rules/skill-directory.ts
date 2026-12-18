import { skillPackGuestDirectory, skillPackSeedPrefix } from '../../contracts/index.js';
import type { ExecutionView } from '../types.js';

/**
 * Guest directory of the Builder pack of an Execution: the pack its policies name, or else the pack seeded into its boot. Control never
 * picks a pack of its own: the composition passes the production pack, the one pack of the release, and the boot seeds that same pack.
 */
export function executionSkillDirectory(
  execution: Pick<ExecutionView, 'request'>,
  seededPack: ExecutionView['request']['skillPack'] = execution.request.skillPack,
): string {
  const seeded = seededPack?.name.slice(skillPackSeedPrefix.length);
  const id = execution.request.policies.skillPack ?? seeded;
  return id ? skillPackGuestDirectory(id) : skillPackGuestDirectory('').slice(0, -1);
}
