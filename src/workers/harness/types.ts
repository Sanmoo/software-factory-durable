import type { Harness, piProfileId, SessionFormat, WorkerThinkingLevel } from '../../contracts/index.js';

type ReviewerModel = {
  id: string;
  name: string;
  reasoning: boolean;
  input: ('text' | 'image')[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};
/** A Pi profile that reaches its model with an API key of an OpenAI-compatible provider. */
export type LegacyProfile = {
  /** The profile's Harness (absent: the Pi, the only one this release runs). */
  harness?: 'pi';
  /** The name of the Model profile the role was configured from; absent when no definition named it. */
  modelProfile?: string;
  id: typeof piProfileId;
  directory: string;
  systemPrompt: string;
  providerId: string;
  modelId: string;
  apiKey: string;
  provider: { api: 'openai-completions'; baseUrl: string; models: ReviewerModel[] };
};
/**
 * A Builder or Reviewer on the Pi that reaches the opencode-go model with the API key of its credential file: the provider's own
 * definition in the Pi catalog (its model adjustments and its session header), the key read and registered as a secret by the worker.
 */
export type ApiKeyProfile = {
  harness?: 'pi';
  /** The name of the Model profile the role was configured from; absent when no definition named it. */
  modelProfile?: string;
  id: typeof piProfileId;
  directory: string;
  systemPrompt: string;
  auth: 'api-key';
  providerId: 'opencode-go';
  modelId: 'deepseek-v4.1-flash';
  api: 'openai-completions';
  /** The role's configured reasoning level; absent means the release default (maximum). */
  thinkingLevel?: WorkerThinkingLevel;
  /** Absolute path of the installation's credential file. */
  credentialFile: string;
};
/** A role on the Pi Harness. */
export type ReviewerProfile =
  | LegacyProfile
  | ApiKeyProfile
  | {
      harness?: 'pi';
      /** The name of the Model profile the role was configured from; absent when no definition named it. */
      modelProfile?: string;
      id: typeof piProfileId;
      directory: string;
      systemPrompt: string;
      auth: 'factory-oauth';
      providerId: 'openai';
      modelId: 'gpt-6-luna';
      api: 'openai-responses';
      /** The role's configured reasoning level; absent means the release default (maximum). */
      thinkingLevel?: WorkerThinkingLevel;
    };
/** A role on the Claude Code Harness: an Anthropic model by id, with the credential the role's file holds. */
export type ClaudeCodeProfile = {
  harness: 'claude-code';
  /** The name of the Model profile the role was configured from; absent when no definition named it. */
  modelProfile?: string;
  directory: string;
  systemPrompt: string;
  providerId: 'anthropic';
  modelId: string;
  /** The role's configured reasoning level, sent as the effort level of the same name; absent means the release default (maximum). */
  thinkingLevel?: WorkerThinkingLevel;
  credentialFile: string;
  /** The loopback double of the Anthropic API that tests run against; absent, the binary's own API. */
  baseUrl?: string;
};

/** What the start receipt says of the Harness that runs the session, and the format of the session it preserves. */
export type HarnessStartReceipt = {
  harness: Harness;
  profile: { id: string } | null;
  thinkingLevel?: WorkerThinkingLevel;
  format: SessionFormat;
};

/** A profile of any Harness; one without `harness` is the Pi's. */
export type WorkerProfile = ReviewerProfile | ClaudeCodeProfile;
/** The profile of each Harness without the directory only the worker has. */
export type WithoutDirectory<Profile> = Profile extends unknown ? Omit<Profile, 'directory'> : never;
/** A profile as the host launches it, before the worker has its directory. */
export type LaunchProfile = WithoutDirectory<WorkerProfile>;

/** What the start of a worker asks of its Harness, before the session of that Harness is loaded. */
export type HarnessStart<Profile extends { directory: string }> = {
  /** The profile names a model of its Harness and provider, with what that Harness needs to reach it. */
  profileValid(profile: Profile): boolean;
  startReceipt(profile: Profile): HarnessStartReceipt;
};

export type SessionTokens = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
export type SessionUsageEntry = {
  id: string;
  provider: string | null;
  model: string | null;
  outcome: 'ok' | 'error' | 'aborted' | 'other';
  tokens: SessionTokens;
  cost: number | null;
};
/** `integrity`: `verified` = the bytes match the hash recorded for this session; `unverified` = no hash was recorded (reviewer sessions). */
export type SessionUsage =
  | { state: 'read'; sessionId: string; entries: SessionUsageEntry[]; malformed: number; integrity?: 'verified' | 'unverified' }
  | { state: 'lost' | 'unavailable' | 'altered'; code: string };
