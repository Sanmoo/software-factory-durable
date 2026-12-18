/**
 * The seconds a `Retry-After` value asks to wait from `nowMs`: delta-seconds or an HTTP-date (RFC 9110 §10.2.3); undefined when absent or
 * neither. A date already past gives a wait of zero or less: each reader bounds the wait by its own limits.
 */
export function retryAfterSeconds(value: string | undefined, nowMs: number): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.ceil((date - nowMs) / 1000) : undefined;
}
