// The neutral observation of a Ticket's direct Dependencies that every tracker adapter delivers and the Control judges: no graph, link
// or status of any tracker crosses it.

/**
 * One direct Dependency of a Ticket as its tracker shows it. `ticket`: its key in the Factory's Ticket index (null when its identity was
 * not read; it is then never a Factory Ticket). `label`: how a person names it (`#12`, `PAG-1`). `done`: null when its status is unknown.
 */
export type ObservedDependency = { ticket: string | null; url: string; label: string; done: boolean | null };

/**
 * What the cause of a problem asks for: a Dependency cycle or an ambiguous link direction, the developer's relations; a link type without
 * the operator's indication, the configuration; a failed or incomplete read, only another read.
 */
export type DependencyProblemCause = 'dependency-cycle' | 'link-direction' | 'link-type' | 'read';

/** Why nothing can be concluded from an observation. */
export type DependencyObservationProblem = {
  code: string;
  cause: DependencyProblemCause;
  url?: string;
  observedCode?: string;
  waitSeconds?: number;
  nextStep: string;
};

/** Principal/scope of each read used (installation, repository, purpose, permissions); never a token. Evidence only. */
export type DependencyPrincipal = {
  installationId: number;
  repository: string;
  repositoryId: number | null;
  role: 'executable' | 'dependency-only';
  purpose: 'dependency-read';
  permissions: Readonly<Record<string, 'read'>>;
};

/** A Ticket's direct Dependencies and what kept their read from being whole: any problem makes the evaluation inconclusive. */
export type DependencyObservation = {
  source: 'github-rest' | 'jira-rest';
  observedAt: string;
  completeness: 'complete' | 'incomplete';
  dependencies: ObservedDependency[];
  problems: DependencyObservationProblem[];
  principals: DependencyPrincipal[];
  limitations: string[];
  /** How the tracker names the observed Ticket now, when this read saw it (a Jira key may change): presentation only. */
  root?: { label: string; url: string };
};
