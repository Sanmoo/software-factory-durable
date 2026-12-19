// The wait of a credential, read for an investigation from the registry the Works share. Kept apart from the investigation rules, which the
// Triage and the Retro rules import: the registry rules reach the types of Control, and these must not reach back.
import { credentialHold, type CredentialHold, type CredentialWaits } from './credential-waits.js';

/** The wait that holds the credential of an investigation at `now`, with the same registry the Works read; null: none. */
export function investigationHold(waits: CredentialWaits | undefined, credential: string | null | undefined, now: string): CredentialHold | null {
  return credentialHold(waits, [credential ?? null], now);
}
