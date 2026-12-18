import { z } from 'zod';
import type { RevocationResult } from '../../contracts/index.js';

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
    /** GitHub's own `message` of a 403 (at most 512 characters): the read that knows the endpoint may tell a plan limit from a denial. */
    readonly githubMessage?: string,
    /** The `errors[].code` of a 422 (Validation Failed): the write that knows the resource may tell `already_exists` from a refusal. */
    readonly validationCodes?: readonly string[],
  ) {
    super(code);
  }
}

/** GitHub's `message` of an answer, bounded; undefined when the body is not GitHub's JSON error. */
export function githubMessageOf(body: string): string | undefined {
  try {
    const parsed = z.object({ message: z.string() }).safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.message.slice(0, 512) : undefined;
  } catch {
    return undefined;
  }
}

/** The `errors[].code` of GitHub's JSON error (at most 16), empty when the body has none. */
function validationCodesOf(body: string): string[] {
  try {
    const parsed = z.object({ errors: z.array(z.object({ code: z.string().max(64) }).passthrough()).max(16) }).safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.errors.map(error => error.code) : [];
  } catch {
    return [];
  }
}

/** The failure of a status that is not a rate limit, with GitHub's message of a 403 and the validation codes of a 422. */
function statusError(failure: string, status: number, body: string): AccessFailure {
  const message = status === 403 ? githubMessageOf(body) : undefined;
  return new AccessFailure(failure, undefined, undefined, status, message, status === 422 ? validationCodesOf(body) : undefined);
}

/** A 403 whose message asks to upgrade to GitHub Pro: the feature the request reads is not offered on the owner's plan for this repository
 * (a private repository of a free account). Only the read that asked for such a feature may conclude it; any other text is a denial. */
export const planUnavailable = (error: unknown): boolean =>
  error instanceof AccessFailure && error.status === 403 && (error.githubMessage ?? '').includes('Upgrade to GitHub Pro');

/** A GitHub payload that does not have the shape the read expects. */
export class InvalidGitHubObservation extends Error {
  constructor() {
    super('INVALID_GITHUB_PAYLOAD');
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
export function responseDeferral(response: HttpResponse, failed: boolean, graphql: boolean, now: number, conditional = false): number | undefined {
  const { status, headers } = response;
  const wait = rateLimitWait(status, headers, now);
  if (wait !== undefined) throw new AccessFailure('GITHUB_RATE_LIMITED', wait);
  // A conditional request (If-None-Match) answered 304: the payload the caller holds is still current (the CLI exits non-zero on it).
  if (conditional && status === 304) return exhaustedWait(headers, now);
  const failure = statusFailure(status, failed, graphql);
  if (failure) throw statusError(failure, status, response.body);
  const selected = headers.get('x-github-api-version-selected');
  if (selected !== version && !(graphql && selected === undefined)) throw new AccessFailure('GITHUB_API_VERSION_MISMATCH');
  return exhaustedWait(headers, now);
}

/** The wait a successful answer that spent the last request of the quota imposes on the next one. */
function exhaustedWait(headers: Map<string, string>, now: number) {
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

/** The page size GitHub answers when a request names none. */
const defaultPageSize = '30';

/** The same fixed query (each once, same value), nothing else besides a numeric page, the page size of the request it continues (the
 * 100 of the listings that follow pages, or the one a single GET asks, such as the stacks probe's one) and, on a listing GitHub pages by
 * cursor, one `after` cursor. The link never chooses that size: it repeats the request's own. */
function samePaging(url: URL, current: URL, cursor: boolean) {
  const paging = cursor ? ['page', 'per_page', 'after'] : ['page', 'per_page'];
  const fixed = [...current.searchParams.entries()].filter(([name]) => !paging.includes(name));
  const pageSize = (at: URL) => at.searchParams.get('per_page') ?? defaultPageSize;
  return (
    [...url.searchParams.keys()].every(name => [...paging, ...fixed.map(([key]) => key)].includes(name)) &&
    url.searchParams.getAll('after').length <= 1 &&
    fixed.every(([key, value]) => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key) === value) &&
    /^\d+$/.test(url.searchParams.get('page') ?? '') &&
    pageSize(url) === pageSize(current)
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
    if (!sameListing(url, current, suffix) || !samePaging(url, current, suffix(current.pathname) === '/activity') || (parsed[2] === 'next' && next))
      throw new AccessFailure('INVALID_PAGINATION');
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

/** GitHub's status of a failed answer, when it answered. */
export const answeredStatus = (error: unknown): { status?: number } =>
  error instanceof AccessFailure && error.status !== undefined ? { status: error.status } : {};

/** Whether a write that failed after being sent changed nothing: GitHub rate-limited it or answered 4xx. Anything else (transport loss, 5xx,
 * an unparseable success) may have applied it. */
export function knownWriteFailure(error: unknown): boolean {
  return error instanceof AccessFailure && (error.code === 'GITHUB_RATE_LIMITED' || (error.status !== undefined && error.status >= 400 && error.status < 500));
}

/** The outcome of one self-revocation `DELETE /installation/token` from its status (NaN: no status line) and whether gh failed. */
export function revocationOf(status: number, failed: boolean): RevocationResult {
  if (status === 204 && !failed)
    return {
      kind: 'revoked',
      code: 'GITHUB_TOKEN_REVOKED',
      nextStep:
        'GitHub revoked this installation token. Copies already made by code that received it stop working, but this is not proof that the activity ceased.',
    };
  if (status === 401)
    return {
      kind: 'already-invalid',
      code: 'GITHUB_TOKEN_NOT_ACCEPTED',
      nextStep: 'GitHub no longer accepts this token (expired or revoked earlier). This is not proof of cessation and not a revocation by this attempt.',
    };
  if (status >= 400 && status < 500 && status !== 429)
    return {
      kind: 'failed',
      code: 'GITHUB_REVOCATION_REJECTED',
      nextStep: 'GitHub rejected the revocation; the token stays valid until its expiresAt. Not repeated automatically.',
    };
  return {
    kind: 'unknown',
    code: 'GITHUB_REVOCATION_OUTCOME_UNKNOWN',
    nextStep: 'GitHub gave no conclusive answer; the token may still be valid until its expiresAt. Not repeated automatically; not proof of cessation.',
  };
}

export type PullMutationField = 'markPullRequestReadyForReview' | 'convertPullRequestToDraft' | 'reopenPullRequest';
type MutatedPull = { number: number; nodeId: string };

/** A draft/ready or reopen mutation of one pull request node, correlated by a UUID; anything else is refused before issuing a grant. */
export function validPullMutation(pullRequest: MutatedPull, field: PullMutationField | null, clientMutationId: string): field is PullMutationField {
  return (
    Number.isSafeInteger(pullRequest.number) &&
    pullRequest.number > 0 &&
    /^[A-Za-z0-9_=-]{1,256}$/.test(pullRequest.nodeId) &&
    field !== null &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(clientMutationId)
  );
}

const mutationResult = z.object({
  clientMutationId: z.string().nullable(),
  pullRequest: z.object({
    id: z.string(),
    number: z.number().int(),
    isDraft: z.boolean(),
    headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
    state: z.string().max(16).optional(),
  }),
});

/** The mutation result is for the same node, number and correlation, in the requested state. */
function asRequested(result: z.infer<typeof mutationResult>, field: PullMutationField, pullRequest: MutatedPull, clientMutationId: string): boolean {
  const state = field === 'reopenPullRequest' ? result.pullRequest.state === 'OPEN' : result.pullRequest.isDraft === (field === 'convertPullRequestToDraft');
  return (
    state && result.pullRequest.id === pullRequest.nodeId && result.pullRequest.number === pullRequest.number && result.clientMutationId === clientMutationId
  );
}

const graphqlError = z.object({ type: z.string().max(64).optional(), message: z.string().optional().catch(undefined) });
/** A refused mutation from its first GraphQL error: the code its `type` gives and its `message` (at most 512 characters) when it is text. */
function refusal(error: z.infer<typeof graphqlError>): { kind: 'refused'; code: string; message?: string } {
  const code = `GITHUB_GRAPHQL_${(error.type ?? 'ERROR').replace(/[^A-Z_]/g, '').slice(0, 40)}`;
  return error.message === undefined ? { kind: 'refused', code } : { kind: 'refused', code, message: error.message.slice(0, 512) };
}

/** What a GraphQL mutation answer says: `applied` only for the same node, number and correlation in the requested state; `refused` for
 * GitHub errors without a result (nothing changed), with the code of the first error's `type` and its `message` (at most 512 characters)
 * when it is text; `unexpected` for anything else (it may have applied). */
export function mutationOutcome(
  body: unknown,
  field: PullMutationField,
  pullRequest: MutatedPull,
  clientMutationId: string,
): { kind: 'applied'; draft: boolean; headSha: string } | { kind: 'refused'; code: string; message?: string } | { kind: 'unexpected' } {
  const parsed = z
    .object({
      data: z
        .object({ [field]: mutationResult.nullable() })
        .nullable()
        .optional(),
      errors: z.array(graphqlError).default([]),
    })
    .safeParse(body);
  if (!parsed.success) return { kind: 'unexpected' };
  const result = (parsed.data.data?.[field] ?? null) as z.infer<typeof mutationResult> | null;
  const errors = parsed.data.errors;
  if (errors[0] && !result) return refusal(errors[0]);
  if (!result || errors.length || !asRequested(result, field, pullRequest, clientMutationId)) return { kind: 'unexpected' };
  return { kind: 'applied', draft: result.pullRequest.isDraft, headSha: result.pullRequest.headRefOid };
}
