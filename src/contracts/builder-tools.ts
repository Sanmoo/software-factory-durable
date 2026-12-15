/**
 * The exact tool set of a Factory Builder session for its Host policies, the one rule the worker applies when it offers the tools and the
 * Host applies when it observes the session the worker preserved: two copies of this rule once diverged on `read_ticket`, and the Host
 * withheld every session of a Builder served the Ticket. write and bash; read with copied outputs or its pack; edit with an edit bound;
 * ask_user (questions); ticket_note (the Nota do Builder, which no other role receives); handoff with the review policy; read_ticket when the
 * Host serves the Ticket. Sorted.
 */
export function builderToolNames(policies: {
  skillPack?: string | undefined;
  copyOutput?: boolean | undefined;
  editSourceMaxBytes?: number | undefined;
  handoff: boolean;
  /** The Host serves the whole Ticket (`read_ticket`). */
  ticket?: boolean | undefined;
}): string[] {
  return [
    'write',
    'bash',
    'ask_user',
    'ticket_note',
    ...(policies.copyOutput === true || policies.skillPack !== undefined ? ['read'] : []),
    ...(editOffered('builder', policies.editSourceMaxBytes) ? ['edit'] : []),
    ...(policies.handoff ? ['handoff'] : []),
    ...(policies.ticket ? ['read_ticket'] : []),
  ].sort();
}
/** The longest `bash` command, in string length: the Sandbox's call schema and the refusal of a longer one (`BASH_COMMAND_TOO_LONG`). */
export const bashCommandMaxLength = 16384;
/** The code of a `bash` command over the limit, refused before anything ran. */
export const bashCommandTooLong = 'BASH_COMMAND_TOO_LONG';
/** A session is offered the native Edit only as a Builder with a Host edit source bound; a reviewer never is, whatever the bound. */
export function editOffered(role: string, editSourceMaxBytes: number | undefined): boolean {
  return role === 'builder' && editSourceMaxBytes !== undefined;
}
