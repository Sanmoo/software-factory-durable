import { createHash } from 'node:crypto';
import { isAlias, isNode, parseDocument, visit } from 'yaml';
import { z } from 'zod';
import {
  environmentDeclarationMaxBytes,
  environmentDeclarationPath,
  factoryDirectoryLimits,
  factoryDirectoryPath,
  validateEnvironmentDeclaration,
  type EnvironmentDeclarationRead,
  type FactoryDirectoryEntry,
  type GitHubScope,
} from '../contracts/index.js';
import { InvalidGitHubObservation, type GitHubAccess, type GitHubSession } from '../platform/github/index.js';

/**
 * Ticket 44: parse + closed validation of the bytes of `.factory/environment.yaml` (host side: the YAML is DATA, never executed). One document,
 * no anchors/aliases/custom tags, unique keys; then the contracts' closed schema. Errors name the path.
 */
export function parseEnvironmentDeclaration(bytes: Buffer): ReturnType<typeof validateEnvironmentDeclaration> {
  if (bytes.length > environmentDeclarationMaxBytes)
    return { valid: false, errors: [{ path: '$', message: `file larger than ${environmentDeclarationMaxBytes} bytes` }] };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return { valid: false, errors: [{ path: '$', message: 'file is not valid UTF-8' }] };
  const document = parseDocument(text, { uniqueKeys: true, merge: false, prettyErrors: false, strict: true });
  if (document.errors.length) {
    const first = document.errors[0]!;
    return { valid: false, errors: [{ path: '$', message: `YAML syntax: ${first.code} ${first.message.split('\n')[0]!.slice(0, 160)}` }] };
  }
  let decorated = false;
  visit(document, {
    Node(_key, node) {
      if (isAlias(node) || (isNode(node) && (node.anchor !== undefined || node.tag !== undefined))) {
        decorated = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (decorated) return { valid: false, errors: [{ path: '$', message: 'YAML anchors, aliases and explicit tags are not allowed' }] };
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    return { valid: false, errors: [{ path: '$', message: 'YAML could not be converted to plain data' }] };
  }
  return validateEnvironmentDeclaration(value);
}

const contentSchema = z.object({
  type: z.literal('file'),
  encoding: z.literal('base64'),
  content: z.string().max(4 * environmentDeclarationMaxBytes),
  size: z.number().int().nonnegative().safe(),
  path: z.literal(environmentDeclarationPath),
});

const listingSchema = z.array(z.object({ type: z.string(), path: z.string(), size: z.number().int().nonnegative().safe() }));
const notFound = (error: unknown) => error instanceof Error && error.message === 'GITHUB_NOT_FOUND_OR_HIDDEN';
const contentsOf = (repository: string, path: string, commit: string) =>
  `/repos/${repository}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`;

/** One regular file at `path` and `commit`, or the kind of entry it is not: GitHub answers a symlink with its target's content or path. */
async function readDirectoryFile(session: GitHubSession, repository: string, path: string, commit: string): Promise<FactoryDirectoryEntry> {
  const raw = await session.get(contentsOf(repository, path, commit));
  const relative = path.slice(factoryDirectoryPath.length + 1);
  const parsed = contentSchema.extend({ path: z.literal(path) }).safeParse(raw);
  if (!parsed.success) {
    const type = z.object({ type: z.string() }).safeParse(raw).data?.type;
    return { path: relative, type: type === 'symlink' || type === 'file' ? 'symlink' : 'other', size: 0 };
  }
  const bytes = Buffer.from(parsed.data.content.replace(/\s+/g, ''), 'base64');
  if (bytes.length !== parsed.data.size) throw new InvalidGitHubObservation();
  return { path: relative, type: 'file', size: bytes.length, content: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
}

const entryType = (type: string): FactoryDirectoryEntry['type'] => (type === 'file' || type === 'symlink' ? type : 'other');
const withinBounds = (entries: FactoryDirectoryEntry[]) =>
  entries.length <= factoryDirectoryLimits.files && entries.reduce((total, entry) => total + entry.size, 0) <= factoryDirectoryLimits.bytes;

/** The entries of `.factory/` at `commit`, directory by directory, the listing stopping past the bounds; null when it is not a directory. */
async function listFactoryDirectory(session: GitHubSession, repository: string, commit: string) {
  const entries: FactoryDirectoryEntry[] = [];
  const pending = [factoryDirectoryPath];
  for (let listed = 0; pending.length && listed <= factoryDirectoryLimits.files && withinBounds(entries); listed++) {
    const directory = pending.shift()!;
    const listing = listingSchema.safeParse(await session.get(contentsOf(repository, directory, commit)));
    if (!listing.success && directory === factoryDirectoryPath) return null;
    if (!listing.success || listing.data.some(item => !item.path.startsWith(`${directory}/`))) throw new InvalidGitHubObservation();
    for (const item of listing.data)
      if (item.type === 'dir') pending.push(item.path);
      else entries.push({ path: item.path.slice(factoryDirectoryPath.length + 1), type: entryType(item.type), size: item.size });
  }
  return { entries, complete: pending.length === 0 };
}

/**
 * `.factory/` at `commit` through the contents API, then the content of every regular file, but only within the bounds: past them Control
 * refuses the directory on its size without the Factory downloading it. Absent is `missing`; not a directory is `invalid`.
 */
async function readFactoryDirectory(session: GitHubSession, repository: string, commit: string) {
  let listing: Awaited<ReturnType<typeof listFactoryDirectory>>;
  try {
    listing = await listFactoryDirectory(session, repository, commit);
  } catch (error) {
    if (notFound(error)) return { kind: 'missing' as const, commit, layout: 'directory' as const };
    throw error;
  }
  if (!listing)
    return {
      kind: 'invalid' as const,
      commit,
      sha256: null,
      errors: [{ path: factoryDirectoryPath, message: `${factoryDirectoryPath} is not a directory` }],
      layout: 'directory' as const,
    };
  if (!listing.complete || !withinBounds(listing.entries)) return { kind: 'listed' as const, commit, entries: listing.entries };
  const entries: FactoryDirectoryEntry[] = [];
  for (const entry of listing.entries)
    entries.push(entry.type === 'file' ? await readDirectoryFile(session, repository, `${factoryDirectoryPath}/${entry.path}`, commit) : entry);
  return { kind: 'listed' as const, commit, entries };
}

/** The commit at the tip of `base` (complete matching-refs listing, exact ref), or null when there is no such branch. */
async function baseTip(session: GitHubSession, repository: string, base: string): Promise<string | null> {
  const refs = z
    .array(z.object({ ref: z.string(), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), type: z.string() }) }))
    .safeParse(await session.list(`/repos/${repository}/git/matching-refs/heads/${base.split('/').map(encodeURIComponent).join('/')}`, { maxPages: 2 }));
  if (!refs.success) throw new InvalidGitHubObservation();
  const exact = refs.data.filter(item => item.ref === `refs/heads/${base}`);
  return exact.length === 1 && exact[0]!.object.type === 'commit' ? exact[0]!.object.sha : null;
}

export function environmentOperations(options: { github: GitHubAccess; factoryDirectory?: boolean }) {
  return {
    /**
     * The CURRENT tip of `base` (complete matching-refs listing, exact ref) and `.factory/environment.yaml` AT THAT COMMIT (contents
     * API with `ref=<sha>`), under the narrow `environment-read` grant (Contents R). A 404 of the file at a known commit is `missing`; any
     * failure to observe is `unavailable` (never absence). The file is parsed and validated here; nothing in it is executed.
     * With the `.factory/` directory switch on, the directory at that commit is read instead and returned `listed` for Control to evaluate.
     * With `commit`, the declaration is read at that commit instead of the tip: the base an Execution's checkout is built on.
     */
    async readEnvironmentDeclaration(input: { repo: GitHubScope; base: string; commit?: string }): Promise<EnvironmentDeclarationRead> {
      const observedAt = new Date().toISOString();
      if (!/^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])$/.test(input.base)) {
        return { kind: 'unavailable', observedAt, code: 'INVALID_BRANCH', nextStep: 'The configured base branch name was rejected locally; nothing was read.' };
      }
      if (input.commit !== undefined && !/^[0-9a-f]{40}$/.test(input.commit))
        return {
          kind: 'unavailable',
          observedAt,
          code: 'INVALID_COMMIT',
          nextStep: 'The commit to read the declaration at was rejected locally; nothing was read.',
        };
      const read = await options.github.read(input.repo, 'environment-read', async session => {
        const commit = input.commit ?? (await baseTip(session, input.repo.repository, input.base));
        if (commit === null) return { kind: 'no-base' as const };
        if (options.factoryDirectory) return readFactoryDirectory(session, input.repo.repository, commit);
        let raw: unknown;
        try {
          raw = await session.get(`/repos/${input.repo.repository}/contents/${environmentDeclarationPath}?ref=${commit}`);
        } catch (error) {
          if (notFound(error)) return { kind: 'missing' as const, commit };
          throw error;
        }
        // A directory listing (array) or a symlink/submodule at the path is not a declaration file.
        const parsed = contentSchema.safeParse(raw);
        if (!parsed.success)
          return {
            kind: 'invalid' as const,
            commit,
            sha256: null,
            errors: [{ path: '$', message: `${environmentDeclarationPath} is not a regular file` }],
          };
        const bytes = Buffer.from(parsed.data.content.replace(/\s+/g, ''), 'base64');
        if (bytes.length !== parsed.data.size) throw new InvalidGitHubObservation();
        // Returned as base64 text: a read result is plain data (the access layer serializes it).
        return { kind: 'file' as const, commit, content: bytes.toString('base64') };
      });
      if (!read.ok)
        return {
          kind: 'unavailable',
          observedAt: read.observedAt,
          code: read.code,
          ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}),
          nextStep: `The environment declaration could not be read; nothing is concluded (the Work does not start until it is). ${read.nextStep}`,
        };
      const value = read.value;
      if (value.kind === 'no-base')
        return {
          kind: 'unavailable',
          observedAt: read.observedAt,
          code: 'BASE_BRANCH_NOT_FOUND',
          nextStep: `The configured base branch ${input.base} was not found in ${input.repo.repository}; fix the repository configuration.`,
        };
      if (value.kind !== 'file') return { ...value, observedAt: read.observedAt };
      const bytes = Buffer.from(value.content, 'base64');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const result = parseEnvironmentDeclaration(bytes);
      return result.valid
        ? { kind: 'declared', observedAt: read.observedAt, commit: value.commit, sha256, declaration: result.declaration }
        : { kind: 'invalid', observedAt: read.observedAt, commit: value.commit, sha256, errors: result.errors };
    },
  };
}
