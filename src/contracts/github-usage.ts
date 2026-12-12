/**
 * Who in the controller sent a request to GitHub: the polling rounds (listings, Ticket and Dependency reads, environment declarations), the
 * full reads of a published Work's Dependencies that a changed summary in the listing asked for, the discovery of the own publication and the stacks, the checks and readiness, the human feedback, the delivery and its cleanup, the
 * Questions, the Notices, the Triage publications, the Reviewers (what a review round reads for them: no Reviewer holds a GitHub grant),
 * the agents' grants (only their revocation is sent by the controller; what the Builder reads in the Sandbox with its grant is not
 * counted here, only in the window's `unattributed`) and the access diagnostics.
 */
export type GitHubOrigin =
  | 'polling'
  | 'dependency-rereads'
  | 'publication'
  | 'readiness'
  | 'feedback'
  | 'delivery'
  | 'questions'
  | 'notices'
  | 'triage'
  | 'reviewers'
  | 'agents'
  | 'diagnostics';

/** Requests the controller sent: `notModified` of them were answered 304 to a conditional request and did not count against the limit. */
export type GitHubRequestCount = { requests: number; notModified: number };

/** The rate limit of one installation and resource as GitHub last reported it (`x-ratelimit-*`), and what the controller spent in its window. */
export type GitHubQuotaView = {
  installationId: number;
  /** `x-ratelimit-resource`: `core` for REST, `graphql` for the GraphQL mutations. */
  resource: string;
  limit: number;
  remaining: number;
  used: number;
  /** When the window ends and `remaining` returns to `limit`. */
  resetAt: string;
  observedAt: string;
  /** The controller's requests answered within this window, by origin. */
  byOrigin: Partial<Record<GitHubOrigin, GitHubRequestCount>>;
  /** `used` minus the controller's requests of this window that counted: the agents' reads in the Sandbox and anything else on the installation. */
  unattributed: number;
};

/** The controller's GitHub consumption since it started and the last rate limit GitHub reported per installation and resource. */
export type GitHubUsage = {
  since: string;
  /** Requests since the controller started, by origin (including those whose answer reported no rate limit). */
  byOrigin: Partial<Record<GitHubOrigin, GitHubRequestCount>>;
  quotas: GitHubQuotaView[];
};

/** The core rate limit of an installation while the window GitHub reported is open. */
export type GitHubQuota = { limit: number; remaining: number; resetInSeconds: number };

/** What the controller knows of its own GitHub consumption, and the attribution of a pass's requests to its origin. */
export interface GitHubConsumption {
  usage(): GitHubUsage;
  /** Undefined while no answer reported the installation's core limit, or once its window ended. */
  quota(installationId: number): GitHubQuota | undefined;
  /** Runs `run` with every GitHub request it sends counted under `origin` (an inner attribution keeps the outer origin). */
  attribute<T>(origin: GitHubOrigin, run: () => Promise<T>): Promise<T>;
}

/** Runs `run` with its GitHub requests counted under `origin`; without a measured consumption, it simply runs. */
export const attributed = <T>(consumption: GitHubConsumption | undefined, origin: GitHubOrigin, run: () => Promise<T>): Promise<T> =>
  consumption ? consumption.attribute(origin, run) : run();
