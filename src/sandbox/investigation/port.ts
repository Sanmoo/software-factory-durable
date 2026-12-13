/**
 * The port of the Investigation Environment. One environment per type of occupant, local to the Control's Host in every installation:
 * the one of the Triager of Triage requests, and the one of any other occupant an installation runs, each with its own units, its own
 * directories and the limits of whoever opens it. It never goes through `sandbox.adapter`: that selector is the lifecycle of a Work's
 * environment. Types only; the first implementation is `systemd.ts` (bubblewrap inside a transient unit of the user manager).
 */

/**
 * The type of occupant of an environment: `triage` for the Triager of one Triage request, and the name its caller gives to any other
 * occupant. It names the units and the private directories of the attempts of its type, so the attempts of two types never collide.
 */
export type InvestigationOccupant = string;

/** The occupant of a Triage request's Triager: its attempts keep the unit names they always had (`factory-triage-<attempt>.service`). */
export const triageOccupant: InvestigationOccupant = 'triage';
/** The type travels in a unit name and in a directory: lowercase letters and digits, starting with a letter, at most 32. */
export const occupantPattern = /^[a-z][a-z0-9]{0,31}$/;
/** The shape of an attempt reference, whichever occupant names it: lowercase letters, digits and single hyphens, at most 64. */
export const investigationAttemptPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Names the attempt: lowercase letters, digits and single hyphens, at most 64. Never reused: the unit name is derived from it. */
export type InvestigationAttemptRef = string;

/** `triager.environment` of the installation, plus the output cut of one command. Whoever opens an environment is who bounds it. */
export type InvestigationLimits = {
  memoryGiB: number;
  processes: number;
  commandSeconds: number;
  /** Bytes of combined stdout and stderr kept from one command; absent means `defaultOutputBytes`. */
  outputBytes?: number;
};

/** What the Control records BEFORE the environment starts: the unit and the Host boot it will start under. */
export type InvestigationIntent = { attempt: InvestigationAttemptRef; unit: string; hostBoot: string };

/** What the Control records right after the start. An intent without `invocation` is a start whose outcome was never recorded. */
export type InvestigationRecord = InvestigationIntent & { invocation?: string };

/**
 * The agent process the environment contains. It stays outside the confinement (it needs the model and the MCP Profiles). It starts
 * with exactly `env`, which travels on a command line: never a secret there; a credential reaches the agent by its own channel.
 */
export type InvestigationAgent = { executable: string; argv: readonly string[]; env: Readonly<Record<string, string>> };

export type InvestigationOpened =
  | {
      status: 'success';
      record: InvestigationRecord & { invocation: string };
      /** Host directory of the attempt where the caller puts the directories it then mounts read-only; removed by `close`. */
      mounts: string;
    }
  | { status: 'failure'; code: string };

export type StopEvidence = 'unit-inactive' | 'host-rebooted';
export type StopRefusal =
  | 'INVESTIGATION_MANAGER_UNAVAILABLE'
  | 'INVESTIGATION_INVOCATION_MISMATCH'
  | 'INVESTIGATION_UNIT_ACTIVE'
  | 'INVESTIGATION_CGROUP_POPULATED'
  | 'INVESTIGATION_CGROUP_UNREADABLE';

/** Cessation of the whole attempt (agent and commands). Unconfirmed never frees the capacity the opener accounts for it. */
export type InvestigationStop = { cessationConfirmed: true; evidence: StopEvidence } | { cessationConfirmed: false; code: StopRefusal };

export type InvestigationCommandResult =
  | {
      status: 'completed';
      exitCode: number | null;
      signal: string | null;
      output: string;
      /** Present when the output was cut: tells how much was kept. */
      notice?: string;
    }
  /** The command was killed; the environment is still open and the next command runs. */
  | { status: 'failed'; code: 'INVESTIGATION_COMMAND_TIMEOUT' | 'INVESTIGATION_COMMAND_UNAVAILABLE'; output: string; notice?: string };

/** Runs the occupant's commands. Each one is a new confinement over the attempt's directories; there is no long-lived shell. */
export interface InvestigationShell {
  /** Where a command writes: the attempt's private temporary space, as the command sees it. */
  readonly temporary: string;
  exec(request: { command: string; cwd?: string }): Promise<InvestigationCommandResult>;
}

export interface InvestigationEnvironmentPort {
  /** The type of the occupant of this environment: the units and the attempt directories of no other type are ever named after it. */
  readonly occupant: InvestigationOccupant;
  /** Pure derivation plus the Host boot read: nothing is created. The Control records the result, then calls `open`. */
  plan(attempt: InvestigationAttemptRef): Promise<InvestigationIntent>;
  open(intent: InvestigationIntent, options: { limits: InvestigationLimits; agent: InvestigationAgent }): Promise<InvestigationOpened>;
  /**
   * Mounts a Host directory read-only for the next commands of the attempt, whoever named it and whatever it holds (the clone of a
   * repository is one such directory). Returns the path the commands see.
   */
  mountReadOnly(attempt: InvestigationAttemptRef, mount: { name: string; source: string }): Promise<{ path: string }>;
  /** The shell of an open attempt. Under systemd it only runs inside the attempt's unit, so that the stop covers every command. */
  shell(attempt: InvestigationAttemptRef): Promise<InvestigationShell>;
  /** Read-only. */
  observe(record: InvestigationRecord): Promise<InvestigationStop>;
  /**
   * Asks the recorded invocation to stop and observes until confirmed or the wait ends. Never stops another invocation, another
   * attempt, or the unit of another occupant: the unit it asks is the one this environment derives, and it must be the recorded one.
   */
  stop(record: InvestigationRecord): Promise<InvestigationStop>;
  /** Removes the attempt's directories (temporary space and the sources of its read-only mounts). Refused while the stop is unconfirmed. */
  close(record: InvestigationRecord): Promise<InvestigationStop>;
}

export const defaultOutputBytes = 65536;
export const investigationUnit = (occupant: InvestigationOccupant, attempt: InvestigationAttemptRef) => {
  if (!occupantPattern.test(occupant)) throw new Error('INVESTIGATION_OCCUPANT_INVALID');
  if (attempt.length > 64 || !investigationAttemptPattern.test(attempt)) throw new Error('INVESTIGATION_ATTEMPT_INVALID');
  return `factory-${occupant}-${attempt}.service`;
};
