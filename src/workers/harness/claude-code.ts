import { defaultWorkerThinkingLevel } from '../../contracts/index.js';
import { readClaudeCodeCredential } from '../claude-code.js';
import type { ClaudeCodeProfile, HarnessAdapter } from './types.js';

/** The Claude Code Harness: the binary the release pins, never the Pi package, with the credential of the role's file. */
export const claudeCodeHarness: HarnessAdapter<ClaudeCodeProfile> = {
  profileValid: profile => profile.providerId === 'anthropic' && !!profile.modelId && !!profile.systemPrompt && !!profile.credentialFile,
  startReceipt: profile => ({
    harness: 'claude-code',
    profile: null,
    thinkingLevel: profile.thinkingLevel ?? defaultWorkerThinkingLevel,
    format: 'claude-code-native',
  }),
  // Read from the file, never its value: an unreadable or invalid file is an unknown kind.
  credentialKind: async profile => (await readClaudeCodeCredential(profile.credentialFile).catch(() => null))?.type ?? null,
};
