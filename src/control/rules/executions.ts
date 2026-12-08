import type { ExecutionView } from '../types.js';

/** The Work's Executions, oldest first: the earlier ones, then the current one when it is not among them. */
export function executionsOf(work: { previousExecutions: readonly ExecutionView[]; execution: ExecutionView | null }): ExecutionView[] {
  return [
    ...work.previousExecutions,
    ...(work.execution && !work.previousExecutions.some(item => item.executionId === work.execution!.executionId) ? [work.execution] : []),
  ];
}
