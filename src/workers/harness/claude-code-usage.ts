import { z } from 'zod';
import type { SessionUsage, SessionUsageEntry } from './types.js';

// The usage record a worker on Claude Code keeps: written by its session (`claude-code-session.ts`), read by its adapter.

const tokenCount = z.number().int().nonnegative();
const usageLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session'), id: z.string().regex(/^[A-Za-z0-9-]{1,128}$/) }),
  z.object({
    type: z.literal('response'),
    id: z.string().min(1).max(256),
    model: z.string().max(256),
    tokens: z.object({ input: tokenCount, output: tokenCount, cacheRead: tokenCount, cacheWrite: tokenCount }),
  }),
  z.object({ type: z.literal('turn'), id: z.string().min(1).max(256), cost: z.number().nonnegative() }),
]);
export type ClaudeCodeUsageLine = z.infer<typeof usageLine>;

const usageLineOf = (text: string) => {
  try {
    return usageLine.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
};
const responseEntry = (line: Extract<ClaudeCodeUsageLine, { type: 'response' }>): SessionUsageEntry => ({
  id: line.id,
  provider: 'anthropic',
  model: line.model,
  outcome: 'ok',
  tokens: { ...line.tokens, total: line.tokens.input + line.tokens.output + line.tokens.cacheRead + line.tokens.cacheWrite },
  cost: null,
});

/**
 * Usage of the record a worker on Claude Code keeps (`claude-code-session.ts`), never of its native session. Each response carries its
 * tokens. The Harness prices a turn as a whole: its estimate goes to the turn's last response and 0 to the others, and the responses of a
 * turn that never ended (its worker died) have no cost. A record with no session line names no session: unavailable.
 */
export function claudeCodeUsage(data: Buffer): SessionUsage {
  const entries: SessionUsageEntry[] = [];
  let sessionId: string | undefined;
  let malformed = 0;
  let turn: SessionUsageEntry[] = [];
  for (const text of data
    .toString('utf8')
    .split('\n')
    .filter(item => item.trim())) {
    const line = usageLineOf(text);
    if (!line) malformed++;
    else if (line.type === 'session') sessionId ??= line.id;
    else if (line.type === 'response') {
      turn.push(responseEntry(line));
      entries.push(turn.at(-1)!);
    } else {
      for (const entry of turn) entry.cost = 0;
      if (turn.length) turn.at(-1)!.cost = line.cost;
      else if (line.cost > 0)
        entries.push({
          id: line.id,
          provider: 'anthropic',
          model: null,
          outcome: 'other',
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          cost: line.cost,
        });
      turn = [];
    }
  }
  return sessionId ? { state: 'read', sessionId, entries, malformed } : { state: 'unavailable', code: 'USAGE_RECORD_INVALID' };
}
