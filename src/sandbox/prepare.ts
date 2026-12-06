import type { EnvironmentBaseIdentity, PinnedEnvironment } from '../contracts/index.js';

export type EnvironmentRef = string & { readonly environmentRef: unique symbol };
/** The Sandbox's view of the declaration given to `prepare`: the Work's pin plus the repository identity the base is keyed by. */
export type EnvironmentRequest = PinnedEnvironment & { repository: string; repositoryId: number };
export type PrepareResult =
  | {
      status: 'success';
      environment: EnvironmentRef;
      /** Ticket 44: the environment base the environment was prepared from. */
      base?: EnvironmentBaseIdentity;
    }
  /** `detail` (ticket 50): what the operator must see to decide (e.g. the divergent image record). */
  | { status: 'failure' | 'indeterminate'; code: string; detail?: string };
