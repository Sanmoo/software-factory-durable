import { DEFAULT_MAX_BYTES } from '#factory-pi-core/tools/truncate.js';

/**
 * The most bytes of one line the Reviewer's `read` shows: the byte limit of the native read that `reviewerRead` serves on both Harnesses.
 * A line over it comes back as no line at all, so no window ever covers it.
 */
export const reviewerReadLineBytes: number = DEFAULT_MAX_BYTES;
