/**
 * The narrow port to the Lizard account behind the Lizard adapter: the slice of the Lizard API the adapter uses (the projects the key
 * reaches and the regions workloads can be placed in; Sandboxes restored from a snapshot, with their state, their metadata and the
 * deadline Lizard deletes them at; a list of the project's Sandboxes, which carries no metadata; snapshots by their name and state;
 * one port published with its access token; files written into and read from a Sandbox; one command run in a Sandbox). Plain data in and out, so the same port is served by the SDK
 * (`sdk-service.ts`, production) and by the in-memory account of the tests (`test/sandbox/lizard-service-fake.ts`). Nothing outside
 * `src/sandbox/lizard/` knows how the API is reached.
 */
export type LizardServiceFailure = {
  kind:
    /** The API refused the key (missing, revoked or without the permission). */
    | 'unauthorized'
    /** The key reaches the API but not this resource (another project or workspace, or one it cannot see). */
    | 'forbidden'
    | 'not-found'
    /** The resource exists or is in a state that refuses the operation. */
    | 'conflict'
    /** The account's plan refuses it: the lifetime, the size, the region, the running limit or the start rate. */
    | 'limit'
    /** The API could not be reached or did not answer in time. */
    | 'unreachable'
    | 'unknown';
  /** The API's own code for the refusal (`TRIAL_SANDBOX_LIFETIME`, `SANDBOX_SIZE_NOT_ALLOWED`, ...), one bounded token; never the key. */
  code?: string;
  /** One bounded line of API text for the Operator; never the key. */
  detail?: string;
};
export type LizardServiceResult<T> = { ok: true; value: T } | { ok: false; failure: LizardServiceFailure };

/** The machine sizes of Lizard's catalog, smallest first; a snapshot restores at any of them. */
export const lizardSizes = ['nano', 'mini', 'small', 'medium', 'large', 'big'] as const;
export type LizardSize = (typeof lizardSizes)[number];

/** A project of the key's account (`id` is the stable one; `slug` and `name` are the ones an Operator may read somewhere else). */
export type LizardProject = { id: string; name: string; slug: string };
/** A region workloads can be placed in; `available` is false for one that exists but accepts no new workload. */
export type LizardRegion = { id: string; available: boolean };

/** One Sandbox as Lizard reports it directly: its state, the Factory's labels and the deadline of its life. */
export type LizardSandbox = {
  id: string;
  /** The state as Lizard names it (`starting`, `running`, `paused`, ...); any other value is passed through as text. */
  state: string;
  metadata: Readonly<Record<string, string>>;
  size?: string;
  region?: string;
  /** When the Sandbox started and when Lizard deletes it on its own, both in Lizard's own time. */
  startedAt?: string;
  endAt?: string;
};
/** One Sandbox as the project's list gives it: no metadata, which only a direct read carries. */
export type LizardSandboxSummary = { id: string; state: string };

/**
 * A Sandbox to create: restored from a snapshot of the project when `snapshotId` is given, else booted from `template`. It carries the
 * Factory's labels, the machine size, the region and the deadline after which Lizard deletes it; the idle pause of Lizard is never on.
 */
export type LizardSandboxRequest = {
  template: string;
  snapshotId?: string;
  size: LizardSize;
  region: string;
  metadata: Readonly<Record<string, string>>;
  deleteAfterSeconds: number;
};

/** A snapshot of the project: its name (the Factory's marker of ownership), its state and the region it restores in. */
export type LizardSnapshot = { id: string; name: string; status: string; region: string; error?: string };

/** One port of a Sandbox published on Lizard's public hostname; the token opens it and never leaves the host. */
export type LizardExposedPort = { hostname: string; url: string; port: number; token: string };

/** One command run in a Sandbox: its exit code and both streams, each bounded by the platform. */
export type LizardCommandResult = { exitCode: number; stdout: string; stderr: string; truncated?: boolean };

export type LizardService = {
  /** The projects this key reaches; the Installation uses one of them. */
  projects(): Promise<LizardServiceResult<LizardProject[]>>;
  /** The regions workloads can be placed in, each with whether it accepts new ones. */
  regions(): Promise<LizardServiceResult<LizardRegion[]>>;
  createSandbox(request: LizardSandboxRequest): Promise<LizardServiceResult<LizardSandbox>>;
  /** A direct read: what Lizard says of the Sandbox now, metadata included. */
  sandbox(id: string): Promise<LizardServiceResult<LizardSandbox>>;
  /** The Sandboxes of the project, as Lizard's list gives them: without metadata (a direct read has it). */
  listSandboxes(): Promise<LizardServiceResult<LizardSandboxSummary[]>>;
  deleteSandbox(id: string): Promise<LizardServiceResult<null>>;
  /** Saves the Sandbox as a snapshot of the project, named by the Factory. */
  takeSnapshot(request: { sandboxId: string; name: string }): Promise<LizardServiceResult<LizardSnapshot>>;
  /** One snapshot of the project, by its id or by the name the Factory gave it. */
  snapshot(idOrName: string): Promise<LizardServiceResult<LizardSnapshot>>;
  /** The snapshots of the project whose name starts with `prefix`. */
  snapshots(prefix: string): Promise<LizardServiceResult<LizardSnapshot[]>>;
  deleteSnapshot(id: string): Promise<LizardServiceResult<null>>;
  exposePort(sandboxId: string, port: number): Promise<LizardServiceResult<LizardExposedPort>>;
  /** Writes a file into the Sandbox's filesystem, byte for byte (the build context the Sandbox has no stdin for). */
  writeFile(sandboxId: string, path: string, data: Uint8Array): Promise<LizardServiceResult<null>>;
  /** Reads a text file of the Sandbox's filesystem; `not-found` while the file a poll looks for does not exist yet. */
  readFile(sandboxId: string, path: string): Promise<LizardServiceResult<{ content: string }>>;
  /** One command run in the Sandbox without a shell (argv as given), to its end, with Lizard's own limit of 600 s. */
  run(sandboxId: string, argv: readonly string[]): Promise<LizardServiceResult<LizardCommandResult>>;
};
/** How the adapter reaches the account of a key, inside one project: the stand-in for the SDK the Factory serves it with. */
export type LizardServiceFactory = (input: { apiKey: string; projectId: string }) => LizardService;
