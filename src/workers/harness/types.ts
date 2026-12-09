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
  id: typeof piProfileId;
  directory: string;
  systemPrompt: string;
  providerId: string;
  modelId: string;
  apiKey: string;
  provider: { api: 'openai-completions'; baseUrl: string; models: ReviewerModel[] };
};
/** A role on the Pi Harness. */
export type ReviewerProfile =
  | LegacyProfile
  | {
      harness?: 'pi';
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

/** One Harness, as the worker that runs it and the host that launches it see it. */
export type HarnessAdapter<Profile extends { directory: string }> = {
  /** The profile names a model of its Harness and provider, with what that Harness needs to reach it. */
  profileValid(profile: Profile): boolean;
  startReceipt(profile: Profile): HarnessStartReceipt;
  /** The kind of the profile's credential, as the host knows it before the worker starts (null: unknown); never its value. */
  credentialKind(profile: WithoutDirectory<Profile>): Promise<string | null>;
  /** The usage of a preserved session, from the file in which this Harness records it; `sessionId` names it when that file does not. */
  sessionUsage(data: Buffer, sessionId: string): SessionUsage;
};
/** The profile of each Harness without the directory only the worker has. */
export type WithoutDirectory<Profile> = Profile extends unknown ? Omit<Profile, 'directory'> : never;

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
