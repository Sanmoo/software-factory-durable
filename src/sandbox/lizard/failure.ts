import type { LizardServiceFailure } from './service.js';

/** A Lizard failure as one line for the Operator: its kind, the API's own code and its bounded detail; never the key. */
export const describeFailure = (failure: LizardServiceFailure) => [failure.kind, failure.code, failure.detail].filter(Boolean).join(' ');

/** Any text collapsed into one line of at most 300 characters: a log's cause, a snapshot's error or a command's output. */
export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);
