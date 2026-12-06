export type StopResult =
  | {
      status: 'success';
      cessationConfirmed: true;
      termination: 'forced' | 'unconfirmed';
      guestFinalization: 'observed' | 'unavailable';
    }
  | { status: 'failure' | 'indeterminate'; code: string; cessationConfirmed: false };
