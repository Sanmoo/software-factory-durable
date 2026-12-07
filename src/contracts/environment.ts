/**
 * Every configured repository declares the environment its Work runs in: the `.factory/` directory on its base branch, with a `Dockerfile`
 * of the development environment and the files it COPYs. The Dockerfile is free and never interpreted on the host: the host only reads the
 * directory and checks its shape; the Sandbox builds it isolated and verifies the Environment contract.
 */
export const factoryDirectoryPath = '.factory';
export const factoryDockerfilePath = '.factory/Dockerfile';
/** Bounds of the whole directory: number of files and total bytes of their contents. */
export const factoryDirectoryLimits = Object.freeze({ files: 64, bytes: 262144 });
/** Top-level name the Factory adds to the build context (the agent it injects); the repository's directory may not use it. */
export const factoryDirectoryReservedName = '.factory-agent';

/** One regular file of `.factory/`: its path relative to the directory, the sha256 of its bytes and the bytes in base64. */
export type FactoryDirectoryFile = { path: string; sha256: string; content: string };
/** The `.factory/` directory as pinned: every file, sorted by path, with its content, so the Sandbox rebuilds it byte for byte. */
export type EnvironmentDeclaration = { files: FactoryDirectoryFile[] };
export type EnvironmentDeclarationError = { path: string; message: string };

/**
 * What a read of the declaration at the base commit established (Control's evaluation of the listing). `sha256` is that of the
 * canonical manifest of the directory at `commit`: the identity pinned in the Work.
 */
export type EnvironmentDeclarationObservation =
  | { kind: 'declared'; observedAt: string; commit: string; sha256: string; declaration: EnvironmentDeclaration }
  | { kind: 'missing'; observedAt: string; commit: string }
  | { kind: 'invalid'; observedAt: string; commit: string; sha256: string | null; errors: EnvironmentDeclarationError[] }
  | { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };

/**
 * One entry of `.factory/` at a commit, as the repository reports it (path relative to the directory). A regular file within the bounds
 * carries its bytes (base64) and their sha256; a symlink, a submodule or anything else carries none.
 */
export type FactoryDirectoryEntry = { path: string; type: 'file' | 'symlink' | 'other'; size: number; content?: string; sha256?: string };
/** The `.factory/` directory listed at `commit`, not evaluated yet: Control decides whether it is a valid declaration. */
export type FactoryDirectoryListing = { kind: 'listed'; observedAt: string; commit: string; entries: FactoryDirectoryEntry[] };
/** What a repository read of the declaration returns: an observation, or the listing Control evaluates. */
export type EnvironmentDeclarationRead = EnvironmentDeclarationObservation | FactoryDirectoryListing;

/**
 * The declaration pinned in a Work: read from the base commit, by hash; a later change of the directory only affects later Works.
 * Given to `Sandbox.prepare` as is; the Sandbox keys its prepared image by (repository, sha256).
 */
export type PinnedEnvironment = { path: string; commit: string; sha256: string; declaration: EnvironmentDeclaration };

/**
 * Identity of the environment a prepared Work environment was created from: the declaration hash, the hash of what was built (`manifestSha256`),
 * the versions the doctor found (`packages`), the bases the build resolved (`images`) and the digest of the resulting image, when the build
 * named it; as recorded by the Sandbox for that environment.
 */
export type EnvironmentBaseIdentity = {
  base: string;
  declarationSha256: string;
  manifestSha256: string;
  reused: boolean;
  packages: Record<string, string>;
  images: { reference: string; digest: string }[];
  /** Absent in the identity an Execution recorded before `.factory/Dockerfile`. */
  imageDigest?: string | null;
};
