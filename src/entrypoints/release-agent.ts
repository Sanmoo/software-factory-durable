import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

/**
 * DEVELOPMENT BUILD TOOL. The Factory's static binary (agent/: the doctor of the Environment contract), compiled by the release build
 * for each Sandbox architecture with the go mise.toml pins: never a downloaded toolchain (GOTOOLCHAIN=local) nor module (GOPROXY=off).
 */
const run = promisify(execFile);
const platforms = ['linux-amd64', 'linux-arm64'] as const;
export type AgentPins = Record<(typeof platforms)[number], { path: string; sha256: string }>;

export interface Go {
  path: string;
  env: NodeJS.ProcessEnv;
}

/** FACTORY_GO, else the go on PATH, refused unless it is the version mise.toml pins. */
export async function pinnedGo(project: string, env: NodeJS.ProcessEnv): Promise<Go> {
  const pinned = /^go\s*=\s*"([^"]+)"/m.exec(await readFile(join(project, 'mise.toml'), 'utf8'))?.[1];
  const path = env.FACTORY_GO || 'go';
  const goEnv = {
    PATH: env.PATH ?? '/usr/bin:/bin',
    HOME: env.HOME ?? homedir(),
    LANG: 'C',
    LC_ALL: 'C',
    GOTOOLCHAIN: 'local',
    GOPROXY: 'off',
    CGO_ENABLED: '0',
    ...(env.GOCACHE ? { GOCACHE: env.GOCACHE } : {}),
  };
  const version = await run(path, ['env', 'GOVERSION'], { env: goEnv, timeout: 30000 }).then(
    result => result.stdout.trim(),
    () => undefined,
  );
  if (!pinned || version !== `go${pinned}`) throw new Error('RELEASE_GO_NOT_PINNED');
  return { path, env: goEnv };
}

/** Compiles agent/ into `<release>/agent/<platform>/factory-agent` for each platform and returns each one's pin. */
export async function buildAgent(go: Go, project: string, release: string): Promise<AgentPins> {
  const pins = {} as AgentPins;
  for (const platform of platforms) {
    const path = `agent/${platform}/factory-agent`;
    await mkdir(join(release, 'agent', platform), { recursive: true, mode: 0o755 });
    const [os, arch] = platform.split('-') as [string, string];
    await run(go.path, ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', join(release, path), '.'], {
      cwd: join(project, 'agent'),
      env: { ...go.env, GOOS: os, GOARCH: arch },
      timeout: 10 * 60 * 1000,
      maxBuffer: 4 * 1024 * 1024,
    });
    pins[platform] = {
      path,
      sha256: createHash('sha256')
        .update(await readFile(join(release, path)))
        .digest('hex'),
    };
  }
  return pins;
}
