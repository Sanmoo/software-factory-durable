import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  sessionPublicKey,
  type GuestExecRequest,
  type GuestExecResult,
  type GuestRefusal,
  type GuestTarget,
  type GuestAgent,
  type GuestTransport,
} from '../../src/sandbox/index.js';
import { generateSessionKey } from '../../src/sandbox/lambda/transport.js';
import { callEndTrailer } from '../../src/sandbox/boot/tools.js';
import type { lambdaAccountFake } from './lambda-service-fake.js';

/** Stand-in bytes for the Factory agent a MicroVM image is built with: the fake guest knows an image by its command, never runs them. */
export const testGuestAgent: GuestAgent = Object.freeze({
  bytes: Buffer.from('stand-in of factory-agent'),
  sha256: createHash('sha256').update('stand-in of factory-agent').digest('hex'),
});
export const testGuestAgentSource = async () => testGuestAgent;

/** The MicroVMs that served boots: every one but the verification MicroVM of each new image, which only runs the doctor. */
export const bootMicrovms = (fake: Pick<ReturnType<typeof lambdaAccountFake>, 'account'>) =>
  fake.account.microvms.filter(microvm => (JSON.parse(microvm.request.runHookPayload) as { doctor?: boolean }).doctor !== true);

/** A `.factory/` directory pinned the way Control pins it: files sorted by path, content in base64, hash of the canonical manifest. */
export function pinnedFactoryDirectory(files: Record<string, string> = { Dockerfile: 'FROM docker.io/library/debian:trixie-slim\n' }, repositoryId = 42) {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const list = Object.entries(files)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([path, text]) => ({ path, sha256: sha(text), content: Buffer.from(text).toString('base64') }));
  return {
    path: '.factory',
    commit: 'c'.repeat(40),
    sha256: sha(list.map(file => `${file.sha256}  ${file.path}\n`).join('')),
    repository: 'acme/shop',
    repositoryId,
    declaration: { files: list },
  };
}

/**
 * The in-process guest and channel behind the `GuestTransport` seam, bound to the MicroVMs of the fake
 * account (`lambda-service-fake.ts`). No `ssh`, no `websocat`, no socket, no port: a connection is a function call that is admitted or
 * refused the way the real layers do it (service token of the port, pinned host key, session key), and a program is a handler.
 *
 * It models a GUEST, not call scripts. Each MicroVM gets its own guest when it runs: a fresh host key, the session key authorized by the
 * run hook payload and an EMPTY disk (no repository, no caches, no Docker data). Tests change the world (`origins`, `sshReadySeconds`, a
 * guest's `hostKey`/`files`) and add programs with `programs`.
 *
 * A tool program that registers itself (`echo $$ > <marker>`) is a PROCESS of the guest (`processes`). It outlives its connection:
 * `drop()` cuts open connections the way a network failure does (the client gets no exit status, the program keeps running), `end-call`
 * kills the process group a marker names, and `world.channelDown` refuses new connections while the MicroVM stays alive.
 *
 * The guest has the Unix users the Factory agent writes at the run hook when the image's command is the agent (read from the Dockerfile of
 * the build artifact): both may log in, only `builder` is in the `docker` group and owns the workspace; an image without the agent has none. The `tool` program is what the tool backends send (a quoted argument
 * vector): the fake recognises the fixed guest programs (read, write, edit, stream copy, Bash) and applies them to `files` AS THE USER of
 * the connection. Shell commands are handlers by exact command text (`commands`); `docker ps` is built in.
 */
export type FakeGuest = {
  microvmId: string;
  /** Generated in this boot; a test replaces it to play a guest that is not the one the host pinned. */ hostKey: string;
  /** Session public keys the run hook wrote, per user. */ authorized: Record<string, string>;
  /** The guest disk, empty at boot. */ files: Map<string, string>;
  /** Permission bits of files the tools created (absent: 0o644, what `git` and a shell leave). */ modes: Map<string, number>;
  /** Directories created explicitly (a file's parents exist implicitly). */ directories: Set<string>;
  /** Unix users of the image: `login` (sshd admits it), `docker` (member of the group that owns the Docker socket). */
  users: Record<string, { login: boolean; docker: boolean }>;
  /** The user that owns `/workspace` and `/artifacts`: the only one that writes there. */ owner: string;
  /** `/workspace/checkout` once cloned. */ repository: { remote: string; commit: string; branch: string | null } | null;
  /** v2 ticket 07: what `git status` and `git stash list` would count in the checkout (tests set it; a fresh clone is clean). */
  worktree: { modified: number; untracked: number; stashes: number };
  /**
   * Ticket #1155: the commits of the checkout's history that change paths under `.github/workflows/`, with those paths (tests set it; a
   * fresh clone has none). The preservation program counts the paths of those `origin` does not hold yet.
   */
  workflowChanges: { commit: string; paths: string[] }[];
  /** v2 ticket 12: the loss marker holder the host armed in this boot (`null`: none, or ended), and how often it was armed. */
  lossMarker: { remote: string; ref: string; token: string } | null;
  lossMarkerArmed: number;
  logs: Record<string, string>;
  /** Every program that ran here, with the NAMES of its environment (values are checked by the handlers, never kept). */
  executions: { program: string; user: string; script: string; environmentNames: string[] }[];
  /** Tool programs that registered a call marker (ticket 11): each is one process group, alive until it exits or is killed. */
  processes: { marker: string; user: string; state: 'running' | 'exited' | 'killed' }[];
};
export type FakeProgramResult = { exitCode: number; stdout?: string | Buffer; stderr?: string };
/** A running program: its Unix user, output it writes before it ends, and whether its connection is still open. */
export type FakeRun = {
  user: string;
  emit(data: string | Buffer): void;
  readonly connected: boolean;
  /** Resolves when the connection closes under the program. */ disconnected: Promise<void>;
  /** Resolves when the program's process group is killed (ticket 11); never for a program without a call marker. */ killed: Promise<void>;
  /**
   * A process this call leaves in the background (a server its command started): it kept the capture descriptors, so the connection stays
   * open until the returned function is called, exactly as `sshd` and `ssh` behave. Bytes it emits after the main process ended still reach
   * the client.
   */
  hold(): () => void;
};
export type FakeProgram = (guest: FakeGuest, request: GuestExecRequest, run: FakeRun) => FakeProgramResult | Promise<FakeProgramResult>;
/** A shell command of the Builder's Bash, by exact text: its environment is what the command sees, its return the exit status. */
export type FakeCommand = (guest: FakeGuest, run: FakeRun & { environment: Record<string, string>; stdin: string }) => number | Promise<number>;
export type FakeConnection = {
  microvmId: string;
  token: string;
  keepaliveSeconds: number;
  user: string;
  program: string;
  open: boolean;
  /** What the client presented and accepted on this connection (ticket 11: a reconnection uses the boot's own). */ identityFile: string;
  hostKey: string;
};

/** One file of a stored (uncompressed) build artifact. */
function artifactFile(zip: Uint8Array | undefined, wanted: string): string {
  if (!zip) return '';
  const bytes = Buffer.from(zip);
  for (let offset = 0; offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50;) {
    const size = bytes.readUInt32LE(offset + 18),
      nameLength = bytes.readUInt16LE(offset + 26),
      extraLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const data = offset + 30 + nameLength + extraLength;
    if (name === wanted) return bytes.subarray(data, data + size).toString('utf8');
    offset = data + size;
  }
  return '';
}

/** The words of a script the host wrote as single-quoted words (`'it'\''s'`); anything else is not a tool program. */
function quotedWords(text: string): string[] | null {
  const words: string[] = [];
  let word = '',
    open = false;
  for (let index = 0; index < text.length;) {
    const character = text[index]!;
    if (character === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return null;
      word += text.slice(index + 1, end);
      index = end + 1;
      open = true;
    } else if (character === '\\' && text[index + 1] === "'") {
      word += "'";
      index += 2;
      open = true;
    } else if (character === ' ' && open) {
      words.push(word);
      word = '';
      open = false;
      index += 1;
    } else return null;
  }
  if (open) words.push(word);
  return words;
}
/**
 * A tool program as the host writes it: an optional call marker, the working directory, the quoted argument vector, and the trailer the
 * script writes after it with the exit status of the MAIN process (a process the command left in the background does not delay it).
 */
const toolScriptPattern = /^(?:echo \$\$ > '([^']*)' && )?cd '([^']*)' && (.*?)(?:; status=\$\?; printf '[^']*' '([^']*)' "\$status"; exit \$status)?$/s;
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
/** v2 ticket 06: the parameters of a fixed observation program (every word of its script is single-quoted: interpreter, flags, program text, parameters). */
const observationParameters = (request: GuestExecRequest): string[] => (quotedWords(request.script.replace(/^exec /, '')) ?? []).slice(5);
const answer = (value: unknown): FakeProgramResult => ({ exitCode: 0, stdout: `${JSON.stringify(value)}\n` });
const roots = ['/workspace', '/artifacts'];

/** The fixed guest programs of the tool backends, applied to the fake disk as `run.user`. Exit statuses are the programs' own. */
async function toolProgram(guest: FakeGuest, request: GuestExecRequest, run: FakeRun, commands: Record<string, FakeCommand>): Promise<FakeProgramResult> {
  const script = toolScriptPattern.exec(request.script);
  const argv = script ? quotedWords(script[3]!) : null;
  if (!argv) return { exitCode: 2, stderr: 'not a tool program\n' };
  const stdin = Buffer.from(request.stdin ?? []).toString('utf8');
  const inside = (path: string) => roots.some(root => path.startsWith(`${root}/`)) && !path.split('/').includes('..');
  const isDirectory = (path: string) =>
    roots.includes(path) || guest.directories.has(path) || [...guest.files.keys()].some(file => file.startsWith(`${path}/`));
  const mayRead = (path: string) => run.user === guest.owner || ((guest.modes.get(path) ?? 0o644) & 0o004) !== 0;
  const mayWrite = () => run.user === guest.owner;
  const python = argv.indexOf('/usr/bin/python3');
  if (python >= 0 && argv[python + 3] === '-c') {
    const program = argv[python + 4]!,
      parameters = argv.slice(python + 5);
    const writes = program.includes('os.O_WRONLY') || program.includes('os.O_RDWR');
    if (!writes) {
      const path = parameters[0]!;
      // The Reviewer's read reaches whatever its own guest user reads, wherever it is; the Builder's read, and an edit-source capture
      // (whose parameters carry no role), stay under the two roots.
      const reviewer = parameters[1] === 'reviewer';
      const missingStatus = program.includes('missing = True') ? 4 : 1;
      if (!(reviewer ? path.startsWith('/') && !path.split('/').includes('..') : inside(path))) return { exitCode: 1 };
      if (isDirectory(path)) return { exitCode: 3 };
      const content = guest.files.get(path);
      if (content === undefined) return { exitCode: missingStatus };
      if (!mayRead(path)) return { exitCode: 1 };
      return { exitCode: 0, stdout: Buffer.from(content, 'utf8') };
    }
    const [operation, path] = parameters as [string, string];
    if (!inside(path) || !mayWrite()) return { exitCode: 1 };
    // The permission bits the program asks for at creation: the reviewer's own user reads only what is left world-readable.
    const fileMode = /os\.O_EXCL[^\n]*0o644/.test(program) ? 0o644 : 0o600;
    if (operation === 'mkdir') {
      if (guest.files.has(path)) return { exitCode: 1 };
      for (let parent = path; !roots.includes(parent) && parent !== ''; parent = parent.slice(0, parent.lastIndexOf('/'))) guest.directories.add(parent);
      return { exitCode: 0 };
    }
    if (isDirectory(path)) return { exitCode: 1 };
    const existing = guest.files.get(path);
    if (operation === 'commit') {
      if (existing === undefined) return { exitCode: 1 };
      if (Buffer.byteLength(existing) !== Number(parameters[2]) || sha256(existing) !== parameters[3]) return { exitCode: 42 };
    } else if (operation === 'stream') {
      if (existing !== undefined) return { exitCode: 1 };
    } else if (operation !== 'create') return { exitCode: 1 };
    guest.files.set(path, stdin);
    if (existing === undefined) guest.modes.set(path, fileMode);
    return { exitCode: 0, ...(operation === 'stream' ? { stdout: JSON.stringify({ bytes: Buffer.byteLength(stdin), sha256: sha256(stdin) }) } : {}) };
  }
  // Bash of the channel conventions: `/bin/bash -c <prelude> <name> <command> NAME=value...`; the prelude leaves the command exactly the
  // given entries plus the credential of its own process environment (modelled here, exercised with a real bash in the tools test).
  if (argv[0] === '/bin/bash' && argv[1] === '-c' && argv.length >= 5) {
    const command = argv[4]!;
    const environment = Object.fromEntries(argv.slice(5).map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
    if (request.environment?.GH_TOKEN !== undefined) environment.GH_TOKEN = request.environment.GH_TOKEN;
    const handler = commands[command];
    if (!handler) {
      run.emit(`bash: line 1: ${command.split(' ')[0]}: command not found\n`);
      return { exitCode: 127 };
    }
    return {
      exitCode: await handler(guest, {
        ...run,
        get connected() {
          return run.connected;
        },
        environment,
        stdin,
      }),
    };
  }
  return { exitCode: 127, stderr: `${argv[0]}: not found\n` };
}

/**
 * What the guest fake needs of the account the machines run in: the machine behind an endpoint (its id, the payload it was given, when it
 * ran, whether its image's command is the Factory agent), whether one is alive, the proxy's decision on a new connection and account time.
 */
export type FakeGuestHost = {
  machine(endpoint: string): { id: string; payload: string; runningAt: number; agent: boolean } | null;
  alive(id: string): boolean;
  admits(target: { endpoint: string; port: number; token: string }): 'admitted' | 'forbidden' | 'gone';
  now(): number;
  settle(): void;
};

/** The MicroVMs of the fake AWS account as the guest fake's host; the agent is the command of the image's build artifact. */
export function lambdaGuestHost(fake: ReturnType<typeof lambdaAccountFake>): FakeGuestHost {
  /** The build artifact of the image a MicroVM runs. */
  const artifactOf = (imageArn: string | undefined) => {
    const image = fake.account.images.find(candidate => candidate.imageArn === imageArn);
    const [, bucket, key] = /^s3:\/\/([^/]+)\/(.+)$/.exec(image?.request?.artifactUri ?? '') ?? [];
    return bucket && key ? fake.account.objects[bucket]?.[key]?.body : undefined;
  };
  return {
    machine(endpoint) {
      const microvm = fake.account.microvms.find(candidate => candidate.endpoint === endpoint);
      return microvm
        ? {
            id: microvm.microvmId,
            payload: microvm.request.runHookPayload,
            runningAt: microvm.runningAt,
            agent: /^CMD \["\/opt\/factory\/factory-agent", "hooks"\]$/m.test(artifactFile(artifactOf(microvm.imageArn), 'Dockerfile')),
          }
        : null;
    },
    alive: id => fake.account.microvms.find(candidate => candidate.microvmId === id)?.state === 'RUNNING',
    admits: target => fake.admits(target),
    now: () => fake.account.clock.now,
    settle: () => fake.settle(),
  };
}

export function lambdaGuestFake(fake: ReturnType<typeof lambdaAccountFake>) {
  return guestFake(lambdaGuestHost(fake));
}

export function guestFake(host: FakeGuestHost) {
  const world = {
    /** `origin` per remote URL: the commits it has and the one Git credential it accepts. */
    /** `token`: the exact credential, or a predicate when the host mints it per start (v2 ticket 06). */
    /** `tip` (v2 ticket 07): what `ls-remote` answers for a branch NOW (`null`: no such branch; a throw: the remote does not answer). */
    /** `push` (v2 ticket 12): what a push of `sha` to `ref` does on this remote (absent, or a throw: the remote does not take it). */
    origins: {} as Record<
      string,
      {
        commits: string[];
        token: string | ((token: string) => boolean);
        tip?: (branch: string) => string | null | Promise<string | null>;
        push?: (ref: string, sha: string) => void;
        /** What a push of `sha` to a BRANCH does on this remote, finished before the push answers (absent, or a throw: the remote does not take it). */
        advance?: (branch: string, sha: string) => Promise<void>;
      }
    >,
    /** Seconds after the MicroVM runs until its `sshd` answers (observed: about 7 s). */
    sshReadySeconds: 7,
    /** What the Factory agent's doctor reports in a verification boot, and how many seconds after the MicroVM runs it is written. */
    doctor: {
      contract: 'met',
      root: '/',
      items: [
        { id: 'git', status: 'ok', found: '2.47.3', minimum: '2.31.0' },
        { id: 'sshd', status: 'ok', found: '9.2', minimum: '8.7' },
        { id: 'dockerd-starts', status: 'ok' },
      ],
    } as { contract: string; root: string; items: { id: string; status: string; found?: string; minimum?: string; detail?: string }[] },
    doctorSeconds: 5,
    /** Ticket 11: while set, no NEW connection reaches a guest although its MicroVM runs (a network failure between host and service). */
    channelDown: false,
    /** Programs beyond the adapter's fixed ones, by `program` name; they also override a built-in. */
    programs: {} as Record<string, FakeProgram>,
    /** Shell commands of the Builder's Bash, by exact command text. */
    commands: {
      // The Docker socket belongs to root and the `docker` group.
      'docker ps': (guest, run) => {
        if (guest.users[run.user]?.docker) {
          run.emit('CONTAINER ID   IMAGE   COMMAND   CREATED   STATUS   PORTS   NAMES\n');
          return 0;
        }
        run.emit('permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\n');
        return 1;
      },
    } as Record<string, FakeCommand>,
  };
  const guests = new Map<string, FakeGuest>();
  const connections: FakeConnection[] = [];

  const builtIn: Record<string, FakeProgram> = {
    'boot-ready': () => ({ exitCode: 0, stdout: 'boot-done\n' }),
    clone: (guest, request) => {
      const remote = /clone --quiet --no-checkout -- '([^']+)'/.exec(request.script)?.[1];
      const checkout = /git checkout --quiet (?:--detach|-B '([^']+)') '([0-9a-f]+)'/.exec(request.script);
      const origin = remote ? world.origins[remote] : undefined;
      if (!remote || !checkout || !origin) return { exitCode: 128, stderr: `fatal: repository '${remote ?? ''}' not found\n` };
      if (guest.repository) return { exitCode: 4, stderr: 'The guest already has a repository directory\n' };
      const presented = request.environment?.FACTORY_GIT_TOKEN ?? '';
      if (typeof origin.token === 'string' ? presented !== origin.token : !origin.token(presented))
        return { exitCode: 128, stderr: `fatal: Authentication failed for '${remote}'\n` };
      if (!origin.commits.includes(checkout[2]!)) return { exitCode: 128, stderr: `fatal: reference is not a tree: ${checkout[2]}\n` };
      guest.repository = { remote, commit: checkout[2]!, branch: checkout[1] ?? null };
      return { exitCode: 0, stdout: `HEAD ${checkout[2]}\n` };
    },
    // v2 ticket 07: the fixed preservation program (`src/sandbox/lambda/preservation.ts`), answered from the fake checkout and `origin`. The
    // real program is exercised with the local bash and git in `lambda-preservation.test.ts`; here only its contract is modelled.
    'preservation-gate': async (guest, request) => {
      const asked = /ls-remote -- '([^']+)' 'refs\/heads\/([^']+)'/.exec(request.script);
      if (!guest.repository || !asked) return { exitCode: 3 };
      const origin = world.origins[asked[1]!];
      const presented = request.environment?.FACTORY_GIT_TOKEN ?? '';
      let remote = 'unavailable';
      if (origin?.tip && (typeof origin.token === 'string' ? presented === origin.token : origin.token(presented))) {
        try {
          remote = (await origin.tip(asked[2]!)) ?? 'absent';
        } catch {
          /* The remote did not answer. */
        }
      }
      const { modified, untracked, stashes } = guest.worktree;
      // Ticket #1155: asked with the base commit, the workflow paths of the commits origin does not hold, counted from the tip origin answered
      // (from the base when the branch is absent; unknown when origin did not answer). The guest is taken to hold every tip origin answers.
      const base = /^base='([0-9a-f]+)'$/m.exec(request.script)?.[1];
      const since = remote === 'unavailable' ? null : remote === 'absent' ? base : remote;
      const changed = new Set(guest.workflowChanges.filter(change => !origin?.commits.includes(change.commit)).flatMap(change => change.paths));
      const workflows = base === undefined ? '' : since ? ` workflows=${changed.size} since=${since}` : ' workflows=unknown';
      return {
        exitCode: 0,
        stdout: `GATE head=${guest.repository.commit} modified=${modified} untracked=${untracked} stashes=${stashes} remote=${remote} branch=${guest.repository.branch ?? ''}${workflows}\n`,
      };
    },
    // The fixed checkpoint program (`src/sandbox/lambda/checkpoint.ts`): the real one runs with the local bash and git in
    // `lambda-checkpoint.test.ts`; here only its contract is modelled. What the checkout holds uncommitted becomes ONE commit on top of HEAD that
    // the remote takes when it accepts the credential and the push is a creation, a fast-forward of HEAD or on the lease the command names;
    // with nothing uncommitted, HEAD is published as it is and the answer says so (no commit of the Factory, the Builder's own commits).
    checkpoint: async (guest, request) => {
      const pushed = /push --quiet (?:--force-with-lease=refs\/heads\/\S+?:([0-9a-f]{40}) )?-- '([^']+)' "HEAD:refs\/heads\/([^"]+)"/.exec(request.script);
      if (!guest.repository || !pushed) return { exitCode: 3 };
      const [, lease, remote, branch] = pushed;
      const refused = (code: string, detail: string): FakeProgramResult => ({ exitCode: 0, stdout: `CHECKPOINT refused ${code} ${detail}\n` });
      const origin = world.origins[remote!];
      const presented = request.environment?.FACTORY_GIT_TOKEN ?? '';
      const taken = typeof origin?.token === 'string' ? presented === origin.token : (origin?.token(presented) ?? false);
      let tip: string | null = null;
      try {
        tip = (await origin?.tip?.(branch!)) ?? null;
      } catch {
        return refused('PUSH_REJECTED', 'the Work branch did not take the checkpoint');
      }
      const onLease = lease ? tip === lease : tip === null || tip === guest.repository.commit;
      if (!origin?.advance || !taken || !onLease) return refused('PUSH_REJECTED', 'the Work branch did not take the checkpoint');
      const { modified, untracked, stashes } = guest.worktree;
      const automatic = modified > 0 || untracked > 0 || stashes > 0;
      const commit = automatic ? sha256(`checkpoint ${guest.repository.commit} ${JSON.stringify(guest.worktree)}`).slice(0, 40) : guest.repository.commit;
      try {
        await origin.advance(branch!, commit);
      } catch {
        return refused('PUSH_REJECTED', 'the Work branch did not take the checkpoint');
      }
      origin.commits.push(commit);
      guest.repository = { ...guest.repository, commit };
      guest.worktree = { modified: 0, untracked: 0, stashes: 0 };
      const answer = `CHECKPOINT pushed ${commit}${automatic ? ' automatic' : ` commits ${commit}`}`;
      return { exitCode: 0, stdout: `${answer}\n` };
    },
    // v2 ticket 12: the loss marker holder (`src/sandbox/lambda/loss-marker.ts`); the real programs run with the local bash and git in
    // `lambda-loss-marker.test.ts`. Here: who holds what, so `terminateHook` can do what the guest's hook would.
    'loss-marker-arm': (guest, request, run) => {
      const remote = /FACTORY_MARKER_REMOTE='([^']+)'/.exec(request.script)?.[1],
        ref = /FACTORY_MARKER_REF='([^']+)'/.exec(request.script)?.[1];
      if (run.user !== 'builder' || !remote || !ref) return { exitCode: 0, stdout: 'MARKER unavailable\n' };
      guest.lossMarker = { remote, ref, token: request.environment?.FACTORY_GIT_TOKEN ?? '' };
      guest.lossMarkerArmed += 1;
      return { exitCode: 0, stdout: 'MARKER armed\n' };
    },
    'loss-marker-disarm': guest => {
      guest.lossMarker = null;
      return { exitCode: 0, stdout: 'MARKER disarmed\n' };
    },
    evidence: guest => ({
      exitCode: 0,
      stdout: Object.entries(guest.logs)
        .map(([file, text]) => `===== ${file}\n${text}\n`)
        .join(''),
    }),
    tool: (guest, request, run) => toolProgram(guest, request, run, world.commands),
    // v2 ticket 06: the fixed observation programs (`src/sandbox/lambda/artifacts.ts`), answered from the fake disk. The real programs are
    // exercised with a local interpreter in `lambda-artifacts.test.ts`; here only their contract (parameters in, one JSON line out) is modelled.
    'proposal-identity': (guest, request) => {
      const [, checkout, artifacts, round] = observationParameters(request);
      const raw = guest.files.get(`${artifacts}/review/r${round}/index.json`);
      if (raw === undefined) return answer({ status: 'unavailable', code: 'PROPOSAL_INDEX_MISSING' });
      const index = JSON.parse(raw) as { entries: { path: string; present: boolean; sha256?: string }[] };
      const files = index.entries.map(entry => {
        const content = guest.files.get(`${checkout}/${entry.path}`);
        return [entry.path, content === undefined ? 'absent' : 'file', content === undefined ? null : sha256(content)];
      });
      const consistent = index.entries.every((entry, position) =>
        entry.present ? files[position]![2] === (entry.sha256 ?? null) : files[position]![1] === 'absent',
      );
      return answer({
        status: 'observed',
        sha256: sha256(JSON.stringify({ index: sha256(raw), files, head: guest.repository?.commit ?? null })),
        indexSha256: sha256(raw),
        entries: index.entries.length,
        consistent,
      });
    },
    'preserved-source': (guest, request) => {
      const [, artifacts, kind, version, file] = observationParameters(request);
      const raw = guest.files.get(`${artifacts}/${kind}/${version}/sources.json`);
      if (raw === undefined) return answer({ status: 'invalid', code: 'PRESERVED_SOURCE_INDEX_MISSING' });
      const listed = ((JSON.parse(raw) as { sources?: { copy?: string }[] }).sources ?? []).map(entry => (entry.copy ?? '').replace(/^\.\//, ''));
      if (!listed.includes(file!)) return answer({ status: 'invalid', code: 'PRESERVED_SOURCE_NOT_LISTED' });
      return answer(
        guest.files.has(`${artifacts}/${kind}/${version}/${file}`)
          ? { status: 'verified', code: 'PRESERVED_SOURCE_VERIFIED' }
          : { status: 'invalid', code: 'PRESERVED_SOURCE_MISSING' },
      );
    },
    'collect-artifacts': (guest, request) => {
      const [, artifacts] = observationParameters(request);
      const found = [...guest.files]
        .filter(([path]) => ['review', 'spec', 'instructions'].some(tree => path.startsWith(`${artifacts}/${tree}/`)))
        .sort(([left], [right]) => (left < right ? -1 : 1));
      const lines = found.map(([path, content]) =>
        JSON.stringify({ path: path.slice(artifacts!.length + 1), data: Buffer.from(content, 'utf8').toString('base64') }),
      );
      return {
        exitCode: 0,
        stdout:
          [
            ...lines,
            JSON.stringify({ status: 'success', files: found.length, bytes: found.reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0) }),
          ].join('\n') + '\n',
      };
    },
    'artifact-seed': (guest, request, run) => {
      const [, target] = observationParameters(request);
      if (run.user !== guest.owner) return answer({ status: 'failure', code: 'ARTIFACT_SEED_UNAVAILABLE' });
      if ([...guest.files.keys()].some(path => path.startsWith(`${target}/`))) return answer({ status: 'failure', code: 'ARTIFACT_SEED_VERSION_CONFLICT' });
      const entries = Buffer.from(request.stdin ?? [])
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { path: string; data: string });
      for (const entry of entries) guest.files.set(`${target}/${entry.path}`, Buffer.from(entry.data, 'base64').toString('utf8'));
      return answer({ status: 'written', files: entries.length });
    },
    // Ticket 11: ends the process group a call marker names. Only the owner of a process may kill it.
    'end-call': (guest, request, run) => {
      const marker = /^marker='([^']*)'$/m.exec(request.script)?.[1];
      const process = guest.processes.find(candidate => candidate.marker === marker);
      if (!process) return { exitCode: 0, stdout: 'call-not-started\n' };
      if (process.state === 'running') {
        if (process.user !== run.user) return { exitCode: 5, stdout: 'call-alive\n' };
        process.state = 'killed';
        kills.get(process)?.();
      }
      return { exitCode: 0, stdout: 'call-ended\n' };
    },
  };
  const kills = new Map<FakeGuest['processes'][number], () => void>();
  const drops = new Set<() => void>();

  /** The guest of a running MicroVM, born on first contact from what the service handed to its run hook. */
  const guestOf = (endpoint: string): FakeGuest | null => {
    const microvm = host.machine(endpoint);
    if (!microvm) return null;
    const existing = guests.get(microvm.id);
    if (existing) return existing;
    const payload = JSON.parse(microvm.payload) as { builder?: string };
    // The users are the agent's: written at the run hook, admitted by its sshd configuration, authorized with the session key.
    const agent = microvm.agent;
    const users: FakeGuest['users'] = agent ? { builder: { login: true, docker: true }, reviewer: { login: true, docker: false } } : {};
    const owner = agent ? 'builder' : 'root';
    const guest: FakeGuest = {
      microvmId: microvm.id,
      hostKey: generateSessionKey().publicKey,
      authorized: payload.builder
        ? Object.fromEntries(
            Object.entries(users)
              .filter(([, user]) => user.login)
              .map(([name]) => [name, payload.builder!]),
          )
        : {},
      files: new Map(),
      modes: new Map(),
      directories: new Set(),
      users,
      owner,
      repository: null,
      worktree: { modified: 0, untracked: 0, stashes: 0 },
      workflowChanges: [],
      lossMarker: null,
      lossMarkerArmed: 0,
      executions: [],
      processes: [],
      logs: {
        '/var/log/factory-done': 'boot-done',
      },
    };
    guests.set(microvm.id, guest);
    return guest;
  };

  /** The layers a NEW connection passes: the service's proxy (MicroVM running, token of the port), `sshd` up, then the session key. */
  const admit = (target: GuestTarget): { guest: FakeGuest } | GuestRefusal => {
    const admitted = host.admits({ endpoint: target.endpoint, port: target.port, token: target.token });
    if (admitted === 'gone') return { status: 'refused', code: 'UNREACHABLE' };
    if (world.channelDown) return { status: 'refused', code: 'UNREACHABLE' };
    if (admitted === 'forbidden') return { status: 'refused', code: 'TOKEN_REFUSED', detail: 'Received unexpected status code (403 Forbidden)' };
    const microvm = host.machine(target.endpoint)!;
    // The ingress answers for a published port that nothing listens on yet: its 502 reaches the client as websocat's status and ssh's own
    // closed connection, which is all a host sees of the layer that refused.
    if (host.now() < microvm.runningAt + world.sshReadySeconds * 1000)
      return { status: 'refused', code: 'UNREACHABLE', httpStatus: 502, detail: 'Connection closed by UNKNOWN port 65535' };
    const guest = guestOf(target.endpoint)!;
    let presented: string | null = null;
    try {
      presented = sessionPublicKey(readFileSync(target.identityFile, 'utf8'));
    } catch {
      /* No identity: refused below. */
    }
    if (!presented || guest.authorized[target.user] !== presented)
      return { status: 'refused', code: 'AUTHENTICATION_REFUSED', detail: 'Permission denied (publickey).' };
    return { guest };
  };

  const transport: GuestTransport = {
    // The agent answers /doctor itself, without sshd: only in a verification boot of an image whose command it is.
    async readDoctor(target) {
      const admitted = host.admits(target);
      if (admitted === 'gone' || world.channelDown) return { status: 'refused', code: 'UNREACHABLE' };
      if (admitted === 'forbidden') return { status: 'refused', code: 'TOKEN_REFUSED', detail: 'HTTP 403' };
      const microvm = host.machine(target.endpoint)!;
      const payload = JSON.parse(microvm.payload) as { doctor?: boolean };
      if (!payload.doctor || !microvm.agent) return { status: 'refused', code: 'UNREACHABLE', detail: 'HTTP 404' };
      if (host.now() < microvm.runningAt + world.doctorSeconds * 1000) return { status: 'pending' };
      return { status: 'read', report: JSON.stringify(world.doctor) };
    },
    async readHostKey(target) {
      const admitted = admit(target);
      return 'guest' in admitted ? { status: 'read', hostKey: admitted.guest.hostKey } : admitted;
    },
    async exec(target, request, options = {}): Promise<GuestExecResult> {
      const admitted = admit(target);
      if (!('guest' in admitted)) return admitted;
      const { guest } = admitted;
      // The client refuses a host key other than the pinned one before anything runs.
      if (guest.hostKey !== target.hostKey) return { status: 'refused', code: 'HOST_KEY_MISMATCH', detail: 'Host key verification failed.' };
      const connection: FakeConnection = {
        microvmId: guest.microvmId,
        token: target.token,
        keepaliveSeconds: target.keepaliveSeconds,
        user: target.user,
        program: request.program,
        open: true,
        identityFile: target.identityFile,
        hostKey: target.hostKey,
      };
      connections.push(connection);
      guest.executions.push({ program: request.program, user: target.user, script: request.script, environmentNames: Object.keys(request.environment ?? {}) });
      const program = world.programs[request.program] ?? builtIn[request.program];
      const alive = () => host.alive(guest.microvmId);
      let stdout = '';
      const deliver = (data: string | Buffer) => {
        // Output reaches the client only while its connection is open and the MicroVM lives.
        if (!connection.open || !alive()) return;
        stdout += data.toString('utf8');
        options.onData?.(Buffer.from(data));
      };
      try {
        const aborted = new Promise<'aborted'>(resolve => {
          if (options.signal?.aborted) resolve('aborted');
          else options.signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
        });
        // Cut from outside (ticket 11): the client loses the connection, nobody asked the program to stop.
        let cut!: () => void;
        const dropped = new Promise<'aborted'>(resolve => {
          cut = () => resolve('aborted');
        });
        drops.add(cut);
        const gone = Promise.race([aborted, dropped]);
        const toolScript = request.program === 'tool' ? toolScriptPattern.exec(request.script) : null;
        const marker = toolScript?.[1];
        // The call whose trailer this program's script writes after its main process ends.
        const call = toolScript?.[4];
        const process = marker ? { marker, user: target.user, state: 'running' as 'running' | 'exited' | 'killed' } : null;
        const killed = new Promise<void>(resolve => {
          if (process) {
            guest.processes.push(process);
            kills.set(process, resolve);
          }
        });
        const holders = new Set<() => void>();
        let free: (() => void) | null = null;
        const unheld = () =>
          new Promise<void>(resolve => {
            if (holders.size === 0) resolve();
            else
              free = () => {
                free = null;
                resolve();
              };
          });
        const hold = () => {
          const release = () => {
            holders.delete(release);
            if (holders.size === 0) free?.();
          };
          holders.add(release);
          return release;
        };
        const run: FakeRun = {
          user: target.user,
          emit: deliver,
          get connected() {
            return connection.open;
          },
          disconnected: gone.then(() => {
            connection.open = false;
          }),
          killed,
          hold,
        };
        const running = Promise.resolve(program ? program(guest, request, run) : { exitCode: 127, stderr: `${request.program}: not found\n` });
        // The program is a process of the guest: it ends when IT ends, whatever happened to the connection that started it.
        void running
          .then(
            () => {
              if (process?.state === 'running') process.state = 'exited';
            },
            () => {},
          )
          .finally(() => drops.delete(cut));
        const outcome = await Promise.race([running, gone]);
        // A closed connection or a dead MicroVM gives the client no exit status; the token's expiry alone ends nothing.
        if (outcome === 'aborted') return { status: 'lost' };
        host.settle();
        if (!alive()) return { status: 'lost' };
        if (outcome.stdout) deliver(outcome.stdout);
        // The fixed script writes the trailer of the call in ONE write after the main process ends: the client knows the end of the main
        // process from it, without waiting for the connection to close.
        if (call) deliver(callEndTrailer(call, outcome.exitCode));
        // A process the command left in the background kept the capture descriptors: the connection stays open until it ends, and what it
        // writes meanwhile still reaches the client.
        if (holders.size > 0 && (await Promise.race([gone, unheld()])) === 'aborted') return { status: 'lost' };
        return { status: 'exited', exitCode: outcome.exitCode, stdout, stderr: outcome.stderr ?? '' };
      } finally {
        connection.open = false;
      }
    },
  };
  /**
   * What a process of `user` INSIDE the guest gets when it runs `request` itself, without the host: the guest's own permissions are the
   * only thing between that user and the effect (the second layer of V2-23).
   */
  const inside = async (microvmId: string, user: string, request: GuestExecRequest) => {
    let output = '';
    const result = await builtIn.tool!(guests.get(microvmId)!, request, {
      user,
      emit: data => {
        output += data.toString('utf8');
      },
      connected: true,
      disconnected: new Promise(() => {}),
      killed: new Promise(() => {}),
      hold: () => () => {},
    });
    return { exitCode: result.exitCode, output: output + (result.stdout?.toString('utf8') ?? '') };
  };
  /** Ticket 11: cuts every open connection as a network failure does. The programs keep running in their guests. */
  const drop = () => {
    for (const cut of [...drops]) cut();
  };
  /**
   * v2 ticket 12: what the guest's terminate hook does when the service ends the MicroVM (a test calls it right before `kill`): it takes
   * no parameter; an armed holder pushes the checkout's HEAD to its marker ref with the token it holds. Returns whether a push landed.
   */
  const terminateHook = (microvmId: string): boolean => {
    const guest = guests.get(microvmId);
    const held = guest?.lossMarker;
    if (!guest || !held || !guest.repository) return false;
    guest.lossMarker = null;
    const origin = world.origins[held.remote];
    if (!origin?.push || !(typeof origin.token === 'string' ? held.token === origin.token : origin.token(held.token))) return false;
    try {
      origin.push(held.ref, guest.repository.commit);
      return true;
    } catch {
      return false;
    }
  };
  return { world, guests, connections, transport, inside, drop, terminateHook, guestOf: (microvmId: string) => guests.get(microvmId) ?? null };
}
