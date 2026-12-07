import type { IncorporationSummary } from '../../contracts/index.js';
import type { DivergenceCommit, IncorporationReportDestination } from '../types.js';

// Pure rules of the Incorporation report: where it goes and what it says of a human change the Factory incorporated by itself (the human
// commits, the tip it published, the strategy and what its Builder said of conflicts and human files). No I/O, clock or storage.

export const incorporationReportLimits = Object.freeze({ chars: 6000, commits: 20, conflicts: 10, files: 30, item: 300 });

const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
/**
 * Text from GitHub or from the Builder, as inline code on one line: no control characters, no backtick that ends the code, no marker of the
 * Factory (a comment that carries one is refused), bounded. Inline code also keeps a mention from notifying anyone.
 */
const quoted = (text: string) =>
  `\`${text.replace(control, ' ').replace(/\s+/g, ' ').trim().replaceAll('`', "'").split('software-factory:').join('(marker)').slice(0, incorporationReportLimits.item)}\``;

/** A name on one line, without markup that formats or notifies, bounded. */
const plain = (text: string) =>
  text
    .replace(control, ' ')
    .replace(/[`*_<>[\]@]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);

export type IncorporationReportFacts = {
  /** The tip of the human change that was incorporated. */
  humanTip: string;
  /** The tip the Factory published, which has the human tip as an ancestor. */
  publishedTip: string;
  /** The human commits as GitHub's complete comparison listed them; null when it was not established. */
  commits: readonly DivergenceCommit[] | null;
  /** What the reconciliation's Builder declared with its handoff; null when it declared nothing. */
  summary: IncorporationSummary | null;
};

const notReported = 'not reported by the Builder';
/** A titled list: the first `shown` items, then how many more there are; `none` when it is empty. */
function section(title: string, items: readonly string[] | null, shown: number): string[] {
  if (items === null) return [`${title}: ${notReported}.`];
  if (!items.length) return [`${title}: none.`];
  return [`${title}:`, ...items.slice(0, shown).map(item => `- ${quoted(item)}`), ...(items.length > shown ? [`- (+${items.length - shown} more)`] : [])];
}
function commitLines(facts: IncorporationReportFacts, shown: number): string[] {
  if (!facts.commits) return [`Human commits incorporated: up to \`${facts.humanTip}\` (the list of commits was not established).`];
  // Who GitHub links the commit to, else the name Git records: plain text that notifies nobody.
  const who = (commit: DivergenceCommit) => plain(commit.author?.login ?? commit.authorName ?? '');
  return [
    'Human commits incorporated:',
    ...facts.commits.slice(0, shown).map(commit => `- \`${commit.sha}\` ${quoted(commit.subject)}${who(commit) ? ` (${who(commit)})` : ''}`),
    ...(facts.commits.length > shown ? [`- (+${facts.commits.length - shown} more)`] : []),
  ];
}

/** The text of the Incorporation report (the publisher adds its marker). Lists shrink, with an explicit "+N more", to keep it within its bound. */
export function incorporationReportBody(facts: IncorporationReportFacts): string {
  const limits = incorporationReportLimits;
  const build = (scale: number) =>
    [
      '**Incorporation report**: the Software Factory incorporated commits pushed to this Work branch by someone else. Nothing waits for an answer; review its decisions here.',
      '',
      ...commitLines(facts, Math.ceil(limits.commits * scale)),
      '',
      `Published tip: \`${facts.publishedTip}\``,
      `Strategy: ${facts.summary?.strategy ?? notReported}`,
      '',
      ...section('Conflicts resolved', facts.summary?.conflictsResolved ?? null, Math.ceil(limits.conflicts * scale)),
      '',
      ...section('Human files changed by the Software Factory', facts.summary?.humanFilesChanged ?? null, Math.ceil(limits.files * scale)),
    ].join('\n');
  for (const scale of [1, 0.5, 0.25, 0.1]) {
    const body = build(scale);
    if (body.length <= limits.chars) return body;
  }
  return build(0).slice(0, limits.chars);
}

/** The Work's own pull request, whatever its tracker; without one, the Work's Ticket. */
export function incorporationReportDestination(work: { pullRequest: { number: number; url: string } | null }): IncorporationReportDestination {
  return work.pullRequest ? { kind: 'pull-request', number: work.pullRequest.number, url: work.pullRequest.url } : { kind: 'ticket' };
}
