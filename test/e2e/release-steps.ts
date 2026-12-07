import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { After, Given, Then, When, setDefaultTimeout, setWorldConstructor } from '@cucumber/cucumber';
import { remainingMs } from '../runner/budget.js';
import { releaseBuild } from '../entrypoints/release-fixture.js';

// The steps of the @release features: the Factory of the run's release build, extracted into a root of the scenario's own and run as a
// process. A step observes the Factory only through the text the commands print and the files of the installation and of the process's
// HOME. The process reaches neither `aws`, `ssh` nor `websocat`, and its Daytona API is a closed local port: no network, credential or VM
// is used.

setDefaultTimeout(remainingMs());

class ReleaseWorld {
  work: string | undefined;
  root = '';
  /** The process's environment: a PATH with only what the launcher needs (`dirname`, `node`), and a disposable HOME and XDG_CONFIG_HOME. */
  env: NodeJS.ProcessEnv = {};
  last: { status: number | null; output: string } | undefined;

  factory(args: string[]) {
    const ran = spawnSync(join(this.root, 'factory'), args, { cwd: this.work, encoding: 'utf8', timeout: remainingMs(), env: this.env });
    return { status: ran.status, output: ran.stdout + ran.stderr };
  }
}
setWorldConstructor(ReleaseWorld);

After(async function (this: ReleaseWorld) {
  if (this.work) await rm(this.work, { recursive: true, force: true });
});

Given('uma release da Factory sem assets de guest, extraída numa raiz de instalação nova', async function (this: ReleaseWorld) {
  const { work, output, report } = await releaseBuild();
  this.work = work;
  this.root = join(work, 'installation');
  await mkdir(this.root, { mode: 0o700 });
  const extracted = spawnSync('tar', ['-xpkf', join(output, report.archive), '-C', this.root], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  // The release distributes no guest assets: its build has none to distribute.
  assert.equal(existsSync(join(this.root, 'assets')), false, 'no assets directory in the extracted release');

  // The launcher resolves its root with `dirname` and runs the host `node`: the run's own. Nothing else of the host is on the PATH.
  const bin = join(work, 'bin');
  await mkdir(bin);
  const dirname = (process.env.PATH ?? '/usr/bin:/bin')
    .split(':')
    .map(directory => join(directory, 'dirname'))
    .find(path => existsSync(path));
  assert.ok(dirname, 'dirname on the PATH');
  await symlink(dirname, join(bin, 'dirname'));
  await symlink(process.execPath, join(bin, 'node'));
  this.env = {
    PATH: bin,
    HOME: join(work, 'home'),
    XDG_CONFIG_HOME: join(work, 'xdg-config'),
    LANG: 'C.UTF-8',
    // The Daytona SDK's API endpoint: a port nothing listens on, so a Daytona entry's diagnosis never leaves the host.
    DAYTONA_V2_API_URL: 'http://127.0.0.1:9',
  };
  for (const directory of [this.env.HOME!, this.env.XDG_CONFIG_HOME!]) await mkdir(directory);
});

/** The `models` entry of a role on the Claude Code Harness, with the credential file `factory login --harness claude-code` writes. */
const claudeCode = '{ provider: anthropic, model: claude-sonnet-5-5, harness: claude-code, credentialFile: credentials/claude-code.json }';

Given(/^uma instalação configurada com o adapter de Sandbox `(gondolin|lambda)`$/, function (this: ReleaseWorld, adapter: string) {
  return configured(this, adapter);
});

const daytonaEntry = (concurrency: number) =>
  `  - adapter: daytona\n    concurrency: ${concurrency}\n    schemaVersion: 1\n    installation: acme\n    apiKeyFile: credentials/daytona-api-key\n`;

Given('uma instalação configurada com o adapter de Sandbox `daytona`, sem o arquivo da API key', function (this: ReleaseWorld) {
  return configured(this, 'daytona');
});

Given('uma instalação configurada com 1 Slot no adapter de Sandbox `lambda` e 2 Slots no `daytona`', async function (this: ReleaseWorld) {
  await configured(this, 'lambda+daytona');
  // Synthetic: the diagnosis sends it only to the closed local port of the scenario.
  await writeFile(join(this.root, 'credentials', 'daytona-api-key'), ['dtn', 'synthetic'].join('_'), { mode: 0o600 });
});

// The roles a scenario configured on the Harness Claude Code.
const claudeCodeRoles = new WeakMap<ReleaseWorld, string[]>();
Given(/^uma instalação configurada com (o Builder|os Revisores) no Harness Claude Code$/, async function (this: ReleaseWorld, roles: string) {
  claudeCodeRoles.set(this, roles === 'o Builder' ? ['builder'] : ['standards', 'spec']);
  await configured(this, 'lambda', claudeCodeRoles.get(this));
  // What `factory login --harness claude-code` writes: a subscription token of today, synthetic.
  const token = ['sk', 'ant', 'oat01', 'x'.repeat(40)].join('-');
  const credential = { type: 'subscription-token', value: token, createdAt: new Date().toISOString() };
  await writeFile(join(this.root, 'credentials', 'claude-code.json'), JSON.stringify(credential), { mode: 0o600 });
});

/** `factory setup`, then a config.yaml with the release's model in each role (or Claude Code in `claudeCodeRoles`), and the adapter. */
async function configured(world: ReleaseWorld, adapter: string, claudeCodeRoles: string[] = []) {
  const setup = world.factory(['setup']);
  assert.equal(setup.status, 0, setup.output);
  const path = join(world.root, 'config.yaml');
  const lambda = '  - adapter: lambda\n    concurrency: 1\n    schemaVersion: 1\n    awsProfile: factory\n    installation: acme\n';
  const sandbox = `sandboxes:\n${
    {
      lambda,
      daytona: daytonaEntry(1),
      'lambda+daytona': lambda + daytonaEntry(2),
      gondolin: '  - adapter: gondolin\n    concurrency: 1\n    schemaVersion: 1\n    profile: gondolin-qemu-alpine-dev-v1\n',
    }[adapter]
  }`;
  let configuration = await readFile(path, 'utf8');
  for (const role of claudeCodeRoles) configuration = configuration.replace(`${role}: { provider: null, model: null }`, `${role}: ${claudeCode}`);
  configuration = configuration
    .replaceAll('{ provider: null, model: null }', '{ provider: openai, model: gpt-6-luna }')
    .replace('appId: null', 'appId: 123')
    .replace(/^sandboxes:\n(?: {2}.*\n)+/m, sandbox);
  assert.ok(configuration.includes(sandbox), 'the sandbox section of config.yaml');
  await writeFile(path, configuration);
  // Synthetic: the doctor never reads the key.
  await writeFile(join(world.root, 'credentials', 'github-app.pem'), 'synthetic-never-read', { mode: 0o600 });
}

When(/^o operador roda `factory (setup|doctor)`$/, function (this: ReleaseWorld, command: string) {
  this.last = this.factory([command]);
});

Then('a instalação tem os diretórios privados da Factory', async function (this: ReleaseWorld) {
  assert.equal(this.last?.status, 0, this.last?.output);
  for (const directory of ['credentials', 'data', 'environments', 'run']) {
    const entry = await stat(join(this.root, directory));
    assert.ok(entry.isDirectory(), directory);
    assert.equal(entry.mode & 0o777, 0o700, directory);
  }
  assert.equal((await stat(join(this.root, 'config.yaml'))).mode & 0o777, 0o600, 'config.yaml');
});

Then('nenhuma definição de serviço é criada no host', async function (this: ReleaseWorld) {
  for (const directory of [this.env.HOME!, this.env.XDG_CONFIG_HOME!]) assert.deepEqual(await readdir(directory), [], directory);
  assert.doesNotMatch(this.last!.output, /servi(ce|ço)/i);
});

/** The lines of the doctor's text output. */
const lines = (world: ReleaseWorld) => world.last!.output.split('\n');

Then('o doctor não exige assets de guest', function (this: ReleaseWorld) {
  const output = lines(this);
  assert.ok(
    output.some(line => line.startsWith('release:')),
    this.last!.output,
  );
  assert.deepEqual(
    output.filter(line => /^(release:assets[\w-]*|permissions:assets|guest-assets:[\w-]+):/.test(line)),
    [],
  );
});

// ADR 0017: `gondolin` is no longer an adapter; the generic Sandbox configuration error names the entry, with no dedicated diagnostic.
Then('o doctor recusa o adapter de Sandbox da configuração', function (this: ReleaseWorld) {
  assert.notEqual(this.last!.status, 0, this.last!.output);
  assert.match(this.last!.output, /^SANDBOX_CONFIGURATION_INVALID: sandboxes\.0\.adapter$/m);
  assert.doesNotMatch(this.last!.output, /^release:assets-required:/m);
});

Then('o doctor bloqueia o adapter `daytona` pela falta do arquivo da API key, com o próximo passo', function (this: ReleaseWorld) {
  const output = this.last!.output;
  assert.equal(this.last!.status, 3, output);
  assert.match(output, /^PREREQUISITES_MISSING /m, output);
  assert.match(output, /^daytona-api-key-file: blocked — .* Next: Operator writes the Daytona API key, alone, to credentials\/daytona-api-key /m, output);
});

Then('o doctor aceita a configuração com 1 Slot no `lambda` e 2 Slots no `daytona`', function (this: ReleaseWorld) {
  const output = this.last!.output;
  assert.doesNotMatch(output, /^INVALID_CONFIGURATION |^SANDBOX_CONFIGURATION_INVALID:/m, output);
  assert.match(output, /^Sandboxes: lambda 1 Slot, daytona 2 Slots$/m, output);
  // Each adapter is diagnosed by its own checks; the Daytona key reached only the closed local port.
  assert.match(output, /^daytona-api-key-file: ok — /m, output);
  assert.match(output, /^daytona-api: blocked — The Daytona API did not answer/m, output);
  assert.match(output, /^lambda-/m, output);
});

Then('o doctor dá o Builder no Harness Claude Code como provado', function (this: ReleaseWorld) {
  const output = this.last!.output;
  assert.match(output, /^worker-profile:builder: ok — The Claude Code Harness .* proven by a real acceptance/m, output);
  assert.match(output, /^claude-code-credential:models\.builder: ok — /m, output);
});

Then('o doctor avisa que o Harness Claude Code é aceito e ainda não foi provado', function (this: ReleaseWorld) {
  const output = this.last!.output;
  for (const role of claudeCodeRoles.get(this)!) {
    assert.match(output, new RegExp(`^worker-profile:${role}: unverified — The Claude Code Harness .* accepted and not yet proven`, 'm'), output);
    // Each role's credential is read on its own, offline.
    assert.match(output, new RegExp(`^claude-code-credential:models\\.${role}: ok — `, 'm'), output);
  }
});

// The doctor step of the feature, for the scenario that confirms the running Node.
Then('o doctor confirma que o Node em execução atende à faixa declarada pela Release', function (this: ReleaseWorld) {
  const output = this.last!.output;
  assert.match(output, new RegExp(`^Node: ${process.versions.node}$`, 'm'), output);
  assert.match(output, new RegExp(`^release:node: ok — Node ${process.versions.node} is running; the release requires Node >= `, 'm'), output);
});
