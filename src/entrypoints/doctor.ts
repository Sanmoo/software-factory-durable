import { constants, lstat, readFile, realpath, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { claudeCodeCredentialOf, type Diagnostic } from '../contracts/index.js';
import { readConfiguration } from './configuration.js';
import { appliedCopyFile, factoryDefinitionBranch, type FactoryDefinitionReport } from './factory-definition.js';
import { dashboardDiagnostics } from './dashboard-configuration.js';
import { applicationRoot, inspectRelease, productionModelChecks, productionProfile } from './release.js';
import type { DaytonaServiceFactory, HostToolProbe, InvestigationHostProbe, LambdaServiceFactory, LizardServiceFactory } from '../sandbox/index.js';

// A subscription token from `claude setup-token` lasts one year; the doctor warns a month before.
const subscriptionWarningDays = 335;
const login = 'Operator runs `factory login --harness claude-code --root <root>` on this host; doctor never calls the network.';

/**
 * What `doctor` says, offline, of a Factory definition from a repository: the commit of the applied copy, and the tip the last start refused,
 * with its commit and error codes. Without a copy, the configuration errors say why. An applied copy this release refuses (`copyRefused`,
 * for whatever reason) is not the definition the factory runs: the next start reads the tip of the branch and replaces it, and the
 * configuration errors that name the copy keep the top-level result.
 */
function factoryDefinitionDiagnostics(report: FactoryDefinitionReport | undefined, copyRefused: boolean): Diagnostic[] {
  if (!report || report.commit === null) return [];
  const branch = factoryDefinitionBranch(report);
  if (copyRefused)
    return [
      {
        id: 'factory-definition',
        status: 'unverified',
        message: `The applied copy ${report.commit} of ${branch} is refused by this release, so it is not the definition the factory runs; the next start reads the tip of ${branch} and applies it when it passes this release's checks.`,
        nextStep: `Start the factory: a valid tip replaces the copy, and a start whose tip is refused fails with the reason. Check the tip first with \`factory definition validate\`; doctor does not read the branch.`,
      },
    ];
  const tip = report.tip && 'commit' in report.tip ? report.tip : undefined;
  return [
    tip
      ? {
          id: 'factory-definition',
          status: 'unverified',
          message: `The tip ${tip.commit} of ${branch} was refused at the last start (${tip.errors.map(error => `${error.code} ${error.path}`).join(', ')}); the factory runs the applied copy ${report.commit}.`,
          nextStep: `Fix factory.yaml in ${branch} by a pull request, checked first with \`factory definition validate\`; the applied copy keeps running meanwhile.`,
        }
      : {
          id: 'factory-definition',
          status: 'ok',
          message: `The factory runs the applied copy ${report.commit} of ${branch}, the last valid tip the controller read.`,
          nextStep: 'None; the running controller applies a valid merge into the branch at the end of its next polling cycle, without pausing or restarting.',
        },
  ];
}

/** Whether the configuration errors name the applied copy: the release refuses the copy the installation keeps. */
const appliedCopyRefused = (configuration: Awaited<ReturnType<typeof readConfiguration>>['configuration']) =>
  !configuration.valid && configuration.errors.some(error => 'file' in error && error.file === appliedCopyFile);

/**
 * What `doctor` says of the Claude Code credential file, offline: readable and in the format of its type, and for a subscription token,
 * whether it nears one year from the date the file records. Whether it is a private file of this user is the `credential-file` check's.
 * The value never leaves this function.
 */
export async function claudeCodeCredentialDiagnostic(path: string, now = Date.now()): Promise<Diagnostic> {
  const text = await readFile(path, 'utf8').catch(() => '');
  let credential: ReturnType<typeof claudeCodeCredentialOf> = null;
  try {
    credential = text.length <= 16384 ? claudeCodeCredentialOf(JSON.parse(text)) : null;
  } catch {
    /* Not JSON: refused below like any other content. */
  }
  if (!credential)
    return {
      id: 'claude-code-credential',
      status: 'blocked',
      message: 'The Claude Code credential file is missing, unreadable or not in the format of its type.',
      nextStep: login,
    };
  const days = Math.floor((now - Date.parse(credential.createdAt)) / 86_400_000);
  const aging = credential.type === 'subscription-token' && days >= subscriptionWarningDays;
  return {
    id: 'claude-code-credential',
    status: aging ? 'unverified' : 'ok',
    message: aging
      ? `The subscription token was saved ${days} days ago and lasts one year: renew it before the Executions fail.`
      : `A ${credential.type} saved ${days} days ago; its acceptance by the Harness is not tested offline.`,
    nextStep: aging ? login : 'None.',
  };
}

/** What a valid configuration itself asks of the installation: the production model roles of a release and the Painel block. */
async function effectiveDiagnostics(root: string, released: boolean, configuration: Awaited<ReturnType<typeof readConfiguration>>['configuration']) {
  if (!configuration.valid) return [];
  // The configuration requires, for each role on Claude Code, the file `factory login --harness claude-code` writes; its content is checked
  // here, offline, once per role (two roles may name the same file).
  const claudeCode = Object.entries(configuration.effective.models).flatMap(([role, model]) =>
    model?.harness === 'claude-code' && model.credentialFile ? [{ role, file: model.credentialFile }] : [],
  );
  return [
    ...(released ? productionModelChecks(configuration.effective.models) : []),
    ...(await Promise.all(
      claudeCode.map(async ({ role, file }) => ({ ...(await claudeCodeCredentialDiagnostic(join(root, file))), id: `claude-code-credential:models.${role}` })),
    )),
    ...(await dashboardDiagnostics(root, configuration.effective.dashboard)),
    ...configuration.effective.repositories.filter(repository => !repository.requireBaseProtection).map(unverifiedBaseBranchDiagnostic),
  ];
}
/** A risk the Operator accepted for one repository: a warning that never blocks; the doctor does not check the real protection. */
const unverifiedBaseBranchDiagnostic = (repository: { repository: string; base: string }): Diagnostic => ({
  id: `base-protection:${repository.repository}`,
  status: 'unverified',
  message: `The base branch \`${repository.base}\` of ${repository.repository} is not verified: the Operator set requireBaseProtection: false and accepted the risk. The Factory App's publication token and the Builder, in any Sandbox adapter, can push or merge directly to it.`,
  nextStep:
    'None required. To require again that the base branch requires a pull request by a rule the Factory App cannot bypass, remove requireBaseProtection (or set it to true) and restart the controller.',
});
/** `lambdaService`: composition input for a Lambda installation's account diagnosis (the `aws` CLI by default).
 * `hostTool`: composition input for the host tool diagnosis of the SSH channel (`ssh`, `websocat`; the real PATH by default).
 * `daytonaService`: composition input for a Daytona entry's organization diagnosis (the Daytona SDK by default).
 * `lizardService`: composition input for a Lizard entry's account diagnosis (the Lizard SDK by default). */
export async function doctor(
  root: string,
  options: {
    lambdaService?: LambdaServiceFactory;
    hostTool?: HostToolProbe;
    daytonaService?: DaytonaServiceFactory;
    lizardService?: LizardServiceFactory;
    triageHost?: InvestigationHostProbe;
  } = {},
) {
  const canonicalRoot = await realpath(root).catch(() => resolve(root));
  // Release first: only a recognized release contributes its production worker profile.
  const release = await inspectRelease(canonicalRoot, applicationRoot());
  const { configuration, checks: configurationChecks, versions, definition } = await readConfiguration(canonicalRoot, options);
  const checks: Diagnostic[] = [...release.checks, ...configurationChecks, ...factoryDefinitionDiagnostics(definition, appliedCopyRefused(configuration))];
  checks.push(...(await effectiveDiagnostics(canonicalRoot, release.release !== null, configuration)));
  const paths = {
    root: canonicalRoot,
    config: join(canonicalRoot, 'config.yaml'),
    storage: join(canonicalRoot, 'data'),
    socket: join(canonicalRoot, 'run', 'factory.sock'),
  };
  for (const name of ['', 'credentials', 'data', 'environments', 'run']) {
    let safe = false;
    try {
      const path = join(canonicalRoot, name);
      const info = await lstat(path);
      await access(path, constants.R_OK | constants.W_OK | constants.X_OK);
      safe = info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
    } catch {
      /* A missing/inaccessible path is a diagnostic, never repaired. */
    }
    checks.push({
      id: `permissions:${name || 'root'}`,
      status: safe ? 'ok' : 'blocked',
      message: safe ? 'Account-owned private directory accessible.' : 'Missing, non-private, non-owned, symlinked or inaccessible directory.',
      nextStep: 'Administrator must inspect the named installation directory; no recursive chmod or automatic repair.',
    });
  }
  for (const [id, path] of [
    ['config', paths.config],
    ...(release.release && configuration.valid ? [['factory-oauth', join(canonicalRoot, 'credentials', 'chatgpt.json')]] : []),
    ...(configuration.valid
      ? [
          ['githubApp', join(canonicalRoot, configuration.effective.githubApp.privateKeyFile)],
          ...Object.entries(configuration.effective.models).flatMap(([role, model]) =>
            model?.credentialFile ? [[`models.${role}`, join(canonicalRoot, model.credentialFile)]] : [],
          ),
          // The token of a registered MCP server, read only by the agent of a Triager attempt.
          ...configuration.effective.mcpServers.flatMap(server =>
            server.tokenFile ? [[`mcpServers.${server.id}`, join(canonicalRoot, server.tokenFile)]] : [],
          ),
        ]
      : []),
  ]) {
    let safe = false;
    try {
      const info = await lstat(path!);
      await access(path!, constants.R_OK);
      const parent = id === 'config' ? undefined : await lstat(join(canonicalRoot, 'credentials'));
      safe =
        info.isFile() &&
        !info.isSymbolicLink() &&
        info.uid === process.getuid?.() &&
        (info.mode & 0o077) === 0 &&
        (!parent || (parent.isDirectory() && !parent.isSymbolicLink() && parent.uid === process.getuid?.() && (parent.mode & 0o077) === 0));
    } catch {
      /* References are inspected, never read or repaired. */
    }
    checks.push({
      id: id === 'config' ? 'permissions:config.yaml' : `credential-file:${id}`,
      status: safe ? 'ok' : 'blocked',
      message: safe
        ? 'Private regular file reference accessible; content not authenticated.'
        : 'Missing, non-private, non-owned or symlinked file/reference parent.',
      nextStep:
        id === 'factory-oauth'
          ? 'Operator runs `factory login --root <root>` on this host (first human login); doctor never reads or tests the credential.'
          : 'Administrator must provide an account-owned private file under the installation; doctor never reads credential values.',
    });
  }
  // Linux sun_path is 108 bytes including the terminating NUL.
  const socketFits = Buffer.byteLength(paths.socket) <= 107;
  checks.push({
    id: 'socket-path',
    status: socketFits ? 'ok' : 'blocked',
    message: `${Buffer.byteLength(paths.socket)} bytes; Linux pathname limit is 107 bytes. No socket was created.`,
    nextStep: 'Choose a shorter canonical installation root if necessary; relocations require environment/reference validation.',
  });
  // A blocked release is its own top-level result: configuration codes never mask an unusable release.
  const code = release.checks.some(check => check.status === 'blocked')
    ? 'RELEASE_INVALID'
    : !configuration.valid
      ? 'INVALID_CONFIGURATION'
      : checks.some(check => check.status === 'blocked')
        ? 'PREREQUISITES_MISSING'
        : 'RUNTIME_UNQUALIFIED';
  return {
    code,
    scope: 'offline' as const,
    paths,
    versions: { node: process.versions.node, ...versions },
    configuration,
    release: release.release
      ? {
          ...release.release,
          production: {
            id: productionProfile.id,
            sdkProfileId: productionProfile.sdkProfileId,
            model: { providerId: productionProfile.model.providerId, modelId: productionProfile.model.modelId, auth: productionProfile.model.auth },
          },
        }
      : null,
    checks: checks satisfies Diagnostic[],
  };
}
