// Pure rule of a GitHub refusal that ends by itself. No I/O, clock or storage.

/**
 * The GitHub failures that pass by themselves: the rate limit of the App (its window) and a transport that did not answer. Whatever met one
 * waits and tries again; it is never a definitive failure, a lost round or a recorded loss.
 */
const githubWaitCodes: ReadonlySet<string> = new Set(['GITHUB_RATE_LIMITED', 'GITHUB_TRANSPORT_UNAVAILABLE']);

/** Whether `code` is a GitHub failure that passes by itself. */
export const isGitHubWait = (code: string | null | undefined): boolean => code !== null && code !== undefined && githubWaitCodes.has(code);

/** The seconds a GitHub refusal that passes by itself waits when GitHub gave no window. */
export const githubWaitDefaultSeconds = 60;
