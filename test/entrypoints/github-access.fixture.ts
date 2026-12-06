import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installNativeAppFixture } from './native-app-fixture.js';

// A local executable stands in for gh/GitHub, not for the adapters or issuer.
export async function fixture(t: { after(fn: () => Promise<void>): void }, scenario = 'ok') {
  const root = await mkdtemp(join(tmpdir(), 'factory-gh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await mkdir(join(root, 'run'), { mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(join(root, 'credentials/app.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const executable = join(root, 'gh');
  const ghTraceFile = join(root, 'operational-gh-trace');
  await writeFile(ghTraceFile, '');
  await writeFile(
    executable,
    `#!${process.execPath}
import { verify } from 'node:crypto';
import { appendFileSync } from 'node:fs';
if (process.env.NATIVE_FIXTURE!=='1') appendFileSync(${JSON.stringify(ghTraceFile)}, 'gh api\\n');
const args = process.argv.slice(2);
const scenario=${JSON.stringify(scenario)};
const appToken=process.env.GH_TOKEN ?? '';
if (appToken.split('.').length===3) {
 const [header,payload,signature]=appToken.split('.');
 const claims=JSON.parse(Buffer.from(payload,'base64url'));
 if (claims.iss!=='1' || claims.exp-claims.iat>600 || !verify('RSA-SHA256',Buffer.from(header+'.'+payload),${JSON.stringify(publicKey.export({ type: 'spki', format: 'pem' }))},Buffer.from(signature,'base64url'))) process.exit(12);
}
const endpoint = args.at(-1);
const method = args[args.indexOf('--method') + 1];
if (args[0]!=='api' || !args.includes('--include') || (endpoint.endsWith('/access_tokens') ? method!=='POST' : method!=='GET') ||
 (endpoint.startsWith('/app') ? appToken.split('.').length!==3 : appToken!==(scenario==='opaque-token'?'synthetic-installation-secret._~+/==':'synthetic-installation-secret'))) process.exit(13);
if (endpoint.startsWith('/app') && process.env.NATIVE_FIXTURE!=='1') process.exit(14);
const expected = ['NATIVE_FIXTURE','PATH','LANG','LC_ALL','GH_TOKEN','GH_HOST','GH_CONFIG_DIR','HOME','XDG_CONFIG_HOME','GH_PROMPT_DISABLED','GH_NO_UPDATE_NOTIFIER','GH_NO_EXTENSION_UPDATE_NOTIFIER','NO_COLOR','GH_TELEMETRY'];
if (!process.env.GH_TOKEN || (process.env.GH_CONFIG_DIR && process.env.GH_TELEMETRY!=='0') || Object.keys(process.env).some(k => !expected.includes(k)) || args.some(a => a.includes(process.env.GH_TOKEN)) || !args.includes('X-GitHub-Api-Version: 2026-03-10') || args[args.indexOf('--hostname')+1] !== 'github.com') process.exit(9);
let permissions = ${JSON.stringify(scenario === 'repository' ? { metadata: 'read', contents: 'read', pull_requests: 'write', checks: 'read', statuses: 'read', actions: 'read', administration: 'read' } : { metadata: 'read', issues: 'write' })};
const installedRepositories = [
 {id:3,full_name:'acme/project',owner:{login:'acme'}},
 {id:4,full_name:'acme/other',owner:{login:'acme'}},
];
let body, status=200, headers='';
if (endpoint === '/app') body = {id:1};
else if (endpoint === '/app/installations/2') body = {id:2, app_id:1, account:{login:'acme'}, suspended_at:null, permissions:{...permissions,contents:'write',pull_requests:'write',checks:'read',statuses:'read',actions:'read',administration:'read'}};
else if (endpoint === '/app/installations/2/access_tokens' && method === 'POST') {
 let input=''; for await (const data of process.stdin) input+=data;
 const request=JSON.parse(input);
 if (${JSON.stringify(scenario)} === 'controller' && !request.permissions.issues) permissions={metadata:'read',contents:'read',pull_requests:'write',checks:'read',statuses:'read',actions:'read',administration:'read'};
 // https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app
 // Official REST contract: repositories (names) or repository_ids, never repository_names.
 // This security fixture deliberately rejects omitted selectors rather than minting the installation ceiling.
 if (Object.keys(request).some(key => !['repositories','repository_ids','permissions'].includes(key)) ||
     (request.repositories === undefined) === (request.repository_ids === undefined) ||
     JSON.stringify(request.permissions)!==JSON.stringify(permissions)) process.exit(10);
 const selector=request.repositories ?? request.repository_ids;
 if (!Array.isArray(selector) || selector.length===0 || selector.some(value => request.repositories !== undefined ? typeof value!=='string' : !Number.isSafeInteger(value))) process.exit(10);
 const repositories=installedRepositories.filter(repo => selector.includes(request.repositories !== undefined ? repo.full_name.split('/')[1] : repo.id));
 if (repositories.length!==selector.length) process.exit(10);
 body={token:'synthetic-installation-secret', expires_at:new Date(Date.now()+3600000).toISOString(),permissions,repositories};
 status=201;
} else if (endpoint === '/repos/acme/project') body={id:3,full_name:'acme/project',owner:{login:'acme'}};
else if (endpoint === '/repos/acme/project/branches/main') body={name:'main',commit:{sha:'a'.repeat(40)}};
else if (endpoint.startsWith('/repos/acme/project/issues/1/dependencies/blocked_by') && ${JSON.stringify(scenario)} === 'dependency-denied') {status=403;body={message:'synthetic-installation-secret'};}
else if (endpoint.startsWith('/repos/acme/project/issues?') && ${JSON.stringify(scenario)} === 'dependency-denied') body=[{id:4,number:1,repository_url:'https://api.github.com/repos/acme/project'}];
else if (endpoint.startsWith('/repos/acme/project/issues')) body=[];
else process.exit(11);
if (scenario==='opaque-token' && endpoint.endsWith('/access_tokens')) body.token='synthetic-installation-secret._~+/==';
if (scenario==='missing-rights' && endpoint==='/app/installations/2') {delete body.permissions.checks; delete body.permissions.statuses; delete body.permissions.actions; delete body.permissions.administration;}
if (scenario==='rate-limit' && endpoint.includes('/issues')) {status=403;headers='retry-after: 37\\r\\nx-ratelimit-remaining: 0\\r\\n';body={message:'synthetic-installation-secret'};}
if (scenario==='token-trailing-lf' && endpoint.endsWith('/access_tokens')) body.token='synthetic-installation-secret\\n';
if (scenario==='bad-payload' && endpoint.includes('/issues')) body=[{id:1}];
if (scenario==='denied' && endpoint.includes('/issues')) {status=403; body={message:'synthetic-installation-secret'};}
process.stdout.write('HTTP/2.0 '+status+' Test\\r\\nx-github-api-version-selected: 2026-03-10\\r\\n'+headers+'\\r\\n'+JSON.stringify(body));
process.exit(status>=200&&status<300?0:1);
`,
    { mode: 0o700 },
  );
  const preload = join(root, 'native-fixture.mjs');
  await writeFile(
    preload,
    `import { installNativeAppFixture } from ${JSON.stringify(pathToFileURL(resolve('dist/test/entrypoints/native-app-fixture.js')).href)}; installNativeAppFixture(${JSON.stringify(executable)},${JSON.stringify(scenario)});`,
  );
  await writeFile(
    join(root, 'flock'),
    `#!${process.execPath}
import { spawn } from 'node:child_process';
const args=process.argv.slice(2); args.splice(7,0,'--import',${JSON.stringify(preload)});
const child=spawn('/usr/bin/flock',args,{stdio:'inherit'});
process.on('SIGTERM',()=>child.kill('SIGTERM')); process.on('SIGINT',()=>child.kill('SIGINT'));
child.on('exit',code=>{process.exitCode=code??1;});
`,
    { mode: 0o700 },
  );
  const restore = installNativeAppFixture(executable, scenario);
  t.after(async () => {
    restore();
  });
  return { root, executable, native: restore.observation, ghTrace: () => readFile(ghTraceFile, 'utf8') };
}
