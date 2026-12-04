import { posix } from 'node:path';
import type { RealFSProvider } from '@earendil-works/gondolin';

type Constructor = new (root: string) => RealFSProvider;

/** The host side never grants group/other write, nor setuid/setgid/sticky, on what the guest creates or chmods: the reviewer user of the guest
 * only reads, and never runs a program as the Builder's user. */
const noSharedWrite = (mode: number) => mode & 0o755;

/** Keep the native provider/FD implementation. SDK0.14 lstat/readlink validate
 * lexical containment only; additionally confine their ancestors via its public
 * realpath API. FsRpcService serializes guest requests, as required by path-based
 * providers. This does not protect against compromised trusted host processes.
 *
 * The provider creates the guest's files ON THE HOST with the mode the guest asked for, and the host process umask (`077`, the
 * controller's) masked it to owner-only, whatever the guest umask. A NEW file or directory gets the guest's mode back, without group/other
 * write; an existing file keeps its mode. */
export function createWorkspaceProvider(Provider: Constructor, root: string): RealFSProvider {
  const provider = new Provider(root);
  const lstat = provider.lstat.bind(provider),
    lstatSync = provider.lstatSync.bind(provider);
  const readlink = provider.readlink.bind(provider),
    readlinkSync = provider.readlinkSync.bind(provider);
  const realpath = provider.realpath.bind(provider),
    realpathSync = provider.realpathSync.bind(provider);
  const open = provider.open.bind(provider),
    mkdir = provider.mkdir.bind(provider),
    chmod = provider.chmod.bind(provider);
  const parent = (path: string) => posix.dirname(posix.normalize(path));
  provider.lstat = async (path, options) => {
    await realpath(parent(path));
    return lstat(path, options);
  };
  provider.lstatSync = (path, options) => {
    realpathSync(parent(path));
    return lstatSync(path, options);
  };
  provider.readlink = async (path, options) => {
    await realpath(parent(path));
    return readlink(path, options);
  };
  provider.readlinkSync = (path, options) => {
    realpathSync(parent(path));
    return readlinkSync(path, options);
  };
  provider.open = async (path, flags, mode) => {
    if (mode === undefined) return open(path, flags, mode);
    const created = await provider.lstat(path).then(
      () => false,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return true;
        throw error;
      },
    );
    const handle = await open(path, flags, mode);
    if (created) await chmod(path, noSharedWrite(mode));
    return handle;
  };
  provider.mkdir = async (path, options) => {
    const result = await mkdir(path, options);
    const mode = (options as { mode?: number } | undefined)?.mode;
    if (mode !== undefined) await chmod(path, noSharedWrite(mode));
    return result;
  };
  provider.chmod = (path, mode) => chmod(path, noSharedWrite(Number(mode)));
  return provider;
}
