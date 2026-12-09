// Retry timing of the Jira remote links desk.

/** The earliest instant of the next request after Jira asked to wait `waitSeconds` (429/5xx Retry-After), from the answer instant `at`. */
export const retryNotBefore = (at: string, waitSeconds: number) => new Date(Date.parse(at) + waitSeconds * 1000).toISOString();
