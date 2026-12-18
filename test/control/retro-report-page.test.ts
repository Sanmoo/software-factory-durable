import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builderNoteMaxChars } from '../../src/contracts/index.js';
import { viewBudgetBytes } from '../../src/control/durable/inspection.js';
import { retroDetailView, retroListView } from '../../src/control/durable/retro.js';
import { createRetroReports, retroReportTextOf } from '../../src/control/durable/retro-report.js';
import { retroResultLimits } from '../../src/control/rules/retro-result.js';
import type { RetroCandidateView, RetroRecord } from '../../src/control/types.js';

// `factory retro <id>` of a Retro at the worst case the result accepts (every Candidate at the Nota do Builder's size, the most
// Candidates, the longest titles and moments) over the real report files: each page fits the view budget of one inspection frame, the
// pages read in order give back the stored report, and `factory retros` never carries a report.

const retro_id = '0b0c8d6e-3f2a-4c1b-9d7e-5a6b7c8d9e0f';
const works = Array.from({ length: 5 }, (_, index) => ({
  work_id: `w-${index + 1}`,
  ticket: `acme/project#${index + 1}`,
  signals: [],
  costUsd: 1,
  state: 'investigated' as const,
  reference: null,
  admittedAt: '2026-01-02T00:00:00.000Z',
  endedAt: '2026-01-05T00:00:00.000Z',
}));
/** A text of the largest accepted size, with lines and non-ASCII characters that weigh more once encoded. */
const largest = (seed: number) => Array.from({ length: builderNoteMaxChars }, (_, index) => (index % 100 === 99 ? '\n' : 'çãé'[(index + seed) % 3])).join('');
const candidate = (index: number): RetroCandidateView => ({
  candidate_id: `c-${index}`,
  destination: index % 2 ? 'factory' : 'repository',
  audience: index % 2 ? (index % 4 === 1 ? 'operator' : 'maintainer') : null,
  category: 'tool-economy',
  title: `${index} ${'t'.repeat(retroResultLimits.title - String(index).length - 1)}`,
  text: largest(index),
  works: works.map(work => ({ work_id: work.work_id, ticket: work.ticket, moment: 'm'.repeat(retroResultLimits.moment) })),
  publication:
    index % 2
      ? null
      : index % 4 === 0
        ? { state: 'published', issue: { repository: 'acme/project', number: index, url: `https://github.com/acme/project/issues/${index}` } }
        : { state: 'not-published', code: 'RETRO_TICKETS_CEILING', reason: 'O teto de Tickets.' },
});
const record: RetroRecord = {
  retro_id,
  repository: 'acme/project',
  registeredAt: '2026-01-10T00:00:00.000Z',
  sequence: 1,
  state: 'completed',
  code: null,
  publishingHold: null,
  works,
  candidates: Array.from({ length: retroResultLimits.candidates }, (_, index) => candidate(index + 1)),
  rejectedCandidates: [],
  passed: works.length,
  startedAt: '2026-01-10T00:00:00.000Z',
  endedAt: '2026-01-10T01:00:00.000Z',
  costUsd: 2,
  reportCode: null,
};

test('the page of a Retro with Candidates at the largest accepted size fits one frame, and its pages give back the whole stored report', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-retro-page-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reports = createRetroReports(dir);
  const stored = retroReportTextOf(record, 'release-under-test');
  await reports.write(retro_id, stored);
  const fitsOneFrame = (view: unknown) => Buffer.byteLength(JSON.stringify(view)) <= viewBudgetBytes;

  const list = retroListView([record]);
  assert.ok(!('report' in list.retros[0]!), 'factory retros never carries the report');
  assert.deepEqual(list.retros[0]!.candidateCounts, { published: 50, unpublished: 50 }, 'the Report rule counts every Candidate');

  let read = '';
  let offset: number | undefined;
  let pages = 0;
  do {
    const answer = await retroDetailView([record], retro_id, reports, offset);
    assert.equal(answer.kind, 'retro');
    if (answer.kind !== 'retro') return;
    // The view budget sits under the frame the inspection refuses with VIEW_TOO_LARGE: a page inside it is never refused.
    assert.ok(fitsOneFrame(answer), `page ${pages + 1} fits one frame (${Buffer.byteLength(JSON.stringify(answer))} bytes)`);
    const view = answer;
    assert.equal(view.retro.reportPage?.offset, read.length, 'each page starts where the previous one ended');
    assert.equal(view.retro.reportPage?.length, stored.length);
    read += view.retro.report ?? '';
    offset = view.retro.reportPage?.nextOffset ?? undefined;
    if (offset !== undefined)
      assert.ok(view.nextStep?.includes(`factory retro ${retro_id} --offset ${offset}`), 'the page names the command that reads the next');
    else assert.equal(view.nextStep ?? null, null, 'the last page names no further page');
    assert.ok(
      view.retro.candidates.every(item => !('text' in item)),
      'the Candidate text is not repeated beside the report',
    );
    if (pages === 0) assert.ok(view.omitted?.candidates, 'the Candidates beyond the frame are counted, not silently dropped');
    assert.deepEqual(view.retro.candidateCounts, { published: 50, unpublished: 50 }, 'the bounded view keeps the full counts of the Report');
    pages += 1;
  } while (offset !== undefined && pages < 1000);
  assert.ok(pages > 1, 'a report of this size comes in more than one page');
  assert.equal(read, stored, 'the pages read in order give back the whole stored report');
});
