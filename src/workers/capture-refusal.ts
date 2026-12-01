/** Ticket 46: capture refusals the owner decides on its read-only guest read, before a source version exists. The guest is
 * unchanged and no source is retained, so they are ordinary tool errors with an actionable reason, never critical(). Every
 * other capture failure (channel, protected Records, stale context, version limit) keeps effects or state unknown: critical. */
const captureRefusals = new Map<string, (limit: number) => string>([
  [
    'EDIT_SOURCE_NOT_LOSSLESS',
    limit =>
      `the file exceeds the edit source limit of ${limit} bytes or is not plain UTF-8 text (or holds protected content), ` +
      'so edit cannot change it. Change it with bash instead (for example an in-place python3 or sed patch); write accepts at most 8192 characters',
  ],
  ['READ_BINARY_UNSUPPORTED', () => 'the file is binary, so edit cannot change it'],
  ['READ_PATH_DENIED', () => 'the path is not a plain path under /workspace or /artifacts'],
  [
    'GUEST_READ_FAILED',
    () => 'the file could not be read (missing, a directory, a symbolic link or unreadable); check the path or create it with write or bash',
  ],
]);
/** Pure rule (ticket 46): the model-visible reason of a capture refusal without effect, or undefined when the failure is critical. */
export function captureRefusal(code: string, sourceMaxBytes = 8192): string | undefined {
  const reason = captureRefusals.get(code);
  return reason === undefined ? undefined : `${code}: ${reason(sourceMaxBytes)}`;
}
