import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

// Preloaded with --import: the release's Claude Code package resolves to the fake directory FAKE_CLAUDE_CODE_PACKAGE, so the CLI runs
// that directory's `claude` in place of the binary. Production code has no override.
const fake = process.env.FAKE_CLAUDE_CODE_PACKAGE;
if (!fake) throw new Error('FAKE_CLAUDE_CODE_PACKAGE is required');
registerHooks({
  resolve(specifier, context, next) {
    if (/^@anthropic-ai\/claude-agent-sdk-[^/]+\/package\.json$/.test(specifier))
      return { url: pathToFileURL(join(fake, 'package.json')).href, shortCircuit: true };
    return next(specifier, context);
  },
});
