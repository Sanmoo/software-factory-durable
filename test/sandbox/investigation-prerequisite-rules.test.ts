// Unit layer: what the Host lacks for an Investigation Environment, from the outcomes of its probes. Pure rule, no I/O.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lackingPrerequisites, type HostFacts } from '../../src/sandbox/investigation/prerequisite-rules.js';

const capable: HostFacts = { platform: 'linux', bwrap: 'succeeded', namespaces: 'succeeded', systemd: 'succeeded', git: 'succeeded', rg: 'succeeded' };

test('a Linux Host where every probe succeeds lacks nothing', () => {
  assert.deepEqual(lackingPrerequisites(capable), []);
});

test('an absent bwrap, git or rg and a user systemd that is absent or does not answer are named', () => {
  for (const [facts, named] of [
    [{ bwrap: 'absent', namespaces: 'absent' }, 'bwrap'],
    [{ systemd: 'absent' }, 'systemd-user'],
    [{ systemd: 'failed' }, 'systemd-user'],
    [{ git: 'absent' }, 'git'],
    [{ rg: 'absent' }, 'rg'],
  ] as const)
    assert.deepEqual(lackingPrerequisites({ ...capable, ...facts }), [named], named);
});

test('a tool that runs but answers with a failure is present; only a failed confinement lacks the namespaces', () => {
  assert.deepEqual(lackingPrerequisites({ ...capable, bwrap: 'failed', git: 'failed', rg: 'failed' }), []);
  assert.deepEqual(lackingPrerequisites({ ...capable, namespaces: 'failed' }), ['unprivileged-namespaces']);
  assert.deepEqual(lackingPrerequisites({ ...capable, bwrap: 'absent', namespaces: 'absent' }), ['bwrap'], 'no bwrap: the namespaces are not named apart');
});

test('a Host that is not Linux never investigates, and every lack is named in the order of the prerequisites', () => {
  assert.deepEqual(lackingPrerequisites({ ...capable, platform: 'darwin' }), ['linux']);
  assert.deepEqual(lackingPrerequisites({ platform: 'darwin', bwrap: 'succeeded', namespaces: 'failed', systemd: 'failed', git: 'absent', rg: 'absent' }), [
    'linux',
    'unprivileged-namespaces',
    'systemd-user',
    'git',
    'rg',
  ]);
  assert.deepEqual(lackingPrerequisites({ platform: 'linux', bwrap: 'absent', namespaces: 'absent', systemd: 'absent', git: 'absent', rg: 'absent' }), [
    'bwrap',
    'systemd-user',
    'git',
    'rg',
  ]);
});
