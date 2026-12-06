import type { GitHubOrigin, GitHubQuota, GitHubQuotaView, GitHubRequestCount, GitHubUsage } from '../../contracts/index.js';
import type { HttpResponse } from './responses.js';

// The controller's GitHub consumption, in memory: what it sent, by origin, and the rate limit GitHub reported with each answer. No request
// and no state outside the ledger; the clock is a parameter.

type Window = { installationId: number; resource: string; limit: number; remaining: number; used: number; reset: number; observedAt: number };
type Counts = Partial<Record<GitHubOrigin, GitHubRequestCount>>;

const count = (counts: Counts, origin: GitHubOrigin, notModified: boolean) => {
  const current = counts[origin] ?? { requests: 0, notModified: 0 };
  counts[origin] = { requests: current.requests + 1, notModified: current.notModified + (notModified ? 1 : 0) };
};

/** The `x-ratelimit-*` headers of an answer; undefined when any of them is missing or malformed. */
function reported(response: HttpResponse) {
  const number = (name: string) => {
    const value = response.headers.get(`x-ratelimit-${name}`);
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const [limit, remaining, used, reset] = [number('limit'), number('remaining'), number('used'), number('reset')];
  const resource = response.headers.get('x-ratelimit-resource') ?? 'core';
  if (limit === undefined || remaining === undefined || used === undefined || reset === undefined || !/^[a-z_]{1,64}$/.test(resource)) return undefined;
  return { limit, remaining, used, reset, resource };
}

export type UsageLedger = ReturnType<typeof createUsageLedger>;

export function createUsageLedger(now: () => number) {
  const since = now();
  const total: Counts = {};
  const windows = new Map<string, { window: Window; counts: Counts }>();
  return {
    /** One request the controller sent, with the answer it got (undefined: no answer was read). `installationId` undefined: the
     * installation is not known (a self-revocation is authenticated by the token alone), so the request counts in no window. */
    record(installationId: number | undefined, origin: GitHubOrigin, response: HttpResponse | undefined) {
      const notModified = response?.status === 304;
      count(total, origin, notModified);
      const quota = response && reported(response);
      if (!quota || installationId === undefined) return;
      const key = `${installationId}\n${quota.resource}`;
      const current = windows.get(key);
      // An answer of an earlier window arrived late: it belongs to no window still reported.
      if (current && quota.reset < current.window.reset) return;
      const entry = current && quota.reset === current.window.reset ? current : { window: { installationId, ...quota, observedAt: now() }, counts: {} };
      // Answers of the same window may arrive out of order: the one that used the most is the latest GitHub state.
      if (quota.used >= entry.window.used) entry.window = { installationId, ...quota, observedAt: now() };
      count(entry.counts, origin, notModified);
      windows.set(key, entry);
    },
    /** The core rate limit of an installation while its reported window is open; undefined when unknown or ended. */
    quota(installationId: number): GitHubQuota | undefined {
      const window = windows.get(`${installationId}\ncore`)?.window;
      if (!window || window.reset * 1000 <= now()) return undefined;
      return { limit: window.limit, remaining: window.remaining, resetInSeconds: Math.ceil((window.reset * 1000 - now()) / 1000) };
    },
    usage(): GitHubUsage {
      const quotas = [...windows.values()].map(({ window, counts }): GitHubQuotaView => {
        const counted = Object.values(counts).reduce((sum, item) => sum + item.requests - item.notModified, 0);
        return {
          installationId: window.installationId,
          resource: window.resource,
          limit: window.limit,
          remaining: window.remaining,
          used: window.used,
          resetAt: new Date(window.reset * 1000).toISOString(),
          observedAt: new Date(window.observedAt).toISOString(),
          byOrigin: structuredClone(counts),
          unattributed: Math.max(0, window.used - counted),
        };
      });
      return { since: new Date(since).toISOString(), byOrigin: structuredClone(total), quotas };
    },
  };
}
