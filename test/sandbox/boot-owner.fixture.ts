import { launchWorker, workerRuntimeDirectory, type HostedWorkerBoot } from '../../src/platform/host/index.js';
import { serveBootOwner } from '../../src/sandbox/owner-registration.js';
import { profileQualified } from '../../src/sandbox/tool-binding.js';
import { serveReadTools, type GuestOwner, type ReadBinding } from '../../src/sandbox/read-tools.js';
import type { BootRef } from '../../src/sandbox/lifecycle.js';

/** The tool owners of one boot on `vm`, one per binding; a binding revoked before or while it is served is refused (`STALE_TOOL_CONTEXT`). */
export async function serveReadToolBindings(bindings: readonly ReadBinding[], vm: GuestOwner) {
  const owners: Awaited<ReturnType<typeof serveReadTools>>[] = [];
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= Promise.all(owners.map(owner => owner.close())).then(() => {}));
  const add = async (binding: ReadBinding) => {
    if (closing || binding.signal.aborted) throw new Error('STALE_TOOL_CONTEXT');
    const owner = await serveReadTools({ ...binding, vm });
    if (closing || binding.signal.aborted) {
      await owner.close();
      throw new Error('STALE_TOOL_CONTEXT');
    }
    owners.push(owner);
  };
  try {
    for (const binding of bindings) await add(binding);
  } catch (error) {
    await close();
    throw error;
  }
  return { close, add };
}

/**
 * A boot owner over the shared protocol (`serveBootOwner`) with the tools of each binding served on `vm` and the workers launched by
 * `launchWorker` (doubled by the tests that import this fixture after mocking `platform/host`).
 */
export async function serveBootOwnerOn(
  root: string,
  identity: { workId: string; environmentRef: string; bootRef: BootRef },
  vm: GuestOwner,
  host: HostedWorkerBoot,
  capabilities?: Pick<ReadBinding, 'profileOrigin' | 'copyOutput' | 'reviewerBash'>,
) {
  const privateCapabilities = Object.freeze({
    ...(capabilities?.profileOrigin === undefined ? {} : { profileOrigin: capabilities.profileOrigin }),
    copyOutput: capabilities?.copyOutput === true,
    ...(capabilities?.reviewerBash === true ? { reviewerBash: true } : {}),
  });
  const bindings = await serveReadToolBindings([], vm);
  return serveBootOwner(root, identity, {
    directory: workerRuntimeDirectory(root, identity.bootRef),
    copyOutput: privateCapabilities.copyOutput && profileQualified(privateCapabilities.profileOrigin),
    add: binding => bindings.add({ ...privateCapabilities, ...binding }),
    close: () => bindings.close(),
    launch: (request, endpoint, signal, secrets, relay, onHandoff) => launchWorker(host, request, endpoint, root, signal, secrets, relay, onHandoff),
  });
}
