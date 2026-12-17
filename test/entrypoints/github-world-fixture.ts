// Synthetic GitHub boundary for the tests: a world that answers the `gh` invocations of the GitHub access (and, through
// installNativeAppFixture, the App HTTPS endpoints) inside the test process by default, or through a local executable that stands in
// for gh when a test asks for the server. Never used with real credentials, never connects to a network, and is not evidence of the
// real GitHub boundary.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { request, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GhPort } from '../../src/platform/github/index.js';
import { appKeys, installNativeAppFixture } from './native-app-fixture.js';

export type WorldIssue = {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  state_reason: string | null;
  labels: { id: number; name: string }[];
  user: { id: number; login: string; type: string };
  pull_request?: object;
  /** Served as is (ticket 53: moved by every comment; the Factory never reads it). */
  updated_at?: string;
  comments?: number;
  /** Issue timeline events served at /issues/{n}/timeline (paginated). */
  timeline?: object[];
  /** Owning repository (default acme/project). Issue ids stay globally unique across repositories, like GitHub. */
  repository?: string;
  /** Native blocked_by edges served at /issues/{n}/dependencies/blocked_by (paginated) as full issue objects of the targets. */
  blocked_by?: { repository?: string; number: number }[];
  /** GitHub's count of the issue's sub-issues, served as is (default: none); null stands for a summary GitHub did not give. */
  sub_issues_summary?: { total: number; completed: number; percent_completed: number } | null;
  /** Served as is instead of the one counted from `blocked_by`; null stands for a summary GitHub did not give. */
  issue_dependencies_summary?: unknown;
};
export type WorldPull = {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  merged_at: string | null;
  head: { ref: string; sha?: string; repo: { id: number } | null };
  user: { id: number; login: string; type: string };
  /** Ticket 14 (defaults: not draft, base main, head sha 'c'*40). */
  draft?: boolean;
  base?: { ref: string };
  /** GitHub's mergeability of the pull request as it is (default: mergeable, `clean`); `false` reports a conflict with the base (`dirty`). */
  mergeable?: boolean;
  /** The `commit_id` the issue's `merged` event reports once this pull request is merged (default `'e'.repeat(40)`). A merged pull
   * request does not carry `merge_commit_sha` itself in the API version the factory reads: GitHub reports it on the issue's event. */
  mergedCommit?: string;
  /** Submitted reviews served at /pulls/{n}/reviews (html_url computed when absent). */
  reviews?: object[];
  /** Inline review comments served at /pulls/{n}/comments. */
  reviewComments?: object[];
  /** the pull request's timeline events served at /issues/{n}/timeline (paginated). */
  timeline?: object[];
  /** Labels of the pull request (`labels` of the pull payload; absent = none). */
  labels?: { id: number; name: string }[];
};
/** Issue comment as GitHub REST returns it (html_url/performed_via_github_app computed by the fixture when absent). */
export type WorldComment = {
  id: number;
  issue: number;
  repository?: string;
  node_id?: string;
  body: string | null;
  user: { id: number; login: string; type: string };
  created_at?: string;
  updated_at?: string;
  performed_via_github_app?: { id: number } | null;
  /** GitHub's association of the author with the repository (absent in the payload when not given). */
  author_association?: string;
  html_url?: string;
};
/** One entry of a fixture `.factory/` directory: a file's text, a symlink to a target, or a submodule. */
export type WorldFactoryEntry = string | { symlink: string } | { submodule: true };
/** The `.factory/` directory every fixture repository serves unless `factoryDirectories` says otherwise. */
export const defaultFactoryDirectory: Record<string, WorldFactoryEntry> = { Dockerfile: 'FROM docker.io/library/eclipse-temurin:25-jdk\n' };
export type World = {
  /** The `.factory/` directory per repository name (path relative to it → entry; null = absent: 404), served by the contents API at
   * ?ref=<commit>; default `defaultFactoryDirectory`. */
  factoryDirectories?: Record<string, Record<string, WorldFactoryEntry> | null>;
  /** The text of factory.yaml at the root of a repository, per commit, served by the contents API at ?ref=<that commit> (absent = 404). */
  definitionFiles?: Record<string, string>;
  /** The `.factory/` directory per repository name and commit, served at ?ref=<that commit> before `factoryDirectories` (null = absent). */
  factoryDirectoriesAt?: Record<string, Record<string, Record<string, WorldFactoryEntry> | null>>;
  issues: WorldIssue[];
  /** Issue comments served at /issues/{n}/comments (GET paginated, POST appends one created by the App bot). */
  comments?: WorldComment[];
  /** POST /issues/{n}/comments: answer with this status; `created` decides whether the comment was created anyway (ambiguous 5xx). */
  postFault?: { status: number; created: boolean; headers?: Record<string, string> };
  /** Repository labels served at /labels (default: the standard labels, without the Retro label). */
  labels?: { id?: number; name: string; color?: string }[];
  /** POST /labels of these names answers 422 already_exists after creating the label, as another write creating it in between would. */
  labelRaces?: string[];
  /** POST /labels of these names answers 422 with a validation error other than already_exists (an invalid name), creating nothing. */
  labelRefusals?: string[];
  /** Outcomes of POST /issues consumed one per creation; `created` decides whether the issue was created anyway (ambiguous 5xx). */
  issueFaults?: { status: number; created: boolean }[];
  /** The label and closing writes answer with this status; `applied` decides whether the change happened anyway. */
  triageFault?: { status: number; applied: boolean };
  /** The pull request label write answers with this status; `applied` decides whether the label changed anyway. */
  gateLabelFault?: { status: number; applied: boolean };
  /** Status of DELETE /installation/token (default 204). */
  revokeFault?: number;
  pulls: WorldPull[];
  /** Ticket 14: branch tips of acme/project (`refs/heads/<name>` → commit sha), served at /git/matching-refs/heads/<prefix>.
   * POST /git/refs (contents:write) adds one; POST /pulls (pull_requests:write) creates a pull request authored by the App bot. */
  refs?: Record<string, string>;
  /** v2 ticket 12: loss marker refs of acme/project (FULL name `refs/factory/lost/<work>/<boot>` → sha), served at
   * /git/matching-refs/factory/<prefix> and deletable by the same atomic `updateRefs` as a branch. */
  factoryRefs?: Record<string, string>;
  /** Visual evidence: the tree of a commit (sha → entries), served at /git/trees/<sha> (absent = 404). */
  trees?: Record<string, { path: string; mode: string; type: string; size?: number }[]>;
  /** POST /pulls: answer with this status; `created` decides whether the pull request was created anyway (ambiguous 5xx). */
  pullFault?: { status: number; created: boolean };
  /** Ticket 14: tags of acme/project (name → sha) served at /git/matching-refs/tags. */
  tags?: Record<string, string>;
  /** Ticket 14: rules applying to a branch (/rules/branches/<b>), rulesets by id (/rulesets/<id>) and classic protection (/branches/<b>/protection; absent = 404). */
  /** Ticket 21 review: push activity by ref (`refs/heads/x`), served at GET /activity?ref=. */
  activity?: Record<string, object[]>;
  branchRules?: Record<string, { type: string; ruleset_id?: number }[]>;
  rulesets?: Record<string, { enforcement: string; current_user_can_bypass?: string }>;
  classicProtection?: Record<string, object>;
  /** Ticket 14: the App slug served by GET /app (default factory-app) and whether its bot user exists. */
  appSlug?: string;
  pageSize?: number;
  /** endpoint substring → synthetic failure. */
  faults?: Record<string, { status: number; headers?: Record<string, string>; /** Raw (possibly non-JSON) body. */ body?: string }>;
  /** Make every successful operational response report an exhausted rate limit until reset. */
  exhaustRateLimit?: boolean;
  /** The installation's rate limit, reported on every operational answer; each request answered other than 304 spends one. */
  rateLimit?: { limit: number; remaining: number; /** Epoch seconds. */ reset: number };
  /** GET answers carry an ETag, and a request whose If-None-Match holds it is answered 304 without a body. */
  etags?: boolean;
  /** Repositories and their App installations (default: acme/project id 3, installation 2). Owner = installation account. */
  repositories?: { name: string; id: number; installation: number; private?: boolean }[];
  /** Synthetic clock offset (seconds) of the fake GitHub, so tests that mock the controller Date see consistent token expiries. */
  clockOffsetSeconds?: number;
  /** Lifetime (seconds) of issued installation tokens (default 3600, like GitHub). */
  tokenLifetimeSeconds?: number;
  /** Endpoint substrings whose request fails at the transport (no response at all: outcome unknown to the caller). */
  transportFailures?: string[];
  /** The stacks API per repository name, GET /stacks (default: stacks offered, none created; null = not offered: 404). */
  stacks?: Record<string, object[] | null>;
  /** Pull requests queued for merge: an unstack leaves them on their stack (422 when it would leave every one). */
  mergeQueue?: number[];
  /** Ticket 15: required-checks world of acme/project (read-only GET endpoints). */
  checks?: ChecksWorld;
  /** The merge methods the repository's own settings allow, served with GET /repos/{owner}/{repo} (default: all three) ONLY to a token whose
   * grant has contents:write, as GitHub does; null = nobody is served them. A read-only grant gets the repository without the fields. */
  mergeSettings?: { allow_merge_commit: boolean; allow_squash_merge: boolean; allow_rebase_merge: boolean } | null;
  /** Ticket 16: POST graphql (draft mutations): answer with this status / GraphQL `errors`; `applied` decides whether the flag changed anyway;
   * `nodeId` reports another node in a success payload. */
  graphqlFault?: { status: number; errors?: object[]; applied: boolean; nodeId?: string };
  /** The installation's Workflows permission (default: none, as the App of most repositories). */
  workflows?: 'read' | 'write';
};
/**
 * Ticket 15 (read-only): `GET /pulls/{n}` (the `pulls` entry + `details`), `GET /branches/{b}` (`branches`), `GET /branches/{b}/protection/
 * required_status_checks` (`requiredStatusChecks`, absent = 404), `GET /rules/branches/{b}` (`rules`, paginated), `GET /commits/{sha}/check-runs`
 * (`checkRuns`, paginated object pages with `total_count`), `GET /commits/{sha}/statuses` (`statuses`, paginated) and `GET /compare/{a}...{b}`.
 */
export type ChecksWorld = {
  /** Absent for a pull request: it is served as it is in `pulls` (head sha, base ref, draft). */
  details?: Record<
    number,
    {
      head_sha: string;
      base_ref?: string | undefined;
      base_sha?: string;
      draft?: boolean | undefined;
      merged?: boolean;
      mergeable?: boolean | null;
      mergeable_state?: string;
      /** Whether GitHub can replay the branch onto the base (default: mirrors `mergeable`; `null` = still computing). */
      rebaseable?: boolean | null;
      merge_commit_sha?: string | null;
      /** From the `afterReads`-th read of this pull request on, it reports this head (a push during the collection). */
      change?: { afterReads: number; head_sha: string };
    }
  >;
  branches?: Record<string, { sha: string; protected: boolean; protection?: object }>;
  requiredStatusChecks?: Record<string, object>;
  rules?: Record<string, object[]>;
  /** From the `afterReads`-th read of a branch's rules on, these rules are served (a ruleset change during the collection). */
  rulesChange?: { afterReads: number; rules: Record<string, object[]> };
  checkRuns?: Record<string, object[]>;
  /** Added to the reported total_count of check-run pages (a listing GitHub truncated or that changed between pages). */
  checkRunsTotalOffset?: number;
  statuses?: Record<string, object[]>;
  /** Ticket 21: also the commit/file lists of a divergence comparison (`total_commits`, `commits`, `files`). */
  compare?: Record<string, { status: string; ahead_by: number; behind_by: number } & Record<string, unknown>>;
  /** Internal counter of pull request reads (written by the fixture). */
  reads?: Record<string, number>;
};
/** A check run as GitHub REST returns it (ticket 15 fixtures). */
export function checkRun(id: number, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name,
    head_sha: 'd'.repeat(40),
    status: 'completed',
    conclusion: 'success',
    started_at: `2026-11-14T10:${String(id % 60).padStart(2, '0')}:00Z`,
    completed_at: '2026-11-14T11:00:00Z',
    app: { id: 15368, slug: 'github-actions' },
    check_suite: { id: 500 },
    html_url: `https://github.com/acme/project/runs/${id}`,
    ...overrides,
  };
}
/** A commit status as GitHub REST returns it (ticket 15 fixtures). */
export function commitStatus(id: number, context: string, state: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    context,
    state,
    creator: { id: 77, login: 'ci-bot[bot]', type: 'Bot' },
    created_at: `2026-11-14T10:${String(id % 60).padStart(2, '0')}:00Z`,
    updated_at: '2026-11-14T10:59:00Z',
    target_url: `https://ci.example/${id}`,
    ...overrides,
  };
}
/** The repository labels of the world unless a test says otherwise: the standard ones, without `factory:retro`. */
export const defaultRepoLabels = [
  { id: 55, name: 'ready-for-agent', color: '0e8a16' },
  { id: 56, name: 'needs-triage', color: 'ededed' },
  { id: 57, name: 'needs-info', color: 'ededed' },
  { id: 58, name: 'ready-for-human', color: 'ededed' },
  { id: 59, name: 'wontfix', color: 'ededed' },
  { id: 60, name: 'bug', color: 'd73a4a' },
  { id: 61, name: 'enhancement', color: 'a2eeef' },
];

/** `sequence`: the issuance number of an access_tokens POST; `grant`: the issuance number of the installation token a request used. */
export type TraceEntry = {
  method: string;
  endpoint: string;
  credential: 'app-jwt' | 'installation';
  /** Answered 304 to a conditional request (worlds with `etags`). */
  notModified?: boolean;
  permissions?: Record<string, string>;
  body?: string;
  /** The JSON body of a label or closing write. */
  request?: object;
  /** The repository name an issued grant was scoped to. */
  repository?: string;
  sequence?: number;
  grant?: number;
};

export function issue(number: number, overrides: Partial<WorldIssue> = {}): WorldIssue {
  return {
    id: 7000 + number,
    node_id: `I_node${number}`,
    number,
    title: `Ticket ${number}`,
    body: `SPEC-BODY-${number} must never be captured`,
    state: 'open',
    state_reason: null,
    labels: [{ id: 55, name: 'ready-for-agent' }],
    user: { id: 9, login: 'human', type: 'User' },
    ...overrides,
  };
}
export function pull(number: number, overrides: Partial<WorldPull> = {}): WorldPull {
  return {
    id: 9000 + number,
    node_id: `PR_node${number}`,
    number,
    title: `Change ${number}`,
    body: null,
    state: 'open',
    merged_at: null,
    head: { ref: `human/change-${number}`, repo: { id: 3 } },
    user: { id: 10, login: 'someone', type: 'User' },
    ...overrides,
  };
}

type Cleanup = { after(fn: () => Promise<void> | void): void };
type WorldHandle = ReturnType<typeof worldHandle>;

/** A world that answers inside the test process, through its in-process port `gh` (also the App's native calls): no server, no process. */
export function githubWorld(t: Cleanup, initial: World, scenario = 'world') {
  return startWorld(t, initial, scenario, 'port');
}

/**
 * The same world served by one process to its `executable`, without a port: for a test that starts the factory as a process, or that
 * proves the executable itself.
 */
export function githubWorldServer(t: Cleanup, initial: World, scenario = 'world') {
  return startWorld(t, initial, scenario, 'server');
}

function startWorld(t: Cleanup, initial: World, scenario: string, mode: 'port'): Promise<WorldHandle & { gh: GhPort }>;
function startWorld(t: Cleanup, initial: World, scenario: string, mode: 'server'): Promise<WorldHandle>;
async function startWorld(t: Cleanup, initial: World, scenario: string, mode: 'port' | 'server'): Promise<WorldHandle> {
  const root = await mkdtemp(join(tmpdir(), 'factory-gh-world-'));
  // The processes serving the world stop before its directory goes (closeWorld). The Controls whose access was composed over this root
  // write into it — a draft directory under its `run/` per GitHub operation, requests through its socket — and the test stops them in a
  // hook registered before this one, so the directory goes last, once its last writer has stopped.
  let stopServing: () => Promise<void> | void = () => {};
  t.after(() => closeWorld(stopServing, () => rm(root, { recursive: true, force: true })));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await mkdir(join(root, 'run'), { mode: 0o700 });
  const { privateKey } = appKeys();
  await writeFile(join(root, 'credentials/app.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const worldFile = join(root, 'world.json');
  const traceFile = join(root, 'trace.jsonl');
  await writeFile(worldFile, JSON.stringify(initial));
  await writeFile(traceFile, '');
  const issuedFile = join(root, 'issued.jsonl');
  const revokedFile = join(root, 'revoked.jsonl');
  const executable = join(root, 'gh');
  // Every read-modify-write of world.json (each gh request, and the test's update) runs in turn in the request queue of the world's
  // server, and every write is an atomic rename: otherwise a request that read the world before the test's update and saved after
  // it loses the update (observed: the operator's /factory answer vanished under load and the journey waited forever). App (JWT)
  // requests only read the world and are issued by the in-process native fixture through spawnSync, which stops the event loop of
  // the test that may be holding a turn: the server answers them at once, outside the queue.
  const standIn = join(root, 'gh-world-stand-in');
  const socket = join(root, 'gh.sock');
  // The suite issues thousands of gh requests, and a node process per request was most of the composed journeys' time: gh only
  // forwards its arguments, environment (less the shell's own PWD, OLDPWD and SHLVL, which the stand-in would refuse) and input
  // to the world's server, then prints the stand-in's output and exits with its code. An App request carries its body on stdin
  // without naming it in the arguments.
  await writeFile(
    executable,
    `#!/bin/sh
input=false; [ "$NATIVE_FIXTURE" = 1 ] && input=true; for argument; do [ "$argument" = --input ] && input=true; done
response=$({ printf '%s\\0' "$#" "$@"; /usr/bin/env -0 -u PWD -u OLDPWD -u SHLVL -u _; printf '\\0'; if $input; then cat; fi; } |
  /usr/bin/curl --silent --unix-socket ${JSON.stringify(socket)} --data-binary @- http://gh-world/) || exit 2
output=\${response#*"
"}
printf '%s' "\${output%.}"
exit "\${response%%"
"*}"
`,
    { mode: 0o700 },
  );
  const standInImports = `import { readFileSync, appendFileSync, writeFileSync, renameSync } from 'node:fs';`;
  const standInBody = `
  const saveWorld = value => { const temporary = ${JSON.stringify(worldFile)} + '.' + process.pid; writeFileSync(temporary, JSON.stringify(value)); renameSync(temporary, ${JSON.stringify(worldFile)}); };
  const args = process.argv.slice(2);
  const endpoint = args.at(-1);
  const method = args[args.indexOf('--method') + 1];
  const token = process.env.GH_TOKEN ?? '';
  const app = token.split('.').length === 3;
  const native = process.env.NATIVE_FIXTURE === '1'; // App HTTPS stand-in only.
  if (args[0] !== 'api' || !args.includes('--include') || !args.includes('X-GitHub-Api-Version: 2026-03-10') || args[args.indexOf('--hostname') + 1] !== 'github.com') process.exit(9);
  if (app !== endpoint.startsWith('/app') || (app && !native)) process.exit(13);
  const allowedEnv = ['NATIVE_FIXTURE','PATH','LANG','LC_ALL','GH_TOKEN','GH_HOST','GH_CONFIG_DIR','HOME','XDG_CONFIG_HOME','GH_PROMPT_DISABLED','GH_NO_UPDATE_NOTIFIER','GH_NO_EXTENSION_UPDATE_NOTIFIER','NO_COLOR','GH_TELEMETRY'];
  // An isolated configuration directory is the Factory's own: gh must not write telemetry state into it.
  if (process.env.GH_CONFIG_DIR && process.env.GH_TELEMETRY !== '0') process.exit(9);
  if (Object.keys(process.env).some(k => !allowedEnv.includes(k)) || args.some(a => token && a.includes(token))) process.exit(9);
  if (!app && !token.startsWith('synthetic-installation-secret-')) process.exit(13);
  const world = JSON.parse(readFileSync(${JSON.stringify(worldFile)}, 'utf8'));
  const now = Date.now() + (world.clockOffsetSeconds ?? 0) * 1000;
  if ((world.transportFailures ?? []).some(fragment => endpoint.includes(fragment))) process.exit(2);
  // Installation tokens stop working once revoked (DELETE /installation/token) or expired, as on GitHub.
  const lines = file => { try { return readFileSync(file, 'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };
  const issuedFile = ${JSON.stringify(issuedFile)};
  const revokedFile = ${JSON.stringify(revokedFile)};
  const known = lines(issuedFile).find(entry => entry.token === token);
  if (!app && token && (lines(revokedFile).some(entry => entry.token === token) || (known && Date.parse(known.expiresAt) <= now))) {
  process.stdout.write('HTTP/2.0 401 Test\\r\\nx-github-api-version-selected: 2026-03-10\\r\\n\\r\\n{"message":"Bad credentials"}');
  appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ method, endpoint, credential: 'installation', status: 401 }) + '\\n');
  process.exit(1);
  }
  const ceiling = { metadata: 'read', issues: 'write', contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read', actions: 'read', administration: 'read', ...(world.workflows ? { workflows: world.workflows } : {}) };
  const repositories = world.repositories ?? [{ name: 'acme/project', id: 3, installation: 2 }];
  const repoByName = name => repositories.find(r => r.name.toLowerCase() === String(name).toLowerCase());
  let body, raw, status = 200, headers = '';
  const trace = { method, endpoint, credential: app ? 'app-jwt' : 'installation', ...(!app && token ? { grant: Number(token.split('-')[3]) } : {}) };
  let graphqlErrors = false;
  const url = new URL(endpoint, 'https://api.github.com');
  // GitHub names are case-insensitive and may be addressed by numeric id.
  let path = url.pathname.replace(/^\\/repositories\\/(\\d+)(?=\\/|$)/, (all, id) => { const r = repositories.find(r => r.id === Number(id)); return r ? '/repos/' + r.name : all; }).toLowerCase();
  const match = /^\\/repos\\/([^/]+\\/[^/]+)(\\/.*)?$/.exec(path);
  const repo = match ? repoByName(match[1]) : undefined;
  const rest = match ? match[2] ?? '' : '';
  if (!app && repo && token.split('-').at(-1) !== 'r' + repo.id) { // installation tokens are scoped to one repository
  process.stdout.write('HTTP/2.0 404 Test\\r\\nx-github-api-version-selected: 2026-03-10\\r\\n\\r\\n{"message":"Not Found"}');
  appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ ...trace, status: 404 }) + '\\n');
  process.exit(1);
  }
  // The writes of a Triage publication (a label added or removed by relative operation, the closing of an issue).
  const stackWrite = method === 'POST' && /^\\/stacks(\\/\\d+\\/(add|unstack))?$/.test(rest);
  const labelWrite = (method === 'POST' && /^\\/issues\\/\\d+\\/labels$/.test(rest)) || (method === 'DELETE' && /^\\/issues\\/\\d+\\/labels\\/[^/]+$/.test(rest));
  const triageWrite = labelWrite || (method === 'PATCH' && /^\\/issues\\/\\d+$/.test(rest));
  // A pull request is an issue too; its labels are written under a pull_requests:write grant, not an issues:write one.
  const pullLabelWrite = labelWrite && world.pulls.some(p => p.number === Number(rest.split('/')[2]));
  const retroWrite = (method === 'POST' && rest === '/issues') || (method === 'POST' && rest === '/labels');
  const issuesOf = r => world.issues.filter(i => (i.repository ?? 'acme/project').toLowerCase() === r.name.toLowerCase());
  const repoLabels = () => (world.labels ?? ${JSON.stringify(defaultRepoLabels)});
  const shape = i => {
  const r = repoByName(i.repository ?? 'acme/project');
  const { repository, blocked_by, timeline, issue_dependencies_summary: given, ...plain } = i;
  const targets = (blocked_by ?? []).map(edge => world.issues.find(t => t.number === edge.number && (t.repository ?? 'acme/project').toLowerCase() === (edge.repository ?? 'acme/project').toLowerCase())).filter(Boolean);
  const summary = { blocked_by: targets.filter(t => t.state === 'open').length, blocking: 0, total_blocked_by: targets.length, total_blocking: 0 };
  return { sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 }, ...plain, repository_url: 'https://api.github.com/repos/' + r.name, html_url: 'https://github.com/' + r.name + '/issues/' + i.number,
    ...(given === null ? {} : { issue_dependencies_summary: given === undefined ? summary : given }) };
  };
  // A pull request as GitHub's listing and its read by number show it.
  const listedPull = p => ({ draft: false, labels: [], ...p, head: { sha: 'c'.repeat(40), ...p.head }, html_url: 'https://github.com/acme/project/pull/' + p.number,
    base: { ref: p.base?.ref ?? 'main', repo: { id: 3 } } });
  // A cursor listing (as GitHub pages the push activity) keeps page=1 and moves an opaque after= cursor.
  function page(items, cursor = false) {
  // The page size the listing asked for (1..100, as GitHub accepts), unless the world pages smaller to exercise paging.
  const asked = Number(url.searchParams.get('per_page'));
  if (!Number.isInteger(asked) || asked < 1 || asked > 100) process.exit(15);
  const size = world.pageSize ?? asked;
  const number = cursor ? Number(url.searchParams.get('after') ?? '0') / size + 1 : Number(url.searchParams.get('page') ?? '1');
  const slice = items.slice((number - 1) * size, number * size);
  if (number * size < items.length) {
    const next = new URL('https://api.github.com/repositories/' + repo.id + rest);
    for (const [key, value] of url.searchParams) next.searchParams.set(key, value);
    if (cursor) next.searchParams.set('after', String(number * size));
    else next.searchParams.set('page', String(number + 1));
    headers += 'link: <' + next.href + '>; rel="next"\\r\\n';
  }
  return slice;
  }
  const installation = Number(/^\\/app\\/installations\\/(\\d+)/.exec(endpoint)?.[1] ?? NaN);
  const owned = repositories.filter(r => r.installation === installation);
  if (endpoint === '/app' && method === 'GET') body = { id: 1, slug: world.appSlug ?? 'factory-app' };
  else if (!app && method === 'GET' && /^\\/users\\/[^/]+$/.test(url.pathname)) {
    const login = decodeURIComponent(url.pathname.slice(7));
    if (login === (world.appSlug ?? 'factory-app') + '[bot]') body = { login, id: 41898282, type: 'Bot' };
    else { status = 404; body = { message: 'Not Found' }; }
  }
  else if (/^\\/app\\/installations\\/\\d+$/.test(endpoint) && method === 'GET' && owned.length) body = { id: installation, app_id: 1, account: { login: owned[0].name.split('/')[0] }, suspended_at: null, permissions: ceiling };
  else if (/^\\/app\\/installations\\/\\d+\\/access_tokens$/.test(endpoint) && method === 'POST' && owned.length) {
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  const target = owned.find(r => request.repositories?.length === 1 && r.name.split('/')[1].toLowerCase() === String(request.repositories[0]).toLowerCase());
  if (Object.keys(request).sort().join() !== 'permissions,repositories' || !target) process.exit(10);
  for (const [name, level] of Object.entries(request.permissions)) if (!ceiling[name] || (level === 'write' && ceiling[name] !== 'write')) process.exit(10);
  trace.permissions = request.permissions;
  trace.repository = target.name;
  const sequence = lines(issuedFile).length + 1;
  trace.sequence = sequence;
  body = { token: 'synthetic-installation-secret-' + sequence + '-r' + target.id, expires_at: new Date(now + (world.tokenLifetimeSeconds ?? 3600) * 1000).toISOString(), permissions: request.permissions,
    repositories: [{ id: target.id, full_name: target.name, owner: { login: target.name.split('/')[0] } }] };
  appendFileSync(issuedFile, JSON.stringify({ token: body.token, expiresAt: body.expires_at, permissions: request.permissions }) + '\\n');
  status = 201;
  } else if (endpoint === '/installation/token' && method === 'DELETE' && !app) {
  // Self-revocation of the installation token used for the request: 204, no body; the token is invalid afterwards (a fault prevents it).
  status = world.revokeFault ?? 204; raw = '';
  if (status === 204 && !Object.keys(world.faults ?? {}).some(fragment => endpoint.includes(fragment))) appendFileSync(revokedFile, JSON.stringify({ token }) + '\\n');
  } else if (endpoint === 'graphql' && method === 'POST' && !app) {
  // Ticket 16: the two draft mutations of a pull request of the token's repository, nothing else (any other GraphQL document exits 22).
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  trace.body = input;
  const field = /^mutation\\(\\$id: ID!, \\$cid: String\\) \\{ (markPullRequestReadyForReview|convertPullRequestToDraft)\\(input: \\{pullRequestId: \\$id, clientMutationId: \\$cid\\}\\) \\{ clientMutationId pullRequest \\{ id number isDraft headRefOid \\} \\} \\}$/.exec(request.query ?? '')?.[1];
  if (!field || Object.keys(request).sort().join() !== 'query,variables' || Object.keys(request.variables ?? {}).sort().join() !== 'cid,id') process.exit(22);
  const target = world.pulls.find(p => p.node_id === request.variables.id && token.split('-').at(-1) === 'r3');
  const granted = known?.permissions ?? {};
  // As on the real service: a private repository needs Contents W for the two draft/ready mutations, a public one implies the read, and
  // the grant's repository is the one its token was minted for. Pull requests W alone, and with Contents R, are refused there as FORBIDDEN.
  const privateRepository = repositories.find(r => token.split('-').at(-1) === 'r' + r.id)?.private === true;
  const fault = world.graphqlFault;
  const draft = field === 'convertPullRequestToDraft';
  const apply = () => { target.draft = draft; const detail = world.checks?.details?.[target.number]; if (detail) detail.draft = draft; saveWorld(world); };
  if (!target) { graphqlErrors = true; body = { data: { [field]: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }] }; }
  else if (granted.pull_requests !== 'write' || (privateRepository && granted.contents !== 'write')) { graphqlErrors = true; body = { data: { [field]: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] }; }
  else if (fault) {
    if (fault.applied) apply();
    status = fault.status;
    if (fault.errors) { graphqlErrors = true; body = { data: { [field]: null }, errors: fault.errors }; }
    else body = status === 200 ? { data: { [field]: { clientMutationId: request.variables.cid, pullRequest: { id: fault.nodeId ?? target.node_id, number: target.number, isDraft: draft, headRefOid: target.head.sha ?? 'c'.repeat(40) } } } } : { message: 'synthetic' };
  } else { apply(); body = { data: { [field]: { clientMutationId: request.variables.cid, pullRequest: { id: target.node_id, number: target.number, isDraft: draft, headRefOid: target.head.sha ?? 'c'.repeat(40) } } } }; }
  } else if (endpoint === '/graphql' && method === 'POST' && !app) {
  // Ticket 17 (journey, ticket 18): the atomic conditional deletion of ONE branch ref (updateRefs, beforeOid, afterOid zero, no force) of the
  // token's repository under a contents:write grant; any other document exits 23. A ref not at beforeOid changes nothing (GitHub semantics).
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  trace.body = input;
  const update = request.variables?.refUpdates?.[0];
  if (!/^mutation\\(\\$repositoryId: ID!, \\$refUpdates: \\[RefUpdate!\\]!\\) \\{ updateRefs\\(/.test(request.query ?? '') || request.variables.refUpdates.length !== 1 ||
    update.afterOid !== '0'.repeat(40) || update.force !== false || !/^refs\\/(heads\\/.|factory\\/lost\\/[0-9a-f-]{36}\\/boot-[0-9a-f-]{36}$)/.test(update.name)) process.exit(23);
  const target = repositories.find(r => 'R_' + r.id === request.variables.repositoryId && token.split('-').at(-1) === 'r' + r.id);
  const granted = known?.permissions ?? {};
  const marker = update.name.startsWith('refs/factory/');
  const branch = marker ? update.name : update.name.slice(11);
  const refs = (marker ? world.factoryRefs : world.refs) ?? {};
  if (!target) { graphqlErrors = true; body = { data: { updateRefs: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }] }; }
  else if (granted.contents !== 'write') { graphqlErrors = true; body = { data: { updateRefs: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] }; }
  else if (refs[branch] !== update.beforeOid) { graphqlErrors = true; body = { data: { updateRefs: null }, errors: [{ type: 'UNPROCESSABLE', message: 'A ref was not at its expected beforeOid' }] }; }
  else { delete refs[branch]; if (marker) world.factoryRefs = refs; else world.refs = refs; saveWorld(world); body = { data: { updateRefs: { clientMutationId: null } } }; }
  } else if (app || (method !== 'GET' && !(method === 'POST' && /^\\/repos\\/[^/]+\\/[^/]+\\/(issues\\/\\d+\\/comments|git\\/refs|pulls)$/.test(path)) && !(method === 'PATCH' && /^\\/pulls\\/\\d+$/.test(rest)) && !triageWrite && !stackWrite && !retroWrite)) process.exit(16);
  else if (!repo) process.exit(11);
  // As on GitHub, an installation grant reads the issues (and their comments) of its repository only with the Issues permission.
  else if (method === 'GET' && known && !['read', 'write'].includes(known.permissions?.issues) && (rest === '/issues' || rest === '/labels' ||
    (/^\\/issues\\/\\d+(\\/.*)?$/.test(rest) && issuesOf(repo).some(i => i.number === Number(rest.split('/')[2]))))) { status = 403; body = { message: 'Resource not accessible by integration' }; }
  // As on GitHub, the merge methods of the repository's own settings (allow_merge_commit, allow_squash_merge, allow_rebase_merge) are
  // served only to a token whose grant has contents:write; a read-only grant gets the repository without them, which is what makes a read
  // that asks the wrong grant visible.
  else if (rest === '') body = { id: repo.id, node_id: 'R_' + repo.id, full_name: repo.name, private: repo.private ?? false, default_branch: 'main', owner: { login: repo.name.split('/')[0] },
    ...(world.mergeSettings === null || known?.permissions?.contents !== 'write' ? {} : (world.mergeSettings ?? { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true })) };
  else if (rest === '/labels' && method === 'GET') {
  body = page(repoLabels().map((l, index) => ({ id: l.id ?? 100 + index, name: l.name, color: l.color ?? 'ededed', description: null })));
  } else if (rest === '/labels' && method === 'POST') {
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input); trace.request = request;
  if (Object.keys(request).sort().join() !== 'color,name' || typeof request.name !== 'string' || typeof request.color !== 'string') process.exit(20);
  if (known?.permissions?.issues !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else {
    const labels = repoLabels();
    const existing = labels.find(l => l.name.toLowerCase() === request.name.toLowerCase());
    const raced = (world.labelRaces ?? []).some(name => name.toLowerCase() === request.name.toLowerCase());
    const refused = (world.labelRefusals ?? []).some(name => name.toLowerCase() === request.name.toLowerCase());
    if (refused) { status = 422; body = { message: 'Validation Failed', errors: [{ resource: 'Label', field: 'name', code: 'invalid' }] }; }
    else if (existing || raced) {
      if (!existing) { const created = { id: 800 + labels.length, name: request.name, color: request.color }; world.labels = [...labels, created]; saveWorld(world); }
      status = 422; body = { message: 'Validation Failed', errors: [{ resource: 'Label', field: 'name', code: 'already_exists' }] };
    }
    else { const created = { id: 800 + labels.length, name: request.name, color: request.color }; world.labels = [...labels, created]; saveWorld(world); status = 201; body = created; }
  }
  } else if (rest === '/issues' && method === 'POST') {
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input); trace.request = request;
  if (Object.keys(request).sort().join() !== 'body,labels,title' || typeof request.title !== 'string' || typeof request.body !== 'string' || !Array.isArray(request.labels) || request.labels.some(l => typeof l !== 'string')) process.exit(20);
  if (known?.permissions?.issues !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else {
    const fault = world.issueFaults?.shift();
    if (fault && !fault.created) { saveWorld(world); status = fault.status; body = { message: 'synthetic' }; }
    else {
      const labels = repoLabels();
      const numbers = issuesOf(repo).map(i => i.number).concat(repo.id === 3 ? world.pulls.map(p => p.number) : []);
      const number = Math.max(0, ...numbers) + 1;
      const applied = request.labels.map(name => labels.find(l => l.name.toLowerCase() === name.toLowerCase())).filter(Boolean).map(l => ({ id: l.id ?? 900, name: l.name }));
      const at = new Date().toISOString();
      const timeline = applied.map((label, index) => ({ id: 70000 + number * 100 + index, event: 'labeled', label: { name: label.name }, created_at: at, actor: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' }, performed_via_github_app: null }));
      const created = { id: 7000 + number, node_id: 'I_node' + number, number: number, title: request.title, body: request.body, state: 'open', state_reason: null, labels: applied, user: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' }, repository: repo.name, timeline: timeline, comments: 0 };
      world.issues = [...world.issues, created];
      saveWorld(world);
      if (fault) { status = fault.status; body = { message: 'synthetic' }; }
      else { status = 201; body = shape(created); }
    }
  }
  } else if (rest === '/issues') {
  const state = url.searchParams.get('state'); const label = url.searchParams.get('labels');
  const sort = url.searchParams.get('sort'); const direction = url.searchParams.get('direction');
  let listed = issuesOf(repo).filter(i => (!state || state === 'all' || i.state === state) &&
    (!label || i.labels.some(l => l.name.toLowerCase() === label.toLowerCase())));
  // As on GitHub, sort=created orders by creation: the world's issues are created in number order, so the number orders them.
  if (sort === 'created') listed = [...listed].sort((a, b) => (direction === 'asc' ? a.number - b.number : b.number - a.number));
  body = page(listed.map(shape));
  } else if (/^\\/issues\\/\\d+\\/timeline$/.test(rest)) {
  // A pull request's timeline is an issue timeline too (its base change and force-push events).
  const found = issuesOf(repo).find(i => i.number === Number(rest.split('/')[2])) ?? world.pulls.find(p => p.number === Number(rest.split('/')[2]));
  if (found) body = page(found.timeline ?? []);
  else { status = 404; body = { message: 'Not Found' }; }
  } else if (/^\\/issues\\/\\d+\\/events$/.test(rest)) {
  // The issue events of a pull request (a pull request is an issue too): its merged event carries the merge commit.
  const found = world.pulls.find(p => p.number === Number(rest.split('/')[2]));
  if (!found) { status = 404; body = { message: 'Not Found' }; }
  else body = page(found.merged_at ? [{ id: 76000 + found.number, node_id: 'MEE_' + found.number, event: 'merged', commit_id: found.mergedCommit ?? 'e'.repeat(40),
    created_at: found.merged_at, actor: found.user, performed_via_github_app: null }] : []);
  } else if (/^\\/issues\\/\\d+\\/dependencies\\/blocked_by$/.test(rest)) {
  const found = issuesOf(repo).find(i => i.number === Number(rest.split('/')[2]));
  if (found) {
    const targets = (found.blocked_by ?? []).map(edge => world.issues.find(t => t.number === edge.number && (t.repository ?? 'acme/project').toLowerCase() === (edge.repository ?? 'acme/project').toLowerCase()));
    if (targets.some(t => !t)) process.exit(18);
    body = page(targets.map(shape));
  } else { status = 404; body = { message: 'Not Found' }; }
  } else if (/^\\/issues\\/\\d+\\/comments$/.test(rest) && method === 'POST') {
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  const number = Number(rest.split('/')[2]);
  // A pull request is an issue too: a comment on its conversation is posted here and answered with the pull request's URL.
  const pull = repo.id === 3 && world.pulls.some(p => p.number === number);
  if (Object.keys(request).join() !== 'body' || typeof request.body !== 'string' || !(pull || issuesOf(repo).some(i => i.number === number))) process.exit(20);
  const fault = world.postFault;
  const created = !fault || fault.created;
  const comments = world.comments ?? [];
  const at = new Date().toISOString(); // one instant: a new comment is never edited (#61)
  const comment = { id: 60000 + comments.length + 1, issue: number, repository: repo.name, node_id: 'IC_' + (comments.length + 1), body: request.body,
    user: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' }, performed_via_github_app: { id: 1 }, created_at: at, updated_at: at };
  if (created) { world.comments = [...comments, comment]; saveWorld(world); }
  trace.body = request.body;
  if (fault) { status = fault.status; body = { message: 'synthetic-installation-secret-leak' }; for (const [name, value] of Object.entries(fault.headers ?? {})) headers += name + ': ' + value + '\\r\\n'; }
  else { status = 201; body = { ...comment, html_url: 'https://github.com/' + repo.name + (pull ? '/pull/' : '/issues/') + number + '#issuecomment-' + comment.id }; }
  } else if (pullLabelWrite) {
  const known = lines(issuedFile).find(entry => entry.token === token);
  const number = Number(rest.split('/')[2]);
  const found = world.pulls.find(p => p.number === number);
  let request;
  if (method !== 'DELETE') { if (args[args.indexOf('--input') + 1] !== '-') process.exit(19); let input = ''; for await (const data of process.stdin) input += data; request = JSON.parse(input); trace.request = request; }
  const name = method === 'DELETE' ? decodeURIComponent(url.pathname.split('/labels/')[1]) : undefined;
  if ((known?.permissions ?? {}).pull_requests !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else if (method === 'DELETE' && !(found.labels ?? []).some(l => l.name.toLowerCase() === name.toLowerCase())) { status = 404; body = { message: 'Label does not exist' }; }
  else {
    if (method === 'POST' && (Object.keys(request).join() !== 'labels' || request.labels.length !== 1 || typeof request.labels[0] !== 'string')) process.exit(20);
    const fault = world.gateLabelFault;
    if (!fault || fault.applied) {
      found.labels = found.labels ?? [];
      if (method === 'POST') { if (!found.labels.some(l => l.name.toLowerCase() === request.labels[0].toLowerCase())) found.labels = [...found.labels, { id: 800 + found.labels.length, name: request.labels[0] }]; }
      else found.labels = found.labels.filter(l => l.name.toLowerCase() !== name.toLowerCase());
      saveWorld(world);
    }
    if (fault) { status = fault.status; body = { message: 'synthetic' }; }
    else body = found.labels;
  }
  } else if (triageWrite) {
  const known = lines(issuedFile).find(entry => entry.token === token);
  const found = issuesOf(repo).find(i => i.number === Number(rest.split('/')[2]));
  let request;
  if (method !== 'DELETE') { if (args[args.indexOf('--input') + 1] !== '-') process.exit(19); let input = ''; for await (const data of process.stdin) input += data; request = JSON.parse(input); trace.request = request; }
  const fault = world.triageFault;
  const name = method === 'DELETE' ? decodeURIComponent(url.pathname.split('/labels/')[1]) : undefined;
  const event = extra => ({ id: 70000 + (found.timeline ?? []).length + 1, created_at: new Date().toISOString(), actor: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' }, performed_via_github_app: null, ...extra });
  if (known?.permissions?.issues !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else if (!found || (name !== undefined && !found.labels.some(l => l.name.toLowerCase() === name.toLowerCase()))) { status = 404; body = { message: 'Not Found' }; }
  else {
    if (method === 'POST' && (Object.keys(request).join() !== 'labels' || request.labels.length !== 1 || typeof request.labels[0] !== 'string')) process.exit(20);
    if (method === 'PATCH' && (Object.keys(request).sort().join() !== 'state,state_reason' || request.state !== 'closed' || request.state_reason !== 'not_planned')) process.exit(20);
    if (!fault || fault.applied) {
      if (method === 'POST') { if (!found.labels.some(l => l.name.toLowerCase() === request.labels[0].toLowerCase())) found.labels = [...found.labels, { id: 800 + found.labels.length, name: request.labels[0] }]; found.timeline = [...(found.timeline ?? []), event({ event: 'labeled', label: { name: request.labels[0] } })]; }
      else if (method === 'DELETE') { found.labels = found.labels.filter(l => l.name.toLowerCase() !== name.toLowerCase()); found.timeline = [...(found.timeline ?? []), event({ event: 'unlabeled', label: { name } })]; }
      else { found.state = 'closed'; found.state_reason = 'not_planned'; found.timeline = [...(found.timeline ?? []), event({ event: 'closed' })]; }
      saveWorld(world);
    }
    if (fault) { status = fault.status; body = { message: 'synthetic' }; }
    else body = method === 'PATCH' ? shape(found) : found.labels;
  }
  } else if ((rest === '/git/refs' || rest === '/pulls') && method === 'POST') {
  // Ticket 14: the Builder's direct publication (push = ref creation, PR creation) with ITS delivered grant; permissions are enforced.
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  const granted = known?.permissions ?? {};
  trace.body = input;
  const refs = world.refs ?? {};
  if (rest === '/git/refs') {
    if (granted.contents !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
    else if (Object.keys(request).sort().join() !== 'ref,sha' || !/^refs\\/heads\\//.test(request.ref) || !/^[0-9a-f]{40}$/.test(request.sha)) process.exit(20);
    else if (refs[request.ref.slice(11)] !== undefined) { status = 422; body = { message: 'Reference already exists' }; }
    else { refs[request.ref.slice(11)] = request.sha; world.refs = refs; saveWorld(world);
      status = 201; body = { ref: request.ref, object: { sha: request.sha, type: 'commit' } }; }
  } else if (granted.pull_requests !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else if (refs[request.head] === undefined) { status = 422; body = { message: 'Validation Failed: head does not exist' }; }
  else {
    const number = Math.max(0, ...world.pulls.map(p => p.number), ...world.issues.map(i => i.number)) + 1;
    const created = { id: 9000 + number, node_id: 'PR_node' + number, number, title: request.title, body: request.body ?? null, state: 'open', merged_at: null, draft: request.draft === true, labels: [],
      head: { ref: request.head, sha: refs[request.head], repo: { id: repo.id } }, base: { ref: request.base }, user: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' } };
    const fault = world.pullFault;
    if (!fault || fault.created) { world.pulls = [...world.pulls, created]; saveWorld(world); }
    if (fault) { status = fault.status; body = { message: 'synthetic' }; }
    else { status = 201; body = { ...created, html_url: 'https://github.com/' + repo.name + '/pull/' + number }; }
  }
  } else if (method === 'PATCH' && /^\\/pulls\\/\\d+$/.test(rest)) {
  // \`gh api --method PATCH .../pulls/<n> -F body=@<file>\`: the Builder updates the description of a pull request with ITS delivered grant.
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  const found = world.pulls.find(p => p.number === Number(rest.split('/')[2]));
  trace.body = input;
  if ((known?.permissions ?? {}).pull_requests !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else if (!found) { status = 404; body = { message: 'Not Found' }; }
  else if (Object.keys(request).some(key => key !== 'body' && key !== 'title' && key !== 'base')) process.exit(20);
  // As observed on GitHub: the base of a pull request on a stack does not change until it leaves the stack.
  else if (request.base !== undefined && ((world.stacks ?? {})[repo.name] ?? []).some(item => item.pull_requests.some(pull => pull.number === found.number))) {
    status = 422; body = { message: 'Cannot change the base branch because the pull request is part of a stack.' };
  }
  else if (request.base !== undefined) { found.base = { ...found.base, ref: request.base }; saveWorld(world); body = { ...found, html_url: 'https://github.com/' + repo.name + '/pull/' + found.number }; }
  else { Object.assign(found, request); saveWorld(world); body = { ...found, html_url: 'https://github.com/' + repo.name + '/pull/' + found.number }; }
  } else if (method !== 'GET' && !stackWrite) process.exit(16);
  else if (/^\\/pulls\\/\\d+\\/(reviews|comments)$/.test(rest) && repo.id === 3) {
  const [, , number, kind] = rest.split('/');
  const found = world.pulls.find(p => p.number === Number(number));
  if (!found) { status = 404; body = { message: 'Not Found' }; }
  else body = page((kind === 'reviews' ? found.reviews : found.reviewComments) ?? []);
  } else if (/^\\/git\\/matching-refs\\/factory(\\/.*)?$/.test(rest)) {
  const prefix = 'refs/' + decodeURIComponent(url.pathname.split('/git/matching-refs/')[1]);
  body = page(Object.entries(world.factoryRefs ?? {}).filter(([name]) => name.startsWith(prefix)).sort()
    .map(([name, sha]) => ({ ref: name, node_id: 'REF_' + name, object: { sha, type: 'commit' } })));
  } else if (/^\\/git\\/trees\\/[0-9a-f]{40}$/.test(rest)) {
  const found = (world.trees ?? {})[rest.split('/')[3]];
  if (found) body = { sha: rest.split('/')[3], truncated: false, tree: found }; else { status = 404; body = { message: 'Not Found' }; }
  } else if (/^\\/git\\/matching-refs\\/(heads|tags)(\\/.*)?$/.test(rest)) {
  const [kind, ...parts] = url.pathname.split('/git/matching-refs/')[1].split('/');
  const prefix = decodeURIComponent(parts.join('/'));
  const source = kind === 'heads' ? { main: 'b'.repeat(40), ...(world.refs ?? {}) } : (world.tags ?? {});
  body = page(Object.entries(source).filter(([name]) => name.startsWith(prefix)).sort()
    .map(([name, sha]) => ({ ref: 'refs/' + kind + '/' + name, node_id: 'REF_' + name, object: { sha, type: 'commit' } })));
  } else if (/^\\/rules\\/branches\\/.+$/.test(rest) && !world.checks) {
  body = page((world.branchRules ?? {})[decodeURIComponent(url.pathname.split('/rules/branches/')[1])] ?? []);
  } else if (/^\\/rulesets\\/\\d+$/.test(rest)) {
  const found = (world.rulesets ?? {})[rest.split('/')[2]];
  if (found) body = { id: Number(rest.split('/')[2]), ...found }; else { status = 404; body = { message: 'Not Found' }; }
  } else if (/^\\/branches\\/.+\\/protection$/.test(rest)) {
  const found = (world.classicProtection ?? {})[decodeURIComponent(url.pathname.split('/branches/')[1].replace(/\\/protection$/, ''))];
  if (found) body = found; else { status = 404; body = { message: 'Branch not protected' }; }
  }
  else if (/^\\/issues\\/\\d+\\/comments$/.test(rest)) {
  const number = Number(rest.split('/')[2]);
  // A pull request is an issue too: its conversation comments are served here, with the pull request's URL.
  const pull = repo.id === 3 && world.pulls.some(p => p.number === number);
  if (!pull && !issuesOf(repo).some(i => i.number === number)) { status = 404; body = { message: 'Not Found' }; }
  else body = page((world.comments ?? []).filter(c => c.issue === number && (c.repository ?? 'acme/project').toLowerCase() === repo.name.toLowerCase())
    .map(({ issue: _issue, repository: _repository, ...c }) => ({ node_id: 'IC_' + c.id, created_at: '2026-11-14T10:00:00Z', updated_at: '2026-11-14T10:00:00Z', performed_via_github_app: null,
      html_url: 'https://github.com/' + repo.name + (pull ? '/pull/' : '/issues/') + number + '#issuecomment-' + c.id, ...c })));
  } else if (world.checks && /^\\/(pulls\\/\\d+|branches\\/.+|rules\\/branches\\/.+|commits\\/[0-9a-f]{40}\\/(check-runs|statuses)|compare\\/[0-9a-f]{40}\\.\\.\\.[0-9a-f]{40})$/.test(rest) && repo.id === 3) {
  // Ticket 15 read-only required-checks world.
  const checks = world.checks;
  const notFound = () => { status = 404; body = { message: 'Not Found' }; };
  if (/^\\/pulls\\/\\d+$/.test(rest)) {
    const number = Number(rest.split('/')[2]);
    const found = world.pulls.find(p => p.number === number);
    // Without an explicit detail, the pull request as it is (e.g. the one the Builder created through POST /pulls, ticket 14).
    const detail = checks.details?.[number] ?? (found ? { head_sha: found.head.sha ?? 'c'.repeat(40), base_ref: found.base?.ref, draft: found.draft, ...(found.mergeable === false ? { mergeable: false, mergeable_state: 'dirty' } : {}) } : undefined);
    if (!found || !detail) notFound();
    else {
      const reads = (checks.reads ??= {})[number] = (checks.reads[number] ?? 0) + 1;
      saveWorld(world);
      const head = detail.change && reads >= detail.change.afterReads ? detail.change.head_sha : detail.head_sha;
      const merged = detail.merged ?? Boolean(found.merged_at);
      // A merged pull request no longer carries the merge commit in the API version the factory reads; its issue's merged event does.
      const mergeCommit = detail.merge_commit_sha !== undefined ? { merge_commit_sha: detail.merge_commit_sha } : merged ? {} : { merge_commit_sha: 'e'.repeat(40) };
      const mergeable = detail.mergeable === undefined ? true : detail.mergeable;
      // A conflicting pull request is not replayable either: GitHub reports it so, and an explicit rebaseable says otherwise.
      const rebaseable = detail.rebaseable === undefined ? (mergeable === null ? null : mergeable) : detail.rebaseable;
      body = { ...found, html_url: 'https://github.com/acme/project/pull/' + number, draft: detail.draft ?? true, merged, labels: found.labels ?? [],
        mergeable, mergeable_state: detail.mergeable_state ?? 'clean', rebaseable, ...mergeCommit,
        head: { ...found.head, sha: head }, base: { ref: detail.base_ref ?? 'main', sha: detail.base_sha ?? 'a'.repeat(40), repo: { id: 3 } } };
    }
  } else if (/^\\/rules\\/branches\\/.+$/.test(rest)) {
    const name = decodeURIComponent(url.pathname.split('/rules/branches/')[1]);
    const reads = (checks.reads ??= {})['rules:' + name] = (checks.reads['rules:' + name] ?? 0) + (url.searchParams.get('page') === '1' ? 1 : 0);
    saveWorld(world);
    body = page((checks.rulesChange && reads >= checks.rulesChange.afterReads ? checks.rulesChange.rules : checks.rules ?? world.branchRules)?.[name] ?? []);
  } else if (/^\\/branches\\/.+\\/protection\\/required_status_checks$/.test(rest)) {
    const name = decodeURIComponent(url.pathname.split('/branches/')[1].replace(/\\/protection\\/required_status_checks$/, ''));
    if (checks.requiredStatusChecks?.[name]) body = checks.requiredStatusChecks[name]; else notFound();
  } else if (/^\\/branches\\/.+$/.test(rest)) {
    const name = decodeURIComponent(url.pathname.split('/branches/')[1]);
    const branch = checks.branches?.[name];
    if (branch) body = { name, commit: { sha: branch.sha }, protected: branch.protected, ...(branch.protection ? { protection: branch.protection } : {}) }; else notFound();
  } else if (/\\/check-runs$/.test(rest)) {
    if (url.searchParams.get('filter') !== 'all') process.exit(21);
    const runs = checks.checkRuns?.[rest.split('/')[2]] ?? [];
    body = { total_count: runs.length + (checks.checkRunsTotalOffset ?? 0), check_runs: page(runs) };
  } else if (/\\/statuses$/.test(rest)) body = page(checks.statuses?.[rest.split('/')[2]] ?? []);
  else {
    const compared = checks.compare?.[rest.slice('/compare/'.length)];
    if (compared) body = compared; else notFound();
  }
  } else if (rest === '/contents/factory.yaml') {
  const text = (world.definitionFiles ?? {})[url.searchParams.get('ref') ?? ''];
  if (text === undefined) { status = 404; body = { message: 'Not Found' }; }
  else body = { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64'), size: Buffer.byteLength(text), path: 'factory.yaml', sha: 'f'.repeat(40) };
  } else if (rest === '/contents/.factory' || rest.startsWith('/contents/.factory/')) {
  // The .factory/ directory as GitHub's contents API serves it: a listing per directory (a submodule listed as a file, as GitHub does),
  // and each file, symlink or submodule on its own.
  const directories = world.factoryDirectories ?? {};
  const at = (world.factoryDirectoriesAt ?? {})[repo.name] ?? {};
  const ref = url.searchParams.get('ref') ?? '';
  const tree = Object.hasOwn(at, ref) ? at[ref] : Object.hasOwn(directories, repo.name) ? directories[repo.name] : ${JSON.stringify(defaultFactoryDirectory)};
  // rest is lowercased (case-insensitive names); file names are not.
  const path = decodeURIComponent(url.pathname.slice(url.pathname.indexOf('/contents/') + '/contents/'.length));
  const relative = path === '.factory' ? '' : path.slice('.factory/'.length);
  if (!/^[0-9a-f]{40}$/.test(url.searchParams.get('ref') ?? '')) process.exit(21);
  const size = entry => typeof entry === 'string' ? Buffer.byteLength(entry) : entry.symlink ? entry.symlink.length : 0;
  const entry = tree?.[relative];
  if (!tree) { status = 404; body = { message: 'Not Found' }; }
  else if (typeof entry === 'string') body = { type: 'file', encoding: 'base64', content: Buffer.from(entry).toString('base64'), size: size(entry), path, sha: 'f'.repeat(40) };
  else if (entry?.symlink) body = { type: 'symlink', target: entry.symlink, size: size(entry), path, sha: 'f'.repeat(40) };
  else if (entry?.submodule) body = { type: 'submodule', submodule_git_url: 'https://github.com/acme/other.git', size: 0, path, sha: 'f'.repeat(40) };
  else {
    const prefix = relative ? relative + '/' : '';
    const children = new Map();
    for (const [key, value] of Object.entries(tree)) {
      if (!key.startsWith(prefix)) continue;
      const name = key.slice(prefix.length).split('/')[0];
      const nested = key.slice(prefix.length).includes('/');
      children.set(name, nested ? { type: 'dir', size: 0 } : { type: typeof value === 'string' || value.submodule ? 'file' : 'symlink', size: size(value) });
    }
    if (children.size === 0) { status = 404; body = { message: 'Not Found' }; }
    else body = [...children].map(([name, item]) => ({ name, path: path + '/' + name, sha: 'f'.repeat(40), ...item }));
  }
  } else if (/^\\/issues\\/\\d+$/.test(rest)) {
  const found = issuesOf(repo).find(i => i.number === Number(rest.split('/')[2]));
  if (found) body = shape(found);
  else { status = 404; body = { message: 'Not Found' }; }
  } else if ((rest === '/stacks' || /^\\/stacks\\/\\d+\\/add$/.test(rest)) && method === 'POST') {
  // A stack created from pull requests (bottom to top), or pull requests added on its top, with the reduced \`stack-write\` grant.
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  const request = JSON.parse(input);
  trace.body = input;
  const stacks = world.stacks ?? {};
  const listed = Object.hasOwn(stacks, repo.name) ? stacks[repo.name] : [];
  const entry = number => ({ number, state: 'open', draft: false, merged_at: null });
  const added = rest === '/stacks' ? null : listed?.find(item => item.number === Number(rest.split('/')[2]));
  const baseOf = number => world.pulls.find(p => p.number === number)?.base?.ref ?? 'main';
  const headOf = number => world.pulls.find(p => p.number === number)?.head.ref;
  const below = added ? added.pull_requests.at(-1)?.number : request.pull_requests[0];
  const order = added ? request.pull_requests : request.pull_requests.slice(1);
  // Each pull request's base is the head of the one right below it (checked for the pull requests this world knows).
  const linear = order.every((number, index) => { const head = headOf(index ? order[index - 1] : below); return head === undefined || !world.pulls.some(p => p.number === number) || baseOf(number) === head; });
  if ((known?.permissions ?? {}).pull_requests !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else if (listed === null || added === undefined) { status = 404; body = { message: 'Not Found' }; }
  else if (!added && request.pull_requests.length < 2) { status = 422; body = { message: '2 items required; only 1 was supplied' }; }
  else if (!linear) { status = 422; body = { message: 'Validation Failed' }; }
  else if (added) { added.pull_requests.push(...request.pull_requests.map(entry)); body = added; }
  else {
    const number = listed.length + 1;
    body = { id: 100 + number, number, open: true, base: { ref: 'main' }, pull_requests: request.pull_requests.map(entry) };
    stacks[repo.name] = [...listed, body]; status = 201;
  }
  world.stacks = stacks; saveWorld(world);
  } else if (/^\\/stacks\\/\\d+\\/unstack$/.test(rest) && method === 'POST') {
  // Every pull request off the stack but those queued for merge: 204 once none is left, 200 with the stack kept, 422 when none can leave.
  if (args[args.indexOf('--input') + 1] !== '-') process.exit(19);
  let input = ''; for await (const data of process.stdin) input += data;
  trace.body = input;
  const stacks = world.stacks ?? {};
  const listed = Object.hasOwn(stacks, repo.name) ? stacks[repo.name] : [];
  const found = listed?.find(item => item.number === Number(rest.split('/')[2]));
  const kept = (found?.pull_requests ?? []).filter(pull => (world.mergeQueue ?? []).includes(pull.number));
  if ((known?.permissions ?? {}).pull_requests !== 'write') { status = 403; body = { message: 'Resource not accessible by integration' }; }
  else if (!found) { status = 404; body = { message: 'Not Found' }; }
  else if (kept.length === found.pull_requests.length) { status = 422; body = { message: 'Validation Failed' }; }
  else if (kept.length) { found.pull_requests = kept; body = found; }
  else { stacks[repo.name] = listed.filter(item => item !== found); status = 204; raw = ''; }
  world.stacks = stacks; saveWorld(world);
  } else if (rest === '/stacks') {
  const stacks = world.stacks ?? {};
  const listed = Object.hasOwn(stacks, repo.name) ? stacks[repo.name] : [];
  const member = url.searchParams.get('pull_request');
  if (listed === null) { status = 404; body = { message: 'Not Found' }; }
  else {
  // The stacks listing pages like GitHub: the page asked for, and a Link to the next and the last one while stacks remain.
  const matching = listed.filter(item => member === null || item.pull_requests.some(pull => pull.number === Number(member)));
  const size = Number(url.searchParams.get('per_page') ?? '30');
  const current = Number(url.searchParams.get('page') ?? '1');
  body = matching.slice((current - 1) * size, current * size);
  if (current * size < matching.length) {
  const href = number => { const next = new URL('https://api.github.com/repositories/' + repo.id + '/stacks'); for (const [key, value] of url.searchParams) next.searchParams.set(key, value); next.searchParams.set('page', String(number)); return next.href; };
  headers += 'link: <' + href(current + 1) + '>; rel="next", <' + href(Math.ceil(matching.length / size)) + '>; rel="last"\\r\\n';
  }
  }
  } else if (rest === '/activity' && repo.id === 3) {
  // Push activity of a branch (none recorded by this fixture unless given).
  body = page((world.activity ?? {})[url.searchParams.get('ref') ?? ''] ?? [], true);
  } else if (rest === '/pulls' && repo.id === 3) {
  const state = url.searchParams.get('state');
  const headFilter = url.searchParams.get('head'), baseFilter = url.searchParams.get('base');
  // Pull requests by state and, as GitHub filters them, by head (owner:branch) or base: the branch cleanup revalidation lists the open ones,
  // the publication read those of a known branch in any state.
  if (!['all', 'open', 'closed'].includes(state) || (state !== 'all' && !headFilter && !baseFilter)) process.exit(17);
  body = page(world.pulls.filter(p => (state === 'all' || p.state === state) && (!headFilter || 'acme:' + p.head.ref === headFilter) &&
    (!baseFilter || (p.base?.ref ?? 'main') === baseFilter)).map(p => listedPull(p)));
  } else if (/^\\/pulls\\/\\d+$/.test(rest) && repo.id === 3) {
  // A pull request by number, as the listing shows it (a world with \`checks\` serves its details above).
  const found = world.pulls.find(p => p.number === Number(rest.split('/')[2]));
  if (found) body = listedPull(found); else { status = 404; body = { message: 'Not Found' }; }
  } else process.exit(11);
  for (const [fragment, fault] of Object.entries(world.faults ?? {})) if (endpoint.includes(fragment) && !app) {
  status = fault.status; body = { message: 'synthetic-installation-secret-leak' }; if (fault.body !== undefined) raw = fault.body;
  for (const [name, value] of Object.entries(fault.headers ?? {})) headers += name + ': ' + value + '\\r\\n';
  }
  if (world.exhaustRateLimit && !app && status === 200) headers += 'x-ratelimit-remaining: 0\\r\\nx-ratelimit-reset: ' + (Math.floor(Date.now() / 1000) + 600) + '\\r\\n';
  // A GET answered 200 carries an ETag of its payload; the same ETag in If-None-Match is answered 304 without a body, outside the limit.
  if (world.etags && !app && method === 'GET' && status === 200 && raw === undefined) {
    let hash = 2166136261;
    for (const char of JSON.stringify(body)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    const etag = 'W/"' + hash.toString(16) + '"';
    const conditional = args.flatMap((arg, index) => (arg === '-H' && /^if-none-match: /i.test(args[index + 1] ?? '') ? [args[index + 1].slice(15)] : []));
    headers += 'etag: ' + etag + '\\r\\n';
    if (conditional.includes(etag)) { status = 304; raw = ''; trace.notModified = true; }
  }
  if (world.rateLimit && !app) {
    if (status !== 304) world.rateLimit.remaining = Math.max(0, world.rateLimit.remaining - 1);
    saveWorld(world);
    const { limit, remaining, reset } = world.rateLimit;
    headers += 'x-ratelimit-limit: ' + limit + '\\r\\nx-ratelimit-remaining: ' + remaining + '\\r\\nx-ratelimit-used: ' + (limit - remaining) + '\\r\\nx-ratelimit-reset: ' + reset + '\\r\\nx-ratelimit-resource: core\\r\\n';
  }
  appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify(trace) + '\\n');
  process.stdout.write('HTTP/2.0 ' + status + ' Test\\r\\nx-github-api-version-selected: 2026-03-10\\r\\n' + headers + '\\r\\n' + (raw ?? JSON.stringify(body)));
  // The ordinary end leaves the code for the natural end, as a node process does: the throw of an exit here was a quarter of each call.
  process.exitCode = status >= 200 && status < 300 && !graphqlErrors ? 0 : 1;
  `;
  // The one implementation of the world's answers: a function of the forwarded process (the request's argv, env, input, output and
  // exit code), run by the server and by the in-process port. `standIn` is only the name it sees as its own executable.
  const responder = join(root, 'gh-world-responder.mjs');
  await writeFile(responder, `${standInImports}\nexport const standIn = async process => {\n${standInBody}\n};\n`);
  const preload = join(root, 'native-fixture.mjs');
  await writeFile(
    preload,
    `import { installNativeAppFixture } from ${JSON.stringify(pathToFileURL(resolve('dist/test/entrypoints/native-app-fixture.js')).href)}; installNativeAppFixture(${JSON.stringify(executable)}, ${JSON.stringify(scenario)});`,
  );
  await writeFile(
    join(root, 'flock'),
    `#!${process.execPath}
import { execFile, spawn } from 'node:child_process';
const args=process.argv.slice(2); args.splice(7,0,'--import',${JSON.stringify(preload)});
const child=spawn('/usr/bin/flock',args,{stdio:'inherit'});
process.on('SIGTERM',()=>child.kill('SIGTERM')); process.on('SIGINT',()=>child.kill('SIGINT'));
child.on('exit',code=>{process.exitCode=code??1;});
`,
    { mode: 0o700 },
  );
  const files = { root, executable, revokedFile, traceFile, issuedFile };
  if (mode === 'port') {
    // The same answers inside the test process: one queue serializes each invocation and the test's update, as the server does.
    // The responder's own text, compiled here with its file functions given explicitly (its module form is for the processes).
    const respond = runInThisContext(`(async (process, { readFileSync, appendFileSync, writeFileSync, renameSync }) => {\n${standInBody}\n})`) as (
      forwarded: object,
      fs: object,
    ) => Promise<void>;
    let queue = Promise.resolve();
    const serialized = <T>(work: () => T | Promise<T>) => {
      const run = queue.then(work);
      queue = run.then(
        () => {},
        () => {},
      );
      return run;
    };
    const gh: GhPort = ({ argv, env, input }) =>
      serialized(async () => {
        let stdout = '';
        const forwarded = {
          argv: [process.execPath, standIn, ...argv],
          env,
          pid: process.pid,
          stdin: [input ?? ''],
          stdout: { write: (text: string) => void (stdout += text) },
          exitCode: 0,
          exit: (code: number) => {
            throw new WorldExit(code);
          },
        };
        // An uncaught error answers 1, as a node process exits.
        const code = await respond(forwarded, { readFileSync, appendFileSync, writeFileSync, renameSync }).then(
          () => forwarded.exitCode,
          (error: unknown) => (error instanceof WorldExit ? error.code : 1),
        );
        return { stdout, code };
      });
    const restore = installNativeAppFixture(gh, scenario);
    t.after(() => restore());
    return worldHandle(files, restore.observation, gh, change => serialized(() => rewriteWorld(worldFile, change)));
  }
  // The same stand-in served for the world's lifetime by one process, whose request queue serializes every read-modify-write of
  // world.json: each forwarded gh request (the forwarded process: the request's argv, env, input, output and exit code) and the
  // test's update, which holds its turn while the world is rewritten. It ends with its stdin, so it never outlives the test.
  const server = join(root, 'gh-world-server');
  await writeFile(
    server,
    `#!${process.execPath}
import { createServer } from 'node:http';
import { standIn } from ${JSON.stringify(pathToFileURL(responder).href)};
class Exit { constructor(code) { this.code = code; } }
let queue = Promise.resolve();
const serialized = work => { const run = queue.then(work); queue = run.catch(() => {}); return run; };
// The argument count, the arguments, the environment entries and an empty entry, each NUL-terminated, then the input.
const forwarded = body => {
  let at = 0;
  const next = () => { const end = body.indexOf(0, at); const text = body.subarray(at, end).toString(); at = end + 1; return text; };
  const argv = Array.from({ length: Number(next()) }, next);
  const env = {};
  for (let entry = next(); entry !== ''; entry = next()) env[entry.slice(0, entry.indexOf('='))] = entry.slice(entry.indexOf('=') + 1);
  return { argv, env, input: body.subarray(at).toString() };
};
createServer((request, response) => {
  if (request.url === '/turn') {
    void serialized(() => new Promise(resolve => { request.on('end', () => { response.end(); resolve(); }); request.resume(); response.write('held\\n'); }));
    return;
  }
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const { argv, env, input } = forwarded(Buffer.concat(chunks));
    let stdout = '';
    const forwardedProcess = { argv: [process.execPath, ${JSON.stringify(standIn)}, ...argv], env, pid: process.pid, stdin: [input], stdout: { write: text => { stdout += text; } }, exitCode: 0, exit: code => { throw new Exit(code); } };
    // An uncaught error answers 1, as a node process exits.
    const answer = () => standIn(forwardedProcess).then(() => forwardedProcess.exitCode, error => (error instanceof Exit ? error.code : 1));
    void (env.NATIVE_FIXTURE === '1' ? answer() : serialized(answer)).then(code => response.end(code + '\\n' + stdout + '.'));
  });
}).listen(${JSON.stringify(socket)}, () => process.stdout.write('listening\\n'));
process.stdin.on('end', () => process.exit(0)).resume();
`,
    { mode: 0o700 },
  );
  const serving = spawn(server, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const stopped = new Promise(resolve => serving.once('exit', resolve));
  stopServing = async () => {
    serving.stdin.end();
    await stopped;
  };
  const [ready] = (await Promise.race([once(serving.stdout, 'data'), stopped.then(() => [])])) as Buffer[];
  if (!ready?.toString().startsWith('listening')) throw new Error('GH_WORLD_SERVER_UNAVAILABLE');
  const restore = installNativeAppFixture(executable, scenario);
  t.after(() => {
    restore();
  });
  return worldHandle(files, restore.observation, undefined, change => duringServerTurn(socket, () => rewriteWorld(worldFile, change)));
}

class WorldExit {
  constructor(readonly code: number) {}
}

/**
 * A world's teardown, in the order it must run: the processes serving the world stop first, and its directory goes last, whatever became
 * of them. An `after` hook that rejects ends the run of the hooks registered after it, and a child left alive holds the test process until
 * the command's timeout: so a world whose directory cannot be removed still leaves no process behind, and its failure still reaches the
 * test.
 */
export async function closeWorld(stop: () => Promise<void> | void, remove: () => Promise<void>): Promise<void> {
  try {
    await stop();
  } finally {
    await remove();
  }
}

/** `gh`: the in-process port of the world, absent when a server answers for it. */
function worldHandle(
  files: { root: string; executable: string; revokedFile: string; traceFile: string; issuedFile: string },
  native: ReturnType<typeof installNativeAppFixture>['observation'],
  gh: GhPort | undefined,
  rewrite: (change: (world: World) => void) => Promise<void>,
) {
  const { root, executable, revokedFile, traceFile, issuedFile } = files;
  return {
    root,
    executable,
    gh,
    native,
    /** An installation token minted with exactly `permissions` (any subset of the installation's), as the access-token creation of the
     * installation mints one: every request made with it carries those permissions, whatever the client asks for. It lets a test hold an
     * under-privileged grant, which the Factory's own issuance never produces on purpose. The ledger it appends to is also what numbers
     * the tokens this world issues, so a minted token and an issued one never share a number. */
    async mint(permissions: Record<string, string>, repositoryId = 3): Promise<string> {
      const world = JSON.parse(await readFile(join(root, 'world.json'), 'utf8')) as { clockOffsetSeconds?: number; tokenLifetimeSeconds?: number };
      let ledger = '';
      try {
        ledger = await readFile(issuedFile, 'utf8');
      } catch {
        // no token issued yet
      }
      const token = `synthetic-installation-secret-${ledger.split('\n').filter(Boolean).length + 1}-r${repositoryId}`;
      const expiresAt = new Date(Date.now() + ((world.clockOffsetSeconds ?? 0) + (world.tokenLifetimeSeconds ?? 3600)) * 1000).toISOString();
      appendFileSync(issuedFile, JSON.stringify({ token, expiresAt, permissions }) + '\n');
      return token;
    },
    async update(change: (world: World) => void) {
      await rewrite(change);
    },
    /** Tokens revoked through DELETE /installation/token (synthetic values only). */
    async revoked(): Promise<string[]> {
      try {
        return (await readFile(revokedFile, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map(line => (JSON.parse(line) as { token: string }).token);
      } catch {
        return [];
      }
    },
    async trace(): Promise<TraceEntry[]> {
      return (await readFile(traceFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as TraceEntry);
    },
  };
}
export const worldScope = { repository: 'acme/project', installationId: 2, workflows: false, label: 'ready-for-agent', base: 'main' };

/** GitHub timeline events as returned by REST for issue timelines. */
export function crossReferenced(pullNumber: number, repository = 'acme/project') {
  return {
    event: 'cross-referenced',
    source: {
      type: 'issue',
      issue: {
        id: 9000 + pullNumber,
        number: pullNumber,
        html_url: `https://github.com/${repository}/pull/${pullNumber}`,
        pull_request: { url: `https://api.github.com/repos/${repository}/pulls/${pullNumber}` },
      },
    },
  };
}
export function connected(pullNumber?: number, event: 'connected' | 'disconnected' = 'connected') {
  return pullNumber === undefined ? { event } : { ...crossReferenced(pullNumber), event };
}

/** The test's read-modify-write of a world file: under the world's flock, written back by atomic rename. */
export async function updateWorldFile<T>(lock: string, file: string, change: (world: T) => void): Promise<void> {
  await underWorldLock(lock, () => rewriteWorld(file, change));
}

function rewriteWorld<T>(file: string, change: (world: T) => void): void {
  const world = JSON.parse(readFileSync(file, 'utf8')) as T;
  change(world);
  const temporary = `${file}.update`;
  writeFileSync(temporary, JSON.stringify(world));
  renameSync(temporary, file);
}

/** Runs `critical` (synchronous) during a turn of the world's request queue: the server reports the turn held, then keeps it
 * until the request ends. */
async function duringServerTurn(socket: string, critical: () => void): Promise<void> {
  const turn = request({ socketPath: socket, method: 'POST', path: '/turn' });
  turn.flushHeaders();
  const [response] = (await once(turn, 'response')) as [IncomingMessage];
  const ended = once(response, 'end');
  const [held] = (await once(response, 'data')) as Buffer[];
  if (!held?.toString().startsWith('held')) throw new Error('WORLD_TURN_UNAVAILABLE');
  try {
    critical();
  } finally {
    turn.end();
  }
  await ended;
}

/** Runs `critical` (synchronous) while holding the world's flock, coordinated by events: the holder reports the lock, then holds it until its stdin closes. */
async function underWorldLock(lock: string, critical: () => void): Promise<void> {
  const holder = spawn('/usr/bin/flock', ['--exclusive', lock, '/bin/sh', '-c', 'echo locked; exec cat'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise<number | null>(resolve => holder.once('exit', code => resolve(code)));
  const acquired = await new Promise<boolean>(resolve => {
    holder.stdout.once('data', (data: Buffer) => resolve(data.toString().startsWith('locked')));
    holder.once('exit', () => resolve(false));
    holder.once('error', () => resolve(false));
  });
  if (!acquired) throw new Error('WORLD_LOCK_UNAVAILABLE');
  try {
    critical();
  } finally {
    holder.stdin.end();
    await exited;
  }
}

/** One write of a Builder through the world's in-process port, with the grant delivered to it (a ref or a pull request of its publication): the HTTP status. */
export async function builderGh(gh: GhPort, token: string, endpoint: string, body: object, method: 'POST' | 'PATCH' = 'POST'): Promise<number> {
  const argv = [
    'api',
    '--hostname',
    'github.com',
    '--method',
    method,
    '--include',
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    'X-GitHub-Api-Version: 2026-03-10',
    '--input',
    '-',
    '--',
    endpoint,
  ];
  const { stdout } = await gh({ argv, env: { PATH: process.env.PATH ?? '', GH_TOKEN: token }, cwd: '/', input: JSON.stringify(body) });
  return Number(/^HTTP\/[\d.]+ (\d{3})/.exec(stdout)?.[1] ?? 0);
}
