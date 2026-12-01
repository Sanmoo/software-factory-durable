/** Whether any string of a schema-bounded public tree (at any depth, before JSON escaping) holds one of the secrets. */
export function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === 'string') return secrets.some(secret => value.includes(secret));
  if (value !== null && typeof value === 'object') return Object.values(value).some(item => containsSecret(item, secrets));
  return false;
}
