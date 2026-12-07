import { createHash } from 'node:crypto';
import type { EnvironmentDeclarationObservation } from '../../contracts/index.js';
import type { AccessDependencies, ConfiguredRepository } from '../types.js';
import { evaluateFactoryDirectory } from '../rules/environment.js';

/**
 * One read of the environment declaration of `configured`, at `commit` or, when null, at the tip of `base`: the branch the Work's checkout
 * is built over (the trunk, or a Stacked Work's Base branch), so that a checkout that starts from it starts at that tip. A listed `.factory/` directory
 * is evaluated here, like a file the adapter validated. A port that cannot read it, or a read that fails, is `unavailable`: nothing is
 * concluded, and the Work never starts on a guess.
 */
export function readEnvironmentAt(
  repository: AccessDependencies['repository'],
  configured: ConfiguredRepository,
  commit: string | null,
  base: string = configured.base,
): Promise<EnvironmentDeclarationObservation> {
  if (!repository.readEnvironmentDeclaration)
    return Promise.resolve({
      kind: 'unavailable',
      observedAt: new Date().toISOString(),
      code: 'ENVIRONMENT_READ_NOT_COMPOSED',
      nextStep: 'This installation cannot read repository environment declarations; no Work starts without one.',
    });
  return repository
    .readEnvironmentDeclaration({ repo: configured, base, ...(commit ? { commit } : {}) })
    .then(observed => (observed.kind === 'listed' ? evaluateFactoryDirectory(observed, text => createHash('sha256').update(text).digest('hex')) : observed))
    .catch(() => ({
      kind: 'unavailable' as const,
      observedAt: new Date().toISOString(),
      code: 'ENVIRONMENT_READ_FAILED',
      nextStep: 'Unexpected failure while reading the environment declaration; it is read again before the Work starts.',
    }));
}
