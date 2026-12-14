import { defaultWorkerThinkingLevel } from '../../contracts/index.js';
import { readClaudeCodeCredential } from '../claude-code.js';
import type { HarnessAdapter } from './adapter.js';
import { claudeCodeUsage } from './claude-code-usage.js';
import type { ClaudeCodeProfile } from './types.js';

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
  async workerSession({ profile, records, sandbox, oauth, questions, onHandoff, bootSwap }, invocation, receipt) {
    const session = { profile, records, sandbox, oauth, ...(questions && { questions }), ...(onHandoff && { onHandoff }), ...(bootSwap && { bootSwap }) };
    return (await import('../claude-code-session.js')).executeSession(session, invocation, receipt);
  },
  // The installation root is the Pi credential store's; a session on Claude Code reads the role's own file.
  async triagerSession({ factoryRoot: _, ...options }) {
    return (await import('../claude-code-triager-session.js')).runClaudeCodeTriagerSession(options);
  },
  // An investigation role reads its own credential file; the installation root is the Pi credential store's.
  async retrospectorSession({ factoryRoot: _, ...options }) {
    return (await import('../claude-code-retrospector-session.js')).runClaudeCodeRetrospectorSession(options);
  },
  sessionUsage: claudeCodeUsage,
};
