import { z } from 'zod';

// The pure reading of GitHub's answers: a `gh api --include` response (status, rate limit, payload, pagination) and an issued
// installation grant. No request and no state: the caller applies the rate window and registers the secrets.

export const version = '2026-03-10';
export const repositorySchema = z.object({ id: z.number().int().positive().safe(), full_name: z.string(), owner: z.object({ login: z.string() }) });
export const permissionSchema = z.record(z.string(), z.enum(['read', 'write']));

export class AccessFailure extends Error {
  constructor(
    readonly code: string,
    readonly waitSeconds?: number,
    readonly nextStep?: string,
    readonly status?: number,
  ) {
    super(code);
  }
}

export type HttpResponse = { status: number; headers: Map<string, string>; body: string };
export type Grant = { token: string; expiresAt: string; expiry: number; repositoryId: number };

/** Status line, headers (no duplicate) and raw body of a response printed with `--include`. */
export function httpResponse(stdout: string): HttpResponse {
  const match = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(stdout);
  if (!match) throw new AccessFailure('INVALID_GITHUB_RESPONSE');
  const headers = new Map<string, string>();
  for (const line of match[2]!.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator <= 0) throw new AccessFailure('INVALID_GITHUB_HEADERS');
    const name = line.slice(0, separator).toLowerCase();
    if (headers.has(name)) throw new AccessFailure('INVALID_GITHUB_HEADERS');
    headers.set(name, line.slice(separator + 1).trim());
  }
  return { status: Number(match[1]), headers, body: match[3]! };
}

/** Seconds until the quota resets, from `x-ratelimit-reset` (epoch seconds). */
function resetWait(headers: Map<string, string>, now: number) {
  const reset = headers.get('x-ratelimit-reset');
  return reset && /^\d+$/.test(reset) ? Math.max(1, Number(reset) - Math.floor(now / 1000)) : undefined;
}

/** Retry-After as delta-seconds or an HTTP-date (RFC 9110 §10.2.3); undefined when absent or neither. */
function retryAfter(retry: string | undefined, now: number) {
  if (retry === undefined) return undefined;
  if (/^\d+$/.test(retry)) return Number(retry);
  const date = Date.parse(retry);
  return Number.isFinite(date) ? Math.ceil((date - now) / 1000) : undefined;
}

/** The wait a rate-limited response imposes (429, or 403 with Retry-After or an exhausted quota); undefined for any other response.
 * Retry-After, else the reset, else 60 s; always within [1 s, 1 day]. */
function rateLimitWait(status: number, headers: Map<string, string>, now: number) {
  const retry = headers.get('retry-after');
  if (status !== 429 && !(status === 403 && (retry !== undefined || headers.get('x-ratelimit-remaining') === '0'))) return undefined;
  return Math.min(Math.max(retryAfter(retry, now) ?? resetWait(headers, now) ?? 60, 1), 86400);
}

/** The failure a status that is not a rate limit carries (also gh failing on a REST 200); undefined for a success. */
function statusFailure(status: number, failed: boolean, graphql: boolean) {
  if (status === 404) return 'GITHUB_NOT_FOUND_OR_HIDDEN';
  if (status === 401 || status === 403) return 'GITHUB_ACCESS_DENIED';
  return (failed && !(graphql && status === 200)) || status < 200 || status >= 300 ? 'GITHUB_QUERY_FAILED' : undefined;
}

/** `graphql`: GraphQL has no REST API version (a selected-version header, when present, must still match) and reports its errors in a 200
 * body (gh then exits non-zero): the caller inspects that body. Throws the failure the response carries; otherwise the seconds a
 * successful response that exhausted the quota defers the NEXT request (this one is still valid). */
export function responseDeferral(response: HttpResponse, failed: boolean, graphql: boolean, now: number): number | undefined {
  const { status, headers } = response;
  const wait = rateLimitWait(status, headers, now);
  if (wait !== undefined) throw new AccessFailure('GITHUB_RATE_LIMITED', wait);
  const failure = statusFailure(status, failed, graphql);
  if (failure) throw new AccessFailure(failure, undefined, undefined, status);
  const selected = headers.get('x-github-api-version-selected');
  if (selected !== version && !(graphql && selected === undefined)) throw new AccessFailure('GITHUB_API_VERSION_MISMATCH');
  return headers.get('x-ratelimit-remaining') === '0' ? Math.min(resetWait(headers, now) ?? 60, 86400) : undefined;
}

/** The JSON payload; null for an empty 204. */
export function responseBody(response: HttpResponse): unknown {
  if (response.status === 204 && response.body === '') return null;
  try {
    return JSON.parse(response.body);
  } catch {
    throw new AccessFailure('INVALID_GITHUB_PAYLOAD');
  }
}

/** A link to the same listing: api.github.com, no credentials or fragment, the same repository path (`suffix` undefined: another one). */
function sameListing(url: URL, current: URL, suffix: (pathname: string) => string | undefined) {
  const pathSuffix = suffix(url.pathname);
  return (
    url.origin === 'https://api.github.com' &&
    pathSuffix !== undefined &&
    pathSuffix === suffix(current.pathname) &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}

/** The same fixed query (each once, same value), nothing else besides a numeric page and 100 per page. */
function samePaging(url: URL, current: URL) {
  const fixed = [...current.searchParams.entries()].filter(([name]) => name !== 'page' && name !== 'per_page');
  return (
    [...url.searchParams.keys()].every(name => ['page', 'per_page', ...fixed.map(([key]) => key)].includes(name)) &&
    fixed.every(([key, value]) => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key) === value) &&
    /^\d+$/.test(url.searchParams.get('page') ?? '') &&
    url.searchParams.get('per_page') === '100'
  );
}

/** The next page of a Link header: only the same listing (the repository by name or, as GitHub may write it, by id) and paging; any other
 * relation shape refuses the whole listing. */
export function nextPage(link: string | undefined, endpoint: string, repository: string, repositoryId?: number): string | undefined {
  if (!link) return undefined;
  const current = new URL(endpoint, 'https://api.github.com');
  const prefix = `/repos/${repository}`;
  const suffix = (pathname: string) =>
    pathname.startsWith(`${prefix}/`)
      ? pathname.slice(prefix.length)
      : repositoryId !== undefined && pathname.startsWith(`/repositories/${repositoryId}/`)
        ? pathname.slice(`/repositories/${repositoryId}`.length)
        : undefined;
  let next: string | undefined;
  for (const entry of link.split(',')) {
    const parsed = /^\s*<([^>]+)>;\s*rel="(next|prev|first|last)"\s*$/.exec(entry);
    if (!parsed) throw new AccessFailure('INVALID_PAGINATION');
    const url = new URL(parsed[1]!);
    if (!sameListing(url, current, suffix) || !samePaging(url, current) || (parsed[2] === 'next' && next)) throw new AccessFailure('INVALID_PAGINATION');
    if (parsed[2] === 'next') next = url.pathname + url.search;
  }
  return next;
}

/** An issued installation grant, accepted only with exactly the requested permissions, for exactly the scope's repository, expiring in
 * (30 s, 61 min]. Installation tokens are opaque RFC 6750 token68, not an alphanumeric identifier. */
export function grantOf(body: unknown, required: Readonly<Record<string, string>>, repository: string, now: number): Grant {
  const issued = z
    .object({
      token: z
        .string()
        .min(1)
        .max(1024)
        .regex(/^[a-zA-Z0-9._~+/-]+=*$/),
      expires_at: z.iso.datetime(),
      permissions: permissionSchema,
      repositories: z.array(repositorySchema),
    })
    .safeParse(body);
  if (!issued.success) throw new AccessFailure('INVALID_CREDENTIAL_GRANT');
  const grant = issued.data;
  const expiry = Date.parse(grant.expires_at);
  const [owner] = repository.split('/');
  if (
    expiry <= now + 30000 ||
    expiry > now + 3660000 ||
    JSON.stringify(Object.entries(grant.permissions).sort()) !== JSON.stringify(Object.entries(required).sort()) ||
    grant.repositories.length !== 1 ||
    grant.repositories[0]!.full_name.toLowerCase() !== repository.toLowerCase() ||
    grant.repositories[0]!.owner.login.toLowerCase() !== owner!.toLowerCase()
  )
    throw new AccessFailure('CREDENTIAL_SCOPE_MISMATCH');
  return { token: grant.token, expiresAt: grant.expires_at, expiry, repositoryId: grant.repositories[0]!.id };
}
