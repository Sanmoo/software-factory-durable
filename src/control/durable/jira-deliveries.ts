import { randomUUID } from 'node:crypto';
import { deliveryReportBody } from '../rules/jira-notices.js';
import { workShortRef } from '../rules/jira-links.js';
import type { WorkRecord } from './work-record.js';
import { desireJiraLink, jiraLinks } from './jira-links.js';
import type { Session } from './store.js';

// Jira ticket 09 (spec §5 "Percurso normal"/"Percurso interrompido"): what the Card is told when the Work's own PR is merged. The delivery
// itself is GitHub's merge, committed first; inside that SAME commit only intents are recorded (the link's desired state `delivered` and the
// Delivery report, which the conversation seam publishes), and the Card hears about it whenever Jira answers. Neither intent changes the
// Work's result or the Card's status.

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];

/**
 * Inside the delivery commit (nothing for a GitHub Work): desire the link `delivered` and record the Delivery report. A Work that already
 * has one never records another (one per Work, whatever the number of merge observations).
 */
export async function intendJiraDelivery(tx: Tx, input: { work: WorkRecord; url: string; base: string }) {
  const { work } = input;
  if (work.ticket.tracker !== 'jira') return;
  const link = await desireJiraLink(tx, { work, url: input.url, desired: 'delivered' });
  if (work.deliveryReport) return;
  const at = new Date().toISOString();
  work.deliveryReport = {
    ref: link?.workRef ?? workShortRef(work.queue.sequence),
    body: deliveryReportBody(input),
    recordedAt: at,
    publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
  };
}

/**
 * Retention protection of a Work's Card link not confirmed yet: the Work is not forgotten under it, so its pending reference stays visible
 * with the Work.
 */
export async function jiraDeliveryProtections(tx: Tx, work_id: string): Promise<string[]> {
  const link = (await tx.doc(jiraLinks)).links[work_id];
  return link?.state === 'pending' ? [`EFFECT_UNSETTLED:jira-link:${work_id}`] : [];
}
