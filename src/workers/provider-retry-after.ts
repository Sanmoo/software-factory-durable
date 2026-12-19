import { retryAfterSeconds } from '../contracts/index.js';

/**
 * The seconds a provider's error response asks to wait: `retry-after-ms` (milliseconds) prevails over `retry-after` (seconds or an
 * HTTP-date); undefined when neither is readable. A date already past asks for no wait; Control bounds the wait it takes.
 */
export function providerRetryAfter(headers: Headers, nowMs: number): number | undefined {
  const ms = headers.get('retry-after-ms')?.trim();
  const seconds = ms !== undefined && /^\d+(\.\d+)?$/.test(ms) ? Number(ms) / 1000 : retryAfterSeconds(headers.get('retry-after') ?? undefined, nowMs);
  // Kept a finite whole number, so a value too large for JSON still reaches Control as a very long wait.
  return seconds === undefined ? undefined : Math.min(Math.max(0, Math.ceil(seconds)), Number.MAX_SAFE_INTEGER);
}

/**
 * The `fetch` of an API-key session's provider requests: the Pi drops the headers of an error response, so this one keeps the wait the
 * last error response asked for (none when it asked for none). Each request goes through the global `fetch` of the moment.
 */
export function retryAfterFetch(now: () => number = Date.now) {
  let seconds: number | undefined;
  const providerFetch: typeof fetch = async (input, init) => {
    const response = await globalThis.fetch(input, init);
    if (!response.ok) seconds = providerRetryAfter(response.headers, now());
    return response;
  };
  return { fetch: providerFetch, retryAfterSeconds: () => seconds };
}
