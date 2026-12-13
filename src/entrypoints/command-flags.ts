// The flags of the command tables that have their own (`triage ...` in triage-cli-arguments.ts, `retro ...` in retro-cli-arguments.ts):
// one line split into its positional arguments and the flags it knows, so each table decides only what its own line asks for.
/** The kind of each flag a command line takes: a value that follows it, or a flag on its own. */
export type FlagKind = Record<string, 'value' | 'flag'>;
export type Given = { positional: string[]; values: Map<string, string> };

/** The line split into positional arguments and flag values; null for an unknown, repeated or value-less flag, or a missing value. */
export function flagsOf(args: string[], flags: FlagKind): Given | null {
  const result: Given = { positional: [], values: new Map() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const kind = Object.hasOwn(flags, arg) ? flags[arg] : undefined;
    if (!kind && arg.startsWith('--')) return null;
    if (!kind) result.positional.push(arg);
    else if (result.values.has(arg)) return null;
    else if (kind === 'flag') result.values.set(arg, '');
    else if (args[index + 1] === undefined || args[index + 1]!.startsWith('--')) return null;
    else result.values.set(arg, args[++index]!);
  }
  return result;
}
