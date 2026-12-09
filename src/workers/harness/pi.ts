import { piProfileId } from '../../contracts/index.js';
import type { HarnessAdapter, LegacyProfile, ReviewerProfile } from './types.js';

const legacyValid = (profile: LegacyProfile) =>
  !!profile.apiKey &&
  !!profile.provider.models?.some(model => model.id === profile.modelId) &&
  Object.keys(profile.provider).every(key => ['api', 'baseUrl', 'models'].includes(key));
const oauthValid = (profile: Exclude<ReviewerProfile, LegacyProfile>) =>
  profile.auth === 'factory-oauth' && profile.providerId === 'openai' && profile.modelId === 'gpt-6-luna' && profile.api === 'openai-responses';

/** The Pi Harness: the Pi package this release installs, reaching its model by the Factory's OAuth or by an API key. */
export const piHarness: HarnessAdapter<ReviewerProfile> = {
  profileValid(profile) {
    if (profile.id !== piProfileId || !profile.providerId || !profile.modelId || !profile.systemPrompt) return false;
    return 'apiKey' in profile ? legacyValid(profile) : oauthValid(profile);
  },
  startReceipt: () => ({ harness: 'pi', profile: { id: piProfileId }, format: 'pi-session-jsonl-v3' }),
  credentialKind: async profile => ('auth' in profile ? profile.auth : 'api-key'),
};
