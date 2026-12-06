import type { ToolDefinition } from '#factory-pi';
import type { ToolContext, ToolProjection } from '../sandbox/index.js';
import { reviewerBash } from './bash.js';
import { reviewerRead } from './read.js';
import type { createReadObserver } from './review.js';

/** The reviewer's tools, on either Harness, the `read` first: and, with the adapter's `bash`, the `bash`, whose calls the Host observer counts (they are never reads). */
export function reviewerTools(
  context: ToolContext,
  sandbox: ToolProjection,
  critical: () => void,
  observer: ReturnType<typeof createReadObserver>,
  bash: boolean,
): ToolDefinition[] {
  const read = reviewerRead(context, sandbox, critical);
  if (!bash) return [read];
  const tool = reviewerBash(context, sandbox);
  return [
    read,
    {
      ...tool,
      async execute(...args: Parameters<ToolDefinition['execute']>) {
        observer.observeBash();
        return tool.execute(...args);
      },
    },
  ];
}
