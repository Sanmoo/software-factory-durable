import { execFile } from 'node:child_process';
import { lackingPrerequisites, type InvestigationPrerequisite, type ProbeOutcome } from './prerequisite-rules.js';

export type { InvestigationPrerequisite } from './prerequisite-rules.js';

/** The prerequisites the Host lacks (empty: the Host can investigate). Injectable: tests never depend on the real Host. */
export type InvestigationHostProbe = () => Promise<InvestigationPrerequisite[]>;

/** Probes the real Host with the PATH of `environment` (no shell). Nothing is created, started or written. */
export function createInvestigationHostProbe({
  environment = process.env,
  platform = process.platform,
}: { environment?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): InvestigationHostProbe {
  const run = (executable: string, args: string[]) =>
    new Promise<ProbeOutcome>(resolve => {
      execFile(executable, args, { env: environment, encoding: 'utf8' }, error =>
        resolve(!error ? 'succeeded' : typeof error.code === 'number' ? 'failed' : 'absent'),
      );
    });
  return async () => {
    const [bwrap, systemd, git, rg] = await Promise.all([
      run('bwrap', ['--version']),
      // Answers only when the user manager of this account is reachable (the unit of each attempt is a transient user unit).
      run('systemctl', ['--user', 'show-environment']),
      run('git', ['--version']),
      run('rg', ['--version']),
    ]);
    // The confinement of one command, reduced to nothing: it only succeeds where an unprivileged user may create the namespaces.
    const namespaces = bwrap === 'absent' ? 'absent' : await run('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true']);
    return lackingPrerequisites({ platform, bwrap, namespaces, systemd, git, rg });
  };
}
