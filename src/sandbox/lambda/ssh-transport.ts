import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refusalDetailLimit, type GuestExecRequest, type GuestExecResult, type GuestRefusal, type GuestTarget, type GuestTransport } from './transport.js';

/**
 * v2 ticket 04 (V2-20): the production transport, made of ready-made components only. The host's OpenSSH client runs one program per
 * connection; its `ProxyCommand` is `websocat`, which opens the WebSocket to the MicroVM's `HTTP_INGRESS` endpoint with the service
 * token of the port in the `X-aws-proxy-auth` header (proven shape: prototype `bin/proxy`, websocat 1.14). The guest side is `sshd` on
 * loopback behind the Factory agent's WebSocket bridge on 8022 (`factory-agent hooks`). `ssh` and `websocat` are host prerequisites, like `aws`.
 *
 * NOT PROVEN, isolated in this file:
 * - `remoteCommand`: environment delivered on the program's stdin (the proofs passed no environment at all);
 * - `readHostKey`: pinning by `StrictHostKeyChecking=accept-new` on the first, token-authenticated contact (the prototype read the host
 *   key from a diagnostics port that production does not have);
 * - `classify`: the client texts that tell a refusal from a lost connection (only the 403 and exit 255 were observed);
 * - the token is in `websocat`'s argument list on the HOST (as in the proofs): visible to host processes of the same trust domain.
 */
export type SshRunner = (
  argv: readonly string[],
  options: { environment: Readonly<Record<string, string>>; stdin: Uint8Array; signal?: AbortSignal; onData?: (data: Buffer) => void },
) => Promise<{ status: 'exited'; exitCode: number | null; stdout: string; stderr: string } | { status: 'unavailable' }>;

const outputLimit = 16 * 1024 * 1024;
export function createSshRunner({ executable = 'ssh', environment = process.env }: { executable?: string; environment?: NodeJS.ProcessEnv } = {}): SshRunner {
  return (argv, options) =>
    new Promise(resolve => {
      const child = spawn(executable, [...argv], {
        env: { ...environment, ...options.environment },
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(options.signal ? { signal: options.signal } : {}),
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (data: Buffer) => {
        options.onData?.(data);
        if (stdout.length < outputLimit) stdout += data.toString('utf8');
      });
      child.stderr.on('data', (data: Buffer) => {
        if (stderr.length < outputLimit) stderr += data.toString('utf8');
      });
      child.on('error', error =>
        resolve('code' in error && error.code === 'ENOENT' ? { status: 'unavailable' } : { status: 'exited', exitCode: null, stdout, stderr }),
      );
      child.on('close', exitCode => resolve({ status: 'exited', exitCode, stdout, stderr }));
      child.stdin.on('error', () => {
        /* The connection ended before the input was read: reported by the exit. */
      });
      child.stdin.end(options.stdin);
    });
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const hostAlias = 'factory-microvm';
const tokenVariable = 'FACTORY_MICROVM_TOKEN';

/**
 * The remote command line and the bytes of its stdin. The command line carries the program's script and NO environment value: each
 * `NAME=value` entry travels on stdin, NUL-terminated, before an empty entry; a fixed bootstrap exports them and replaces itself with the
 * program, which reads the rest of stdin. So a secret is never an argument of any guest process and never a guest file (V2-24).
 */
export function remoteCommand(request: GuestExecRequest): { command: string; stdin: Uint8Array } | null {
  const entries = Object.entries(request.environment ?? {});
  if (entries.some(([name, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value.includes('\0'))) return null;
  const bootstrap = 'while IFS= read -r -d "" entry && [ -n "$entry" ]; do export "$entry"; done; exec bash -c "$1"';
  return {
    command: `exec bash -c ${quote(bootstrap)} factory ${quote(request.script)}`,
    stdin: Buffer.concat([...entries.map(([name, value]) => Buffer.from(`${name}=${value}\0`, 'utf8')), Buffer.from([0]), Buffer.from(request.stdin ?? [])]),
  };
}

/**
 * Where a connection to the guest's bridge enters: the WebSocket URL, the header that carries the token and the fixed headers, for one
 * target (`null`: not a target the host connects to). Each adapter gives its own; the rest of the transport is the same for all.
 */
export type GuestIngress = (
  target: Pick<GuestTarget, 'endpoint' | 'port'>,
) => { url: string; tokenHeader: string; headers: Readonly<Record<string, string>> } | null;

/** A host name an ingress may connect to: nothing the proxy command's shell would expand. */
export const ingressHost = /^[a-z0-9][a-z0-9.-]{0,252}$/;
/** The Lambda ingress: the MicroVM's `HTTP_INGRESS` endpoint, the service token of the port in `X-aws-proxy-auth`, the port in `X-aws-proxy-port`. */
export const lambdaIngress: GuestIngress = ({ endpoint, port }) =>
  ingressHost.test(endpoint) && Number.isInteger(port)
    ? { url: `wss://${endpoint}/`, tokenHeader: 'X-aws-proxy-auth', headers: { 'X-aws-proxy-port': String(port) } }
    : null;
// A header name or value goes inside a double-quoted word of the proxy command: nothing the shell expands.
const headerWord = /^[A-Za-z0-9._:/ -]+$/;

/** The `ssh` argument list of one connection. `hostKeys`: `pinned` accepts only the key in `knownHostsFile`; `first-contact` records the key presented. */
export function sshArguments(
  target: Omit<GuestTarget, 'token'>,
  knownHostsFile: string,
  hostKeys: 'pinned' | 'first-contact',
  command: string,
  ingress: GuestIngress,
  websocat = 'websocat',
): string[] | null {
  const entry = ingress(target);
  if (!entry || ![entry.tokenHeader, ...Object.entries(entry.headers).flat()].every(word => headerWord.test(word))) return null;
  const headers = [[entry.tokenHeader, `$${tokenVariable}`], ...Object.entries(entry.headers)].map(([name, value]) => `"--header=${name}: ${value}"`);
  const proxy = `${quote(websocat)} --binary ${headers.join(' ')} - ${quote(entry.url)}`;
  const options = [
    'BatchMode=yes',
    'IdentitiesOnly=yes',
    `IdentityFile=${target.identityFile}`,
    'IdentityAgent=none',
    'PreferredAuthentications=publickey',
    `StrictHostKeyChecking=${hostKeys === 'pinned' ? 'yes' : 'accept-new'}`,
    `UserKnownHostsFile=${knownHostsFile}`,
    'GlobalKnownHostsFile=/dev/null',
    'HashKnownHosts=no',
    `HostKeyAlias=${hostAlias}`,
    'HostKeyAlgorithms=ssh-ed25519',
    'UpdateHostKeys=no',
    // Keepalive at the SSH level, as in the proofs (the longest measured connection, 37.6 min, ran with it).
    `ServerAliveInterval=${target.keepaliveSeconds}`,
    'ServerAliveCountMax=3',
    'ConnectTimeout=30',
    'ControlMaster=no',
    'ForwardAgent=no',
    'ClearAllForwardings=yes',
    `ProxyCommand=${proxy}`,
  ];
  return ['-F', 'none', '-T', ...options.flatMap(option => ['-o', option]), `${target.user}@${hostAlias}`, '--', command];
}

/**
 * The status the ingress answered a connection with, out of the client's own text: `websocat` reports a WebSocket it could not open
 * (`Received unexpected status code (502 Bad Gateway)`), and a proxy that speaks plain HTTP reports the line's status.
 */
function ingressStatus(stderr: string): number | undefined {
  const reported = /unexpected status code \((\d{3})\b|HTTP\/1\.[01] (\d{3})\b/.exec(stderr);
  const status = Number(reported?.[1] ?? reported?.[2]);
  return Number.isInteger(status) ? status : undefined;
}

/** `ssh` exit 255 means the CLIENT failed. These texts say whether the connection was never established (nothing ran) or was lost. */
function classify(stderr: string): GuestRefusal | { status: 'lost'; detail?: string } {
  const detail = stderr
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .at(-1)
    ?.slice(0, refusalDetailLimit);
  const httpStatus = ingressStatus(stderr);
  const refused = (code: GuestRefusal['code']): GuestRefusal => ({
    status: 'refused',
    code,
    ...(detail ? { detail } : {}),
    ...(httpStatus === undefined ? {} : { httpStatus }),
  });
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key .* has changed/i.test(stderr)) return refused('HOST_KEY_MISMATCH');
  if (/403|Forbidden/.test(stderr)) return refused('TOKEN_REFUSED');
  if (/Permission denied/.test(stderr)) return refused('AUTHENTICATION_REFUSED');
  if (
    /kex_exchange_identification|Connection refused|Connection timed out|Could not resolve|unexpected status code|WebSocketError|banner exchange/i.test(stderr)
  )
    return refused('UNREACHABLE');
  return { status: 'lost', ...(detail ? { detail } : {}) };
}

const reportLimit = 64 * 1024;
/** `ingress`: where the adapter's connections enter (`lambdaIngress` for the Lambda adapter). */
export function createSshTransport({
  ingress,
  run = createSshRunner(),
  websocat = 'websocat',
  fetch: get = fetch,
}: {
  ingress: GuestIngress;
  run?: SshRunner;
  websocat?: string;
  fetch?: typeof fetch;
}): GuestTransport {
  async function connect(
    target: GuestTarget,
    hostKeys: 'pinned' | 'first-contact',
    knownHosts: string,
    request: GuestExecRequest,
    options: { signal?: AbortSignal; onData?: (data: Buffer) => void } = {},
  ): Promise<{ result: GuestExecResult; knownHosts: string }> {
    const remote = remoteCommand(request);
    const directory = await mkdtemp(join(tmpdir(), 'factory-lambda-ssh-'));
    try {
      const file = join(directory, 'known_hosts');
      await writeFile(file, knownHosts, { mode: 0o600 });
      const argv = remote ? sshArguments(target, file, hostKeys, remote.command, ingress, websocat) : null;
      if (!remote || !argv)
        return { result: { status: 'refused', code: 'UNREACHABLE', detail: 'The connection request is not one the host makes' }, knownHosts };
      const ran = await run(argv, {
        environment: { [tokenVariable]: target.token },
        stdin: remote.stdin,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onData ? { onData: options.onData } : {}),
      });
      const seen = await readFile(file, 'utf8').catch(() => '');
      if (ran.status === 'unavailable')
        return { result: { status: 'refused', code: 'UNREACHABLE', detail: 'The ssh client is not available on this host' }, knownHosts: seen };
      if (ran.exitCode === null || options.signal?.aborted) return { result: { status: 'lost' }, knownHosts: seen };
      if (ran.exitCode === 255) return { result: classify(ran.stderr), knownHosts: seen };
      return { result: { status: 'exited', exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr }, knownHosts: seen };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  return {
    async readHostKey(target) {
      const { result, knownHosts } = await connect(target, 'first-contact', '', { program: 'first-contact', script: 'true' });
      if (result.status === 'refused' || result.status === 'lost') return result;
      const hostKey = /^factory-microvm (ssh-ed25519 [A-Za-z0-9+/=]+)\s*$/m.exec(knownHosts)?.[1];
      if (result.status !== 'exited' || result.exitCode !== 0 || !hostKey)
        return { status: 'lost', detail: 'The first contact presented no readable host key' };
      return { status: 'read', hostKey };
    },
    async readDoctor({ endpoint, port, token }) {
      const entry = ingress({ endpoint, port });
      if (!entry) return { status: 'refused', code: 'UNREACHABLE', detail: 'The request is not one the host makes' };
      let response: Response;
      try {
        response = await get(new URL('doctor', entry.url.replace(/^ws/, 'http')), {
          headers: { [entry.tokenHeader]: token, ...entry.headers },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        return { status: 'refused', code: 'UNREACHABLE', detail: (error instanceof Error ? error.message : String(error)).slice(0, 400) };
      }
      if (response.status === 403 || response.status === 401) return { status: 'refused', code: 'TOKEN_REFUSED', detail: `HTTP ${response.status}` };
      if (response.status === 202) return { status: 'pending' };
      if (response.status !== 200) return { status: 'refused', code: 'UNREACHABLE', detail: `HTTP ${response.status}` };
      const report = await response.text().catch(() => null);
      return report === null ? { status: 'lost', detail: 'The report could not be read' } : { status: 'read', report: report.slice(0, reportLimit) };
    },
    exec: async (target, request, options) => (await connect(target, 'pinned', `${hostAlias} ${target.hostKey}\n`, request, options)).result,
  };
}
