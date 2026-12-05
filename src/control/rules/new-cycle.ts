// The reasons an ended cycle keeps its Ticket from another, and what the developer reads for each. No I/O.

/** What the developer reads for each reason the ended cycle of a Ticket keeps it from another: the Factory reads it again on each pass. */
export const newCycleRefusalSteps = {
  PREDECESSOR_CESSATION_UNCONFIRMED: 'The activity of the previous cycle has not been confirmed stopped yet.',
  PREDECESSOR_PUBLICATION_NOT_RECONCILED: 'The publication of the previous cycle is not reconciled yet.',
  PREDECESSOR_PULL_REQUEST_OPEN: 'The pull request of the previous cycle may still be open: close it.',
} as const;
export type NewCycleRefusalCode = keyof typeof newCycleRefusalSteps;
export const newCycleRefusalCodes = Object.keys(newCycleRefusalSteps) as NewCycleRefusalCode[];
