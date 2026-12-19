import { claudeCodeCredentialFile } from './claude-code-credential.js';

/**
 * Every agent session (Builder, Standards, Spec) requires model reasoning. The levels a role may be configured with
 * (`models.<role>.thinkingLevel`) are the reasoning levels of the release's pinned model (gpt-6-luna); a model reached with an API key
 * may accept fewer (`opencodeGoModel`). There is no `off`. Absent from the configuration, a role runs at the maximum level.
 */
export const workerThinkingLevels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type WorkerThinkingLevel = (typeof workerThinkingLevels)[number];
export const defaultWorkerThinkingLevel: WorkerThinkingLevel = 'max';
/** The agent runtime of a role (GLOSSARY: Harness). Absent from a configuration or a record written before it existed, the Pi. */
export const harnesses = ['pi', 'claude-code'] as const;
export type Harness = (typeof harnesses)[number];
export const harnessOf = (harness: Harness | undefined): Harness => harness ?? 'pi';

/** The credential file of the provider opencode-go: the one `factory login --provider opencode-go` writes and the worker reads. */
export const opencodeGoCredentialFile = 'credentials/opencode-go.json';
/**
 * The Pi model a Builder or Reviewer reaches with an API key of the provider opencode-go (OpenCode Go): the provider's own definition in
 * the Pi catalog, with the reasoning levels that model accepts. The Triager keeps the pinned model.
 */
export const opencodeGoModel = Object.freeze({
  auth: 'api-key',
  providerId: 'opencode-go',
  modelId: 'deepseek-v4.1-flash',
  api: 'openai-completions',
  thinkingLevels: Object.freeze(['low', 'high', 'max'] as const),
  roles: Object.freeze(['builder', 'standards', 'spec'] as const),
});
/** What one role runs, as configured: the fields of the Model profile its `models` entry names, with that name. */
export type ConfiguredModel = {
  /** The name of the Model profile the role was configured from; absent for a model that no definition named. */
  modelProfile?: string | undefined;
  provider: string;
  model: string;
  harness?: Harness | undefined;
  thinkingLevel?: WorkerThinkingLevel | undefined;
  credentialFile?: string | undefined;
};
/** The name of the Model profile a role was configured from, as the field of a record: nothing when no definition named it. */
export const modelProfileField = (profile: { modelProfile?: string | undefined }): { modelProfile?: string } =>
  profile.modelProfile === undefined ? {} : { modelProfile: profile.modelProfile };
/** What the release pins for the Pi: its SDK profile and its single model. The release owns these values and passes them in. */
export type PinnedPi = {
  sdkProfileId: string;
  model: { auth: string; providerId: string; modelId: string; api: string; thinkingLevel: { default: WorkerThinkingLevel } };
};
/** The Harness a role runs on and the profile it launches with; the credential file is relative to the installation root. */
export type HarnessChoice<P extends PinnedPi = PinnedPi> = {
  /** The name of the Model profile the role runs, for the records and views that show it. */
  modelProfile?: string;
} & (
  | {
      harness: 'pi';
      id: P['sdkProfileId'];
      auth: P['model']['auth'];
      providerId: P['model']['providerId'];
      modelId: P['model']['modelId'];
      api: P['model']['api'];
      thinkingLevel: WorkerThinkingLevel;
    }
  | {
      harness: 'pi';
      id: P['sdkProfileId'];
      auth: typeof opencodeGoModel.auth;
      providerId: typeof opencodeGoModel.providerId;
      modelId: typeof opencodeGoModel.modelId;
      api: typeof opencodeGoModel.api;
      thinkingLevel: WorkerThinkingLevel;
      credentialFile: typeof opencodeGoCredentialFile;
    }
  | { harness: 'claude-code'; providerId: 'anthropic'; modelId: string; thinkingLevel: WorkerThinkingLevel; credentialFile: string }
);
/** Why a role cannot run, and the field of its entry that says so. */
export type HarnessRefusal =
  | { code: 'HARNESS_PROVIDER_MISMATCH'; field: 'provider' }
  | { code: 'CONFIGURATION_INVALID'; field: 'model' }
  | { code: 'HARNESS_CREDENTIAL_FILE'; field: 'credentialFile' }
  | { code: 'HARNESS_MODEL_UNSUPPORTED'; field: 'model' }
  | { code: 'HARNESS_THINKING_LEVEL_UNSUPPORTED'; field: 'thinkingLevel' }
  | { code: 'WORKER_PROFILE_UNSUPPORTED'; field: 'model' };
type ConfigurationRefusal = Exclude<HarnessRefusal, { code: 'WORKER_PROFILE_UNSUPPORTED' }>;

/** The refusals of an opencode-go entry: its one model, for the Builder and the Reviewers, at a level it accepts, from the file the login writes. */
function opencodeGoRefusal(configured: ConfiguredModel, role: string | undefined): ConfigurationRefusal | null {
  if (configured.model !== opencodeGoModel.modelId || (role !== undefined && !(opencodeGoModel.roles as readonly string[]).includes(role)))
    return { code: 'HARNESS_MODEL_UNSUPPORTED', field: 'model' };
  if (configured.thinkingLevel !== undefined && !(opencodeGoModel.thinkingLevels as readonly string[]).includes(configured.thinkingLevel))
    return { code: 'HARNESS_THINKING_LEVEL_UNSUPPORTED', field: 'thinkingLevel' };
  if (configured.credentialFile !== opencodeGoCredentialFile) return { code: 'HARNESS_CREDENTIAL_FILE', field: 'credentialFile' };
  return null;
}

/**
 * The refusals that do not depend on the release, the ones the configuration itself gives: the provider anthropic goes with Claude Code
 * and only with it, a Claude Code model id is a plain name, and a role on Claude Code reads the file `factory login` writes; the provider
 * opencode-go goes with the Pi and runs only its one model, for the roles and at the levels that model takes (`role`: the entry's role,
 * absent when unknown).
 */
export function harnessConfigurationRefusal(configured: ConfiguredModel, role?: string): ConfigurationRefusal | null {
  const claudeCode = configured.harness === 'claude-code';
  if (claudeCode !== (configured.provider === 'anthropic')) return { code: 'HARNESS_PROVIDER_MISMATCH', field: 'provider' };
  if (configured.provider === opencodeGoModel.providerId) return opencodeGoRefusal(configured, role);
  if (!claudeCode) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(configured.model)) return { code: 'CONFIGURATION_INVALID', field: 'model' };
  if (configured.credentialFile !== claudeCodeCredentialFile) return { code: 'HARNESS_CREDENTIAL_FILE', field: 'credentialFile' };
  return null;
}

/**
 * The Harness a role runs on, or its refusal: Claude Code runs any Anthropic model; the Pi runs the provider and model the release pins,
 * with its OAuth login, and the opencode-go model with the API key of its credential file. A refused role is never put on another Harness.
 */
export function chooseHarness<P extends PinnedPi>(
  configured: ConfiguredModel,
  pi: P,
  role?: string,
): { status: 'chosen'; profile: HarnessChoice<P> } | ({ status: 'refused' } & HarnessRefusal) {
  const chosen = chooseRuntimeProfile(configured, pi, role);
  if (chosen.status === 'refused' || configured.modelProfile === undefined) return chosen;
  return { status: 'chosen', profile: { ...chosen.profile, modelProfile: configured.modelProfile } };
}
function chooseRuntimeProfile<P extends PinnedPi>(
  configured: ConfiguredModel,
  pi: P,
  role?: string,
): { status: 'chosen'; profile: HarnessChoice<P> } | ({ status: 'refused' } & HarnessRefusal) {
  const refusal = harnessConfigurationRefusal(configured, role);
  if (refusal) return { status: 'refused', ...refusal };
  const thinkingLevel = configured.thinkingLevel ?? pi.model.thinkingLevel.default;
  if (configured.harness === 'claude-code')
    return {
      status: 'chosen',
      profile: { harness: 'claude-code', providerId: 'anthropic', modelId: configured.model, thinkingLevel, credentialFile: claudeCodeCredentialFile },
    };
  if (configured.provider === opencodeGoModel.providerId) {
    const { auth, providerId, modelId, api } = opencodeGoModel;
    return {
      status: 'chosen',
      profile: { harness: 'pi', id: pi.sdkProfileId, auth, providerId, modelId, api, thinkingLevel, credentialFile: opencodeGoCredentialFile },
    };
  }
  const { auth, providerId, modelId, api } = pi.model;
  if (configured.provider !== providerId || configured.model !== modelId) return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', field: 'model' };
  return { status: 'chosen', profile: { harness: 'pi', id: pi.sdkProfileId, auth, providerId, modelId, api, thinkingLevel } };
}
