import { z } from 'zod';

// The pure reading of GitHub's pull request, protection, rule, check-run and status payloads into facts: no request, no decision about
// which requirement applies. An item that fails its schema is unknown alone; a setting that is absent is unknown, never `false`.

/** A fact read completely, or unknown with the read's code (a failed/partial/hidden read never stands in for absence). */
export type Known<T> = { state: 'complete'; value: T } | { state: 'unknown'; code: string; waitSeconds?: number; nextStep: string };
/** A required check as GitHub declares it: context plus the integration (GitHub App id) it must come from; null = any source. */
export type RequiredCheck = { context: string; integrationId: number | null };
/** V-09.f: classic protection settings that can block a human PR merge, read from the full protection (facts; Control interprets them). */
export type ClassicSettings = { lockBranch: boolean; requiredSignatures: boolean; requiredLinearHistory: boolean; pushRestrictions: boolean };
/** The merge methods the repository's own settings allow (facts; Control intersects them with the rulesets'). */
export type RepositoryMergeSettings = { mergeCommit: boolean; squash: boolean; rebase: boolean };
/** Classic branch protection's required status checks. `none` only from an authorized complete branch read. `settings`: null only when the
 * branch read proves there is no classic protection (not protected, or `protection.enabled: false` — a ruleset-only base); otherwise read. */
export type ClassicChecks = (
  | { kind: 'none'; evidence: 'BRANCH_NOT_PROTECTED' | 'STATUS_CHECKS_NOT_ENFORCED' }
  | { kind: 'required'; strict: boolean; enforcement: string; checks: RequiredCheck[] }
) & { settings: ClassicSettings | null };
/** The parameters of the rules that can affect a human PR merge (GitHub REST ruleset rule parameters), as facts. */
export type RuleParameters =
  | { kind: 'update'; updateAllowsFetchAndMerge: boolean }
  | {
      kind: 'pull_request';
      allowedMergeMethods: string[] | null;
      requiredApprovingReviewCount: number | null;
      requireCodeOwnerReview: boolean | null;
      requireLastPushApproval: boolean | null;
      requiredReviewThreadResolution: boolean | null;
      dismissStaleReviewsOnPush: boolean | null;
    }
  | { kind: 'required_deployments'; environments: string[] };
/** One ACTIVE rule GitHub applies to the base (repository, organization or enterprise ruleset); `statusChecks` for required_status_checks,
 * `parameters` for update/pull_request/required_deployments (what can still block a human merge).
 * `unparsed`: this rule (only this one) did not match the expected shape; its type is kept when readable ('unparsed' otherwise). */
export type BranchRule = {
  type: string;
  ruleset: { id: number | null; sourceType: string | null; source: string | null };
  statusChecks?: { strict: boolean; checks: RequiredCheck[] };
  parameters?: RuleParameters;
  unparsed?: true;
};
/** `status: 'unparsed'`: this item (only this one) did not match the expected shape; its name is kept when readable ('' otherwise). */
export type CheckRunFact = {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  appId: number | null;
  appSlug: string | null;
  checkSuiteId: number | null;
  startedAt: string | null;
  completedAt: string | null;
  url: string | null;
};
/** `state: 'unparsed'`: this item (only this one) did not match the expected shape; its context is kept when readable ('' otherwise). */
export type StatusFact = {
  id: number;
  context: string;
  state: string;
  creator: { id: number; login: string; type: string } | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
};

/** GitHub lists check runs of at most the latest 1000 check suites of a ref: a listing that reaches 1000 items may be capped. */
export const checkRunsCap = 1000;
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const id = z.number().int().positive().safe();
export const user = z.object({ id, login: z.string().min(1).max(256), type: z.string().max(64) });
const context = z.string().min(1).max(255);
// app_id/integration_id null, absent or non-positive (GitHub's "any source") is any source.
const integration = z
  .number()
  .int()
  .safe()
  .nullable()
  .optional()
  .transform(value => (value !== null && value !== undefined && value > 0 ? value : null));
export const branchSchema = z.object({
  commit: z.object({ sha }),
  protected: z.boolean(),
  protection: z
    .object({
      enabled: z.boolean().optional(),
      required_status_checks: z.object({ enforcement_level: z.string().max(32).optional(), contexts: z.array(context).optional() }).optional(),
    })
    .optional(),
});
const enabled = z.object({ enabled: z.boolean() });
// Every setting must be present: a missing one is unknown, never `false` (no green from an absent field).
const protectionSchema = z.object({
  lock_branch: enabled,
  required_signatures: enabled,
  required_linear_history: enabled,
  restrictions: z.unknown().optional(),
});
const repositorySchema = z.object({ allow_merge_commit: z.boolean(), allow_squash_merge: z.boolean(), allow_rebase_merge: z.boolean() });
const classicSchema = z.object({
  strict: z.boolean(),
  contexts: z.array(context).max(500),
  checks: z
    .array(z.object({ context, app_id: integration }))
    .max(500)
    .optional(),
});
const ruleSchema = z.object({
  type: z.string().min(1).max(64),
  ruleset_id: id.optional(),
  ruleset_source_type: z.string().max(64).optional(),
  ruleset_source: z.string().max(256).optional(),
  parameters: z.unknown().optional(),
});
const statusChecksParameters = z.object({
  strict_required_status_checks_policy: z.boolean(),
  required_status_checks: z.array(z.object({ context, integration_id: integration })).max(500),
});
// Absent parameters are GitHub's defaults (no fetch-and-merge allowance; no restriction from the rule); a present but different shape is unparsed.
const updateParameters = z.object({ update_allows_fetch_and_merge: z.boolean().optional() }).optional();
const pullRequestParameters = z
  .object({
    allowed_merge_methods: z.array(z.string().min(1).max(32)).max(8).optional(),
    required_approving_review_count: z.number().int().nonnegative().safe().optional(),
    require_code_owner_review: z.boolean().optional(),
    require_last_push_approval: z.boolean().optional(),
    required_review_thread_resolution: z.boolean().optional(),
    dismiss_stale_reviews_on_push: z.boolean().optional(),
  })
  .optional();
const deploymentsParameters = z.object({ required_deployment_environments: z.array(z.string().min(1).max(255)).max(100) });
const runSchema = z.object({
  id,
  name: context,
  head_sha: sha,
  status: z.string().max(32),
  conclusion: z.string().max(32).nullable(),
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
  app: z
    .object({ id, slug: z.string().max(256).optional() })
    .nullable()
    .optional(),
  check_suite: z.object({ id }).nullable().optional(),
  html_url: z.string().nullable().optional(),
});
const statusSchema = z.object({
  id,
  context,
  state: z.string().max(32),
  creator: user.nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  target_url: z.string().max(2048).nullable().optional(),
});

/** The readable identity of an item that failed its schema (only that item becomes unknown). */
const field = (value: unknown, name: string, schema: z.ZodType<string | number>) => {
  const parsed = schema.safeParse(value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined);
  return parsed.success ? parsed.data : null;
};
export const rule = (raw: unknown): BranchRule => {
  const parsed = ruleSchema.safeParse(raw);
  if (!parsed.success)
    return {
      type: (field(raw, 'type', z.string().min(1).max(64)) as string | null) ?? 'unparsed',
      ruleset: { id: field(raw, 'ruleset_id', id) as number | null, sourceType: null, source: null },
      unparsed: true,
    };
  const item = parsed.data;
  const ruleset = { id: item.ruleset_id ?? null, sourceType: item.ruleset_source_type ?? null, source: item.ruleset_source ?? null };
  if (item.type === 'update') {
    const parsed = updateParameters.safeParse(item.parameters);
    return parsed.success
      ? { type: item.type, ruleset, parameters: { kind: 'update', updateAllowsFetchAndMerge: parsed.data?.update_allows_fetch_and_merge ?? false } }
      : { type: item.type, ruleset, unparsed: true };
  }
  if (item.type === 'pull_request') {
    const parsed = pullRequestParameters.safeParse(item.parameters);
    if (!parsed.success) return { type: item.type, ruleset, unparsed: true };
    const value = parsed.data;
    return {
      type: item.type,
      ruleset,
      parameters: {
        kind: 'pull_request',
        allowedMergeMethods: value?.allowed_merge_methods ?? null,
        requiredApprovingReviewCount: value?.required_approving_review_count ?? null,
        requireCodeOwnerReview: value?.require_code_owner_review ?? null,
        requireLastPushApproval: value?.require_last_push_approval ?? null,
        requiredReviewThreadResolution: value?.required_review_thread_resolution ?? null,
        dismissStaleReviewsOnPush: value?.dismiss_stale_reviews_on_push ?? null,
      },
    };
  }
  if (item.type === 'required_deployments') {
    const parsed = deploymentsParameters.safeParse(item.parameters);
    return parsed.success
      ? { type: item.type, ruleset, parameters: { kind: 'required_deployments', environments: parsed.data.required_deployment_environments } }
      : { type: item.type, ruleset, unparsed: true };
  }
  if (item.type !== 'required_status_checks') return { type: item.type, ruleset };
  const parameters = statusChecksParameters.safeParse(item.parameters);
  return parameters.success
    ? {
        type: item.type,
        ruleset,
        statusChecks: {
          strict: parameters.data.strict_required_status_checks_policy,
          checks: parameters.data.required_status_checks.map(check => ({ context: check.context, integrationId: check.integration_id })),
        },
      }
    : { type: item.type, ruleset, unparsed: true };
};
export const run = (raw: unknown, head: string): CheckRunFact => {
  const parsed = runSchema.safeParse(raw);
  if (!parsed.success)
    return {
      id: (field(raw, 'id', id) as number | null) ?? 0,
      name: (field(raw, 'name', context) as string | null) ?? '',
      headSha: head,
      status: 'unparsed',
      conclusion: null,
      appId: null,
      appSlug: null,
      checkSuiteId: null,
      startedAt: null,
      completedAt: null,
      url: null,
    };
  const item = parsed.data;
  return {
    id: item.id,
    name: item.name,
    headSha: item.head_sha,
    status: item.status,
    conclusion: item.conclusion,
    appId: item.app?.id ?? null,
    appSlug: item.app?.slug ?? null,
    checkSuiteId: item.check_suite?.id ?? null,
    startedAt: item.started_at ?? null,
    completedAt: item.completed_at ?? null,
    url: item.html_url ?? null,
  };
};
export const status = (raw: unknown): StatusFact => {
  const parsed = statusSchema.safeParse(raw);
  if (!parsed.success)
    return {
      id: (field(raw, 'id', id) as number | null) ?? 0,
      context: (field(raw, 'context', context) as string | null) ?? '',
      state: 'unparsed',
      creator: null,
      createdAt: null,
      updatedAt: null,
      url: null,
    };
  const item = parsed.data;
  return {
    id: item.id,
    context: item.context,
    state: item.state,
    creator: item.creator ?? null,
    createdAt: item.created_at ?? null,
    updatedAt: item.updated_at ?? null,
    url: item.target_url ?? null,
  };
};

type Branch = z.infer<typeof branchSchema>;
type ClassicNone = { kind: 'none'; evidence: 'BRANCH_NOT_PROTECTED' | 'STATUS_CHECKS_NOT_ENFORCED' };
type ClassicRequired = Omit<Extract<ClassicChecks, { kind: 'required' }>, 'settings'>;
/** Classic required checks as the branch read alone decides them, or the enforcement whose detail must still be read. */
export function classicSummary(branch: Branch): Known<ClassicNone> | { state: 'detail'; enforcement: string } {
  const protection = branch.protection;
  if (!branch.protected) return { state: 'complete', value: { kind: 'none', evidence: 'BRANCH_NOT_PROTECTED' } };
  const enforcement = protection?.required_status_checks?.enforcement_level;
  if (!enforcement)
    return {
      state: 'unknown',
      code: 'CLASSIC_PROTECTION_SUMMARY_ABSENT',
      nextStep: 'The base is protected but its required status checks summary was not returned; classic requirements are unknown.',
    };
  if (protection?.enabled === false || enforcement === 'off') return { state: 'complete', value: { kind: 'none', evidence: 'STATUS_CHECKS_NOT_ENFORCED' } };
  return { state: 'detail', enforcement };
}
/** V-09.f: classic protection exists unless the branch read proves otherwise (not protected, or a ruleset-only base); then its settings are read. */
export const classicSettingsRead = (branch: Branch) => branch.protected && branch.protection?.enabled !== false;
/** The merge-blocking settings of the full classic protection; null when the payload lacks one (never `false` from an absent field). */
export function classicSettings(raw: unknown): ClassicSettings | null {
  const parsed = protectionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const full = parsed.data;
  return {
    lockBranch: full.lock_branch.enabled,
    requiredSignatures: full.required_signatures.enabled,
    requiredLinearHistory: full.required_linear_history.enabled,
    pushRestrictions: full.restrictions !== undefined && full.restrictions !== null,
  };
}
/** The merge methods of the repository's settings; null when the payload lacks one (a method never becomes allowed by an absent field). */
export function repositoryMergeSettings(raw: unknown): RepositoryMergeSettings | null {
  const parsed = repositorySchema.safeParse(raw);
  return parsed.success
    ? { mergeCommit: parsed.data.allow_merge_commit, squash: parsed.data.allow_squash_merge, rebase: parsed.data.allow_rebase_merge }
    : null;
}
/** The required status checks of the classic protection detail; null when it does not match its schema. */
export function classicRequired(raw: unknown, enforcement: string): ClassicRequired | null {
  const parsed = classicSchema.safeParse(raw);
  if (!parsed.success) return null;
  const detail = parsed.data;
  const found: RequiredCheck[] = (detail.checks ?? []).map(item => ({ context: item.context, integrationId: item.app_id }));
  // Legacy `contexts` without a `checks` entry: any source.
  for (const name of detail.contexts) if (!found.some(item => item.context === name)) found.push({ context: name, integrationId: null });
  return { kind: 'required', strict: detail.strict, enforcement, checks: found };
}
/** A complete check-run listing that reaches the cap may miss results: its completeness is not concluded. */
export const cappedCheckRuns = (runs: Known<CheckRunFact[]>): Known<CheckRunFact[]> =>
  runs.state === 'complete' && runs.value.length >= checkRunsCap
    ? {
        state: 'unknown',
        code: 'CHECK_RUNS_LIMIT_REACHED',
        nextStep: `GitHub lists check runs of at most ${checkRunsCap} check suites per ref: results may be missing, completeness is not concluded.`,
      }
    : runs;
