/**
 * What the failed model request of a Pi session says to the Factory, read from the facts the Pi delivers: the HTTP status and the
 * `code`/`type` fields of the provider's error body. Never from the prose of the provider's message (which only goes, filtered and
 * bounded, to the operator when the provider refused for good) and never from a flag of the SDK that says a request may be repeated.
 * The class is what Control decides on; a failure these facts do not settle is `ambiguous` and authorizes nothing.
 */

/** The classes a provider's failure can be told apart by. A used-up quota and an explicit lack of credits are two classes, both fit to switch. */
export const providerFailureClasses = ['credential-refused', 'model-not-found', 'quota-limit', 'credits-exhausted', 'rate-limit', 'provider-refused'] as const;
export type ProviderFailureClass = (typeof providerFailureClasses)[number];

/**
 * `unavailable`: the provider or its transport failed (HTTP 408 or 5xx, a request that did not connect or timed out, a stream cut), which
 * repeating may fix. `ambiguous`: nothing recognised, so no class. Else the class, the HTTP status when the failure has one, the API
 * message (only of a refusal the operator fixes) and the reset the provider gave (only of a used-up quota, when reliable).
 */
export type ProviderFailure =
  { kind: 'unavailable' } | { kind: 'ambiguous' } | { kind: ProviderFailureClass; status: number | null; message?: string; resetsAt?: string };

/** The longest API message a refusal keeps: enough for the provider's sentence, never a whole response. */
export const providerMessageLimit = 512;
/** The farthest a reset may lie to be believed: a value beyond it (or a unit mistaken) is not a deadline. */
export const reliableResetHorizonMs = 31 * 24 * 60 * 60 * 1000;

/** The `code` or `type` an OpenAI error body gives for a used-up limit of a ChatGPT subscription: the plan's own, the one shared with other apps, a workspace member's. */
const subscriptionLimitSignals: ReadonlySet<string> = new Set([
  'usage_limit_reached',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_workplace_individual_usage_limit_exceeded',
]);
/** The `code` or `type` an OpenAI error body gives for an account without balance or credits. */
const insufficientBalanceSignals: ReadonlySet<string> = new Set(['insufficient_quota']);

/** A statement of a failure the SDK's transport raises itself (no HTTP answer behind it), whatever the provider. */
const transportFailure = /^(?:Connection error\.|Request timed out\.|OpenAI Responses stream ended before a terminal response event$)/;
export const isTransportFailure = (text: string) => transportFailure.test(text);

/** The reset of a body that says one, as an instant: epoch seconds in `resets_at`, or `resets_in_seconds` from `now`; none unless reliable. */
export function resetOf(body: Record<string, unknown> | undefined, now: number): string | undefined {
  if (!body) return undefined;
  const at = typeof body.resets_at === 'number' ? body.resets_at * 1000 : undefined;
  const after = typeof body.resets_in_seconds === 'number' ? now + body.resets_in_seconds * 1000 : undefined;
  const reset = at ?? after;
  if (reset === undefined || !Number.isFinite(reset) || reset <= now || reset > now + reliableResetHorizonMs) return undefined;
  return new Date(reset).toISOString();
}

/** The structured fields of an error body as the Pi reports it: the object, enveloped (`{ error }`) or not. */
function bodyOf(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const inner = record.error;
    return typeof inner === 'object' && inner !== null && !Array.isArray(inner) ? (inner as Record<string, unknown>) : record;
  } catch {
    return undefined;
  }
}

/** The `code` and `type` strings of a body, or, when the body was cut by the Pi and no longer parses, the ones its text still shows. */
function signalsOf(text: string, body: Record<string, unknown> | undefined): string[] {
  const fields = body ? [body.code, body.type] : [...text.matchAll(/"(?:code|type)"\s*:\s*"([A-Za-z0-9_.-]{1,128})"/g)].map(match => match[1]);
  return fields.filter((value): value is string => typeof value === 'string');
}

/** The API message of a body, bounded; empty when it gives none. */
const messageOf = (body: Record<string, unknown> | undefined) => (typeof body?.message === 'string' ? body.message.trim().slice(0, providerMessageLimit) : '');

/** What a code the stream itself reports (a `response.failed` event, `<code>: <message>`) says; the HTTP status is not known then. */
function streamedFailure(signal: string): ProviderFailure {
  if (subscriptionLimitSignals.has(signal)) return { kind: 'quota-limit', status: null };
  if (insufficientBalanceSignals.has(signal)) return { kind: 'credits-exhausted', status: null };
  if (signal === 'rate_limit_exceeded') return { kind: 'rate-limit', status: null };
  if (signal === 'server_error') return { kind: 'unavailable' };
  return { kind: 'ambiguous' };
}

/** The failure a failed HTTP answer of the OpenAI API is: the explicit limits and balance first, then what the status says. */
function openaiHttpFailure(status: number, line: string, now: number): ProviderFailure {
  const body = bodyOf(line);
  const signals = signalsOf(line, body);
  const answered = status >= 400 && status < 500;
  if (answered && signals.some(signal => subscriptionLimitSignals.has(signal))) {
    const resetsAt = resetOf(body, now);
    return { kind: 'quota-limit', status, ...(resetsAt ? { resetsAt } : {}) };
  }
  if (answered && signals.some(signal => insufficientBalanceSignals.has(signal))) return { kind: 'credits-exhausted', status };
  if (status === 408 || status >= 500) return { kind: 'unavailable' };
  return answered ? refusalOf(status, signals, messageOf(body)) : { kind: 'ambiguous' };
}

/** What the status of a 4xx answer with no explicit limit says: a refused login, a rate limit, an unknown model or another refusal for good. */
function refusalOf(status: number, signals: readonly string[], message: string): ProviderFailure {
  if (status === 401 || status === 403) return { kind: 'credential-refused', status, message };
  if (status === 429) return { kind: 'rate-limit', status };
  if (signals.includes('model_not_found')) return { kind: 'model-not-found', status, message };
  return { kind: 'provider-refused', status, message };
}

/**
 * The failed request of the OpenAI Responses path, as the Pi delivers it (`OpenAI API error (<status>): <error body>`, with a line of hint
 * added for the two shared-subscription codes; `<code>: <message>` for a failed response of an open stream; the SDK's own statements for a
 * transport failure). An explicit limit of the subscription (its plan's, the shared one, a workspace member's) is a used-up quota, with the
 * reset when the body gives a reliable one; the explicit `insufficient_quota` is a lack of credits; any other 429 is a rate limit, never a
 * lack of credits: a failed OAuth login (401, 403), an isolated 429 and a generic message say nothing of the balance.
 */
export function openaiFailureOf(errorMessage: string | undefined, now: number): ProviderFailure {
  const text = errorMessage ?? '';
  const http = /^OpenAI API error \((\d{3})\): ([^\n]*)/.exec(text);
  // The Pi repeats the status before a body its message already carried: `429 {...}`.
  if (http) return openaiHttpFailure(Number(http[1]), http[2]!.replace(/^\d{3} /, ''), now);
  if (isTransportFailure(text)) return { kind: 'unavailable' };
  const streamed = /^([a-z][a-z0-9_]{2,63}): /.exec(text);
  return streamed ? streamedFailure(streamed[1]!) : { kind: 'ambiguous' };
}
