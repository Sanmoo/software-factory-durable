import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ListView } from '../../src/control/index.js';
import { serveDashboard } from '../../src/dashboard/index.js';
import { checkRun, type WorldPull } from '../entrypoints/github-world-fixture.js';
import { lambdaWorld, remoteUrl, runComposedControl, tip } from '../entrypoints/lambda-composed-fixture.js';
import { inProcessOperator } from '../entrypoints/triage-cli-fixture.js';
import { narratedAgents, proposalHead } from './agents.js';

// The world of one scenario: the production composition in this process with the `lambda` adapter, over the fake AWS account and guest,
// the GitHub world answering in memory, the manual polling clock, and the real CLI talking to the controller over its socket.
// The default world: one configured repository, `main` protected by a PR rule, the App installed, the developer's account recognized by the
// installation and no required check. A "Dado" says only what departs from it.

/** Polling cycles the factory may take to fall asleep before a step looks at it: a bound against a factory that never settles. */
export const maxCycles = 200;
const developer = { id: 9, login: 'operator-one', type: 'User' };
const readyForAgent = { id: 55, name: 'ready-for-agent' };
const pullRequestRule = { type: 'pull_request', ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/project' };
const requiredChecksRule = (context: string) => ({
  type: 'required_status_checks',
  ruleset_id: 1,
  ruleset_source_type: 'Repository',
  ruleset_source: 'acme/project',
  parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context }] },
});
export type ListedWork = ListView['works'][number];

/** Instants and live durations change every cycle without anything happening: two cycles that differ only in them are the same state. */
const timeless = (key: string, value: unknown) =>
  key === 'elapsedMs' ? undefined : typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? 't' : value;

export class FactoryWorld {
  private readonly cleanups: (() => Promise<void> | void)[] = [];
  private readonly requiredChecks: string[] = [];
  private started: Awaited<ReturnType<FactoryWorld['start']>> | undefined;

  after(fn: () => Promise<void> | void) {
    this.cleanups.push(fn);
  }

  /** A check the repository requires for the merge, before the factory starts. */
  requireCheck(context: string) {
    if (this.started) throw new Error('o repositório muda antes de a fábrica começar');
    this.requiredChecks.push(context);
  }

  get running() {
    return this.started !== undefined;
  }

  /** The factory, started on first use with the Ticket #3 not yet ready for agent. */
  async factory() {
    this.started ??= await this.start();
    return this.started;
  }

  private async start() {
    const lambda = await lambdaWorld(this, {
      body: 'Add docs/FACTORY_SMOKE.md. Validation: test -f docs/FACTORY_SMOKE.md',
      labels: [],
      checks: {
        rules: { main: [pullRequestRule, ...this.requiredChecks.map(requiredChecksRule)] },
        checkRuns: { [proposalHead]: [] },
        statuses: { [proposalHead]: [] },
        compare: { [`${tip}...${proposalHead}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } },
      },
    });
    // `origin` accepts the reduced installation token the host mints for each clone.
    lambda.guests.world.origins[remoteUrl] = { commits: [tip], token: token => token.startsWith('synthetic-installation-secret-'), tip: lambda.branchTip };
    const agents = narratedAgents({ root: lambda.world.root, gh: lambda.gh, guests: lambda.guests });
    const run = await runComposedControl(this, lambda, { launcher: agents.launcher, describe: value => value });
    this.after(() => {
      // A call still held when the scenario ends is let go, so the Control stops.
      agents.abandonAll();
    });
    const cli = await inProcessOperator(this, { root: lambda.world.root, control: () => run.control });
    return { ...lambda, ...run, agents, cli };
  }

  /**
   * Lets the factory work, a polling cycle at a time, until `probe` sees what the step expects. Work the factory does between cycles (a
   * boot, an agent's launch) is not tied to them, so the bound is a number of cycles, never a point where it looks idle.
   */
  async until<T>(missing: () => string, probe: () => Promise<T | undefined> | T | undefined): Promise<T> {
    const { time } = await this.factory();
    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      await time.sleeping();
      const value = await probe();
      if (value !== undefined) return value;
      time.advance();
    }
    throw new Error(`${missing()} (depois de ${maxCycles} ciclos de polling)`);
  }

  /** One complete polling cycle after everything that happened so far: what "continua" observes after. */
  async fullCycle() {
    const { time } = await this.factory();
    await time.sleeping();
    time.advance();
    await time.sleeping();
  }

  /**
   * Lets the factory work until it sleeps: how a scenario ends. Asleep is two cycles in a row that change nothing a step could see, with no
   * Execution on its way to an agent (one that occupies a Slot while no call of it waits for a step).
   */
  async settle() {
    const { agents } = await this.factory();
    let last = '';
    let calm = 0;
    await this.until(
      () => `a fábrica não dormiu; último estado: ${last.slice(0, 2000)}`,
      async () => {
        const works = await this.works();
        const now = await this.snapshot(works);
        calm = now === last ? calm + 1 : 0;
        last = now;
        const working = works.some(work => work.phase.code === 'executing' || work.phase.code === 'reviewing') && agents.waiting().length === 0;
        return calm >= 2 && !working ? true : undefined;
      },
    );
  }

  private async snapshot(works: ListedWork[]) {
    const { agents, world } = await this.factory();
    const writes = (await world.trace()).filter(entry => entry.method !== 'GET').length;
    return JSON.stringify({ works, waiting: agents.waiting(), writes }, timeless);
  }

  /** `factory list`: the Works as the CLI prints them. */
  async works(): Promise<ListedWork[]> {
    const { cli } = await this.factory();
    const result = await cli('list');
    if (result.code !== 0) throw new Error(`factory list saiu com ${result.code}: ${result.stderr}`);
    return (result.json as ListView).works;
  }

  /** The GitHub world as it is now. */
  async github() {
    const { world } = await this.factory();
    let state!: { pulls: WorldPull[]; refs?: Record<string, string> };
    await world.update(current => {
      state = structuredClone(current) as typeof state;
    });
    return state;
  }

  /** The Work's PR on GitHub: the only one the world holds. */
  async pullRequest(): Promise<WorldPull> {
    const pulls = (await this.github()).pulls;
    if (pulls.length !== 1) throw new Error(`o GitHub tem ${pulls.length} PRs`);
    return pulls[0]!;
  }

  async developerMarksReady() {
    const { world } = await this.factory();
    await world.update(state => {
      const ticket = state.issues.find(item => item.number === 3)!;
      ticket.labels = [...ticket.labels, readyForAgent];
      ticket.timeline = [
        ...(ticket.timeline ?? []),
        { id: 71001, event: 'labeled', label: { name: readyForAgent.name }, actor: developer, created_at: new Date().toISOString() },
      ];
    });
  }

  async developerMerges() {
    const { world } = await this.factory();
    await world.update(state => {
      const own = state.pulls[0]!;
      own.state = 'closed';
      own.merged_at = new Date().toISOString();
    });
  }

  /** The repository's CI reports the check on the proposal's commit. */
  async checkReports(name: string, run: Record<string, unknown>) {
    const { world } = await this.factory();
    await world.update(state => {
      state.checks!.checkRuns![proposalHead] = [checkRun(1, name, run)];
    });
  }

  /** The Painel served over the controller socket of this installation; the operator reads its pages. */
  async dashboard(path: string): Promise<string> {
    const { world } = await this.factory();
    const server = serveDashboard({ endpoint: join(world.root, 'run', 'control.sock'), log: () => {}, beforeCycle: async () => {} });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
      if (response.status !== 200) throw new Error(`o Painel respondeu ${response.status} em ${path}`);
      return await response.text();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }

  /** Runs every cleanup the scenario registered, the last one first. */
  async end() {
    for (const cleanup of this.cleanups.reverse()) await cleanup();
  }
}
