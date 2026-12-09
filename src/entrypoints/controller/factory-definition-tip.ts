import { z } from 'zod';
import { InvalidGitHubObservation, type GitHubAccess } from '../../platform/github/index.js';
import type { Control } from '../../control/index.js';
import type { FactoryDefinitionReport, FactoryDefinitionSource, FactoryDefinitionTip } from '../factory-definition.js';

const refsSchema = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), type: z.string() }) }));
const fileSchema = z.object({ type: z.literal('file'), encoding: z.literal('base64'), content: z.string() });

/**
 * The factory.yaml at the root of the definition repository, at the tip of its branch, through the API with the App's installation token
 * (`contents: read`, which the App already has), without a clone. The App only has to be installed on that repository.
 */
export async function readFactoryDefinitionTip(github: GitHubAccess, source: FactoryDefinitionSource): Promise<FactoryDefinitionTip> {
  const { repository, branch, installationId } = source;
  const read = await github.read({ repository, installationId, workflows: false }, 'definition-read', async session => {
    const refs = refsSchema.safeParse(
      await session.list(`/repos/${repository}/git/matching-refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, { maxPages: 2 }),
    );
    if (!refs.success) throw new InvalidGitHubObservation();
    const tip = refs.data.find(item => item.ref === `refs/heads/${branch}` && item.object.type === 'commit')?.object.sha;
    if (!tip) return undefined;
    const file = await session.get(`/repos/${repository}/contents/factory.yaml?ref=${tip}`).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'GITHUB_NOT_FOUND_OR_HIDDEN') return null;
      throw error;
    });
    const parsed = fileSchema.safeParse(file);
    return { commit: tip, text: parsed.success ? Buffer.from(parsed.data.content, 'base64').toString('utf8') : null };
  });
  if (!read.ok) return { kind: 'unread', code: read.code };
  return read.value ? { kind: 'read', ...read.value } : { kind: 'unread', code: 'FACTORY_DEFINITION_BRANCH_NOT_FOUND' };
}

/** The Control the socket serves: its `status` also names the Factory definition the controller runs, when it comes from a repository. */
export const withFactoryDefinition = (control: Control, definition: { report(): FactoryDefinitionReport } | undefined): Control =>
  definition
    ? {
        ...control,
        inspect: async query => {
          const view = await control.inspect(query);
          return query.kind === 'status' ? { ...view, definition: definition.report() } : view;
        },
      }
    : control;
