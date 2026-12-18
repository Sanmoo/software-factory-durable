import { failureDetail } from './failure-detail.js';

/**
 * A reduced GitHub credential that was not issued: its stable code, whether the issuance is known refused or of unknown outcome, the
 * operator's next step and, when GitHub answered, the HTTP status and GitHub's own `message` of that answer. Never carries the token.
 */
export class CredentialIssuanceError extends Error {
  constructor(
    readonly code: string,
    readonly outcome: 'known-rejected' | 'unknown',
    readonly nextStep: string,
    readonly status?: number,
    readonly githubMessage?: string,
  ) {
    super(code);
  }
}

/**
 * The cause of a credential that did not come, built from the structured fields of the error, never from its free message (which may
 * carry anything): `<code>[ HTTP <status>][: <githubMessage>]` for a GitHub issuance failure, only the class name for any other error.
 * One line, at most `failureDetailLimit` characters.
 */
export function credentialFailureDetail(error: unknown): string {
  const text =
    error instanceof CredentialIssuanceError
      ? `${error.code}${error.status === undefined ? '' : ` HTTP ${error.status}`}${error.githubMessage ? `: ${error.githubMessage}` : ''}`
      : error instanceof Error
        ? error.constructor.name
        : typeof error;
  return failureDetail(text);
}
