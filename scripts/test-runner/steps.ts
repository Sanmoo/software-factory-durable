import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, loadavg, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { cruiseUnreadable, impureUnits, readCruise } from './architecture.ts';
import { changedSet, comparisonBase, gitIn } from './changes.ts';
import { checkCommitMessages, describeFinding } from './commit-messages.ts';
import { avoidedTerms, findAvoided } from './avoided-terms.ts';
import { parseFileCostTolerance } from './cost-sentinel.ts';
import { directivesOf, matchSuppressions, parseTolerance as parseLintTolerance } from './lint-suppressions.ts';
import { checkInstalledDependencies } from './deps.ts';
import { e2eResult } from './e2e.ts';
import { excludedLines, parseManifest, parseTapCounts, type Capability, type FileResult, type StepResult, type Tier } from './lib.ts';
import { acquireMachineLock, machineLockPath } from './lock.ts';
import type { BatchRun, E2ECheck, FileRun, Steps } from './runner.ts';
import { matchSecrets, parseTolerance as parseSecretsTolerance, readGitleaks, scannedRecord, unscanned, type SecretFinding } from './secrets.ts';
import { scanCache } from './scan-cache.ts';
import { parsePolicy, type IntegralRecord } from './selection.ts';
import { scanStaticMetrics } from './static-metrics.ts';
import { judgeTestNames, parseTestNamingTolerance } from './test-naming.ts';

/** The handoff's Node prefix, applied to every child: no inherited NODE_OPTIONS/compile cache. */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, NODE_DISABLE_COMPILE_CACHE: '1' };
  // The run's deadline and shared directory come only from this run (fileEnvironment), never from an enclosing one.
  for (const name of ['NODE_OPTIONS', 'NODE_COMPILE_CACHE', 'FACTORY_TEST_ROOT', 'FACTORY_TEST_DEADLINE', 'FACTORY_TEST_RUN_DIRECTORY']) delete result[name];
  return result;
}

/**
 * The environment of one test file or batch: the child environment plus what its run gives it (see FileRun). With a run directory, the file
 * and the processes that inherit its environment keep V8's compile cache there: every test process loads the same modules again, and
 * compiling them was a fifth of the lanes' time. Node keys each entry by the module's content, and the directory goes with the run, so
 * no run reads what another compiled.
 */
export function fileEnvironment(childEnv: NodeJS.ProcessEnv, run: FileRun): NodeJS.ProcessEnv {
  const { NODE_DISABLE_COMPILE_CACHE: disabled, ...enabled } = childEnv;
  return {
    ...(run.shared ? enabled : childEnv),
    ...(run.deadline === undefined ? {} : { FACTORY_TEST_DEADLINE: String(run.deadline) }),
    ...(run.shared ? { FACTORY_TEST_RUN_DIRECTORY: run.shared, NODE_COMPILE_CACHE: join(run.shared, 'compile-cache') } : {}),
  };
}

interface Exit {
  code: number | null;
  output: string;
  /** Each stream alone: a tool's machine-readable result is read from stdout, so a warning on stderr cannot corrupt it. */
  stdout: string;
  stderr: string;
  ms: number;
}

export function execute(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Exit> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    // Own process group so a budget abort also stops grandchildren (adapters, controllers, release launchers).
    const child = spawn(command, [...args], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const combined: Buffer[] = [];
    const collect = (stream: NodeJS.ReadableStream) => {
      const own: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => {
        own.push(chunk);
        combined.push(chunk);
      });
      return own;
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    signal.addEventListener('abort', kill, { once: true });
    child.once('error', reject);
    // A finished test file leaves nothing behind: leaked processes in its group would otherwise hold the pipes open.
    child.once('exit', kill);
    child.once('close', code => {
      signal.removeEventListener('abort', kill);
      resolve({
        code: code ?? child.exitCode,
        output: Buffer.concat(combined).toString('utf8'),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        ms: Date.now() - started,
      });
    });
  });
}

async function testSources(directory: string, root: string, pattern = /\.test\.ts$/): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await testSources(path, root, pattern)));
    else if (pattern.test(entry.name)) found.push(relative(root, path));
  }
  return found;
}

export interface StaticParts {
  compile(): Promise<StepResult[]>;
  lint(): Promise<StepResult>;
  depcruise(): Promise<StepResult[]>;
  pointers(): Promise<StepResult>;
  avoided(): Promise<StepResult>;
  suppressions(): Promise<StepResult>;
  naming(): Promise<StepResult>;
  format(): Promise<StepResult>;
  secrets(): Promise<StepResult>;
  metrics(): Promise<StepResult>;
}

/**
 * The linters do not read dist/, so they run alongside the compiler. dependency-cruiser waits for the compile stage: it
 * resolves the #factory-* imports, and some tests import the build output in dist/ itself.
 */
export async function composeStatic(parts: StaticParts): Promise<StepResult[]> {
  const compiling = parts.compile();
  const [compiled, linted, cruised, pointed, avoided, suppressed, named, formatted, scanned, measured] = await Promise.all([
    compiling,
    parts.lint(),
    compiling.then(() => parts.depcruise()),
    parts.pointers(),
    parts.avoided(),
    parts.suppressions(),
    parts.naming(),
    parts.format(),
    parts.secrets(),
    parts.metrics(),
  ]);
  return [...compiled, linted, ...cruised, pointed, avoided, suppressed, named, formatted, scanned, measured];
}

/** The files the Format quality gate checks; .prettierignore holds its traversal exclusions. */
const sourceGlob = '**/*.{ts,mts,cts,js,mjs,cjs}';

/**
 * Outside integral validation, ESLint and Prettier keep their results in dist/ (ignored by git and by both tools), keyed by each file's
 * content, the tool's version and its configuration (ESLint's names its parser and plugins with their versions), so an unchanged file is
 * not analyzed again. The Lint rules read one file at a time (no type information, no import resolution), so another file's change cannot
 * change a cached result. Integral validation runs both from scratch, as it compiles.
 */
const cache = (tier: Tier, tool: string): string[] =>
  tier === 'full' ? [] : ['--cache', '--cache-strategy', 'content', '--cache-location', `dist/.${tool}-cache`];

/** The ESLint command line of the Lint quality gate, relative to the tree, over `files` or the whole tree. */
export const eslintArguments = (tier: Tier, files: readonly string[] | 'all'): string[] => [
  'node_modules/eslint/bin/eslint.js',
  '--max-warnings',
  '0',
  '--format',
  'json',
  ...cache(tier, 'eslint'),
  ...(files === 'all' ? ['.'] : files),
];

/** The Prettier command line of the Format quality gate (check mode only, it never rewrites), over `files` or the whole tree. */
export const prettierArguments = (tier: Tier, files: readonly string[] | 'all'): string[] => [
  'node_modules/prettier/bin/prettier.cjs',
  '--list-different',
  '--no-error-on-unmatched-pattern',
  ...cache(tier, 'prettier'),
  ...(files === 'all' ? [sourceGlob] : files),
];

/** The files a changed-set step analyzed, named in its report line so a Gate Proof can record them. */
export const analyzedNames = (files: readonly string[]) => (files.length <= 10 ? files.join(', ') : `${files.length} files`);

const distFile = (source: string) => join('dist', source.replace(/\.ts$/, '.js'));

/** `file(line,col): error TSnnnn` lines of tsc. */
export function tscFindings(output: string): { rule: string; location: string }[] {
  return [...output.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+)/gm)].map(match => ({ rule: match[4]!, location: `${match[1]}:${match[2]}` }));
}

/** ESLint's JSON formatter. The pure-rules bans of eslint.config.mjs are marked so they report under the Dependency rule. */
export function eslintFindings(output: string, root: string): { rule: string; location: string }[] | undefined {
  try {
    const results = JSON.parse(output) as { filePath: string; messages: { ruleId: string | null; message: string; line: number }[] }[];
    return results.flatMap(result =>
      result.messages.map(message => ({
        rule: `${message.ruleId ?? 'parse-error'}${message.message.startsWith('Pure Control rules') ? ':pure-rules' : ''}`,
        location: `${relative(root, result.filePath)}:${message.line}`,
      })),
    );
  } catch {
    return undefined;
  }
}

/** The documentary checker's JSON (scripts/agent-checks/check.mjs). */
export function pointerFindings(output: string): { rule: string; location: string }[] | undefined {
  try {
    const result = JSON.parse(output.slice(output.indexOf('{'))) as { findings: { code: string; path: string; target?: string }[] };
    return result.findings.map(finding => ({ rule: finding.code, location: finding.target ? `${finding.path} → ${finding.target}` : finding.path }));
  } catch {
    return undefined;
  }
}

/**
 * The command line of the native TypeScript compiler (package.json's typescript-native), relative to the tree. Only integral validation compiles from scratch; the other Entry Points
 * reuse the incremental state tsc keeps in dist/tsconfig.tsbuildinfo, inside the tree (dist/ is ignored by git), so it
 * never crosses checkouts or worktrees. tsc compares each file by content hash, so the state cannot hide a type error;
 * it never deletes output, so the incremental compile is followed by removeOrphanOutput. The checkers follow the machine: tsc
 * starts four whatever the CPUs, and on two CPUs, shared with the linters, four cost a third more memory and CPU than one for the
 * same wall time. The JavaScript TypeScript (package.json's typescript) stays installed beside it for the tools that need its API:
 * typescript-eslint, the cruise, the scans of this runner and Stryker.
 */
export const tscArguments = (tier: Tier, cpus = availableParallelism()): string[] => [
  'node_modules/typescript-native/bin/tsc',
  '-p',
  'tsconfig.json',
  '--checkers',
  String(Math.max(1, Math.min(4, Math.floor(cpus / 2)))),
  ...(tier === 'full' ? [] : ['--incremental']),
];

/** Deletes each dist/ .js whose .ts source is gone (deleted or renamed), so no test can still run it. */
export async function removeOrphanOutput(root: string): Promise<void> {
  const dist = join(root, 'dist');
  if (!existsSync(dist)) return;
  for (const file of await readdir(dist, { recursive: true }))
    if (file.endsWith('.js') && !existsSync(join(root, file.replace(/\.js$/, '.ts')))) await rm(join(dist, file), { force: true });
}

/** Where integral validation records its last result, so validation by change can read it. */
export const integralRecordPath = (env: NodeJS.ProcessEnv) =>
  env.FACTORY_INTEGRAL_RECORD || join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'software-factory/nightly-tests/integral-result.json');

export function realSteps(root: string, env: NodeJS.ProcessEnv, log: (line: string) => void): Steps {
  const childEnv = childEnvironment(env);
  const node = process.execPath;
  const tool = (name: string, args: readonly string[], signal: AbortSignal): Promise<StepResult> =>
    execute(node, args, root, childEnv, signal).then(exit => ({ name, ms: exit.ms, ok: exit.code === 0, output: exit.output }));
  const timingsPath = join(root, 'node_modules/.cache/software-factory-test-runner/timings.json');
  const tsc = (tier: Tier, signal: AbortSignal) => tool('tsc', tscArguments(tier), signal);
  /** Compile once: the skill packs first, then tsc. */
  const compile = async (tier: Tier, signal: AbortSignal): Promise<StepResult[]> => {
    // The skill pack the Workers and the release build read is built from its source before anything else (scripts/skill-pack/materialize.ts).
    const packs = await tool('prepare-skill-packs', ['scripts/skill-pack/materialize.ts'], signal);
    if (!packs.ok) return [packs];
    if (tier === 'full') await rm(join(root, 'dist'), { recursive: true, force: true });
    const compiled = await tsc(tier, signal);
    if (tier !== 'full') await removeOrphanOutput(root);
    return [packs, compiled];
  };
  const changedLintable = async (signal: AbortSignal): Promise<string[] | 'all'> => {
    const git = (args: string[]) => execute('git', args, root, childEnv, signal).then(exit => (exit.code === 0 ? exit.output.split('\n').filter(Boolean) : []));
    const changed = [...(await git(['diff', '--name-only', '--diff-filter=d', 'HEAD'])), ...(await git(['ls-files', '--others', '--exclude-standard']))];
    if (changed.some(file => /^(eslint\.config\.mjs|package(-lock)?\.json|\.prettierrc\.json|\.prettierignore)$/.test(file))) return 'all';
    return [...new Set(changed.filter(file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && existsSync(join(root, file))))];
  };
  // Probed once: the test lanes and the Go tests leave out what this host cannot run by the same detection.
  const lacking = hostLacks(childEnv);
  return {
    cpus: availableParallelism(),
    lacking,
    now: () => Date.now(),
    log,
    loadAverage: () => loadavg(),
    checkDependencies: () => checkInstalledDependencies(root),
    loadManifest: async () => parseManifest(JSON.parse(await readFile(join(root, 'test/tiers.json'), 'utf8')), file => existsSync(join(root, file))),
    acquireLock: tier => acquireMachineLock(machineLockPath(env), { pid: process.pid, tier, root }, log),
    staticAnalysis: async (tier, signal, part = 'all', changed) => {
      const pointers = async (): Promise<StepResult> => {
        const step = await tool('guide-pointers', ['scripts/agent-checks/check.mjs', '--docs-only'], signal);
        return { ...step, check: 'guide-pointers', findings: pointerFindings(step.output ?? '') ?? [] };
      };
      // The files a changed-set step analyzes: handed by validation by change, the changed files in the fast Entry Point, else the whole tree.
      const filesOf = async (check: string): Promise<readonly string[] | 'all'> => changed?.[check] ?? (tier === 'fast' ? changedLintable(signal) : 'all');
      const linted = async (name: string, args: readonly string[]): Promise<StepResult> => {
        const step = await tool(name, args, signal);
        const findings = eslintFindings(step.output ?? '', root);
        return { ...step, check: 'lint', findings: findings ?? [], ...(findings ? { output: findings.map(f => `${f.location} ${f.rule}`).join('\n') } : {}) };
      };
      const lint = async (): Promise<StepResult> => {
        const files = await filesOf('lint');
        if (files !== 'all' && !files.length) return { name: 'eslint (no changed files)', ms: 0, ok: true, check: 'lint' };
        return linted(files === 'all' ? 'eslint' : `eslint (changed: ${analyzedNames(files)})`, eslintArguments(tier, files));
      };
      const depcruise = async (): Promise<StepResult[]> => {
        const exit = await execute(
          node,
          ['node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', '--config', '.dependency-cruiser.cjs', '--output-type', 'json', '.'],
          root,
          childEnv,
          signal,
        );
        const step = { name: 'depcruise', ms: exit.ms, ok: exit.code === 0, output: exit.output };
        try {
          const { violations, graph } = readCruise(exit.stdout);
          const findings = [
            ...violations.map(item => ({ rule: item.rule, location: `${item.from} → ${item.to}` })),
            // The Unit tests level: a declared unit test reaches no runtime I/O (test/levels.json; reported under Unit tests).
            ...(await readLevels(root).then(
              levels => impureUnits(exit.stdout, levels.unit),
              (error: Error) => [{ rule: 'unit-levels-invalid', location: `test/levels.json: ${error.message}` }],
            )),
          ];
          return [
            {
              ...step,
              ok: step.ok && !findings.length,
              check: 'boundaries',
              findings,
              graph,
              output: findings.map(f => `${f.rule}: ${f.location}`).join('\n'),
            },
          ];
        } catch (error) {
          return [{ ...step, ok: false, check: 'boundaries', findings: [cruiseUnreadable(error, exit.code, exit.stderr)] }];
        }
      };
      const compiled = async (): Promise<StepResult[]> =>
        (await compile(tier, signal)).map(step => (step.name.startsWith('tsc') ? { ...step, check: 'types', findings: tscFindings(step.output ?? '') } : step));
      const avoided = async (): Promise<StepResult> => {
        const started = Date.now();
        const findings = await scanAvoidedTerms(root, tier !== 'full');
        return {
          name: 'avoided-terms',
          ms: Date.now() - started,
          ok: !findings.length,
          check: 'avoided-terms',
          findings,
          output: findings.map(f => `${f.rule}: ${f.location}`).join('\n'),
        };
      };
      // Every ESLint suppression is a tolerated Lint finding, matched against its policy over the whole tree in both Entry Points.
      const suppressions = async (): Promise<StepResult> => {
        const started = Date.now();
        const findings = await scanSuppressions(root, tier !== 'full').catch(error => [
          { rule: 'lint-tolerance-unreadable', location: String((error as Error).message) },
        ]);
        return {
          name: 'lint-suppressions',
          ms: Date.now() - started,
          ok: !findings.length,
          check: 'lint',
          findings,
          output: findings.map(f => `${f.rule}: ${f.location}`).join('\n'),
        };
      };
      // Test file names, under the Lint quality gate, over the whole tree in both Entry Points.
      const naming = async (): Promise<StepResult> => {
        const started = Date.now();
        const findings = await scanTestNames(root).catch(error => [{ rule: 'test-naming-tolerance-unreadable', location: String((error as Error).message) }]);
        return {
          name: 'test-naming',
          ms: Date.now() - started,
          ok: !findings.length,
          check: 'lint',
          findings,
          output: findings.map(f => `${f.rule}: ${f.location}`).join('\n'),
        };
      };
      // The Format quality gate: check mode only (it never rewrites); over the files of filesOf.
      const format = async (): Promise<StepResult> => {
        const files = await filesOf('format');
        if (files !== 'all' && !files.length) return { name: 'prettier (no changed files)', ms: 0, ok: true, check: 'format', findings: [] };
        const step = await tool(files === 'all' ? 'prettier' : `prettier (changed: ${analyzedNames(files)})`, prettierArguments(tier, files), signal);
        const listed = (step.output ?? '')
          .split('\n')
          .map(line => line.trim())
          .filter(line => line && !line.startsWith('['));
        return { ...step, check: 'format', findings: listed.map(file => ({ rule: 'not-formatted', location: file })), ok: step.ok && !listed.length };
      };
      // The Secrets quality gate: gitleaks over the history reachable from HEAD and the uncommitted files, in both Entry Points.
      const secrets = async (): Promise<StepResult> => {
        const started = Date.now();
        const result = await scanSecrets(root, childEnv, signal, tier !== 'full').catch(error => ({
          findings: [{ rule: 'secrets-scan-failed', location: String((error as Error).message) }],
          summary: 'gitleaks not run',
        }));
        return {
          name: 'gitleaks',
          ms: Date.now() - started,
          ok: !result.findings.length,
          check: 'secrets',
          findings: result.findings,
          output: [result.summary, ...result.findings.map(f => `${f.rule}: ${f.location}`)].join('\n'),
        };
      };
      // The Static metrics quality gate over src/: complexity by function against its tolerance policy, and duplication; cycles come
      // with the cruise (no-cycles, reported under Static metrics).
      const metrics = async (): Promise<StepResult> => {
        const started = Date.now();
        const result = await scanStaticMetrics(root, tier !== 'full').catch(error => ({
          findings: [{ rule: 'static-metrics-unreadable', location: String((error as Error).message) }],
          summary: 'static metrics not measured',
        }));
        return {
          name: 'static-metrics',
          ms: Date.now() - started,
          ok: !result.findings.length,
          check: 'static-metrics',
          findings: result.findings,
          output: [result.summary, ...result.findings.map(f => `${f.rule}: ${f.location}`)].join('\n'),
        };
      };
      if (part !== 'all') {
        const only: Record<string, () => Promise<StepResult>> = { 'guide-pointers': pointers, secrets, 'avoided-terms': avoided };
        return Promise.all(part.filter(id => id in only).map(id => only[id]!()));
      }
      return composeStatic({
        compile: compiled,
        lint,
        depcruise,
        pointers,
        avoided,
        suppressions,
        naming,
        format,
        secrets,
        metrics,
      });
    },
    audit: async signal => {
      const step = await execute('npm', ['audit', '--audit-level=high', '--json'], root, childEnv, signal).catch(error => ({
        code: null,
        output: String(error),
        ms: 0,
      }));
      const findings = auditFindings(step.output);
      if (findings === undefined)
        return {
          name: 'npm audit',
          ms: step.ms,
          ok: false,
          check: 'vulnerabilities',
          findings: [{ rule: 'audit-unavailable', location: step.output.slice(0, 160) }],
        };
      return {
        name: 'npm audit',
        ms: step.ms,
        ok: !findings.length,
        check: 'vulnerabilities',
        findings,
        output: findings.map(f => `${f.rule}: ${f.location}`).join('\n'),
      };
    },
    // A child process: Stryker spawns its own workers, and a budget abort stops the whole group.
    mutation: async signal => {
      const exit = await execute(node, ['scripts/test-runner/mutation.ts', '--json'], root, childEnv, signal);
      const result = mutationResult(exit.output);
      return {
        name: 'stryker',
        ms: exit.ms,
        ok: exit.code === 0 && !result.findings.length,
        check: 'mutation',
        findings: result.findings,
        output: [result.summary, ...result.findings.map(f => `${f.rule}: ${f.location}`)].join('\n'),
      };
    },
    goTests: signal => runGoTests(root, childEnv, signal, lacking),
    commitMessages: base => scanCommitMessages(root, base, env),
    loadLevels: async () => {
      const unit = new Set((await readLevels(root)).unit);
      return file => (unit.has(file) ? 'unit' : 'integration');
    },
    loadPolicy: async () => {
      const text = await readFile(join(root, 'scripts/test-runner/policy.json'), 'utf8');
      return parsePolicy(JSON.parse(text), text);
    },
    changedSet: async (base, lists) => changedSet(root, base, gitIn(root), lists, env),
    loadIntegral: async () => {
      try {
        return JSON.parse(await readFile(integralRecordPath(env), 'utf8')) as IntegralRecord;
      } catch {
        return undefined;
      }
    },
    saveIntegral: async record => {
      const path = integralRecordPath(env);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(record, null, 1) + '\n');
    },
    headCommit: async () => gitIn(root)(['rev-parse', 'HEAD'])?.trim() ?? 'unknown',
    listTests: async () =>
      (await testSources(join(root, 'test'), root))
        // Only sources with a compiled output; stale dist files of deleted tests never run.
        .filter(source => existsSync(join(root, distFile(source))))
        .sort(),
    readTestSources: async () => {
      const files = await testSources(join(root, 'test'), root, /\.(?:[cm]?[jt]s|[jt]sx)$/);
      return new Map(await Promise.all(files.map(async file => [file, await readFile(join(root, file), 'utf8')] as const)));
    },
    loadTimings: async () => {
      try {
        return JSON.parse(await readFile(timingsPath, 'utf8')) as Record<string, number>;
      } catch {
        return {};
      }
    },
    loadFileCostTolerance: async () =>
      parseFileCostTolerance(JSON.parse(await readFile(join(root, 'scripts/test-runner/test-file-cost-tolerated.json'), 'utf8'))),
    saveTimings: async timings => {
      await mkdir(dirname(timingsPath), { recursive: true });
      await writeFile(timingsPath, JSON.stringify(timings, null, 1) + '\n');
    },
    runDirectory: async () => {
      const path = await mkdtemp(join(tmpdir(), 'sf-test-run-'));
      return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
    },
    // A feature tagged @release as a whole has no in-process scenario: a unit of it would run none. A feature whose @release scenarios
    // are tagged one by one stays, and its run leaves them out.
    listFeatures: async () => {
      const files = (await readdir(join(root, 'features'), { recursive: true })).filter(file => file.endsWith('.feature')).sort();
      const releaseOnly = async (file: string) => {
        const lines = (await readFile(join(root, 'features', file), 'utf8')).split('\n');
        const header = lines.slice(
          0,
          lines.findIndex(line => !/^\s*(#|@|$)/.test(line)),
        );
        return header.some(line => /^\s*@/.test(line) && /@release\b/.test(line));
      };
      const kept = await Promise.all(files.map(async file => ((await releaseOnly(file)) ? [] : [`features/${file}`])));
      return kept.flat();
    },
    // The @release scenarios run the release's factory as a process, over their own steps; the in-process run leaves them out.
    e2e: (check, run, signal, features) =>
      runE2E(root, fileEnvironment(childEnv, run), signal, {
        features: features ?? ['features/'],
        check,
        ...(check === 'e2e-release'
          ? { imports: ['dist/test/e2e/release-steps.js'], tags: '@release' }
          : { imports: ['dist/test/e2e/steps.js'], tags: 'not @release' }),
      }),
    runFile: async (file, run, signal) => {
      // One file per process already: the file runs in the process the runner starts, not in a second one node:test would start for it.
      const args = [
        '--experimental-test-module-mocks',
        '--test',
        '--test-isolation=none',
        '--test-reporter=tap',
        ...(run.randomSeed === undefined ? [] : ['--test-randomize', `--test-random-seed=${run.randomSeed}`]),
        distFile(file),
      ];
      const exit = await execute(...asAccount(node, args), root, fileEnvironment(childEnv, run), signal);
      const result: FileResult = { file, ms: exit.ms, ok: exit.code === 0 && !signal.aborted, counts: parseTapCounts(exit.output) };
      if (!result.ok) result.output = signal.aborted ? `${file}: stopped by the tier budget or an interruption` : exit.output;
      return result;
    },
    runBatch: (files, run, signal) =>
      runTestBatch(
        root,
        fileEnvironment(childEnv, run),
        signal,
        files.map(file => ({ file, path: distFile(file) })),
        run.randomSeed,
      ),
  };
}

/**
 * Several test files in one process of the tree `root` (a batch), each `path` reported as its `file`: node:test imports them all, then
 * runs their cases one at a time, with batch-reporter.ts reporting each file as it ends to a private file read here.
 */
export async function runTestBatch(
  root: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  files: readonly { file: string; path: string }[],
  randomSeed?: number,
): Promise<BatchRun> {
  const directory = await mkdtemp(join(tmpdir(), 'sf-batch-'));
  try {
    const path = join(directory, 'results.jsonl');
    const args = [
      '--experimental-test-module-mocks',
      '--test',
      '--test-isolation=none',
      // The tree's own source: this module may run compiled from dist/, where the reporter is not the one the runner loads.
      `--test-reporter=${join(root, 'scripts/test-runner/batch-reporter.ts')}`,
      '--test-reporter-destination=stdout',
      ...(randomSeed === undefined ? [] : ['--test-randomize', `--test-random-seed=${randomSeed}`]),
      ...files.map(item => item.path),
    ];
    // Under a node:test run in its own processes, NODE_TEST_CONTEXT would make this run report to its parent instead of to the reporter.
    const { NODE_TEST_CONTEXT: _, ...own } = env;
    const exit = await execute(...asAccount(process.execPath, args), root, { ...own, FACTORY_TEST_BATCH_RESULTS: path }, signal);
    const lines = (await readFile(path, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .flatMap(line => {
        try {
          return [JSON.parse(line) as (FileResult & { completed?: never }) | { completed: true }];
        } catch {
          // A line cut by a process that died while writing it: its file stays without a result, and the batch fails for it.
          return [];
        }
      });
    const fileOf = new Map(files.map(item => [resolve(root, item.path), item.file]));
    const results = lines.flatMap(line => ('completed' in line ? [] : [{ ...line, file: fileOf.get(line.file) ?? line.file }]));
    return { results, completed: lines.some(line => 'completed' in line), ok: exit.code === 0 && !signal.aborted, output: exit.output };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * One Cucumber run (the pinned @cucumber/cucumber) over `features`, with the compiled step definitions `imports`, as a child of the tree
 * `root`. Its message stream goes to a private file and is read by e2eResult; the run's deadline bounds a step that hangs.
 */
export async function runE2E(
  root: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  input: { features: readonly string[]; imports: readonly string[]; tags?: string; check?: E2ECheck },
): Promise<StepResult> {
  const directory = await mkdtemp(join(tmpdir(), 'sf-e2e-'));
  try {
    const messages = join(directory, 'messages.ndjson');
    const args = [
      'node_modules/@cucumber/cucumber/bin/cucumber.js',
      ...input.imports.flatMap(file => ['--import', file]),
      '--format',
      `message:${messages}`,
      '--format',
      'progress',
      ...(input.tags ? ['--tags', input.tags] : []),
      ...input.features,
    ];
    const exit = await execute(process.execPath, args, root, env, signal);
    return e2eResult({ code: exit.code, output: exit.output, ms: exit.ms, messages: await readFile(messages, 'utf8').catch(() => '') }, input.check);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A standalone tool pinned in mise.toml: its name there, the variable that names it alone, its path inside a mise install. */
interface PinnedTool {
  name: string;
  variable: string;
  installed: string;
}

/**
 * The pinned tool (mise.toml's version); a run never installs it. Its variable names it alone when set. Otherwise the
 * candidates are, in order, the install `mise where` reports, the tool in each absolute PATH directory and the account's
 * ~/.local/bin (where a guest without root keeps it): the first whose `version` reports the pinned version is used, so another
 * version earlier on PATH does not hide it.
 */
export async function pinnedBinary(
  root: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  tool: PinnedTool,
): Promise<{ path: string } | { problem: string }> {
  const { name, variable } = tool;
  const pinned = new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, 'm').exec(await readFile(join(root, 'mise.toml'), 'utf8'))?.[1];
  if (!pinned) return { problem: `mise.toml pins no ${name} version` };
  const reportsPinned = async (path: string) => {
    const version = await execute(path, ['version'], root, env, signal).catch(() => undefined);
    return version?.code === 0 && version.output.includes(pinned);
  };
  const explicit = env[variable];
  if (explicit) return (await reportsPinned(explicit)) ? { path: explicit } : { problem: `${explicit} is not ${name} ${pinned}` };
  const where = await execute('mise', ['where', `${name}@${pinned}`], root, env, signal).catch(() => undefined);
  const candidates = [
    ...(where?.code === 0 ? [join(where.output.trim(), tool.installed)] : []),
    ...(env.PATH ?? '')
      .split(delimiter)
      .filter(isAbsolute)
      .map(directory => join(directory, name)),
    join(env.HOME ?? homedir(), '.local/bin', name),
  ].filter(path => existsSync(path));
  for (const path of candidates) if (await reportsPinned(path)) return { path };
  return {
    problem: candidates.length
      ? `${candidates[0]} is not ${name} ${pinned}`
      : `${name} ${pinned} is not installed (looked in ${variable}, mise, PATH and ~/.local/bin)`,
  };
}

export const gitleaksBinary = (root: string, env: NodeJS.ProcessEnv, signal: AbortSignal) =>
  pinnedBinary(root, env, signal, { name: 'gitleaks', variable: 'FACTORY_GITLEAKS', installed: 'gitleaks' });

export const goBinary = (root: string, env: NodeJS.ProcessEnv, signal: AbortSignal) =>
  pinnedBinary(root, env, signal, { name: 'go', variable: 'FACTORY_GO', installed: 'bin/go' });

interface GoTestEvent {
  Action?: string;
  Package?: string;
  Test?: string;
  Output?: string;
}

/** The events of `go test -json` output; a line that is no event (build output) is left out. */
function goTestEvents(output: string): GoTestEvent[] {
  return output.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line) as GoTestEvent];
    } catch {
      return []; // not an event: build output
    }
  });
}

/** `go test -json` events: one finding per failed test, or per failed package when no test of it failed (a build error). */
export function goTestFindings(output: string): { rule: string; location: string }[] {
  const failed = goTestEvents(output).filter(event => event.Action === 'fail');
  const withTests = new Set(failed.filter(event => event.Test).map(event => event.Package));
  return failed
    .filter(event => event.Test || !withTests.has(event.Package))
    .map(event => ({ rule: 'go-test:failed', location: [event.Package, event.Test].filter(Boolean).join(' ') }));
}

/**
 * The Go tests that left themselves out because this host lacks a capability they require: each one skipped after naming, in the
 * words of agent/'s requires helper, a capability the runner said this host lacks. A test that skips for any other reason is not one.
 */
export function goTestExclusions(output: string, lacking: ReadonlySet<Capability>): { capability: Capability; name: string }[] {
  const named = new Map<string, Capability>();
  const exclusions: { capability: Capability; name: string }[] = [];
  for (const event of goTestEvents(output)) {
    if (!event.Test) continue;
    const name = `${event.Package} ${event.Test}`;
    const capability = /this host lacks ([a-z-]+) \(not coverage\)/.exec(event.Output ?? '')?.[1] as Capability | undefined;
    if (event.Action === 'output' && capability && lacking.has(capability)) named.set(name, capability);
    if (event.Action === 'skip' && named.has(name)) exclusions.push({ capability: named.get(name)!, name });
  }
  return exclusions;
}

/**
 * The Go tests of agent/ with the pinned toolchain only (GOTOOLCHAIN=local: never a downloaded one). `lacking`: the capabilities this
 * host lacks, told to the tests in FACTORY_TEST_HOST_LACKS (never inherited) so that a test requiring one leaves itself out, and the
 * report lists it as not coverage, as it lists a TypeScript file of test/tiers.json.
 */
export async function runGoTests(root: string, env: NodeJS.ProcessEnv, signal: AbortSignal, lacking: ReadonlySet<Capability>): Promise<StepResult> {
  const started = Date.now();
  const step = (ok: boolean, findings: { rule: string; location: string }[], summary: string, section: string[] = []): StepResult => ({
    name: 'go test',
    ms: Date.now() - started,
    ok,
    check: 'go-tests',
    findings,
    output: [summary, ...findings.map(f => `${f.rule}: ${f.location}`)].join('\n'),
    ...(section.length ? { section } : {}),
  });
  const go = await goBinary(root, env, signal);
  if ('problem' in go) return step(false, [{ rule: 'go-unavailable', location: go.problem }], go.problem);
  const goEnv = { ...env, GOTOOLCHAIN: 'local', CGO_ENABLED: '0', FACTORY_TEST_HOST_LACKS: [...lacking].join(',') };
  const exit = await execute(go.path, ['test', '-json', './...'], join(root, 'agent'), goEnv, signal);
  const findings = goTestFindings(exit.stdout);
  if (exit.code !== 0 && !findings.length) findings.push({ rule: 'go-test:failed', location: exit.output.trimEnd().slice(-300) });
  const section = excludedLines(goTestExclusions(exit.stdout, lacking));
  return step(exit.code === 0 && !findings.length, findings, `${go.path}: go test ./... in agent/ ${exit.code === 0 ? 'passed' : 'failed'}`, section);
}

/** The changed and untracked paths that are files to read: not a deleted path, nor the single directory entry git lists for an untracked nested repository. */
export async function uncommittedFiles(root: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string[]> {
  const git = (args: string[]) => execute('git', args, root, env, signal).then(exit => exit.output.split('\0').filter(Boolean));
  return [
    ...new Set([...(await git(['diff', '--name-only', '--no-renames', '-z', 'HEAD'])), ...(await git(['ls-files', '--others', '--exclude-standard', '-z']))]),
  ].filter(file => statSync(join(root, file), { throwIfNoEntry: false })?.isFile());
}

/**
 * The record of the history scans of this repository (secrets.ts), for a scan with the arguments `report`: where it is kept, the commits
 * of HEAD's history, and the key naming everything else that decides which commits those are and what is found in one of them. The
 * scanner and its configuration; git, the configuration that shapes a patch, the attributes, and what rewrites the history it walks.
 * Kept in the git directory, shared by its worktrees: no commit and no file of a working tree can be a file there.
 */
async function historyScanRecord(root: string, env: NodeJS.ProcessEnv, signal: AbortSignal, report: readonly string[]) {
  const run = (command: string, ...args: string[]) => execute(command, args, root, env, signal);
  const said = await Promise.all([
    run('git', 'rev-list', 'HEAD'),
    run('git', 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    run('git', 'ls-files', '-co', '--exclude-standard', '-z', '--', ':(glob)**/.gitattributes'),
    run('git', 'for-each-ref', 'refs/replace'),
    run('git', 'version'),
  ]);
  if (said.some(exit => exit.code !== 0)) return undefined;
  const directory = said[1]!.stdout.trim();
  const files = [
    // The scanner is the version pinned here, checked before every scan.
    'mise.toml',
    '.gitleaks.toml',
    '.gitleaksignore',
    ...said[2]!.stdout.split('\0').filter(Boolean),
    ...['info/attributes', 'info/grafts', 'shallow'].map(file => join(directory, file)),
    join(env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), '.config'), 'git/attributes'),
    '/etc/gitattributes',
  ];
  const decides = [
    report,
    said.slice(3).map(exit => exit.stdout),
    // Exit 1 when nothing is configured: the empty answer is the answer.
    (await run('git', 'config', '--null', '--get-regexp', '^(diff|log|core)\\.')).stdout,
    Object.entries(env).filter(([name]) => /^GITLEAKS_|^GIT_(ATTR|GRAFT|SHALLOW|REPLACE|NO_REPLACE|DIFF|EXTERNAL)/.test(name)),
    await Promise.all(files.map(async file => [file, await readFile(isAbsolute(file) ? file : join(root, file), 'utf8').catch(() => null)])),
  ];
  return { path: join(directory, 'software-factory-secrets-scan.json'), commits: said[0]!.stdout.split('\n').filter(Boolean), key: JSON.stringify(decides) };
}

/** A history this long past the record (a first scan among them) is read whole, as integral validation reads it, not commit by commit. */
const namedCommitsLimit = 200;

/**
 * gitleaks over the history reachable from HEAD and over the uncommitted and untracked files, matched to the tolerance policy. `cached`:
 * the commits a recorded scan of this repository already read are not read again, and what it found in them is reported again.
 */
export async function scanSecrets(
  root: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  cached = false,
): Promise<{ findings: { rule: string; location: string }[]; summary: string }> {
  const binary = await gitleaksBinary(root, env, signal);
  if ('problem' in binary) return { findings: [{ rule: 'scanner-unavailable', location: binary.problem }], summary: binary.problem };
  const policyPath = 'scripts/test-runner/secrets-tolerated.json';
  const policy = await readFile(join(root, policyPath), 'utf8')
    .then(text => parseSecretsTolerance(JSON.parse(text)))
    .catch((error: Error) => error);
  if (policy instanceof Error)
    return { findings: [{ rule: 'secrets-tolerance-unreadable', location: `${policyPath}: ${policy.message}` }], summary: 'gitleaks not run' };
  const report = ['--no-banner', '--exit-code', '0', '--report-format', 'json', '--report-path', '-', '--log-level', 'error'];
  const record = cached ? await historyScanRecord(root, env, signal, report) : undefined;
  const left = record ? unscanned(await readFile(record.path, 'utf8').catch(() => undefined), record.key, record.commits) : undefined;
  const named = left && left.commits.length <= namedCommitsLimit ? left : undefined;
  const findings: SecretFinding[] = named ? [...named.known] : [];
  if (!named || named.commits.length) {
    const commits = named ? `--no-walk=unsorted ${named.commits.join(' ')}` : 'HEAD';
    const history = await execute(binary.path, ['git', ...report, `--log-opts=${commits}`, '.'], root, env, signal);
    if (history.code !== 0) return { findings: [{ rule: 'scanner-failed', location: history.output.slice(0, 200) }], summary: 'gitleaks git failed' };
    findings.push(...readGitleaks(history.output, false));
  }
  if (record) {
    // Written whole and renamed into place, never half a record; one that cannot be written is only a history read again next time.
    const temporary = `${record.path}.${process.pid}`;
    await writeFile(temporary, scannedRecord(record.key, record.commits, findings))
      .then(() => rename(temporary, record.path))
      .catch(() => {});
  }
  const pending = await uncommittedFiles(root, env, signal);
  if (pending.length) {
    const staging = await mkdtemp(join(tmpdir(), 'sf-secrets-'));
    try {
      for (const file of pending) {
        const content = await readFile(join(root, file)).catch((error: Error) => error);
        if (content instanceof Error)
          return { findings: [{ rule: 'secrets-scan-unreadable', location: `${file}: ${content.message}` }], summary: 'gitleaks dir not run' };
        await mkdir(dirname(join(staging, file)), { recursive: true });
        await writeFile(join(staging, file), content);
      }
      const tree = await execute(binary.path, ['dir', ...report, staging], root, env, signal);
      if (tree.code !== 0) return { findings: [{ rule: 'scanner-failed', location: tree.output.slice(0, 200) }], summary: 'gitleaks dir failed' };
      findings.push(
        ...readGitleaks(tree.output, true).map(item => ({
          ...item,
          file: relative(staging, item.file.startsWith('/') ? item.file : join(staging, item.file)),
        })),
      );
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  // The commits of HEAD's history: the ones the record lists, or asked of git one by one when there is no record.
  const covered = new Set<string>(record?.commits);
  if (!record)
    for (const entry of policy)
      if ((await execute('git', ['merge-base', '--is-ancestor', entry.commit, 'HEAD'], root, env, signal)).code === 0) covered.add(entry.commit);
  const failures = matchSecrets(findings, policy, commit => covered.has(commit));
  return {
    findings: failures,
    summary: `gitleaks: ${findings.length} findings over the history of HEAD and ${pending.length} uncommitted files; ${policy.length} tolerated entries`,
  };
}

/**
 * One of this runner's own scans over `files`, a file at a time. With `cache`, each file's result stays in dist/ (as ESLint and Prettier
 * keep theirs outside integral validation), reused while the file's content, the parser's version, the scan's code (`module`) and
 * whatever else `decides` it are the same: an unchanged file is not parsed again.
 */
async function scanFiles<T>(
  root: string,
  files: readonly string[],
  scan: (file: string, text: string) => T[],
  cache?: { name: string; module: string; decides: readonly string[] },
): Promise<T[]> {
  const location = cache && join(root, 'dist', `.${cache.name}-cache`);
  const before = location ? await readFile(location, 'utf8').catch(() => undefined) : undefined;
  const reused = cache ? scanCache<T>(before, [ts.version, await readFile(join(import.meta.dirname, cache.module), 'utf8'), ...cache.decides]) : undefined;
  const found: T[] = [];
  for (const file of files) {
    const text = await readFile(join(root, file), 'utf8');
    found.push(...(reused ? reused.result(file, text, () => scan(file, text)) : scan(file, text)));
  }
  if (location && reused && reused.stored() !== before) {
    // Written whole and renamed into place: an interrupted run leaves the previous cache, never half of one.
    await mkdir(dirname(location), { recursive: true });
    await writeFile(`${location}.${process.pid}`, reused.stored());
    await rename(`${location}.${process.pid}`, location);
  }
  return found;
}

/** Identifiers of the tracked and untracked code under src/, test/ and scripts/ against GLOSSARY.md's _Avoid_ terms. */
export async function scanAvoidedTerms(root: string, cached = false): Promise<{ rule: string; location: string }[]> {
  const terms = avoidedTerms(await readFile(join(root, 'GLOSSARY.md'), 'utf8'));
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', 'src', 'test', 'scripts'], { cwd: root, encoding: 'utf8' }).split('\0');
  const files = listed.filter(file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && existsSync(join(root, file)));
  return scanFiles(
    root,
    files,
    (file, text) => findAvoided(file, text, terms),
    cached ? { name: 'avoided-terms', module: 'avoided-terms.ts', decides: terms } : undefined,
  );
}

/** test/levels.json: the test files declared unit level; every other test file is integration level. */
export async function readLevels(root: string): Promise<{ unit: string[] }> {
  const value = JSON.parse(await readFile(join(root, 'test/levels.json'), 'utf8')) as { schemaVersion?: number; unit?: unknown };
  if (value.schemaVersion !== 1 || !Array.isArray(value.unit) || !value.unit.every(file => typeof file === 'string' && /^test\/.+\.test\.ts$/.test(file)))
    throw new Error('LEVELS_INVALID: test/levels.json needs schemaVersion 1 and a unit list of test/**/*.test.ts files');
  return { unit: value.unit as string[] };
}

/** The ESLint suppression directives of the code under src/, test/ and scripts/ against scripts/test-runner/lint-tolerated.json. */
export async function scanSuppressions(root: string, cached = false): Promise<{ rule: string; location: string }[]> {
  const entries = parseLintTolerance(JSON.parse(await readFile(join(root, 'scripts/test-runner/lint-tolerated.json'), 'utf8')));
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', 'src', 'test', 'scripts', 'eslint.config.mjs'], {
    cwd: root,
    encoding: 'utf8',
  }).split('\0');
  const files = listed.filter(file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && existsSync(join(root, file)));
  // Only the directives of each file are kept: the match against the tolerance policy is done again in every run.
  const directives = await scanFiles(
    root,
    files,
    directivesOf,
    cached ? { name: 'lint-suppressions', module: 'lint-suppressions.ts', decides: [] } : undefined,
  );
  return matchSuppressions(directives, entries);
}

/**
 * The Commit messages quality gate over the commits of merge-base(base, HEAD)..HEAD, whatever files they change; `base` is the
 * policy's, resolved as validation by change resolves it. A base that cannot be established is a finding, never 0 commits.
 */
export async function scanCommitMessages(root: string, base: string, env: NodeJS.ProcessEnv): Promise<StepResult> {
  const started = Date.now();
  const result = checkCommitMessages(root, comparisonBase(base, env));
  const findings =
    'failure' in result
      ? [{ rule: 'commit-message:base', location: result.failure }]
      : result.findings.map(finding => ({ rule: `commit-message:${finding.rule}`, location: describeFinding(finding) }));
  const summary = 'failure' in result ? 'commit messages not read' : `commit messages: ${result.commits} commits since the merge base with ${result.base}`;
  return {
    name: 'commit-messages',
    ms: Date.now() - started,
    ok: !findings.length,
    check: 'commit-messages',
    findings,
    output: [summary, ...findings.map(f => `${f.rule}: ${f.location}`)].join('\n'),
  };
}

/** The tracked and untracked files under test/ against scripts/test-runner/test-naming-tolerated.json. */
export async function scanTestNames(root: string): Promise<{ rule: string; location: string }[]> {
  const tolerated = parseTestNamingTolerance(JSON.parse(await readFile(join(root, 'scripts/test-runner/test-naming-tolerated.json'), 'utf8')));
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', 'test'], { cwd: root, encoding: 'utf8' }).split('\0');
  return judgeTestNames(
    listed.filter(file => file && existsSync(join(root, file))),
    tolerated,
  );
}

/** The last line of `mutation.ts --json` (Stryker's progress comes before it), or a finding naming why there is none. */
export function mutationResult(output: string): { findings: { rule: string; location: string }[]; summary: string } {
  try {
    const result = JSON.parse(output.trimEnd().split('\n').at(-1) ?? '') as { findings: { rule: string; location: string }[]; summary: string };
    if (Array.isArray(result.findings) && typeof result.summary === 'string') return result;
  } catch {
    /* not the checker's result */
  }
  return { findings: [{ rule: 'mutation-unavailable', location: output.trimEnd().slice(-200) }], summary: 'mutation not measured' };
}

/** npm audit's JSON: one finding per vulnerable package at high or critical severity, or undefined when it is not an audit report. */
export function auditFindings(output: string): { rule: string; location: string }[] | undefined {
  try {
    const report = JSON.parse(output) as { vulnerabilities?: Record<string, { severity: string; via: (string | { url?: string; title?: string })[] }> };
    if (!report.vulnerabilities) return undefined;
    return Object.entries(report.vulnerabilities)
      .filter(([, item]) => item.severity === 'high' || item.severity === 'critical')
      .map(([name, item]) => ({
        rule: item.severity,
        location: `${name} (${item.via.map(via => (typeof via === 'string' ? via : (via.url ?? via.title ?? '?'))).join(', ')})`,
      }));
  } catch {
    return undefined;
  }
}

/**
 * The capabilities this host lacks, detected (never inferred from the machine's name or kind): a systemd user manager the test files reach
 * and unprivileged user namespaces. The second probe is `unshare -Ur true` alone, never bubblewrap: a host without bubblewrap must fail
 * the test, not have it excluded, because the missing package is fixed in the environment declaration.
 */
export function hostLacks(env: NodeJS.ProcessEnv): Set<Capability> {
  const lacking = new Set<Capability>();
  if (spawnSync('systemctl', ['--user', 'show-environment'], { env, stdio: 'ignore', timeout: 10_000 }).status !== 0) lacking.add('systemd-user');
  if (spawnSync('unshare', ['-Ur', 'true'], { env, stdio: 'ignore', timeout: 10_000 }).status !== 0) lacking.add('unprivileged-namespaces');
  return lacking;
}

/**
 * A test file run by root runs without the capabilities that bypass file permissions, as an ordinary account (the guest's builder, a
 * developer's) runs it: the tests that need a permission refusal get one, and none passes only because root ignores modes.
 */
export function asAccount(command: string, args: string[], uid = process.getuid?.()): [string, string[]] {
  if (uid !== 0) return [command, args];
  const dropped = '-dac_override,-dac_read_search';
  return ['setpriv', [`--bounding-set=${dropped}`, `--inh-caps=${dropped}`, '--', command, ...args]];
}
