import type { ListWorkSummary, ShowView } from '../control/index.js';

type Phase = Extract<ShowView, { kind: 'work' }>['chain']['phase'];
export interface Dimension {
  name: 'Dependência' | 'Fila' | 'Execução' | 'Espera' | 'Bloqueio' | 'Revisão humana';
  value: string;
  /** Nothing to see in this dimension: a screen that shows only what stands out leaves it out. */
  neutral: boolean;
  note: string | null;
}

function humanReview(work: ListWorkSummary, phase: Phase): Pick<Dimension, 'value' | 'neutral'> {
  if (work.result !== 'open' || !work.readiness) return { value: work.result !== 'open' ? '—' : 'não avaliada', neutral: true };
  const { internal, flag } = work.readiness;
  return phase.code === 'awaiting-human'
    ? { value: 'Pronto para revisão humana', neutral: false }
    : { value: `interno ${internal} · PR ${flag.observed}`, neutral: internal !== 'ready' };
}

export const instant = (at: Date) => `${at.toISOString().slice(0, 19).replace('T', ' ')} UTC`;

function waiting(work: ListWorkSummary, phase: Phase): string | null {
  const quota = work.dispatch.quotaWait;
  if (quota) return `quota do Harness até ${instant(new Date(quota.until))}`;
  return phase.waitingFor ?? work.pendingRecovery?.reason ?? work.bootDeferral?.code ?? work.dispatch.capacityWait?.code ?? null;
}

/**
 * The Base the Work started over, by its label; one recorded before it, by its Card key or issue number (Control's `stackBaseLabel`).
 * shortcut: `key`/`number` only name a Base recorded before its label; remove once a storage migration
 * rewrites them or no Work recorded before the neutral observation remains.
 */
function startedOver(work: ListWorkSummary): string | null {
  const base: { label?: string; key?: string; number?: number } | undefined = work.dependencies.latest?.stackedOn;
  return base ? (base.label ?? base.key ?? `#${base.number}`) : null;
}

function dependency(work: ListWorkSummary): Dimension {
  const conclusion = work.dependencies.latest?.conclusion;
  // The Base registered on the stack (the Work right below, maybe not the Dependency), else the one it started over.
  const base = work.stack?.ticket ?? startedOver(work);
  if (conclusion === 'pending' && base) return { name: 'Dependência', value: `empilhado sobre ${base}`, neutral: false, note: null };
  return { name: 'Dependência', value: conclusion ?? 'não avaliada', neutral: conclusion !== 'pending' && conclusion !== 'inconclusive', note: null };
}

function queue({ queue }: ListWorkSummary): Dimension {
  const place = `${queue.category === 'repair' ? 'reparo' : 'normal'} #${queue.sequence}`;
  return { name: 'Fila', value: queue.pending ? place : 'fora da fila', neutral: !queue.pending, note: null };
}

function execution({ execution }: ListWorkSummary): Dimension {
  if (!execution) return { name: 'Execução', value: 'nenhuma', neutral: true, note: null };
  const running = execution.state === 'started' || execution.state === 'reserved';
  return { name: 'Execução', value: `${execution.state} · ${execution.dispatch.phase}`, neutral: !running, note: execution.executionId };
}

/** The Control records an open Question under an impediment code, but a Question is not an Impediment: the Work's wait already names it. */
export const isImpediment = (code: string) => code !== 'QUESTION_PENDING';

function impediment(work: ListWorkSummary): Dimension {
  const impediments = work.impediments.filter(item => isImpediment(item.code));
  const codes = impediments.map(impediment => impediment.code).join(', ');
  return { name: 'Bloqueio', value: codes || 'nenhum', neutral: !codes, note: impediments[0]?.nextStep ?? null };
}

/** The six dimensions of a Work, always all of them, in the order the Painel shows them. */
export function dimensions(work: ListWorkSummary, phase: Phase): Dimension[] {
  const wait = waiting(work, phase);
  return [
    dependency(work),
    queue(work),
    execution(work),
    { name: 'Espera', value: wait ?? 'nenhuma', neutral: wait === null, note: null },
    impediment(work),
    { name: 'Revisão humana', ...humanReview(work, phase), note: work.pullRequest ? `PR #${work.pullRequest.number}` : null },
  ];
}
