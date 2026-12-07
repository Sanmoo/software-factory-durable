/**
 * The narrow port to the Daytona organization behind the Daytona adapter: the slice of the Daytona SDK the adapter uses (the CPU catalog;
 * building, reading, listing and deleting images, with their build logs; creating, reading, searching by labels and deleting Sandboxes; a
 * preview link; one command run on its own). Plain data in and out, so the same port is served by the SDK (`sdk-service.ts`, production)
 * and by the in-memory account of the tests (`test/sandbox/daytona-service-fake.ts`). Nothing outside `src/sandbox/daytona/` knows how the
 * API is reached.
 */
export type DaytonaServiceFailure = {
  kind:
    /** The API refused the key (missing, revoked, expired or without the permission). */
    | 'unauthorized'
    /** The API could not be reached or did not answer in time. */
    | 'unreachable'
    | 'not-found'
    /** The resource exists or is in a state that refuses the operation. */
    | 'conflict'
    | 'unknown';
  /** One bounded line of API text for the Operator; never the key. */
  detail?: string;
};
export type DaytonaServiceResult<T> = { ok: true; value: T } | { ok: false; failure: DaytonaServiceFailure };

/** The regions of the organization and, per CPU architecture, the regions that run it. */
export type DaytonaCpuCatalog = {
  regions: { id: string; defaultArch: string }[];
  arches: { id: string; regionIds: string[] }[];
};

/** Image states (`pending`, `building`, `ready`, `failed`); any other value is passed through as text. */
export type DaytonaImage = { id: string; name: string; status: string; region: string; error?: string };
/** One amd64 image built from a Dockerfile and its context (a tar of the context directory), in one region; `dockerfile`: its path in the tar. */
export type DaytonaImageRequest = { name: string; region: string; dockerfile: string; context: Uint8Array };

/** Sandbox states as Daytona names them (`creating`, `started`, `stopped`, `destroying`, `destroyed`, `error`, ...). */
export type DaytonaSandbox = { id: string; state: string; labels: Record<string, string>; region?: string; createdAt?: string };
/**
 * One Sandbox, not persistent, from an image: its size, labels and environment, and the limit after which Daytona deletes it on its own
 * (`deleteAfterSeconds`). The idle timeout is off.
 */
export type DaytonaSandboxRequest = {
  image: string;
  region: string;
  cpu: number;
  memoryGiB: number;
  diskGiB: number;
  labels: Readonly<Record<string, string>>;
  env: Readonly<Record<string, string>>;
  deleteAfterSeconds: number;
};

export type DaytonaService = {
  /** The API key the client authenticates with, by its name (never its value): whether the API answers with it. */
  apiKey(): Promise<DaytonaServiceResult<{ name: string }>>;
  cpuCatalog(): Promise<DaytonaServiceResult<DaytonaCpuCatalog>>;
  buildImage(request: DaytonaImageRequest): Promise<DaytonaServiceResult<DaytonaImage>>;
  /** One image by its id or its name. */
  image(idOrName: string): Promise<DaytonaServiceResult<DaytonaImage>>;
  /** The images whose name starts with `prefix`. */
  images(prefix: string): Promise<DaytonaServiceResult<DaytonaImage[]>>;
  buildLogs(id: string): Promise<DaytonaServiceResult<string>>;
  deleteImage(id: string): Promise<DaytonaServiceResult<null>>;
  createSandbox(request: DaytonaSandboxRequest): Promise<DaytonaServiceResult<DaytonaSandbox>>;
  /** A direct read: what Daytona says of the Sandbox now. */
  sandbox(id: string): Promise<DaytonaServiceResult<DaytonaSandbox>>;
  /** The Sandboxes carrying every label given. Eventually consistent: a new Sandbox may be missing and a deleted one still listed. */
  searchSandboxes(labels: Readonly<Record<string, string>>): Promise<DaytonaServiceResult<DaytonaSandbox[]>>;
  deleteSandbox(id: string): Promise<DaytonaServiceResult<null>>;
  /** The preview URL of one port of the Sandbox and the short token that opens it (sent in `X-Daytona-Preview-Token`). */
  previewLink(id: string, port: number): Promise<DaytonaServiceResult<{ url: string; token: string; expiresAt?: string }>>;
  /** One command run in the Sandbox on its own, without stdin, to its end. */
  run(id: string, argv: readonly string[]): Promise<DaytonaServiceResult<{ exitCode: number | null; output: string }>>;
};
/** How the adapter reaches the organization of an API key. */
export type DaytonaServiceFactory = (input: { apiKey: string }) => DaytonaService;
