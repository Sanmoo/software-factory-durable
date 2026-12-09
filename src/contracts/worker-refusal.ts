/**
 * The worker's refusals: the codes the worker throws only before its first request to the model and any tool call (credential, profile,
 * policy, drift, bootstrap). The worker sends them as they are and the Host ends the Execution with them instead of
 * `WORKER_EXECUTION_UNCERTAIN`; adding a code here is all it takes for it to reach the Control, whose catalog of failures repeating cannot
 * fix must list it (a test holds the two together).
 */
export const workerRefusalCodes = [
  'WORKER_CREDENTIAL_INVALID',
  'CLAUDE_CODE_CREDENTIAL_FORMAT',
  'WORKER_HANDOFF_UNAVAILABLE',
  'WORKER_PROFILE_INVALID',
  'WORKER_PROFILE_NOT_PRIVATE',
  'WORKER_ROLE_UNSUPPORTED',
  'WORKER_POLICY_ROLE_DENIED',
  'WORKER_SKILL_PACK_DRIFT',
  'WORKER_TOOLS_DRIFT',
  'WORKER_BOOTSTRAP_INVALID',
  'WORKER_ENVIRONMENT_INVALID',
  'WORKER_MODEL_NOT_FOUND',
  'WORKER_MODEL_OAUTH_UNSUPPORTED',
] as const;

export const isWorkerRefusal = (code: string) => (workerRefusalCodes as readonly string[]).includes(code);
