/** The installation's Claude Code credential file: the one `factory login --harness claude-code` writes and the Claude Code Builder reads. */
export const claudeCodeCredentialFile = 'credentials/claude-code.json';
// Format only, no network: the subscription token `claude setup-token` prints, or an Anthropic API key. Pasting one kind for the other fails.
export const claudeCodeCredentialFormats = {
  'subscription-token': /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,4000}$/,
  'api-key': /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,4000}$/,
} as const;
export type ClaudeCodeCredentialType = keyof typeof claudeCodeCredentialFormats;

/** The type and the creation date of a credential file's JSON when it holds exactly a value in the format of its type; else null. */
export function claudeCodeCredentialOf(json: unknown): { type: ClaudeCodeCredentialType; createdAt: string } | null {
  if (!json || typeof json !== 'object' || Object.keys(json).sort().join() !== 'createdAt,type,value') return null;
  const { type, value, createdAt } = json as Record<string, unknown>;
  if (type !== 'subscription-token' && type !== 'api-key') return null;
  if (typeof value !== 'string' || !claudeCodeCredentialFormats[type].test(value)) return null;
  return typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) ? { type, createdAt } : null;
}
