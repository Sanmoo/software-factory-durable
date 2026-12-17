import { z } from 'zod';
import { opencodeGoCredentialFile } from '../contracts/index.js';
import { readCredentialFile, saveCredentialFile } from './credential-file.js';

/** The shape of an OpenCode API key, checked offline: every key of the OpenCode console starts with `oc_sk_`. */
export const opencodeGoKeyFormat = /^oc_sk_\S{1,4090}$/;
const credentialSchema = z.strictObject({ type: z.literal('api-key'), value: z.string().regex(opencodeGoKeyFormat), createdAt: z.iso.datetime() });
export type OpencodeGoCredential = z.infer<typeof credentialSchema>;

/** Reads the opencode-go credential file of a role: a private (0600) regular file of this user, never followed through a link. */
export const readOpencodeGoCredential = (path: string): Promise<OpencodeGoCredential> => readCredentialFile(path, credentialSchema);

/**
 * Writes the installation's opencode-go credential file (0600) in the format of the Claude Code one: `{ type: "api-key", value,
 * createdAt }`. Throws OPENCODE_GO_CREDENTIAL_FORMAT or OPENCODE_GO_CREDENTIAL_PATH, never the value.
 */
export async function saveOpencodeGoCredential(root: string, value: string): Promise<void> {
  if (!opencodeGoKeyFormat.test(value)) throw new Error('OPENCODE_GO_CREDENTIAL_FORMAT');
  const credential: OpencodeGoCredential = { type: 'api-key', value, createdAt: new Date().toISOString() };
  await saveCredentialFile(root, opencodeGoCredentialFile, credential, 'OPENCODE_GO_CREDENTIAL_PATH');
}

/** The usage endpoint of OpenCode Go: its 5-hour, weekly and monthly meters, asked with the same key. */
export const opencodeGoUsageUrl = 'https://opencode.ai/inference/go/v1/usage';
const meter = z.looseObject({ status: z.string(), resetsAt: z.string().optional() });
const usageSchema = z.looseObject({
  usage: z.looseObject({ rolling: meter.optional(), weekly: meter.optional(), monthly: meter.optional() }),
});

/**
 * What the usage endpoint says of the credential's quota: a meter `rate-limited` (with the latest `resetsAt` among them, null when none gives
 * one), no meter `rate-limited`, or a request that failed (not-ok status, invalid body, timeout or exception) with a short reason. Bounded by
 * its own short timeout.
 */
export type OpencodeGoUsage = { kind: 'exhausted'; resetsAt: string | null } | { kind: 'not-exhausted' } | { kind: 'failed'; reason: string };
export async function opencodeGoUsage(key: string, signal: AbortSignal, fetchUsage: typeof fetch = fetch): Promise<OpencodeGoUsage> {
  try {
    const response = await fetchUsage(opencodeGoUsageUrl, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) return { kind: 'failed', reason: `status ${response.status}` };
    const parsed = usageSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) return { kind: 'failed', reason: 'invalid body' };
    const { rolling, weekly, monthly } = parsed.data.usage;
    const limited = [rolling, weekly, monthly].filter(item => item?.status === 'rate-limited');
    if (!limited.length) return { kind: 'not-exhausted' };
    const resets = limited.map(item => Date.parse(item?.resetsAt ?? '')).filter(Number.isFinite);
    return { kind: 'exhausted', resetsAt: resets.length ? new Date(Math.max(...resets)).toISOString() : null };
  } catch (error) {
    return { kind: 'failed', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'exception' };
  }
}

/** The longest API message a refusal keeps: enough for the provider's sentence, never a whole response. */
export const providerMessageLimit = 512;
/**
 * A failed request of the opencode-go model, by the provider's answer as the Pi reports it (`<status>: <body>` or `<status> <text>`): a
 * refused key or subscription (401, 403), a 429 (a used-up quota when the body's `error.type` says the plan's limit ran out, else a rate
 * limit until the usage endpoint says otherwise), another permanent refusal (any other 4xx but 408), or a transient failure (network,
 * timeout, 5xx), which keeps the rule of every transient failure. The API message is the body's `message`.
 */
export type ProviderFailure =
  { kind: 'transient' } | { kind: 'credential-refused' | 'quota-limit' | 'rate-limit' | 'provider-refused'; status: number; message: string };
export function providerFailureOf(errorMessage: string | undefined): ProviderFailure {
  const match = /^([1-5][0-9]{2}):?\s+([\s\S]*)$/.exec(errorMessage ?? '');
  const status = match ? Number(match[1]) : null;
  if (status === null || status < 400 || status >= 500 || status === 408) return { kind: 'transient' };
  const message = apiMessage(match![2]!).slice(0, providerMessageLimit);
  if (status === 401 || status === 403) return { kind: 'credential-refused', status, message };
  return { kind: status === 429 ? tooManyRequests(match![2]!) : 'provider-refused', status, message };
}

/** A 429 whose body says a limit of the plan (5-hour, weekly or monthly) ran out is a used-up quota; any other is a rate limit. */
const tooManyRequests = (body: string) => (errorType(body) === 'GoUsageLimitError' ? ('quota-limit' as const) : ('rate-limit' as const));

/** The `type` of an error body: the enveloped error's (`{ type: 'error', error: { type } }`, `{ error: { type } }`), else its own (`{ type }`, as
 * the Pi reports the parsed error), if any. */
function errorType(body: string): unknown {
  try {
    const value = JSON.parse(body) as { type?: unknown; error?: { type?: unknown } };
    return value.error?.type ?? value.type;
  } catch {
    return undefined;
  }
}

/** The `message` of an error body (`{ message }`, `{ error: { message } }`), else the text itself. */
function apiMessage(body: string): string {
  try {
    const value = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } };
    const message = typeof value.message === 'string' ? value.message : value.error?.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  } catch {
    /* Not JSON: the text is the message. */
  }
  return body.trim();
}
