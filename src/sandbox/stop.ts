import type { GuestStop } from './start.js';

export type StopResult =
  | {
      status: 'success';
      cessationConfirmed: true;
      termination: 'forced' | 'unconfirmed';
      guestFinalization: 'observed' | 'unavailable';
      guestShutdown?: GuestStop;
    }
  | { status: 'failure' | 'indeterminate'; code: string; cessationConfirmed: false };
