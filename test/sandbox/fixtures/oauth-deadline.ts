/**
 * The explicit Host deadline of the OAuth `deadline` mode. Its length is never waited: the provider preload runs it on a clock that
 * elapses when the held provider request arrives. A day, so that a real timer of this length never fires within a test run.
 */
export const oauthDeadlineMs = 86_400_000;
