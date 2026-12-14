// Static dependency analysis only; no application module is loaded by this gate.
const zones = [
  'contracts',
  'protocol',
  'records',
  'platform/github',
  'platform/host',
  'issue-tracker',
  'code-repository',
  'sandbox',
  'workers',
  'control',
  'dashboard',
];

const allowed = {
  contracts: [],
  protocol: ['contracts'],
  records: ['contracts'],
  'platform/github': ['contracts', 'records'],
  'platform/host': ['contracts', 'records'],
  'issue-tracker': ['contracts', 'records', 'platform/github'],
  'code-repository': ['contracts', 'records', 'platform/github'],
  sandbox: ['contracts', 'protocol', 'records', 'platform/host'],
  workers: ['contracts', 'protocol', 'records', 'platform/host', 'sandbox'],
  control: ['contracts', 'issue-tracker', 'code-repository', 'sandbox', 'workers', 'records'],
  // Control only by type (rule dashboard-control-types-only): the Painel reads view types, never Control code.
  dashboard: ['contracts', 'protocol', 'control'],
};

const classified = `^(src|test)/(${zones.join('|')})/|^src/entrypoints/(cli|cli-arguments|triage-cli|triage-cli-arguments|retro-cli|retro-cli-arguments|command-flags|operator-cli|setup|doctor|alert|image-cleanup|configuration|configuration-document|configuration-schema|factory-definition|dashboard-configuration|release|release-build)\.ts$|^src/entrypoints/(controller|worker|triager|retrospector|dashboard)(\.ts$|/)|^test/(entrypoints|architecture|runner|e2e)/|^scripts/(test-runner|agent-checks|skill-pack|release)/|^(\.dependency-cruiser\.cjs|eslint\.config\.mjs)$`;

const compositions = {
  cli: ['contracts', 'protocol', 'records', 'sandbox', 'control', 'workers'],
  controller: zones,
  worker: ['contracts', 'workers', 'protocol', 'records'],
  // Spec #68 §6: the agent of a Triager attempt runs the Workers session with the shell of the Sandbox's Investigation Environment.
  triager: ['contracts', 'workers', 'sandbox', 'protocol', 'records'],
  // The agent of a Retrospector attempt runs the Workers session with the shell of the Investigation Environment, and never the Control.
  retrospector: ['contracts', 'workers', 'sandbox', 'protocol', 'records'],
  // `factory web`: the Painel and the parser of its own config.yaml block, never the Sandbox the rest of the configuration names.
  dashboard: ['contracts', 'protocol', 'dashboard'],
};
const entrypoint = role =>
  role === 'cli'
    ? '^src/entrypoints/(cli|cli-arguments|triage-cli|triage-cli-arguments|retro-cli|retro-cli-arguments|command-flags|operator-cli|setup|doctor|alert|image-cleanup|configuration|configuration-document|configuration-schema|factory-definition|dashboard-configuration|release|release-build)\\.ts$'
    : `^src/entrypoints/${role}(\\.ts$|/)`;

// Entrypoint files a composition may reach besides its own.
const compositionFiles = {
  controller: '^src/entrypoints/(configuration|factory-definition|release)\\.ts$',
  dashboard: '^src/entrypoints/(dashboard-configuration|release)\\.ts$',
};

module.exports = {
  forbidden: [
    { name: 'neutral-contracts', severity: 'error', from: { path: '^src/contracts/' }, to: { pathNot: '^src/contracts/' } },
    { name: 'pure-rules-imports', severity: 'error', from: { path: '^src/control/rules/' }, to: { pathNot: '^src/(contracts/|control/(rules/|types\\.ts$))' } },
    ...Object.entries(compositions).map(([role, destinations]) => ({
      name: `composition:${role}`,
      severity: 'error',
      from: { path: entrypoint(role) },
      to: {
        path: '^src/',
        pathNot: `^src/(${destinations.join('|')})/|${entrypoint(role)}${compositionFiles[role] ? `|${compositionFiles[role]}` : ''}`,
      },
    })),
    {
      name: 'cli-workers-setup-only',
      severity: 'error',
      from: {
        path: '^src/entrypoints/(cli|cli-arguments|triage-cli|triage-cli-arguments|retro-cli|retro-cli-arguments|command-flags|operator-cli|doctor|alert|image-cleanup|configuration|configuration-document|configuration-schema|factory-definition|dashboard-configuration|release|release-build)\\.ts$',
      },
      to: { path: '^src/workers/' },
    },
    {
      name: 'dashboard-control-types-only',
      severity: 'error',
      from: { path: '^src/(dashboard/|entrypoints/dashboard\\.ts$)' },
      to: { path: '^src/control/', dependencyTypesNot: ['type-only'] },
    },
    { name: 'cli-control-types-only', severity: 'error', from: { path: entrypoint('cli') }, to: { path: '^src/control/', dependencyTypesNot: ['type-only'] } },
    {
      name: 'control-contracts-only',
      severity: 'error',
      from: { path: '^src/control/' },
      to: { path: '^src/(issue-tracker|code-repository|sandbox|workers|records)/', dependencyTypesNot: ['type-only'] },
    },
    { name: 'worker-sandbox-types-only', severity: 'error', from: { path: '^src/workers/' }, to: { path: '^src/sandbox/', dependencyTypesNot: ['type-only'] } },
    { name: 'classified-source', severity: 'error', from: { pathNot: classified, orphan: true }, to: {} },
    { name: 'classified-source-origin', severity: 'error', from: { pathNot: classified }, to: {} },
    {
      name: 'classified-source-target',
      severity: 'error',
      from: {},
      to: { path: '^(?!node_modules/).+\\.(?:[cm]?[jt]s|[jt]sx)$', pathNot: classified },
    },
    ...[
      ['sqlite', '^src/control/durable/', '(^|/)(node:sqlite|sqlite3|better-sqlite3)(/|$)'],
      ['durable', '^src/control/durable/', '(^|/)@earendil-works/pi-durable(/|$)'],
      ['coding-agent', '^src/workers/', '(^|/)@(mariozechner|earendil-works)/pi-coding-agent(/|$)'],
      // Spec #68 §7: the MCP client of the Triager session.
      ['mcp', '^src/workers/', '(^|/)@earendil-works/pi-mcp(/|$)'],
      ['claude-code', '^src/workers/', '(^|/)@anthropic-ai/claude-agent-sdk'],
      ['github', '^src/(platform/github|issue-tracker|code-repository)/', '(^|/)(@octokit/|octokit(/|$))'],
      // The Daytona SDK is reached only by the Daytona adapter, loaded on demand.
      ['daytona', '^src/sandbox/daytona/', '(^|/)@daytona/sdk(/|$)'],
      // The Lizard SDK, pinned to one version, is reached only by the Lizard adapter, loaded on demand.
      ['lizard', '^src/sandbox/lizard/', '(^|/)@lizard-build/sdk(/|$)'],
      // Ownership of an SDK binds production code (src/); tests and fixtures may load the real SDK they exercise
      // (maintainer decision, docs/engineering-harness-adoption/plan.md S1, declared with the exclusion fix that first made these package targets visible).
    ].map(([sdk, owner, dependency]) => ({ name: `sdk:${sdk}-owner`, severity: 'error', from: { path: '^src/', pathNot: owner }, to: { path: dependency } })),
    { name: 'no-cycles', severity: 'error', from: {}, to: { circular: true } },
    ...zones.map(zone => ({
      name: `zone:${zone}`,
      severity: 'error',
      from: { path: `^(src|test)/${zone}/` },
      to: { path: '^src/', pathNot: `^src/(${[zone, ...allowed[zone]].join('|')})/` },
    })),
    // A zone is entered by its index.ts. Contracts also by skill-pack.ts, its one other public entry: the version list of the Factory
    // skill packs, which only the registry's consumers import, so publishing a new version of the pack reaches them and never every
    // module that reads the contracts barrel (scripts/test-runner/policy.json's `skill pack` scope, docs/guides/architecture.md).
    ...zones.map(zone => ({
      name: `public-entry:${zone}`,
      severity: 'error',
      from: { pathNot: `^(src|test)/${zone}/` },
      to: { path: `^src/${zone}/`, pathNot: zone === 'contracts' ? '^src/contracts/(index|skill-pack)\\.ts$' : `^src/${zone}/index\\.ts$` },
    })),
    { name: 'unresolved-import', severity: 'error', from: {}, to: { couldNotResolve: true } },
  ],
  options: {
    // Third-party code (node_modules, the staged SDK in .scratch) is not traversed but stays visible as a rule target; only the
    // project's own build output, VCS data, worktrees, .claude and the pi-sdk link (the installed Pi package, which the #factory-pi
    // imports resolve to by its real path under node_modules) are excluded, anchored at the root so no package's dist/ is hidden.
    doNotFollow: { path: ['(^|/)node_modules/', '^\\.scratch/'] },
    exclude: { path: '^(dist|\\.git|\\.worktrees|\\.claude|pi-sdk)(/|$)' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'node', 'default'] },
  },
};
