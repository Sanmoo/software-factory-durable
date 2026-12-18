import { publicationPrompt } from '../../src/control/rules/publication.js';

type Request = Parameters<typeof publicationPrompt>[0];
/**
 * The publication request written for the Publication push of the Publication it names (its branch, verified head, the remote tip it leases
 * and its remote token), the push the conductor gives the activation that publishes it.
 */
export const publicationRequest = (input: Omit<Request, 'push'>): string =>
  publicationPrompt({
    ...input,
    push: {
      branch: input.branch,
      head: input.head,
      expected: input.expectedRemote.state === 'present' ? input.expectedRemote.sha : null,
      remote: input.remote ?? `https://github.com/${input.repository}.git`,
    },
  });
