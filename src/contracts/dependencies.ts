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

/**
 * Evidence of one access the read used, as its adapter writes it for the operator to diagnose access: `label` names what was read (a
 * repository, a site), `description` how (identity, scope, permissions). Never a token. Evidence only: no rule reads it.
 */
export type DependencyAccess = { label: string; description: string };

/** A Ticket's direct Dependencies and what kept their read from being whole: any problem makes the evaluation inconclusive. */
export type DependencyObservation = {
  source: 'github-rest' | 'jira-rest';
  observedAt: string;
  completeness: 'complete' | 'incomplete';
  dependencies: ObservedDependency[];
  problems: DependencyObservationProblem[];
  access: DependencyAccess[];
  limitations: string[];
  /** How the tracker names the observed Ticket now, when this read saw it (a Jira key may change): presentation only. */
  root?: { label: string; url: string };
};

/**
 * What a tracker's candidate listing says of a Ticket's Dependencies, only to tell whether they may have changed since an evaluation:
 * `read` carries an opaque value (equal values: unchanged); `absent` and `unreadable` say nothing. Never a Dependency fact: nothing is
 * released or stacked on it.
 */
export type DependencySummary = { kind: 'read'; value: string } | { kind: 'absent' } | { kind: 'unreadable' };
