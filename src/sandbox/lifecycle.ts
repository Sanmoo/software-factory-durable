export type BootRef = string & { readonly bootRef: unique symbol };
export type Observation = {
  /** `not-booted` (ticket 26): an owned, prepared environment that never published a boot, so no manager unit was ever started for it. */
  condition: 'active' | 'stopped' | 'removed' | 'not-booted' | 'indeterminate';
  cessationConfirmed: boolean;
  consumption: 'unavailable';
  /** Ticket 26: the boot an observation WITHOUT an explicit boot correlated (the environment's published current boot); null when none. */
  boot?: BootRef | null;
};
