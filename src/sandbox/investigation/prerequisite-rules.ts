/**
 * Installation validation: what the Host needs before an Investigation Environment can exist on it, whichever occupant it holds. The
 * environment is a bubblewrap confinement inside a transient user systemd unit, and the occupant reads code in it with `git` and `rg`.
 */
const investigationPrerequisites = ['linux', 'bwrap', 'unprivileged-namespaces', 'systemd-user', 'git', 'rg'] as const;
export type InvestigationPrerequisite = (typeof investigationPrerequisites)[number];

/** How one probe of the Host ended: the executable ran and exited 0, ran and failed, or could not be run at all. */
export type ProbeOutcome = 'succeeded' | 'failed' | 'absent';
/** The probes of the Host: each tool's `--version`, the user manager's answer, and one confinement reduced to nothing. */
export type HostFacts = {
  platform: NodeJS.Platform;
  bwrap: ProbeOutcome;
  namespaces: ProbeOutcome;
  systemd: ProbeOutcome;
  git: ProbeOutcome;
  rg: ProbeOutcome;
};

/** The prerequisites the Host lacks, in the order above (empty: the Host can investigate). */
export function lackingPrerequisites(facts: HostFacts): InvestigationPrerequisite[] {
  const lacking: Record<InvestigationPrerequisite, boolean> = {
    linux: facts.platform !== 'linux',
    bwrap: facts.bwrap === 'absent',
    'unprivileged-namespaces': facts.namespaces === 'failed',
    'systemd-user': facts.systemd !== 'succeeded',
    git: facts.git === 'absent',
    rg: facts.rg === 'absent',
  };
  return investigationPrerequisites.filter(item => lacking[item]);
}
