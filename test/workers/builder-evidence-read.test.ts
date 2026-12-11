import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { piProfileId, visualEvidenceDirectory } from '../../src/contracts/index.js';
import { gif, jpeg, png, webp, withMetadata } from './fixtures/images.js';
import { remainingMs } from '../runner/budget.js';

// The Builder opens what it left in the Visual evidence directory with `read`, with the same size limit as the Reviewers.
// The seam is the Pi session's own: the real worker read, the real owner binding, the real Records and Protocol, and only the provider HTTP
// and the VM doubled. The VM double applies the guest's rule to the Host's list (the exact path, no deviation by a symlink).
const context: ToolContext = {
  workId: 'evidence-work',
  executionId: 'evidence-exec',
  invocationId: 'evidence-builder',
  role: 'builder',
  environmentRef: 'evidence-env',
  bootRef: 'evidence-boot',
  phaseId: 'builder-initial',
};
const MB = 1024 * 1024;
/** A guest disk of the Visual evidence directory; a symlink resolves elsewhere, as in the guest. */
type Entry = { bytes?: Buffer } | { directory: true } | { symlink: string };
function evidenceGuest(entries: Record<string, Entry>) {
  const reads: string[] = [];
  const vm: Parameters<typeof nativeOwner>[1] = {
    exec(argv) {
      const [path, role, selected] = [argv[5]!, argv[6]!, JSON.parse(argv[7]!) as string[]];
      reads.push(path);
      const entry = entries[path];
      const refused = role === 'builder' ? !selected.includes(path) || (entry !== undefined && 'symlink' in entry) : false;
      const bytes = entry !== undefined && 'bytes' in entry ? entry.bytes : undefined;
      const exitCode = refused ? 1 : entry === undefined ? 4 : 'directory' in entry ? 3 : 0;
      return {
        async *output() {
          if (exitCode === 0 && bytes) yield { stream: 'stdout' as const, data: bytes };
        },
        result: Promise.resolve({ exitCode }),
      };
    },
  };
  return { vm, reads };
}
type Step = { name: string; arguments: Record<string, unknown> };
/** A guest disk and the owner of one Builder invocation, with the production Builder policies. */
async function builder(
  t: import('node:test').TestContext,
  entries: Record<string, Entry>,
  options: { imageSourceMaxBytes?: number; input?: ('text' | 'image')[] } = {},
) {
  const guest = evidenceGuest(entries);
  const f = await nativeOwner(context, guest.vm, {
    copyOutput: true,
    profileOrigin: 'factory-lambda-ssh-channel-v1',
    ...(options.imageSourceMaxBytes === undefined ? {} : { imageSourceMaxBytes: options.imageSourceMaxBytes }),
  });
  t.after(() => f.close());
  await mkdir(join(f.root, 'profile', 'sessions'), { recursive: true, mode: 0o700 });
  const bodies: string[] = [];
  return {
    reads: guest.reads,
    bodies,
    run: async (steps: readonly Step[]) => {
      t.mock.method(globalThis, 'fetch', scriptedFetch(bodies, steps));
      const result = await createWorkerSession({
        profile: {
          id: piProfileId,
          directory: join(f.root, 'profile'),
          systemPrompt: 'Builder fixture.',
          providerId: 'fixture',
          modelId: 'm',
          apiKey: 'synthetic-key',
          provider: {
            api: 'openai-completions' as const,
            baseUrl: 'https://offline.invalid',
            models: [
              {
                id: 'm',
                name: 'm',
                reasoning: false,
                input: options.input ?? ['text', 'image'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200000,
                maxTokens: 1000,
              },
            ],
          },
        },
        records: f.records,
        sandbox: createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
      }).activate({
        context,
        prompt: 'Implement.',
        signal: new AbortController().signal,
        copyOutput: true,
        ...(options.imageSourceMaxBytes === undefined ? {} : { imageSourceMaxBytes: options.imageSourceMaxBytes }),
      });
      return result;
    },
  };
}

for (const [name, source, mime] of [
  ['PNG', png, 'image/png'],
  ['JPEG', jpeg, 'image/jpeg'],
  ['GIF', gif, 'image/gif'],
  ['WebP', webp, 'image/webp'],
] as const) {
  test(`the Builder reads the ${name} it left in the Visual evidence directory as an image, and the session continues`, { timeout: remainingMs() }, async t => {
    const path = `${visualEvidenceDirectory}/shot.${name.toLowerCase()}`;
    const b = await builder(t, { [path]: { bytes: source } }, { imageSourceMaxBytes: 5 * MB });
    const result = await b.run([{ name: 'read', arguments: { path } }]);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.deepEqual(b.reads, [path], 'only the requested evidence file reaches the guest');
    assert.ok(b.bodies[1]!.includes(`data:${mime};base64,${source.toString('base64')}`), b.bodies[1]);
  });
}

test('a text file in the Visual evidence directory is read as text', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/notes.md`;
  const b = await builder(t, { [path]: { bytes: Buffer.from('# the annotation of the capture\n') } }, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /# the annotation of the capture/);
});

test('an image above the limit is an ordinary tool error that names the limit in bytes, and the session continues', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/wide.png`;
  const b = await builder(t, { [path]: { bytes: withMetadata(png, Buffer.from('x'.repeat(1200))) } }, { imageSourceMaxBytes: 1000 });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /READ_IMAGE_TOO_LARGE/);
  assert.match(b.bodies[1]!, /1000 bytes/);
  assert.doesNotMatch(b.bodies[1]!, /READ_PATH_DENIED/);
});

test('a corrupted image is an ordinary tool error, and the session continues', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/broken.png`;
  const b = await builder(t, { [path]: { bytes: png.subarray(0, 35) } }, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /READ_IMAGE_UNAVAILABLE/);
  assert.doesNotMatch(b.bodies[1]!, /READ_PATH_DENIED/);
});

test('a subdirectory of the evidence directory answers READ_IS_DIRECTORY, and the session continues', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/shots`;
  const b = await builder(t, { [path]: { directory: true } }, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /READ_IS_DIRECTORY/);
});

test('a path that does not exist in the evidence directory answers READ_NOT_FOUND, and the session continues', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/absent.png`;
  const b = await builder(t, {}, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /READ_NOT_FOUND/);
});

test('a video in the evidence directory is an unknown binary, never an unreadable image', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/run.webm`;
  const video = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]);
  const b = await builder(t, { [path]: { bytes: video } }, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /READ_BINARY_UNSUPPORTED/);
});

test('every other path stays denied, and the message names the Visual evidence exception', { timeout: remainingMs() }, async t => {
  const b = await builder(t, {}, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path: '/artifacts/spec/v1/ticket.md' } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /READ_PATH_DENIED/);
  assert.match(b.bodies[1]!, /\/artifacts\/evidence/);
  assert.deepEqual(b.reads, [], 'the guest is never asked for a denied path');
});

test('a symlink in the evidence directory is refused, and the session continues', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/alias.png`;
  const b = await builder(t, { [path]: { symlink: '/workspace/checkout/secret.png' } }, { imageSourceMaxBytes: 5 * MB });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(b.reads, [path], 'the requested path is the one the guest refuses');
  assert.match(b.bodies[1]!, /GUEST_READ_FAILED/);
  assert.doesNotMatch(b.bodies[1]!, /"type":"image"/);
});

test('a model without vision keeps the session, and the note it gets is the Harness', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/shot.png`;
  const b = await builder(t, { [path]: { bytes: png } }, { imageSourceMaxBytes: 5 * MB, input: ['text'] });
  const result = await b.run([{ name: 'read', arguments: { path } }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(b.bodies[1]!, /Read image file \[image\/png\]/);
  assert.doesNotMatch(b.bodies[1]!, /"type":"image_url"/, 'a text-only model receives no image');
});

/** The provider double: each request answers with the next step's tool call, and the last one with a text answer. */
function scriptedFetch(bodies: string[], steps: readonly Step[]) {
  return async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    const step = steps[bodies.length - 1];
    const choices = step
      ? [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{ index: 0, id: `c${bodies.length}`, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.arguments) } }],
            },
            finish_reason: null,
          },
          { index: 0, delta: {}, finish_reason: 'tool_calls' },
        ]
      : [
          { index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: 'stop' },
        ];
    const events = choices
      .map(choice => 'data: ' + JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [choice] }) + '\n\n')
      .join('');
    return new Response(events + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
}
