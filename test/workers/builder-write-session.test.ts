import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { offlineProvider, offlineSession } from './offline-session.fixture.js';

// A Builder session's native write, by import: protected intent before each guest effect, honest uncertainty when the guest or the
// evidence fails, and no next model turn after it. What only the forked worker shows (its closed environment, its start receipt naming
// another process, nothing on stdio) is in worker-process.test.ts.
const context: ToolContext = {
  workId: 'write-work',
  executionId: 'write-exec',
  invocationId: 'write-invocation',
  role: 'builder',
  environmentRef: 'write-env',
  bootRef: 'write-boot',
  phaseId: 'write-phase',
};

for (const mode of ['complete', 'overwrite', 'overwrite-empty', 'guest-failure', 'persist-failure'] as const)
  test(`a Builder session's native write: ${mode}`, async t => {
    const blocked = mode === 'guest-failure' || mode === 'persist-failure';
    const content = mode === 'overwrite-empty' ? '' : 'hello π\n';
    // External VM double only: no guest helper execution or kernel/inode proof.
    const virtualFiles = new Map<string, string>(mode !== 'complete' ? [['/workspace/nested/new.txt', 'previous longer content']] : []);
    virtualFiles.set('/outside/sentinel', 'untouched');
    let guestCalls = 0;
    const f = await nativeOwner(context, {
      exec(argv, options) {
        guestCalls++;
        const protectedEvents = [join(f.root, 'records'), join(f.root, 'worker-records')].flatMap(root =>
          readdirSync(join(root, context.workId, 'evidence')).map(id => {
            readFileSync(join(root, context.workId, 'evidence', id, 'complete.json'));
            return JSON.parse(readFileSync(join(root, context.workId, 'evidence', id, 'output'), 'utf8')).event;
          }),
        );
        assert.ok(
          protectedEvents.some(event => event.kind === 'worker-start'),
          'durable start before guest effect',
        );
        assert.equal(protectedEvents.filter(event => event.kind === 'mutation-intent').length, guestCalls, 'this call has protected intent before effect');
        assert.deepEqual(options.env, {});
        assert.equal(options.cwd, '/');
        assert.equal(argv[6], guestCalls === 1 ? '/workspace/nested' : '/workspace/nested/new.txt');
        if (argv[5] === 'create') {
          if (mode !== 'complete') assert.equal(virtualFiles.get(argv[6]!), 'previous longer content');
          assert.equal(options.stdin, content);
          virtualFiles.set(argv[6]!, mode === 'guest-failure' ? '' : options.stdin!);
          if (mode === 'persist-failure') f.records.registerSecret(context.invocationId);
        }
        // VM virtual filesystem only: does NOT execute/qualify the FD helper.
        return {
          async *output() {
            yield { stream: 'stdout' as const, data: Buffer.from('unsafe synthetic-secret synthetic-key guest error') };
          },
          result: Promise.resolve({ exitCode: mode === 'guest-failure' && argv[5] === 'create' ? 1 : 0 }),
        };
      },
    });
    t.after(() => f.close());
    f.records.registerSecret('synthetic-key');
    const provider = offlineProvider(t, (body, request) => {
      assert.doesNotMatch(body, /synthetic-secret|synthetic-key/);
      assert.doesNotMatch(body, /"name":"(?:read|edit)"/);
      assert.match(body, /"name":"bash"/);
      assert.match(body, /"name":"write"/);
      if (request === 2) assert.match(body, /Successfully wrote to nested\/new.txt/);
      return request === 1
        ? { toolCalls: [{ id: 'write-new', name: 'write', arguments: { path: 'nested/new.txt', content } }] }
        : { text: 'Offline write complete.' };
    });
    const session = await offlineSession(f, context, ['synthetic-secret', 'synthetic-key']);
    const result = await session.activate('Create or overwrite file.');
    assert.equal(guestCalls, 2);
    assert.equal(virtualFiles.get('/workspace/nested/new.txt'), mode === 'guest-failure' ? '' : content);
    assert.equal(virtualFiles.get('/outside/sentinel'), 'untouched');
    assert.equal(provider.requests(), blocked ? 1 : 2);
    assert.equal(result.status, blocked ? 'interrupted' : 'completed');
    const reopened = SessionManager.open(String(result.sessionFile), join(session.directory, 'sessions'));
    assert.ok(
      reopened
        .buildSessionContext()
        .messages.some(
          message =>
            message.role === 'toolResult' &&
            JSON.stringify(message).includes(
              mode === 'persist-failure' ? 'WRITE_EVIDENCE_OR_EFFECTS_UNCERTAIN' : blocked ? 'WRITE_EFFECTS_UNCERTAIN' : 'Successfully wrote to nested/new.txt',
            ),
        ),
    );
    const events: Array<{ kind: string; contentBytes?: number; semantics?: string; effects?: string; suppliedContext?: { role: string } }> = [];
    for (const entry of await readdir(f.root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = await readFile(join(entry.parentPath, entry.name));
      assert.equal(bytes.includes(Buffer.from('synthetic-secret')), false);
      assert.equal(bytes.includes(Buffer.from('synthetic-key')), false);
      if (entry.name === 'output') {
        const parsed = JSON.parse(bytes.toString());
        events.push(parsed.event);
        assert.equal(bytes.includes(Buffer.from('hello')), false, 'mutation evidence contains no raw file content');
      }
    }
    assert.deepEqual(
      events.filter(event => event.kind === 'worker-start').map(event => event.suppliedContext?.role),
      ['builder'],
    );
    assert.equal(events.filter(event => event.kind === 'mutation-intent').length, 2);
    assert.equal(events.filter(event => event.kind === 'mutation-result').length, mode === 'persist-failure' ? 1 : 2);
    assert.ok(events.filter(event => event.kind === 'mutation-intent').every(event => event.semantics === 'regular-file-write-non-atomic'));
    if (!blocked) assert.ok(events.some(event => event.effects === 'regular-file-written'));
  });
