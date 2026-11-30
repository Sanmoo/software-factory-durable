/**
 * Each `gh` call of the GitHub adapter gets a private scratch directory `run/<prefix><suffix>` as its home and configuration. A leftover
 * of it (gh may write state after the adapter removed it) is the Factory's own, never an unknown resource.
 */
export const githubScratchPrefix = 'github-';
/** The suffix is the 6 characters `mkdtemp` appends to the prefix. */
export const githubScratchPattern = new RegExp(`^${githubScratchPrefix}[A-Za-z0-9]{6}$`);
