import { opencodeGoModel, piProfileId } from '../../contracts/index.js';
import type { HarnessAdapter } from './adapter.js';
import type { ApiKeyProfile, LegacyProfile, ReviewerProfile, SessionUsage, SessionUsageEntry } from './types.js';

const legacyValid = (profile: LegacyProfile) =>
  !!profile.apiKey &&
  !!profile.provider.models?.some(model => model.id === profile.modelId) &&
  Object.keys(profile.provider).every(key => ['api', 'baseUrl', 'models'].includes(key));
const oauthValid = (profile: Exclude<ReviewerProfile, LegacyProfile>) =>
  profile.auth === 'factory-oauth' && profile.providerId === 'openai' && profile.modelId === 'gpt-6-luna' && profile.api === 'openai-responses';
const apiKeyValid = (profile: ApiKeyProfile) =>
  profile.providerId === opencodeGoModel.providerId &&
  profile.modelId === opencodeGoModel.modelId &&
  profile.api === opencodeGoModel.api &&
  profile.credentialFile.startsWith('/');

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const text = (value: unknown) => (typeof value === 'string' && value.length <= 256 ? value : null);

/** Usage entries of a Pi session (JSONL v3), as the SDK recorded them per assistant message, usage entry, compaction or branch summary. An entry that carries a usage object we cannot read is counted as `malformed` (a gap). */
function piSessionUsage(data: Buffer, sessionId: string): SessionUsage {
  const entries: SessionUsageEntry[] = [];
  let malformed = 0;
  const lines = data.toString('utf8').split('\n');
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
    } catch {
      malformed++;
      continue;
    }
    if (!value || typeof value !== 'object') {
      malformed++;
      continue;
    }
    const message = value.type === 'message' && value.message && typeof value.message === 'object' ? (value.message as Record<string, unknown>) : null;
    const usage = (
      message?.role === 'assistant'
        ? message.usage
        : value.type === 'usage' || value.type === 'compaction' || value.type === 'branch_summary'
          ? value.usage
          : undefined
    ) as Record<string, unknown> | undefined;
    if (usage === undefined) continue;
    const id = text(value.id);
    const input = count(usage?.input),
      output = count(usage?.output),
      cacheRead = count(usage?.cacheRead),
      cacheWrite = count(usage?.cacheWrite);
    if (!id || input === null || output === null || cacheRead === null || cacheWrite === null) {
      malformed++;
      continue;
    }
    const total = count(usage.totalTokens) ?? input + output + cacheRead + cacheWrite;
    const cost = usage.cost && typeof usage.cost === 'object' ? count((usage.cost as Record<string, unknown>).total) : null;
    const stop = message ? message.stopReason : undefined;
    entries.push({
      id,
      provider: text(message?.provider ?? value.provider),
      model: text(message?.model ?? value.model),
      outcome: stop === 'error' ? 'error' : stop === 'aborted' ? 'aborted' : message ? 'ok' : 'other',
      tokens: { input, output, cacheRead, cacheWrite, total },
      cost,
    });
  }
  return { state: 'read', sessionId, entries, malformed };
}

/** The Pi Harness: the Pi package this release installs, reaching its model by the Factory's OAuth or by an API key (its file's, or a fixture's). */
export const piHarness: HarnessAdapter<ReviewerProfile> = {
  profileValid(profile) {
    if (profile.id !== piProfileId || !profile.providerId || !profile.modelId || !profile.systemPrompt) return false;
    if ('apiKey' in profile) return legacyValid(profile);
    return profile.auth === 'api-key' ? apiKeyValid(profile) : oauthValid(profile);
  },
  startReceipt: () => ({ harness: 'pi', profile: { id: piProfileId }, format: 'pi-session-jsonl-v3' }),
  credentialKind: async profile => ('auth' in profile ? profile.auth : 'api-key'),
  workerSession: async (options, invocation, receipt) => (await import('../worker-session.js')).executeSession(options, invocation, receipt),
  triagerSession: async options => (await import('../triager-session.js')).runTriagerSession(options),
  retrospectorSession: async options => (await import('../retrospector-session.js')).runRetrospectorSession(options),
  sessionUsage: piSessionUsage,
};
