import { claudeCodeCredentialFile } from './claude-code-credential.js';

/**
 * Every agent session (Builder, Standards, Spec) requires model reasoning. The levels a role may be configured with
 * (`models.<role>.thinkingLevel`) are the reasoning levels of the release's single model (gpt-6-luna); there is no `off`.
 * Absent from the configuration, a role runs at the maximum level.
 */
export const workerThinkingLevels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type WorkerThinkingLevel = (typeof workerThinkingLevels)[number];
export const defaultWorkerThinkingLevel: WorkerThinkingLevel = 'max';
/** The agent runtime of a role (GLOSSARY: Harness). Absent from a configuration or a record written before it existed, the Pi. */
export const harnesses = ['pi', 'claude-code'] as const;
export type Harness = (typeof harnesses)[number];
export const harnessOf = (harness: Harness | undefined): Harness => harness ?? 'pi';

/** One role's `models` entry, as configured. */
export type ConfiguredHarness = {
  provider: string;
  model: string;
  harness?: Harness | undefined;
  thinkingLevel?: WorkerThinkingLevel | undefined;
  credentialFile?: string | undefined;
};
/** What the release pins for the Pi: its SDK profile and its single model. The release owns these values and passes them in. */
export type PinnedPi = {
  sdkProfileId: string;
  model: { auth: string; providerId: string; modelId: string; api: string; thinkingLevel: { default: WorkerThinkingLevel } };
};
/** The Harness a role runs on and the profile it launches with; the credential file is relative to the installation root. */
export type HarnessChoice<P extends PinnedPi = PinnedPi> =
  | {
      harness: 'pi';
      id: P['sdkProfileId'];
      auth: P['model']['auth'];
      providerId: P['model']['providerId'];
      modelId: P['model']['modelId'];
      api: P['model']['api'];
      thinkingLevel: WorkerThinkingLevel;
    }
  | { harness: 'claude-code'; providerId: 'anthropic'; modelId: string; thinkingLevel: WorkerThinkingLevel; credentialFile: string };
/** Why a role cannot run, and the field of its entry that says so. */
export type HarnessRefusal =
  | { code: 'HARNESS_PROVIDER_MISMATCH'; field: 'provider' }
  | { code: 'CONFIGURATION_INVALID'; field: 'model' }
  | { code: 'HARNESS_CREDENTIAL_FILE'; field: 'credentialFile' }
  | { code: 'WORKER_PROFILE_UNSUPPORTED'; field: 'model' };

/**
 * The refusals that do not depend on the release, the ones the configuration itself gives: the provider anthropic goes with Claude Code
 * and only with it, a Claude Code model id is a plain name, and a role on Claude Code reads the file `factory login` writes.
 */
export function harnessConfigurationRefusal(configured: ConfiguredHarness): Exclude<HarnessRefusal, { code: 'WORKER_PROFILE_UNSUPPORTED' }> | null {
  const claudeCode = configured.harness === 'claude-code';
  if (claudeCode !== (configured.provider === 'anthropic')) return { code: 'HARNESS_PROVIDER_MISMATCH', field: 'provider' };
  if (!claudeCode) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(configured.model)) return { code: 'CONFIGURATION_INVALID', field: 'model' };
  if (configured.credentialFile !== claudeCodeCredentialFile) return { code: 'HARNESS_CREDENTIAL_FILE', field: 'credentialFile' };
  return null;
}

/**
 * The Harness a role runs on, or its refusal: Claude Code runs any Anthropic model; the Pi runs only the provider and model the release
 * pins. A refused role is never put on another Harness.
 */
export function chooseHarness<P extends PinnedPi>(
  configured: ConfiguredHarness,
  pi: P,
): { status: 'chosen'; profile: HarnessChoice<P> } | ({ status: 'refused' } & HarnessRefusal) {
  const refusal = harnessConfigurationRefusal(configured);
  if (refusal) return { status: 'refused', ...refusal };
  const thinkingLevel = configured.thinkingLevel ?? pi.model.thinkingLevel.default;
  if (configured.harness === 'claude-code')
    return {
      status: 'chosen',
      profile: { harness: 'claude-code', providerId: 'anthropic', modelId: configured.model, thinkingLevel, credentialFile: claudeCodeCredentialFile },
    };
  const { auth, providerId, modelId, api } = pi.model;
  if (configured.provider !== providerId || configured.model !== modelId) return { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', field: 'model' };
  return { status: 'chosen', profile: { harness: 'pi', id: pi.sdkProfileId, auth, providerId, modelId, api, thinkingLevel } };
}
