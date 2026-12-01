import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containsSecret } from '../../src/workers/secret-scan.js';

const secrets = ['oauth-access-canary', 'synthetic-key'];

test('a registered secret anywhere in the public prompt or profile is found, at any depth and inside longer text', () => {
  assert.equal(containsSecret({ prompt: 'Read oauth-access-canary.', profile: {} }, secrets), true);
  assert.equal(containsSecret({ prompt: 'Read.', profile: { provider: { models: [{ name: 'x synthetic-key y' }] } } }, secrets), true);
  assert.equal(containsSecret(['a', ['b', 'synthetic-key']], secrets), true);
});

test('text without a registered secret, non-string leaves and an empty secret list are not a secret', () => {
  assert.equal(containsSecret({ prompt: 'Read source.txt then report.', profile: { id: 'p', reasoning: false, contextWindow: 1, x: null } }, secrets), false);
  assert.equal(containsSecret({ prompt: 'oauth-access-canar' }, secrets), false, 'a prefix of a secret is not the secret');
  assert.equal(containsSecret({ prompt: 'oauth-access-canary' }, []), false);
  assert.equal(containsSecret(undefined, secrets), false);
});
