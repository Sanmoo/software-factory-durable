import { readFile } from 'node:fs/promises';
import { createCodeRepository, type PatchRead } from '../../src/code-repository/index.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { githubWorld, worldScope } from './github-world-fixture.js';

// TEST ONLY. The two answers GitHub gave to the `compare` reads of the adoption of a rebase after the merge of a Base (base-merge-1096), as the
// CodeRepository adapter reads them over the GitHub world: the facts `readBaseMerge` brings to the Control.
type Pair = { before: { from: string; to: string }; after: { from: string; to: string } };
const answer = async (name: string) => JSON.parse(await readFile(`test/entrypoints/fixtures/base-merge-1096/${name}.json`, 'utf8')) as { behind_by: number };

export async function recordedComparisons(t: Parameters<typeof githubWorld>[0], pair: Pair): Promise<{ before: PatchRead; after: PatchRead }> {
  const compare = {
    [`${pair.before.from}...${pair.before.to}`]: { status: 'ahead', ahead_by: 1, ...(await answer('compare-before')) },
    [`${pair.after.from}...${pair.after.to}`]: { status: 'ahead', ahead_by: 1, ...(await answer('compare-after')) },
  };
  const world = await githubWorld(t, { issues: [], pulls: [], checks: { compare } });
  const code = createCodeRepository({ github: createGitHubAccess({ root: world.root, appId: 1, privateKeyFile: 'credentials/app.pem', gh: world.gh }) });
  const proof = await code.readPatchProof!(worldScope, pair);
  if (proof.kind !== 'observed') throw new Error(`comparisons not observed: ${proof.kind}`);
  return proof;
}
